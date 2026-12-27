//! Service map: the user's mapping file and the code patterns it holds.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use ast_grep_core::matcher::Pattern;
use ast_grep_core::tree_sitter::StrDoc;
use ast_grep_core::Node;
use ast_grep_language::{LanguageExt, SupportLang};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::requests_store::{fnv1a_hex, write_json_atomic};
use crate::spaces::SKIP_DIRS;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Prefix,
    Endpoint,
    Target,
    Call,
    Publish,
    Subscribe,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Lang {
    #[default]
    Ts,
    Go,
    Python,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PatternRule {
    pub kind: Kind,
    #[serde(rename = "match")]
    pub pattern: String,
    #[serde(default)]
    pub lang: Lang,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ManualLink {
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Mapping {
    pub names: BTreeMap<String, String>,
    pub patterns: Vec<PatternRule>,
    pub links: Vec<ManualLink>,
    pub ignore: Vec<String>,
    // Keys we don't know are kept so a save never drops the user's own data.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MappingFile {
    pub mapping: Mapping,
    pub hash: Option<String>,
    pub error: Option<String>,
}

const CHANGED: &str = "The mapping file changed on disk. Reload it and try again.";

fn mapping_path(root: &Path) -> PathBuf {
    root.join(".panguyuban").join("service-map.json")
}

pub fn load_mapping(root: &Path) -> MappingFile {
    let path = mapping_path(root);
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return MappingFile { mapping: Mapping::default(), hash: None, error: None };
        }
        Err(e) => {
            return MappingFile {
                mapping: Mapping::default(),
                hash: None,
                error: Some(format!("Could not read '{}': {e}", path.display())),
            };
        }
    };
    let hash = Some(fnv1a_hex(&bytes));
    match serde_json::from_slice::<Mapping>(&bytes) {
        Ok(mapping) => MappingFile { mapping, hash, error: None },
        // Keep the hash so the broken file is never overwritten by a blind save.
        Err(e) => MappingFile {
            mapping: Mapping::default(),
            hash,
            error: Some(format!("'{}' is not a valid mapping file: {e}", path.display())),
        },
    }
}

pub fn save_mapping(root: &Path, mapping: &Mapping, expected_hash: Option<&str>) -> Result<String, String> {
    let path = mapping_path(root);
    let current = load_mapping(root);
    // A broken file has an error and no usable content: never replace it.
    if let Some(e) = current.error {
        return Err(e);
    }
    if current.hash.as_deref() != expected_hash {
        return Err(CHANGED.to_string());
    }
    let value = serde_json::to_value(mapping).map_err(|e| format!("Could not serialize mapping: {e}"))?;
    write_json_atomic(&path, &value)
}

// `$PATHS`, `$PATH_X` and `$$$PATH` are other variables, not `$PATH`.
fn has_var(text: &str, var: &str) -> bool {
    text.match_indices(var).any(|(i, _)| {
        !text[..i].ends_with('$') && !text[i + var.len()..].starts_with(|c: char| c.is_alphanumeric() || c == '_')
    })
}

fn compile(rule: &PatternRule, lang: SupportLang) -> Result<Vec<Pattern>, String> {
    let var = match rule.kind {
        Kind::Endpoint | Kind::Prefix | Kind::Call => "$PATH",
        Kind::Target => "$TARGET",
        Kind::Publish | Kind::Subscribe => "$TOPIC",
    };
    if !has_var(&rule.pattern, var) {
        let name = format!("{:?}", rule.kind).to_lowercase();
        let article = if name.starts_with('e') { "An" } else { "A" };
        return Err(format!("{article} {name} pattern needs {var}"));
    }
    // `f($A, $$$)` misses `f(a)`, so a trailing `, $$$` also gets a variant without it.
    let mut texts = vec![rule.pattern.clone()];
    for (tail, end) in [(", $$$)", ")"), (", $$$ })", " })")] {
        if let Some(head) = rule.pattern.strip_suffix(tail) {
            texts.push(format!("{head}{end}"));
        }
    }
    // A bare `os.Getenv($TARGET)` parses as junk in Go, so each Go text also gets a copy inside
    // a function. A text is valid when either form parses cleanly.
    let go = matches!(lang, SupportLang::Go);
    let mut out = Vec::new();
    for t in &texts {
        let before = out.len();
        out.extend(Pattern::try_new(t, lang).ok().filter(|p| !p.has_error()));
        if go {
            let wrapped = format!("func _() {{ {t} }}");
            out.extend(Pattern::contextual(&wrapped, "call_expression", lang).ok().filter(|p| !p.has_error()));
        }
        if out.len() == before {
            return Err("That is not valid code".into());
        }
    }
    Ok(out)
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Loc {
    pub project: String,
    pub file: String,
    pub line: u32,
    pub function: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub method: String,
    pub path: String,
    pub loc: Loc,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RawCall {
    pub method: String,
    pub path: String,
    pub target: String,
    pub loc: Loc,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub kind: Kind,
    pub topic: String,
    pub loc: Loc,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Function {
    pub name: String,
    pub loc: Loc,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Extracted {
    pub root: String,
    pub scanned_at: i64,
    // What the scan was made with: other patterns or ignored folders need a new one.
    pub patterns: Vec<PatternRule>,
    pub ignore: Vec<String>,
    pub projects: Vec<String>,
    pub endpoints: Vec<Endpoint>,
    pub calls: Vec<RawCall>,
    pub events: Vec<Event>,
    pub functions: Vec<Function>,
    pub unresolved_calls: BTreeMap<String, u32>,
    pub unresolved_events: BTreeMap<String, u32>,
    pub skipped_files: u32,
    pub pattern_errors: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    pub method: String,
    pub path: String,
    pub to: String,
    pub endpoints: Vec<usize>,
    pub loc: Loc,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub count: u32,
    pub note: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Unmapped {
    pub name: String,
    pub calls: u32,
    pub projects: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServiceMap {
    pub root: String,
    pub scanned_at: i64,
    pub projects: Vec<String>,
    pub endpoints: Vec<Endpoint>,
    pub calls: Vec<Call>,
    pub events: Vec<Event>,
    pub functions: Vec<Function>,
    pub edges: Vec<Edge>,
    pub unmapped: Vec<Unmapped>,
    pub unresolved_calls: BTreeMap<String, u32>,
    pub unresolved_events: BTreeMap<String, u32>,
    pub skipped_files: u32,
    pub pattern_errors: Vec<String>,
    pub mapping_error: Option<String>,
}

const MAX_FILE_BYTES: u64 = 512 * 1024;
const MANIFESTS: [&str; 4] = ["package.json", "go.mod", "pyproject.toml", "Cargo.toml"];
// File languages by index: TypeScript, Tsx, JavaScript, Go, Python.
const LANGS: [SupportLang; 5] =
    [SupportLang::TypeScript, SupportLang::Tsx, SupportLang::JavaScript, SupportLang::Go, SupportLang::Python];

fn lang_index(ext: &str) -> Option<usize> {
    Some(match ext {
        "ts" | "mts" | "cts" => 0,
        "tsx" => 1,
        "js" | "jsx" | "mjs" | "cjs" => 2,
        "go" => 3,
        "py" => 4,
        _ => return None,
    })
}

fn rule_langs(lang: Lang) -> &'static [usize] {
    match lang {
        Lang::Ts => &[0, 1, 2],
        Lang::Go => &[3],
        Lang::Python => &[4],
    }
}

// Extra checks the built-in patterns need on top of the pattern itself.
#[derive(Clone, Copy, PartialEq)]
enum Filter {
    None,
    Route,
    Env,
}

struct Rule {
    kind: Kind,
    user: bool,
    method: Option<String>,
    filter: Filter,
    needle: String,
    pats: Vec<Pattern>,
}

fn builtins() -> Vec<(PatternRule, Filter)> {
    let mut v = Vec::new();
    let mut add = |kind, pattern: String, lang, method: Option<&str>, f| {
        v.push((PatternRule { kind, pattern, lang, method: method.map(String::from), extra: Default::default() }, f));
    };
    add(Kind::Prefix, "@Controller($PATH)".into(), Lang::Ts, None, Filter::None);
    for (dec, m) in [("Get", "GET"), ("Post", "POST"), ("Put", "PUT"), ("Patch", "PATCH"), ("Delete", "DELETE")] {
        add(Kind::Endpoint, format!("@{dec}($PATH)"), Lang::Ts, Some(m), Filter::None);
        add(Kind::Endpoint, format!("@{dec}()"), Lang::Ts, Some(m), Filter::None);
    }
    for m in ["get", "post", "put", "patch", "delete"] {
        add(Kind::Endpoint, format!("$APP.{m}($PATH, $$$)"), Lang::Ts, Some(m), Filter::Route);
        add(Kind::Call, format!("axios.{m}($PATH, $$$)"), Lang::Ts, Some(m), Filter::None);
    }
    add(Kind::Call, "fetch($PATH, $$$)".into(), Lang::Ts, None, Filter::None);
    add(Kind::Call, "axios($PATH, $$$)".into(), Lang::Ts, None, Filter::None);
    for (p, lang) in [
        ("process.env.$TARGET", Lang::Ts),
        ("import.meta.env.$TARGET", Lang::Ts),
        ("os.Getenv($TARGET)", Lang::Go),
        ("os.getenv($TARGET)", Lang::Python),
        ("os.environ[$TARGET]", Lang::Python),
    ] {
        add(Kind::Target, p.into(), lang, None, Filter::Env);
    }
    v
}

// The longest plain word in a pattern: a file without it cannot match, so we skip the parse work.
fn needle(pattern: &str) -> String {
    pattern
        .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .filter(|t| !t.contains('$'))
        .max_by_key(|t| t.len())
        .unwrap_or("")
        .to_string()
}

// Rules per file language. User rules come first so they win when both match one node.
// The pattern for each file type of its language. TypeScript patterns also run on JavaScript, where
// type syntax does not parse, so it is an error only when no file type takes the pattern.
fn compile_all(rule: &PatternRule) -> Result<Vec<(usize, Vec<Pattern>)>, String> {
    // `$PATH` alone fits every expression in every file.
    if needle(&rule.pattern).is_empty() {
        return Err("Add some plain code to the pattern, such as a function name".into());
    }
    let mut out = Vec::new();
    let mut error = None;
    for &li in rule_langs(rule.lang) {
        match compile(rule, LANGS[li]) {
            Ok(pats) => out.push((li, pats)),
            Err(e) => error = error.or(Some(e)),
        }
    }
    match error {
        Some(e) if out.is_empty() => Err(e),
        _ => Ok(out),
    }
}

fn build_rules(mapping: &Mapping, errors: &mut Vec<String>) -> Vec<Vec<Rule>> {
    let mut out: Vec<Vec<Rule>> = LANGS.iter().map(|_| Vec::new()).collect();
    let user = mapping.patterns.iter().map(|r| (r.clone(), Filter::None, true));
    let built = builtins().into_iter().map(|(r, f)| (r, f, false));
    for (r, filter, is_user) in user.chain(built) {
        let compiled = if !is_user && !r.pattern.contains('$') {
            // `@Get()` has nothing to capture, which `compile` would refuse.
            Ok(rule_langs(r.lang)
                .iter()
                .filter_map(|&li| Some((li, vec![Pattern::try_new(&r.pattern, LANGS[li]).ok()?])))
                .collect())
        } else {
            compile_all(&r)
        };
        match compiled {
            Ok(langs) => {
                for (li, pats) in langs {
                    out[li].push(Rule {
                        kind: r.kind,
                        user: is_user,
                        method: r.method.clone(),
                        filter,
                        needle: needle(&r.pattern),
                        pats,
                    });
                }
            }
            // The page finds the pattern an error belongs to by this quoted text.
            Err(e) => errors.push(format!("'{}': {e}", r.pattern)),
        }
    }
    out
}

fn unquote(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    (s.len() >= 2 && matches!(b[0], b'\'' | b'"' | b'`') && b[0] == b[s.len() - 1]).then(|| &s[1..s.len() - 1])
}

// Each `${...}` becomes `:p`.
fn strip_templates(s: &str) -> String {
    let (mut out, mut depth) = (String::new(), 0);
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if depth == 0 && c == '$' && it.peek() == Some(&'{') {
            it.next();
            depth = 1;
            out.push_str(":p");
        } else if depth > 0 {
            match c {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

// The inside of a path literal as a path: no base-URL variable, no query, no empty segments.
fn clean(inner: &str) -> String {
    let s = strip_templates(inner);
    let s = s.strip_prefix(":p").filter(|r| r.starts_with('/')).unwrap_or(&s);
    let s = s.split(['?', '#']).next().unwrap_or("");
    format!("/{}", s.split('/').filter(|x| !x.is_empty()).collect::<Vec<_>>().join("/"))
}

// Every parameter segment (`:id`, `{id}`, `${id}`) becomes `:p`.
fn placeholders(path: &str) -> String {
    let segs: Vec<&str> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| if s.starts_with(':') || s.starts_with('{') || s.contains(":p") { ":p" } else { s })
        .collect();
    format!("/{}", segs.join("/"))
}

#[cfg(test)]
fn normalize_path(raw: &str) -> Option<String> {
    unquote(raw).map(|i| placeholders(&clean(i)))
}

fn match_endpoints(call_path: &str, method: &str, endpoints: &[(usize, &Endpoint)]) -> Vec<usize> {
    let cs: Vec<&str> = call_path.split('/').filter(|s| !s.is_empty()).collect();
    let (mut best, mut out) = ((0, 0), Vec::new());
    for &(i, e) in endpoints {
        if !(method.is_empty() || e.method.is_empty() || e.method == method) || !e.path.starts_with('/') {
            continue;
        }
        let norm = placeholders(&e.path);
        let es: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
        if es.len() > cs.len() {
            continue;
        }
        // The endpoint path must be the ending of the call path. A placeholder takes any
        // segment, a literal only its twin, and at least one literal must agree.
        let mut lit = 0;
        let ok = es.iter().zip(&cs[cs.len() - es.len()..]).all(|(a, b)| {
            if *a == ":p" {
                true
            } else {
                lit += 1;
                a == b
            }
        });
        if !ok || lit == 0 {
            continue;
        }
        let key = (es.len(), lit);
        if key > best {
            (best, out) = (key, vec![i]);
        } else if key == best {
            out.push(i);
        }
    }
    if !out.is_empty() || cs.len() < 2 || cs.iter().all(|c| *c == ":p") {
        return out;
    }
    // Nothing fits, so the start of the path may be in a variable (`${this.base}/items/list`): then the
    // call is the ending of the endpoint. Used only when a single endpoint path fits.
    let mut path = None;
    for &(i, e) in endpoints {
        let norm = placeholders(&e.path);
        let fits = (method.is_empty() || e.method.is_empty() || e.method == method)
            && e.path.starts_with('/')
            && norm.ends_with(&placeholders(call_path));
        if !fits {
            continue;
        }
        if path.get_or_insert_with(|| norm.clone()) != &norm {
            return Vec::new();
        }
        out.push(i);
    }
    out
}

type N<'a> = Node<'a, StrDoc<SupportLang>>;

fn is_class(n: &N) -> bool {
    let k = n.kind();
    k.ends_with("class_declaration") || k == "class" || k == "class_definition"
}

// A decorator written before `export class` hangs off the export, not the class.
fn class_key(n: &N) -> Option<usize> {
    for a in n.ancestors() {
        if is_class(&a) {
            return Some(a.range().start);
        }
        if a.kind() == "export_statement" {
            if let Some(d) = a.field("declaration").filter(is_class) {
                return Some(d.range().start);
            }
        }
    }
    None
}

// `ORDER_PAID` captured out of `TOPICS.ORDER_PAID` is the whole expression again: the object
// name tells which constant is meant.
fn whole(n: &N) -> String {
    let parent = n.parent().filter(|p| {
        p.kind() == "member_expression" && p.field("property").is_some_and(|x| x.range() == n.range())
    });
    parent.map_or_else(|| n.text().to_string(), |p| p.text().to_string())
}

fn fn_name(n: &N) -> Option<String> {
    match &*n.kind() {
        "function_declaration" | "method_definition" | "method_declaration" | "function_definition" => {
            n.field("name").map(|x| x.text().to_string())
        }
        "arrow_function" => n
            .parent()
            .filter(|p| p.kind() == "variable_declarator")
            .and_then(|p| p.field("name"))
            .map(|x| x.text().to_string()),
        _ => None,
    }
}

// String values of object literals and enums, under dotted names (`TOPICS.ORDER_PAID`).
fn consts(v: &N, name: String, out: &mut Vec<(String, String)>) {
    // Nobody names a topic this deep, and a crafted file could exhaust the stack.
    if name.matches('.').count() > 20 {
        return;
    }
    let inner;
    let v = if matches!(&*v.kind(), "as_expression" | "satisfies_expression") {
        match v.child(0) {
            Some(c) => {
                inner = c;
                &inner
            }
            None => return,
        }
    } else {
        v
    };
    match &*v.kind() {
        "string" | "template_string" => {
            let t = v.text();
            if let Some(s) = unquote(&t).filter(|s| !s.contains("${")) {
                out.push((name, s.to_string()));
            }
        }
        "object" => {
            for p in v.children().filter(|c| c.kind() == "pair") {
                if let (Some(k), Some(val)) = (p.field("key"), p.field("value")) {
                    let kt = k.text();
                    consts(&val, format!("{name}.{}", unquote(&kt).unwrap_or(&kt)), out);
                }
            }
        }
        _ => {}
    }
}

struct Hit {
    kind: Kind,
    user: bool,
    range: (usize, usize),
    line: u32,
    class: Option<usize>,
    func: Option<String>,
    path: String,
    method: String,
    // The topic, or the variable of a target.
    name: String,
    // Where the path of a call ends.
    path_end: usize,
    // A target given as the `baseURL` setting of a call.
    base: bool,
}

// `{ baseURL: process.env.X }`, or `base_url=os.environ["X"]` in Python.
fn is_base_setting(n: &N) -> bool {
    let setting = n.ancestors().find(|a| matches!(&*a.kind(), "pair" | "keyword_argument" | "keyed_element"));
    setting.and_then(|p| p.child(0)).is_some_and(|k| {
        let key = k.text().to_lowercase().replace('_', "");
        key.trim_matches(['"', '\'']) == "baseurl"
    })
}

// Endpoints and events keep the text as written, constants are resolved once every file is read.
#[derive(Default)]
struct Facts {
    endpoints: Vec<(String, Endpoint)>,
    calls: Vec<RawCall>,
    events: Vec<Event>,
    functions: Vec<Function>,
    consts: Vec<(String, String, String)>,
    unresolved: BTreeMap<String, u32>,
    unresolved_events: BTreeMap<String, u32>,
    skipped: u32,
}

fn pair_method(call: &N) -> Option<String> {
    call.dfs().find_map(|x| {
        if x.kind() != "pair" {
            return None;
        }
        let k = x.field("key")?.text();
        if unquote(&k).unwrap_or(&k) != "method" {
            return None;
        }
        unquote(&x.field("value")?.text()).map(String::from)
    })
}

// The one variable a call talks to: the narrowest scope with exactly one distinct variable wins.
fn target_of(call: &Hit, hits: &[Hit], inside_only: bool) -> Option<String> {
    let in_class = |t: &Hit| call.class.is_some() && t.class == call.class;
    let inside = |t: &Hit| t.range.0 >= call.range.0 && t.range.1 <= call.range.1;
    let scopes: [&dyn Fn(&Hit) -> bool; 5] =
        [&inside, &|t| in_class(t) && t.user, &|t| in_class(t) && !t.user, &|t| t.user, &|_| true];
    for scope in scopes.into_iter().take(if inside_only { 1 } else { 5 }) {
        let names: BTreeSet<&str> =
            hits.iter().filter(|t| t.kind == Kind::Target && scope(t)).map(|t| t.name.as_str()).collect();
        if names.len() == 1 {
            return names.into_iter().next().map(String::from);
        }
    }
    None
}

fn scan_file(src: &str, li: usize, rules: &[Rule], project: &str, rel: &str) -> Facts {
    let doc = LANGS[li].ast_grep(src);
    let root = doc.root();
    let mut hits: Vec<Hit> = Vec::new();
    let mut seen = HashSet::new();
    for r in rules.iter().filter(|r| src.contains(&r.needle)) {
        for p in &r.pats {
            for m in root.find_all(p) {
                let n = m.get_node();
                let range = (n.range().start, n.range().end);
                if seen.contains(&(r.kind as u8, range)) {
                    continue;
                }
                let env = m.get_env();
                let var = |k: &str| env.get_match(k).map(|x| x.text().to_string()).unwrap_or_default();
                let full = |k: &str| env.get_match(k).map(whole).unwrap_or_default();
                let path = full("PATH");
                let name = if r.kind == Kind::Target { var("TARGET") } else { full("TOPIC") };
                // A topic keeps its quotes: they tell a string from a variable.
                let name = if r.kind == Kind::Target { unquote(&name).map(String::from).unwrap_or(name) } else { name };
                let ok = match r.filter {
                    Filter::None => true,
                    Filter::Env => ["_URL", "_HOST", "_ENDPOINT"].iter().any(|s| name.contains(s)),
                    Filter::Route => {
                        let recv = var("APP").rsplit('.').next().unwrap_or("").to_lowercase();
                        let args = n.field("arguments").map_or(0, |a| a.named_children().filter(|c| c.kind() != "comment").count());
                        ["app", "router", "server", "fastify"].iter().any(|s| recv.ends_with(s))
                            && unquote(&path).is_some_and(|p| p.starts_with('/'))
                            && args >= 2
                    }
                };
                if !ok {
                    continue;
                }
                seen.insert((r.kind as u8, range));
                let mut method = var("METHOD");
                method = if method.is_empty() { r.method.clone().unwrap_or_default() } else { unquote(&method).unwrap_or(&method).to_string() };
                if method.is_empty() && r.kind == Kind::Call {
                    method = pair_method(n).unwrap_or_default();
                }
                hits.push(Hit {
                    kind: r.kind,
                    user: r.user,
                    range,
                    line: n.start_pos().line() as u32 + 1,
                    class: class_key(n),
                    func: n.ancestors().find_map(|a| fn_name(&a)),
                    path,
                    method: method.to_uppercase(),
                    name,
                    path_end: env.get_match("PATH").map_or(range.1, |x| x.range().end),
                    base: r.kind == Kind::Target && is_base_setting(n),
                });
            }
        }
    }
    // A variable that comes after the path is data (a body, a header), not the server being called.
    let data: Vec<(usize, usize)> =
        hits.iter().filter(|h| h.kind == Kind::Call).map(|h| (h.path_end, h.range.1)).collect();
    hits.retain(|t| {
        t.kind != Kind::Target || t.user || t.base || !data.iter().any(|d| t.range.0 >= d.0 && t.range.1 <= d.1)
    });
    let mut f = Facts::default();
    let loc = |h: &Hit| Loc { project: project.into(), file: rel.into(), line: h.line, function: h.func.clone() };
    for h in &hits {
        match h.kind {
            Kind::Endpoint => {
                let prefix = hits
                    .iter()
                    .find(|p| p.kind == Kind::Prefix && h.class.is_some() && p.class == h.class)
                    .map(|p| p.path.clone())
                    .unwrap_or_default();
                f.endpoints.push((prefix, Endpoint { method: h.method.clone(), path: h.path.clone(), loc: loc(h) }));
            }
            Kind::Publish | Kind::Subscribe => f.events.push(Event { kind: h.kind, topic: h.name.clone(), loc: loc(h) }),
            Kind::Call => match target_of(h, &hits, {
                // A full URL names its own server, and a built-in `fetch('/x')` is the page's own server.
                let lit = unquote(&h.path);
                lit.is_some_and(|p| p.contains("://") || (!h.user && p.starts_with('/')))
            }) {
                Some(target) => {
                    f.calls.push(RawCall { method: h.method.clone(), path: h.path.clone(), target, loc: loc(h) })
                }
                None => *f.unresolved.entry(project.into()).or_default() += 1,
            },
            Kind::Prefix | Kind::Target => {}
        }
    }
    for n in root.dfs() {
        if let Some(name) = fn_name(&n) {
            let loc = Loc { project: project.into(), file: rel.into(), line: n.start_pos().line() as u32 + 1, function: None };
            f.functions.push(Function { name, loc });
        }
        let mut found = Vec::new();
        match &*n.kind() {
            "variable_declarator" => {
                if let (Some(nm), Some(v)) = (n.field("name").filter(|x| x.kind() == "identifier"), n.field("value")) {
                    consts(&v, nm.text().to_string(), &mut found);
                }
            }
            "enum_declaration" => {
                let name = n.field("name").map(|x| x.text().to_string()).unwrap_or_default();
                for c in n.field("body").into_iter().flat_map(|b| b.children().collect::<Vec<_>>()) {
                    if let (Some(k), Some(v)) = (c.field("name"), c.field("value")) {
                        consts(&v, format!("{name}.{}", k.text()), &mut found);
                    }
                }
            }
            _ => {}
        }
        f.consts.extend(found.into_iter().map(|(k, v)| (k, project.to_string(), v)));
    }
    f
}

// Value of a constant such as `TOPICS.ORDER_PAID`, given as `ORDER_PAID` or in full: the same
// project first, then the whole folder. Only one distinct value counts.
fn lookup(consts: &[(String, String, String)], raw: &str, project: &str) -> Option<String> {
    // ponytail: a lone lowercase word is a local variable, not a constant; camelCase constants stay unresolved.
    if !(raw.contains('.') || raw.starts_with(|c: char| c.is_ascii_uppercase()))
        || !raw.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '$'))
    {
        return None;
    }
    let suffix = format!(".{raw}");
    let values = |own: bool| -> BTreeSet<&str> {
        consts
            .iter()
            .filter(|(n, p, _)| (!own || p == project) && (n == raw || n.ends_with(&suffix)))
            .map(|(_, _, v)| v.as_str())
            .collect()
    };
    let mut set = values(true);
    if set.is_empty() {
        set = values(false);
    }
    (set.len() == 1).then(|| set.into_iter().next().unwrap().to_string())
}

// `TOPICS.orderPaid` or `ORDER_PAID`: written like a constant, not like a local variable.
fn is_const_ref(raw: &str) -> bool {
    let last = raw.rsplit('.').next().unwrap_or("");
    raw.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.')
        && (raw.starts_with(|c: char| c.is_ascii_uppercase())
            || (last.len() >= 2 && last.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')))
}

fn skip_dir(name: &str) -> bool {
    SKIP_DIRS.contains(&name) || matches!(name, "test" | "tests" | "__tests__")
}

fn skip_file(name: &str) -> bool {
    [".d.ts", ".d.mts", ".d.cts"].iter().any(|s| name.ends_with(s))
        || [".test.", ".spec.", ".min."].iter().any(|s| name.contains(s))
}

fn join_paths(prefix: &str, path: &str) -> String {
    let j = if prefix.is_empty() {
        path.to_string()
    } else if path.is_empty() {
        prefix.to_string()
    } else {
        format!("{}/{}", prefix.trim_end_matches('/'), path.trim_start_matches('/'))
    };
    let t = j.trim_end_matches('/');
    if t.is_empty() { "/".into() } else { t.into() }
}

fn by_loc(l: &Loc) -> (&str, &str, u32) {
    (&l.project, &l.file, l.line)
}

// Folders that count as projects, sorted. Shared by the scan and the pattern test.
fn list_projects(root: &Path, mapping: &Mapping) -> Result<Vec<String>, String> {
    let is_project = |n: &String| {
        let dir = root.join(n);
        // `.git` is a file in worktrees (a copy of another project) and in submodules (a project of its own).
        let worktree = std::fs::read_to_string(dir.join(".git")).is_ok_and(|t| t.contains("/worktrees/"));
        !mapping.ignore.contains(n) && !worktree && MANIFESTS.iter().any(|m| dir.join(m).is_file())
    };
    let mut projects: Vec<String> = std::fs::read_dir(root)
        .map_err(|e| format!("Could not read '{}': {e}", root.display()))?
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(is_project)
        .collect();
    projects.sort();
    if projects.is_empty() {
        return Err("No projects found here. Pick the folder that contains your repos.".into());
    }
    Ok(projects)
}

// Source files to read as (project index, path, language index), and how many were too big.
fn source_files(root: &Path, projects: &[String]) -> (Vec<(usize, PathBuf, usize)>, u32) {
    let mut skipped_files = 0;
    let mut files = Vec::new();
    for (pi, name) in projects.iter().enumerate() {
        // Hidden files are skipped by default, but a `!.env.js` in .gitignore brings one back, so
        // `.env*` is also refused by name. The skipped folder names apply below the project folder only.
        let walk = WalkBuilder::new(root.join(name))
            .require_git(false)
            .parents(false)
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                e.depth() == 0
                    || !name.starts_with(".env") && !(e.file_type().is_some_and(|t| t.is_dir()) && skip_dir(&name))
            })
            .build();
        for e in walk.flatten() {
            let fname = e.file_name().to_string_lossy().into_owned();
            let li = e.path().extension().and_then(|x| x.to_str()).and_then(lang_index);
            let Some(li) = li.filter(|_| e.file_type().is_some_and(|t| t.is_file()) && !skip_file(&fname)) else {
                continue;
            };
            match e.metadata() {
                Ok(m) if m.len() <= MAX_FILE_BYTES => files.push((pi, e.into_path(), li)),
                _ => skipped_files += 1,
            }
        }
    }
    (files, skipped_files)
}

pub fn extract(root: &Path, mapping: &Mapping) -> Result<Extracted, String> {
    let projects = list_projects(root, mapping)?;
    let mut pattern_errors = Vec::new();
    let rules = build_rules(mapping, &mut pattern_errors);
    let (files, skipped_files) = source_files(root, &projects);

    let next = AtomicUsize::new(0);
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get()).min(files.len().max(1));
    let mut done: Vec<(usize, Facts)> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                s.spawn(|| {
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some((pi, path, li)) = files.get(i) else { break };
                        let dir = root.join(&projects[*pi]);
                        let rel = path.strip_prefix(&dir).unwrap_or(path).to_string_lossy().replace('\\', "/");
                        let facts = match std::fs::read_to_string(path) {
                            Ok(src) => scan_file(&src, *li, &rules[*li], &projects[*pi], &rel),
                            Err(_) => Facts { skipped: 1, ..Default::default() },
                        };
                        out.push((i, facts));
                    }
                    out
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    done.sort_by_key(|(i, _)| *i);

    let mut all = Facts::default();
    for (_, f) in done {
        all.endpoints.extend(f.endpoints);
        all.calls.extend(f.calls);
        all.events.extend(f.events);
        all.functions.extend(f.functions);
        all.consts.extend(f.consts);
        all.skipped += f.skipped;
        for (k, v) in f.unresolved_events {
            *all.unresolved_events.entry(k).or_default() += v;
        }
        for (k, v) in f.unresolved {
            *all.unresolved.entry(k).or_default() += v;
        }
    }

    let value = |raw: &str, project: &str| unquote(raw).map(String::from).or_else(|| lookup(&all.consts, raw, project));
    let path_of = |raw: &str, project: &str| value(raw, project).map(|v| clean(&v)).unwrap_or_else(|| raw.to_string());
    let mut endpoints: Vec<Endpoint> = all
        .endpoints
        .iter()
        .map(|(prefix, e)| {
            let p = &e.loc.project;
            Endpoint { path: join_paths(&path_of(prefix, p), &path_of(&e.path, p)), ..e.clone() }
        })
        .collect();
    let mut calls: Vec<RawCall> =
        all.calls.iter().map(|c| RawCall { path: path_of(&c.path, &c.loc.project), ..c.clone() }).collect();
    // Only a quoted string or a constant reference names a topic; a variable is not a guess we make.
    let mut events: Vec<Event> = Vec::new();
    for e in &all.events {
        let v = value(&e.topic, &e.loc.project).filter(|_| !e.topic.contains("${"));
        let topic = match v {
            Some(v) => v,
            None if is_const_ref(&e.topic) => e.topic.clone(),
            None => {
                *all.unresolved_events.entry(e.loc.project.clone()).or_default() += 1;
                continue;
            }
        };
        events.push(Event { topic, ..e.clone() });
    }
    let mut functions = all.functions;
    endpoints.sort_by(|a, b| by_loc(&a.loc).cmp(&by_loc(&b.loc)));
    calls.sort_by(|a, b| by_loc(&a.loc).cmp(&by_loc(&b.loc)));
    events.sort_by(|a, b| by_loc(&a.loc).cmp(&by_loc(&b.loc)));
    functions.sort_by(|a, b| by_loc(&a.loc).cmp(&by_loc(&b.loc)));
    Ok(Extracted {
        root: root.to_string_lossy().into_owned(),
        scanned_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64),
        patterns: mapping.patterns.clone(),
        ignore: mapping.ignore.clone(),
        projects,
        endpoints,
        calls,
        events,
        functions,
        unresolved_calls: all.unresolved,
        unresolved_events: all.unresolved_events,
        skipped_files: skipped_files + all.skipped,
        pattern_errors,
    })
}

// A variable like `NEXT_PUBLIC_ORDERS_API_URL` names the project `orders`.
fn guess_project<'a>(var: &str, projects: &'a [String]) -> Option<&'a str> {
    let mut v = var.to_uppercase();
    for p in ["NEXT_PUBLIC_", "VITE_", "REACT_APP_", "PUBLIC_"] {
        if let Some(r) = v.strip_prefix(p) {
            v = r.to_string();
            break;
        }
    }
    while let Some(r) = ["_URL", "_HOST", "_ENDPOINT", "_BASE", "_API"].iter().find_map(|s| v.strip_suffix(s)) {
        v = r.to_string();
    }
    let key = v.to_lowercase().replace('_', "-");
    projects.iter().map(String::as_str).find(|p| p.to_lowercase().replace('_', "-") == key)
}

pub fn resolve(ex: &Extracted, mf: &MappingFile) -> ServiceMap {
    let names = &mf.mapping.names;
    // None means the user ignored this variable.
    let node_of = |var: &str| -> Option<String> {
        let unmapped = || format!("var:{var}");
        match names.get(var).map(String::as_str) {
            Some("ignore") => None,
            Some(n) if n.starts_with("external:") => Some(n.into()),
            Some(n) if ex.projects.iter().any(|p| p == n) => Some(n.into()),
            // An explicit name that points nowhere stays visible instead of falling back.
            Some(_) => Some(unmapped()),
            None => Some(guess_project(var, &ex.projects).map_or_else(unmapped, String::from)),
        }
    };
    let mut edges: BTreeMap<(String, String, &str), (u32, Option<String>)> = BTreeMap::new();
    let mut unmapped: BTreeMap<String, (u32, BTreeSet<String>)> = BTreeMap::new();
    let mut calls = Vec::new();
    for c in &ex.calls {
        let Some(to) = node_of(&c.target) else { continue };
        let endpoints = if c.path.starts_with('/') && ex.projects.contains(&to) {
            let own: Vec<(usize, &Endpoint)> = ex.endpoints.iter().enumerate().filter(|(_, e)| e.loc.project == to).collect();
            match_endpoints(&placeholders(&c.path), &c.method, &own)
        } else {
            Vec::new()
        };
        if let Some(var) = to.strip_prefix("var:") {
            let u = unmapped.entry(var.to_string()).or_default();
            u.0 += 1;
            u.1.insert(c.loc.project.clone());
        }
        // ponytail: a project calling itself draws no arrow, the call itself stays listed.
        if c.loc.project != to {
            edges.entry((c.loc.project.clone(), to.clone(), "http")).or_default().0 += 1;
        }
        calls.push(Call { method: c.method.clone(), path: c.path.clone(), to, endpoints, loc: c.loc.clone() });
    }
    let mut topics: BTreeMap<&str, (BTreeSet<&str>, BTreeSet<&str>)> = BTreeMap::new();
    for e in &ex.events {
        let t = topics.entry(&e.topic).or_default();
        let side = if e.kind == Kind::Publish { &mut t.0 } else { &mut t.1 };
        side.insert(&e.loc.project);
    }
    for (publishers, subscribers) in topics.values() {
        for p in publishers {
            for s in subscribers.iter().filter(|s| *s != p) {
                edges.entry((p.to_string(), s.to_string(), "event")).or_default().0 += 1;
            }
        }
    }
    // An end left empty by hand draws nothing: the graph cannot hold a box without a name.
    for l in mf.mapping.links.iter().filter(|l| !l.from.trim().is_empty() && !l.to.trim().is_empty()) {
        edges.insert((l.from.clone(), l.to.clone(), "manual"), (1, l.note.clone()));
    }
    ServiceMap {
        root: ex.root.clone(),
        scanned_at: ex.scanned_at,
        projects: ex.projects.clone(),
        endpoints: ex.endpoints.clone(),
        calls,
        events: ex.events.clone(),
        functions: ex.functions.clone(),
        edges: edges
            .into_iter()
            .map(|((from, to, kind), (count, note))| Edge { from, to, kind: kind.into(), count, note })
            .collect(),
        unmapped: unmapped
            .into_iter()
            .map(|(name, (calls, projects))| Unmapped { name, calls, projects: projects.into_iter().collect() })
            .collect(),
        unresolved_calls: ex.unresolved_calls.clone(),
        unresolved_events: ex.unresolved_events.clone(),
        skipped_files: ex.skipped_files,
        pattern_errors: ex.pattern_errors.clone(),
        mapping_error: mf.error.clone(),
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct PatternSample {
    pub project: String,
    pub file: String,
    pub line: u32,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct PatternTest {
    pub count: u32,
    pub samples: Vec<PatternSample>,
}

// Counts what a pattern would find, with the same projects, files and compile step as the scan.
pub fn test_pattern(root: &Path, mapping: &Mapping, rule: &PatternRule) -> Result<PatternTest, String> {
    let langs = compile_all(rule)?;
    let projects = list_projects(root, mapping)?;
    let (files, _) = source_files(root, &projects);
    let needle = needle(&rule.pattern);
    let mut count = 0;
    let mut samples = Vec::new();
    for (pi, path, li) in &files {
        let Some((_, pats)) = langs.iter().find(|(l, _)| l == li) else { continue };
        let Ok(src) = std::fs::read_to_string(path) else { continue };
        if !src.contains(&needle) {
            continue;
        }
        let doc = LANGS[*li].ast_grep(&src);
        let mut seen = HashSet::new();
        let dir = root.join(&projects[*pi]);
        let rel = path.strip_prefix(&dir).unwrap_or(path).to_string_lossy().replace('\\', "/");
        for p in pats {
            for m in doc.root().find_all(p) {
                let n = m.get_node();
                if !seen.insert((n.range().start, n.range().end)) {
                    continue;
                }
                count += 1;
                let text: String = n.text().lines().next().unwrap_or("").chars().take(160).collect();
                samples.push(PatternSample {
                    project: projects[*pi].clone(),
                    file: rel.clone(),
                    line: n.start_pos().line() as u32 + 1,
                    text,
                });
            }
        }
    }
    samples.sort_by(|a, b| (&a.project, &a.file, a.line).cmp(&(&b.project, &b.file, b.line)));
    samples.truncate(20);
    Ok(PatternTest { count, samples })
}

pub fn cache_dir() -> PathBuf {
    dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join("panguyuban").join("service-map")
}

fn cache_file(dir: &Path, root: &Path) -> PathBuf {
    dir.join(format!("{}.json", fnv1a_hex(root.to_string_lossy().as_bytes())))
}

pub fn write_cache(dir: &Path, root: &Path, ex: &Extracted) -> Result<(), String> {
    let value = serde_json::to_value(ex).map_err(|e| format!("Could not serialize scan: {e}"))?;
    write_json_atomic(&cache_file(dir, root), &value).map(|_| ())
}

// Missing, corrupt or written by an older version: all the same, scan again.
pub fn read_cache(dir: &Path, root: &Path, mapping: &Mapping) -> Option<Extracted> {
    let ex: Extracted = serde_json::from_slice(&std::fs::read(cache_file(dir, root)).ok()?).ok()?;
    (ex.patterns == mapping.patterns && ex.ignore == mapping.ignore).then_some(ex)
}

// The file must stay inside the project folder: only plain relative parts are allowed.
pub fn open_path(root: &Path, project: &str, file: &str) -> Result<PathBuf, String> {
    let plain = |s: &str| Path::new(s).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    if project.is_empty() || file.is_empty() || !plain(project) || !plain(file) {
        return Err("That file is outside the project.".into());
    }
    let path = root.join(project).join(file);
    if !path.is_file() {
        return Err(format!("File not found: {}", path.display()));
    }
    Ok(path)
}

fn percent_encode(path: &str) -> String {
    let mut out = String::new();
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn open_file(root: &Path, project: &str, file: &str, line: u32) -> Result<(), String> {
    let path = open_path(root, project, file)?;
    let p = path.to_string_lossy().replace('\\', "/");
    let p = if p.starts_with('/') { p } else { format!("/{p}") };
    // VS Code can jump to the line; without it the OS opens the file its own way.
    if crate::terminal::open_os_target(&format!("vscode://file{}:{line}", percent_encode(&p))).is_ok() {
        return Ok(());
    }
    crate::terminal::open_target(&path.to_string_lossy(), &root.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pan-smap-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".panguyuban")).unwrap();
        dir
    }

    fn rule(kind: Kind, pattern: &str) -> PatternRule {
        PatternRule { kind, pattern: pattern.into(), lang: Lang::Ts, method: None, extra: Default::default() }
    }

    #[test]
    fn optional_tail() {
        let pats = compile(&rule(Kind::Prefix, "super({ path: $PATH, $$$ })"), SupportLang::TypeScript).unwrap();
        for (src, want) in [("super({ path: '/a' })", 1), ("super({ path: '/a', version: 2 })", 1)] {
            let root = SupportLang::TypeScript.ast_grep(src);
            let n: usize = pats.iter().map(|p| root.root().find_all(p).count()).sum();
            assert_eq!(n, want, "{src}");
        }
    }

    #[test]
    fn go_optional_tail() {
        let go = |p: &str| PatternRule { kind: Kind::Call, pattern: p.into(), lang: Lang::Go, method: None, extra: Default::default() };
        let pats = compile(&go("client.Get($PATH, $$$)"), SupportLang::Go).unwrap();
        let src = "package main\nfunc f() {\n\tclient.Get(\"/a\")\n\tclient.Get(\"/a\", opts)\n}\n";
        let doc = SupportLang::Go.ast_grep(src);
        let mut seen = std::collections::HashSet::new();
        for p in &pats {
            for m in doc.root().find_all(p) {
                seen.insert((m.get_node().range().start, m.get_node().range().end));
            }
        }
        assert_eq!(seen.len(), 2);
        assert!(compile(&go("client.Get(($PATH"), SupportLang::Go).is_err());
        assert!(compile(&go("os.Getenv($PATH)"), SupportLang::Go).is_ok());
    }

    #[test]
    fn broken_pattern_is_an_error() {
        let err = compile(&rule(Kind::Call, "this.call(($PATH"), SupportLang::TypeScript).unwrap_err();
        assert_eq!(err, "That is not valid code");
    }

    #[test]
    fn each_pattern_error_quotes_its_pattern() {
        let patterns = vec![rule(Kind::Call, "this.call(($PATH"), rule(Kind::Call, "send($BODY)"), rule(Kind::Call, "send($PATH)")];
        let mut errors = Vec::new();
        build_rules(&Mapping { patterns, ..Default::default() }, &mut errors);
        assert_eq!(errors, ["'this.call(($PATH': That is not valid code", "'send($BODY)': A call pattern needs $PATH"]);
    }

    // Type syntax does not parse as JavaScript, but the pattern still works for TypeScript files.
    #[test]
    fn typescript_only_pattern_is_not_an_error() {
        let r = rule(Kind::Call, "send(<any>$PATH)");
        assert!(compile(&r, SupportLang::JavaScript).is_err());
        let langs: Vec<usize> = compile_all(&r).unwrap().into_iter().map(|(li, _)| li).collect();
        assert!(langs.iter().any(|&li| matches!(LANGS[li], SupportLang::TypeScript)), "{langs:?}");
    }

    #[test]
    fn endpoint_needs_path() {
        let e = compile(&rule(Kind::Endpoint, "get('/x')"), SupportLang::TypeScript).unwrap_err();
        assert_eq!(e, "An endpoint pattern needs $PATH");
        for (kind, var) in [
            (Kind::Prefix, "$PATH"),
            (Kind::Call, "$PATH"),
            (Kind::Target, "$TARGET"),
            (Kind::Publish, "$TOPIC"),
            (Kind::Subscribe, "$TOPIC"),
        ] {
            let e = compile(&rule(kind, "f('x')"), SupportLang::TypeScript).unwrap_err();
            assert!(e.ends_with(&format!("pattern needs {var}")), "{e}");
        }
    }

    #[test]
    fn missing_file_is_empty() {
        let f = load_mapping(&tmp("missing"));
        assert_eq!(f, MappingFile { mapping: Mapping::default(), hash: None, error: None });
    }

    #[test]
    fn broken_file_is_kept() {
        let dir = tmp("broken");
        let path = mapping_path(&dir);
        std::fs::write(&path, "{ nope").unwrap();
        let f = load_mapping(&dir);
        assert_eq!(f.mapping, Mapping::default());
        assert!(f.error.is_some());
        assert!(save_mapping(&dir, &Mapping::default(), f.hash.as_deref()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ nope");
    }

    #[test]
    fn save_refuses_changed_file() {
        let dir = tmp("changed");
        let hash = save_mapping(&dir, &Mapping::default(), None).unwrap();
        let loaded = load_mapping(&dir);
        assert_eq!(loaded.hash.as_deref(), Some(hash.as_str()));
        std::fs::write(mapping_path(&dir), r#"{"ignore":["x"]}"#).unwrap();
        let err = save_mapping(&dir, &loaded.mapping, loaded.hash.as_deref()).unwrap_err();
        assert_eq!(err, CHANGED);
        // A file on disk with no hash given is the same conflict.
        assert_eq!(save_mapping(&dir, &loaded.mapping, None).unwrap_err(), CHANGED);
    }

    #[test]
    fn unknown_keys_survive() {
        let dir = tmp("extra");
        std::fs::write(mapping_path(&dir), r#"{"team":"a","ignore":["x"]}"#).unwrap();
        let f = load_mapping(&dir);
        save_mapping(&dir, &f.mapping, f.hash.as_deref()).unwrap();
        let again = load_mapping(&dir);
        assert_eq!(again.mapping.extra.get("team"), Some(&Value::String("a".into())));
        assert_eq!(again.mapping.ignore, vec!["x".to_string()]);
        // Also inside a pattern and a link.
        std::fs::write(
            mapping_path(&dir),
            r#"{"patterns":[{"kind":"call","match":"send($PATH)","comment":"our client"}],"links":[{"from":"a","to":"b","owner":"web"}]}"#,
        )
        .unwrap();
        let f = load_mapping(&dir);
        save_mapping(&dir, &f.mapping, f.hash.as_deref()).unwrap();
        let text = std::fs::read_to_string(mapping_path(&dir)).unwrap();
        assert!(text.contains("our client") && text.contains("owner"), "{text}");
    }

    #[test]
    fn var_must_be_whole() {
        for bad in ["f($PATHS)", "f($PATH_X)", "f($$$PATH)"] {
            let e = compile(&rule(Kind::Endpoint, bad), SupportLang::TypeScript).unwrap_err();
            assert_eq!(e, "An endpoint pattern needs $PATH", "{bad}");
        }
    }

    // ---- extract and resolve ----

    fn put(dir: &Path, rel: &str, body: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    fn proj(dir: &Path, name: &str, files: &[(&str, &str)]) {
        put(dir, &format!("{name}/package.json"), "{}");
        for (rel, body) in files {
            put(dir, &format!("{name}/{rel}"), body);
        }
    }

    fn user(kind: Kind, pattern: &str, lang: Lang) -> PatternRule {
        PatternRule { kind, pattern: pattern.into(), lang, method: None, extra: Default::default() }
    }

    fn spec_mapping() -> Mapping {
        Mapping {
            patterns: vec![
                rule(Kind::Prefix, "super({ path: $PATH, $$$ })"),
                rule(Kind::Endpoint, "this.addRoute($METHOD, $PATH, $$$)"),
                rule(Kind::Target, "super(process.env.$TARGET, $$$)"),
                rule(Kind::Call, "this.call($PATH, $$$)"),
                rule(Kind::Publish, "this.event.publishMessage(TOPICS.$TOPIC, $$$)"),
                rule(Kind::Subscribe, "super({ topic: TOPICS.$TOPIC, $$$ })"),
            ],
            ..Default::default()
        }
    }

    fn file(mapping: Mapping) -> MappingFile {
        MappingFile { mapping, hash: None, error: None }
    }

    const ORDERS_TS: &str = r#"
class OrderController extends Base {
  constructor() {
    super({ path: ROUTES.INTERNAL });
    this.addRoute('get', '/order/:id', this.one);
  }
}
class CustomersClient extends Client {
  constructor() { super(String(process.env.CUSTOMERS_URL)); }
  getCustomer(id: string) {
    return this.call(`/v1/internal/customer/${id}?full=1`, {}, { method: 'GET' });
  }
}
class PaymentsClient extends Client {
  constructor() { super(process.env.PAYMENTS_BASE_URL); }
  charge() { return this.call('/charge'); }
}
class OrderService {
  paid(payload: unknown) { this.event.publishMessage(TOPICS.ORDER_PAID, payload); }
}
"#;

    fn three_projects(name: &str) -> PathBuf {
        let dir = tmp(name);
        proj(&dir, "orders", &[
            ("src/routes.ts", "export const ROUTES = { INTERNAL: '/internal' };"),
            ("src/order.ts", ORDERS_TS),
        ]);
        std::fs::write(dir.join("orders/src/bad.ts"), [0xff, 0xfe, 0x00]).unwrap();
        put(&dir, "orders/.env", "SECRET_URL=http://secret");
        proj(&dir, "customers", &[(
            "src/c.ts",
            "class C extends Base { constructor() { super({ path: '/internal' }); this.addRoute('get', '/customer/:id', this.one); } }",
        )]);
        proj(&dir, "notifications", &[(
            "src/n.ts",
            "class N extends Sub { constructor() { super({ topic: TOPICS.ORDER_PAID }); } }",
        )]);
        proj(&dir, "orders-copy", &[("src/order.ts", ORDERS_TS)]);
        put(&dir, "orders-copy/.git", "gitdir: /code/orders/.git/worktrees/orders-copy");
        dir
    }

    fn edge(from: &str, to: &str, kind: &str, count: u32) -> Edge {
        Edge { from: from.into(), to: to.into(), kind: kind.into(), count, note: None }
    }

    fn eps(list: &[(&str, &str)]) -> Vec<Endpoint> {
        list.iter()
            .map(|(m, p)| Endpoint {
                method: m.to_string(),
                path: p.to_string(),
                loc: Loc { project: "p".into(), file: "f".into(), line: 1, function: None },
            })
            .collect()
    }

    fn matched(list: &[(&str, &str)], path: &str, method: &str) -> Vec<usize> {
        let e = eps(list);
        let refs: Vec<(usize, &Endpoint)> = e.iter().enumerate().collect();
        match_endpoints(path, method, &refs)
    }

    #[test]
    fn normalizes_paths() {
        assert_eq!(normalize_path("`/v1/order/${id}?a=1`").as_deref(), Some("/v1/order/:p"));
        assert_eq!(normalize_path("`${process.env.CART_URL}/v1/cart/${id}`").as_deref(), Some("/v1/cart/:p"));
        assert_eq!(normalize_path("'/order/:id/'").as_deref(), Some("/order/:p"));
        assert_eq!(normalize_path("buildPath(id)"), None);
    }

    #[test]
    fn longest_ending_wins() {
        let l = [("", "/order/:id"), ("", "/internal/order/:id")];
        assert_eq!(matched(&l, "/v1/internal/order/:p", ""), vec![1]);
    }

    // `${this.base}/items/list`: the start of the path is in a variable, so only its end is known.
    #[test]
    fn unknown_start_matches_one_endpoint() {
        let l = [("GET", "/internal/order/items/list"), ("POST", "/internal/order/:id/expire"), ("GET", "/internal/customer/:id")];
        assert_eq!(matched(&l, "/items/list", "GET"), vec![0]);
        assert_eq!(matched(&l, "/:p/expire", "POST"), vec![1]);
        assert_eq!(matched(&l, "/:p/expire", "GET"), Vec::<usize>::new());
        // One segment says too little, and a literal is not taken for an id.
        assert_eq!(matched(&l, "/list", "GET"), Vec::<usize>::new());
        assert_eq!(matched(&l, "/customer/export", "GET"), Vec::<usize>::new());
        // Two different endpoints fit: not guessed. The same path twice (two API versions) is listed.
        let two = [("GET", "/a/items/list"), ("GET", "/b/items/list")];
        assert_eq!(matched(&two, "/items/list", "GET"), Vec::<usize>::new());
        let versions = [("GET", "/a/items/list"), ("GET", "/a/items/list")];
        assert_eq!(matched(&versions, "/items/list", "GET"), vec![0, 1]);
    }

    #[test]
    fn method_breaks_ties() {
        let l = [("GET", "/a/:id"), ("POST", "/a/:id")];
        assert_eq!(matched(&l, "/a/:p", "GET"), vec![0]);
    }

    #[test]
    fn ambiguous_lists_all() {
        let l = [("", "/a/:id"), ("", "/a/:id")];
        assert_eq!(matched(&l, "/a/:p", ""), vec![0, 1]);
    }

    #[test]
    fn catch_all_never_matches() {
        let l = [("", "/:id"), ("", "/")];
        assert!(matched(&l, "/a/:p", "").is_empty());
    }

    #[test]
    fn literal_beats_placeholder() {
        let l = [("", "/cards/:id"), ("", "/cards/list")];
        assert_eq!(matched(&l, "/cards/list", ""), vec![1]);
    }

    #[test]
    fn maps_three_projects() {
        let dir = three_projects("three");
        let ex = extract(&dir, &spec_mapping()).unwrap();
        assert_eq!(ex.projects, vec!["customers", "notifications", "orders"]);
        assert_eq!(ex.skipped_files, 1);
        let map = resolve(&ex, &file(spec_mapping()));
        assert_eq!(
            map.edges,
            vec![
                edge("orders", "customers", "http", 1),
                edge("orders", "notifications", "event", 1),
                edge("orders", "var:PAYMENTS_BASE_URL", "http", 1),
            ]
        );
        let call = map.calls.iter().find(|c| c.to == "customers").unwrap();
        assert_eq!(call.method, "GET");
        assert_eq!(call.loc.function.as_deref(), Some("getCustomer"));
        let linked: Vec<_> = call.endpoints.iter().map(|&i| (&map.endpoints[i].method[..], &map.endpoints[i].path[..])).collect();
        assert_eq!(linked, vec![("GET", "/internal/customer/:id")]);
        assert_eq!(map.unmapped.len(), 1);
        assert_eq!(map.unmapped[0].name, "PAYMENTS_BASE_URL");
        assert!(!serde_json::to_string(&map).unwrap().contains("SECRET_URL"));
        // Two scans of the same code are the same.
        let again = extract(&dir, &spec_mapping()).unwrap();
        assert_eq!(Extracted { scanned_at: 0, ..ex }, Extracted { scanned_at: 0, ..again });
    }

    #[test]
    fn resolve_applies_names_and_links() {
        let dir = three_projects("resolve");
        let ex = extract(&dir, &spec_mapping()).unwrap();
        let with = |names: &[(&str, &str)], links: Vec<ManualLink>| {
            let mut m = spec_mapping();
            m.names = names.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
            m.links = links;
            resolve(&ex, &file(m))
        };
        let m = with(&[("PAYMENTS_BASE_URL", "external:Payments")], vec![]);
        assert!(m.unmapped.is_empty());
        assert!(m.edges.contains(&edge("orders", "external:Payments", "http", 1)));
        let m = with(&[("PAYMENTS_BASE_URL", "ignore")], vec![]);
        assert!(m.edges.iter().all(|e| !e.to.contains("PAYMENTS") && !e.to.contains("Payments")));
        let m = with(&[("PAYMENTS_BASE_URL", "nowhere")], vec![]);
        assert_eq!(m.unmapped.len(), 1);
        let link = ManualLink { from: "customers".into(), to: "orders".into(), note: Some("proxy".into()), extra: Default::default() };
        let m = with(&[], vec![link]);
        assert!(m.edges.contains(&Edge {
            from: "customers".into(),
            to: "orders".into(),
            kind: "manual".into(),
            count: 1,
            note: Some("proxy".into()),
        }));
    }

    #[test]
    fn env_names_find_projects() {
        let dir = tmp("envnames");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        let calls = ["NEXT_PUBLIC_ORDERS_API_URL", "VITE_ORDERS_URL", "ORDERS_HOST"].map(|t| RawCall {
            method: "".into(),
            path: "/x".into(),
            target: t.into(),
            loc: Loc { project: "web-dashboard".into(), file: "a.ts".into(), line: 1, function: None },
        });
        let mut ex = extract(&dir, &Mapping::default()).unwrap();
        ex.calls = calls.to_vec();
        let map = resolve(&ex, &file(Mapping::default()));
        assert_eq!(map.edges, vec![edge("web-dashboard", "orders", "http", 3)]);
    }

    #[test]
    fn no_projects_is_an_error() {
        let dir = tmp("empty");
        let e = extract(&dir, &Mapping::default()).unwrap_err();
        assert_eq!(e, "No projects found here. Pick the folder that contains your repos.");
    }

    #[test]
    fn builtin_routes() {
        let dir = tmp("routes");
        proj(&dir, "api", &[(
            "src/a.ts",
            r#"
app.get('/health', h);
userRouter.post('/users', h);
cache.get('/x', y);
map.get('x');
app.get('/only-one-arg');
@Controller('users')
export class UsersController {
  @Get(':id') one() {}
  @Post() make() {}
}
"#,
        )]);
        let ex = extract(&dir, &Mapping::default()).unwrap();
        let mut got: Vec<_> = ex.endpoints.iter().map(|e| format!("{} {}", e.method, e.path)).collect();
        got.sort();
        assert_eq!(got, vec!["GET /health", "GET /users/:id", "POST /users", "POST /users"]);
    }

    #[test]
    fn builtin_calls() {
        let dir = tmp("calls");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        proj(&dir, "web-dashboard", &[
            ("a.ts", "async function f(id) { return fetch(`${process.env.ORDERS_URL}/v1/order/${id}`, { method: 'POST' }); }"),
            ("b.ts", "export const g = () => axios.get('/x');"),
        ]);
        let ex = extract(&dir, &Mapping::default()).unwrap();
        assert_eq!(ex.calls.len(), 1);
        let c = &ex.calls[0];
        assert_eq!((c.method.as_str(), c.target.as_str(), c.loc.project.as_str()), ("POST", "ORDERS_URL", "web-dashboard"));
        assert_eq!(ex.unresolved_calls.get("web-dashboard"), Some(&1));
        let map = resolve(&ex, &file(Mapping::default()));
        assert_eq!(map.calls[0].to, "orders");
    }

    #[test]
    fn two_clients_one_file() {
        let dir = tmp("twoclients");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        proj(&dir, "customers", &[("a.ts", "export const x = 1;")]);
        proj(&dir, "web-dashboard", &[(
            "a.ts",
            r#"
class A extends Client {
  constructor() { super(String(process.env.CUSTOMERS_URL)); }
  one() { return this.call('/a'); }
}
class B extends Client {
  constructor() { super(process.env.ORDERS_URL); }
  two() { return this.call('/b'); }
}
"#,
        )]);
        let m = Mapping {
            patterns: vec![
                rule(Kind::Target, "super(process.env.$TARGET, $$$)"),
                rule(Kind::Call, "this.call($PATH, $$$)"),
            ],
            ..Default::default()
        };
        let ex = extract(&dir, &m).unwrap();
        let by_path = |p: &str| ex.calls.iter().find(|c| c.path == p).unwrap().target.clone();
        assert_eq!(by_path("/a"), "CUSTOMERS_URL");
        assert_eq!(by_path("/b"), "ORDERS_URL");
    }

    #[test]
    fn go_and_python() {
        let dir = tmp("gopy");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        put(&dir, "svc-go/go.mod", "module x");
        put(&dir, "svc-go/a.go", "package main\nfunc (s *Svc) Load() {\n\tu := os.Getenv(\"ORDERS_URL\")\n\tcallOrder(\"/x\")\n}\n");
        put(&dir, "svc-py/pyproject.toml", "");
        put(&dir, "svc-py/a.py", "def load():\n    u = os.getenv(\"ORDERS_URL\")\n    call_order(\"/y\")\n    v = os.environ[\"ORDERS_URL\"]\n");
        let m = Mapping {
            patterns: vec![
                user(Kind::Call, "callOrder($PATH)", Lang::Go),
                user(Kind::Call, "call_order($PATH)", Lang::Python),
            ],
            ..Default::default()
        };
        let ex = extract(&dir, &m).unwrap();
        assert!(ex.pattern_errors.is_empty(), "{:?}", ex.pattern_errors);
        let names: Vec<_> = ex.functions.iter().map(|f| f.name.as_str()).collect();
        assert!(names.contains(&"Load") && names.contains(&"load"), "{names:?}");
        let got: Vec<_> = ex.calls.iter().map(|c| (c.loc.project.as_str(), c.path.as_str(), c.target.as_str())).collect();
        assert_eq!(got, vec![("svc-go", "/x", "ORDERS_URL"), ("svc-py", "/y", "ORDERS_URL")]);
    }

    #[test]
    fn constant_from_shared_package() {
        let dir = tmp("consts");
        let publish = "class S { go() { this.event.publishMessage(TOPICS.ORDER_PAID, 1); } }";
        proj(&dir, "orders", &[("a.ts", publish)]);
        proj(&dir, "shared", &[("t.ts", "export const TOPICS = { ORDER_PAID: 'order.paid' } as const;")]);
        let m = spec_mapping();
        let ex = extract(&dir, &m).unwrap();
        assert_eq!(ex.events[0].topic, "order.paid");
        proj(&dir, "other", &[("t.ts", "export enum TOPICS { ORDER_PAID = 'something.else' }")]);
        let ex = extract(&dir, &m).unwrap();
        assert_eq!(ex.events[0].topic, "TOPICS.ORDER_PAID");
    }

    #[test]
    fn unknown_topic_draws_no_edge() {
        let whole = Mapping {
            patterns: vec![
                rule(Kind::Publish, "this.event.publishMessage($TOPIC, $$$)"),
                rule(Kind::Subscribe, "super({ topic: $TOPIC, $$$ })"),
            ],
            ..Default::default()
        };
        let dir = tmp("unknowntopic");
        proj(&dir, "orders", &[("a.ts", "class S { go(topic, x) { this.event.publishMessage(topic, x); } }")]);
        proj(&dir, "notifications", &[("a.ts", "class N extends Sub { constructor(topic) { super({ topic: topic }); } }")]);
        let ex = extract(&dir, &whole).unwrap();
        assert!(ex.events.is_empty());
        let want: BTreeMap<String, u32> = [("notifications".to_string(), 1), ("orders".to_string(), 1)].into();
        assert_eq!(ex.unresolved_events, want);
        let map = resolve(&ex, &file(whole.clone()));
        assert!(map.edges.is_empty());
        assert_eq!(map.unresolved_events, want);

        let dir = tmp("knowntopic");
        proj(&dir, "orders", &[("a.ts", "class S { go(x) { this.event.publishMessage('order-paid', x); } }")]);
        proj(&dir, "notifications", &[("a.ts", "class N extends Sub { constructor() { super({ topic: 'order-paid' }); } }")]);
        let map = resolve(&extract(&dir, &whole).unwrap(), &file(whole));
        assert_eq!(map.edges, vec![edge("orders", "notifications", "event", 1)]);
    }

    #[test]
    fn constant_keeps_its_object() {
        let dir = tmp("keepobject");
        proj(&dir, "orders", &[(
            "a.ts",
            "const STATUS = { ORDER_PAID: 'paid' };\nclass S { go() { this.event.publishMessage(TOPICS.ORDER_PAID, 1); } }",
        )]);
        proj(&dir, "notifications", &[("a.ts", "class N extends Sub { constructor() { super({ topic: TOPICS.ORDER_PAID }); } }")]);
        proj(&dir, "shared", &[("t.ts", "export const TOPICS = { ORDER_PAID: 'order.paid' };")]);
        let ex = extract(&dir, &spec_mapping()).unwrap();
        assert!(ex.events.iter().all(|e| e.topic == "order.paid"), "{:?}", ex.events);
        assert_eq!(ex.events.len(), 2);

        std::fs::remove_dir_all(dir.join("shared")).unwrap();
        let ex = extract(&dir, &spec_mapping()).unwrap();
        assert!(ex.events.iter().all(|e| e.topic == "TOPICS.ORDER_PAID"), "{:?}", ex.events);
        let map = resolve(&ex, &file(spec_mapping()));
        assert_eq!(map.edges, vec![edge("orders", "notifications", "event", 1)]);
    }

    #[test]
    fn literal_urls_are_not_guessed() {
        let dir = tmp("literalurls");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        proj(&dir, "web-dashboard", &[
            ("a.ts", "const u = process.env.ORDERS_URL;\nfetch('https://api.example.com/x');\nfetch('/api/local');"),
            ("b.ts", "fetch(`https://${process.env.ORDERS_HOST}/v1/x`);"),
            ("c.ts", "const u = process.env.ORDERS_URL;\nfetch(`${API}/v1/x`);"),
        ]);
        let ex = extract(&dir, &Mapping::default()).unwrap();
        let got: Vec<_> = ex.calls.iter().map(|c| (c.loc.file.as_str(), c.target.as_str())).collect();
        assert_eq!(got, vec![("b.ts", "ORDERS_HOST"), ("c.ts", "ORDERS_URL")]);
        assert_eq!(ex.unresolved_calls.get("web-dashboard"), Some(&2));
        let map = resolve(&ex, &file(Mapping::default()));
        assert_eq!(map.edges, vec![edge("web-dashboard", "orders", "http", 2)]);
    }

    #[test]
    fn user_call_rule_keeps_file_target() {
        let dir = tmp("usercall");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        proj(&dir, "web-dashboard", &[("a.ts", "const u = process.env.ORDERS_URL;\nthis.call('/v1/x');")]);
        let m = Mapping { patterns: vec![rule(Kind::Call, "this.call($PATH, $$$)")], ..Default::default() };
        let ex = extract(&dir, &m).unwrap();
        assert_eq!(ex.calls.len(), 1);
    }

    // A variable in the body or headers is data, not the server being called.
    #[test]
    fn variables_in_the_body_are_not_targets() {
        let dir = tmp("bodyvars");
        for p in ["orders", "customers"] {
            proj(&dir, p, &[("a.ts", "export const x = 1;")]);
        }
        proj(&dir, "web-dashboard", &[
            ("a.ts", "fetch('https://hooks.example.com/x', { body: JSON.stringify({ u: process.env.ORDERS_URL }) });"),
            ("b.ts", "axios.post(gatewayUrl, { callbackUrl: process.env.ORDERS_URL + '/done' });"),
            ("c.ts", "axios.get('/v1/list', { baseURL: process.env.ORDERS_URL });"),
            ("d.ts", "fetch(process.env.CUSTOMERS_URL + '/v1/x', { headers: { origin: process.env.ORDERS_URL } });"),
            ("e.ts", "class A extends C { constructor() { super(process.env.CUSTOMERS_URL); } go() { return this.call('/y', { back: process.env.ORDERS_URL }); } }"),
            ("f.ts", "request(process.env.CUSTOMERS_URL, '/v1/z');"),
        ]);
        let m = Mapping {
            patterns: vec![rule(Kind::Call, "this.call($PATH, $$$)"), rule(Kind::Call, "request($BASE, $PATH)")],
            ..Default::default()
        };
        let ex = extract(&dir, &m).unwrap();
        let got: Vec<_> = ex.calls.iter().map(|c| (c.loc.file.as_str(), c.target.as_str())).collect();
        let want = [("c.ts", "ORDERS_URL"), ("d.ts", "CUSTOMERS_URL"), ("e.ts", "CUSTOMERS_URL"), ("f.ts", "CUSTOMERS_URL")];
        assert_eq!(got, want);
        assert_eq!(ex.unresolved_calls.get("web-dashboard"), Some(&2));
    }

    #[test]
    fn env_files_are_never_read() {
        let dir = tmp("envfiles");
        proj(&dir, "orders", &[
            (".gitignore", "!.env.js\n!.env.d/\n"),
            (".env.js", "function secret() {}"),
            (".env.d/a.js", "function secret() {}"),
            ("a.js", "function open() {}"),
        ]);
        let ex = extract(&dir, &Mapping::default()).unwrap();
        assert_eq!(ex.functions.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["open"]);
    }

    #[test]
    fn deeply_nested_objects_are_cut_off() {
        let dir = tmp("nested");
        let deep = format!("const a = {}1{};\nconst T = {{ PAID: 'order-paid' }};", "{ b: ".repeat(5000), " }".repeat(5000));
        proj(&dir, "orders", &[("a.js", &deep), ("b.js", "function open() {}")]);
        assert_eq!(extract(&dir, &Mapping::default()).unwrap().functions.len(), 1);
    }

    // Git worktrees are copies of a project already listed; submodules are projects of their own.
    #[test]
    fn submodules_count_worktrees_do_not() {
        let dir = tmp("gitfile");
        proj(&dir, "orders", &[(".git", "gitdir: ../.git/modules/orders\n")]);
        proj(&dir, "orders-copy", &[(".git", "gitdir: /code/orders/.git/worktrees/orders-copy\n")]);
        assert_eq!(list_projects(&dir, &Mapping::default()).unwrap(), ["orders"]);
    }

    #[test]
    fn pattern_needs_a_plain_word() {
        let e = compile_all(&rule(Kind::Call, "$PATH")).unwrap_err();
        assert_eq!(e, "Add some plain code to the pattern, such as a function name");
        assert!(compile_all(&rule(Kind::Call, "$F($PATH)")).is_err());
        assert!(compile_all(&rule(Kind::Call, "send($PATH)")).is_ok());
    }

    #[test]
    fn links_without_an_end_are_skipped() {
        let dir = tmp("emptylink");
        proj(&dir, "orders", &[("a.ts", "export const x = 1;")]);
        let link = |from: &str, to: &str| serde_json::from_value::<ManualLink>(serde_json::json!({ "from": from, "to": to })).unwrap();
        let m = Mapping { links: vec![link("", "orders"), link("orders", " ")], ..Default::default() };
        let ex = extract(&dir, &Mapping::default()).unwrap();
        assert!(resolve(&ex, &file(m)).edges.is_empty());
    }

    #[test]
    fn cache_round_trip() {
        let dir = tmp("cache");
        let root = Path::new("/work/a");
        let none = Mapping::default();
        assert_eq!(read_cache(&dir, root, &none), None);
        proj(&dir, "orders", &[("a.ts", "fetch('/v1/x');")]);
        let ex = extract(&dir, &Mapping::default()).unwrap();
        write_cache(&dir, root, &ex).unwrap();
        assert_eq!(read_cache(&dir, root, &none), Some(ex.clone()));
        assert_eq!(read_cache(&dir, Path::new("/work/b"), &none), None);
        // Names and links apply to what was read; other patterns or ignored folders need a new scan.
        let names = Mapping { names: [("A_URL".to_string(), "orders".to_string())].into(), ..Default::default() };
        assert!(read_cache(&dir, root, &names).is_some());
        assert_eq!(read_cache(&dir, root, &Mapping { patterns: vec![rule(Kind::Call, "send($PATH)")], ..Default::default() }), None);
        assert_eq!(read_cache(&dir, root, &Mapping { ignore: vec!["orders".into()], ..Default::default() }), None);
        std::fs::write(cache_file(&dir, root), "{ not json").unwrap();
        assert_eq!(read_cache(&dir, root, &none), None);
        // A cache from an older version lacks fields: no cache, not an error.
        let mut old = serde_json::to_value(&ex).unwrap();
        old.as_object_mut().unwrap().remove("unresolvedEvents");
        std::fs::write(cache_file(&dir, root), old.to_string()).unwrap();
        assert_eq!(read_cache(&dir, root, &none), None);
    }

    #[test]
    fn open_rejects_escape() {
        let dir = tmp("open");
        proj(&dir, "orders", &[("src/a.ts", "x")]);
        assert!(open_path(&dir, "orders", "src/a.ts").is_ok());
        for (p, f) in [
            ("orders", "../../etc/hosts"),
            ("orders", "/etc/hosts"),
            ("..", "orders/src/a.ts"),
            ("/tmp", "a.ts"),
            ("orders", "src/missing.ts"),
        ] {
            assert!(open_path(&dir, p, f).is_err(), "{p} {f}");
        }
    }

    #[test]
    fn test_pattern_matches_scan() {
        let dir = tmp("testpat");
        let long = "é".repeat(300);
        proj(&dir, "orders", &[
            ("a.ts", &format!("fetch('/x');\nfetch('/y', {{}});\nfetch('{long}',\n  {{}});")),
            ("a.test.ts", "fetch('/skipped');"),
            ("node_modules/m.ts", "fetch('/skipped');"),
            ("b.go", "package main\nfunc f() { client.Get(\"/g\") }"),
        ]);
        proj(&dir, "ignored", &[("a.ts", "fetch('/z');")]);
        put(&dir, ".panguyuban/service-map.json", r#"{"ignore":["ignored"]}"#);
        let mut m = load_mapping(&dir).mapping;
        let t = test_pattern(&dir, &m, &rule(Kind::Call, "fetch($PATH, $$$)")).unwrap();
        assert_eq!(t.count, 3);
        assert_eq!(t.samples.len(), 3);
        assert_eq!((t.samples[0].project.as_str(), t.samples[0].file.as_str(), t.samples[0].line), ("orders", "a.ts", 1));
        assert_eq!(t.samples[0].text, "fetch('/x')");
        assert_eq!(t.samples[2].text.chars().count(), 160);
        assert_eq!(t.samples[2].line, 3);
        let go = PatternRule { lang: Lang::Go, ..rule(Kind::Call, "client.Get($PATH, $$$)") };
        assert_eq!(test_pattern(&dir, &m, &go).unwrap().count, 1);
        assert!(test_pattern(&dir, &m, &rule(Kind::Call, "fetch(($PATH")).is_err());
        assert!(test_pattern(&dir, &m, &rule(Kind::Call, "fetch('/x')")).is_err());
        m.ignore.clear();
        assert_eq!(test_pattern(&dir, &m, &rule(Kind::Call, "fetch($PATH, $$$)")).unwrap().count, 4);
        let many = (0..30).map(|i| format!("fetch('/{i}');")).collect::<Vec<_>>().join("\n");
        proj(&dir, "payments", &[("a.ts", &many)]);
        assert_eq!(test_pattern(&dir, &m, &rule(Kind::Call, "fetch($PATH, $$$)")).unwrap().samples.len(), 20);
    }

    // Run by hand: SERVICE_MAP_ROOT=/work cargo test real_folder -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_folder() {
        let root = PathBuf::from(std::env::var("SERVICE_MAP_ROOT").expect("set SERVICE_MAP_ROOT"));
        let mf = load_mapping(&root);
        let t = std::time::Instant::now();
        let ex = extract(&root, &mf.mapping).unwrap();
        let map = resolve(&ex, &mf);
        println!("took {:?}", t.elapsed());
        println!(
            "projects {} endpoints {} calls {} events {} functions {}",
            map.projects.len(),
            map.endpoints.len(),
            map.calls.len(),
            map.events.len(),
            map.functions.len()
        );
        for e in &map.edges {
            println!("edge {} -> {} [{}] x{}", e.from, e.to, e.kind, e.count);
        }
        println!("unmapped {:#?}", map.unmapped);
        println!("unresolved_calls {:#?}", map.unresolved_calls);
        println!("unresolved_events {:#?}", map.unresolved_events);
        println!("skipped_files {}", map.skipped_files);
        println!("pattern_errors {:#?}", map.pattern_errors);
        let n = |f: &dyn Fn(usize) -> bool| map.calls.iter().filter(|c| f(c.endpoints.len())).count();
        // For checking arrows against the code by hand.
        if let Ok(out) = std::env::var("SERVICE_MAP_OUT") {
            std::fs::write(out, serde_json::to_vec(&map).unwrap()).unwrap();
        }
        println!("calls matching no endpoint {} one {} several {}", n(&|k| k == 0), n(&|k| k == 1), n(&|k| k > 1));
    }
}
