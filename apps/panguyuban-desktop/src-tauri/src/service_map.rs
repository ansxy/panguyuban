//! Service map: the user's mapping file and the code patterns it holds.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use ast_grep_core::matcher::Pattern;
use ast_grep_language::SupportLang;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::requests_store::{fnv1a_hex, write_json_atomic};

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
    #[serde(default)]
    pub method: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ManualLink {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub note: Option<String>,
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

fn compile(rule: &PatternRule, lang: SupportLang) -> Result<Vec<Pattern>, String> {
    let var = match rule.kind {
        Kind::Endpoint | Kind::Prefix | Kind::Call => "$PATH",
        Kind::Target => "$TARGET",
        Kind::Publish | Kind::Subscribe => "$TOPIC",
    };
    if !rule.pattern.contains(var) {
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
    texts
        .iter()
        .map(|t| match Pattern::try_new(t, lang) {
            Ok(p) if !p.has_error() => Ok(p),
            _ => Err(format!("Pattern '{}' is not valid code", rule.pattern)),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ast_grep_language::LanguageExt;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pan-smap-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".panguyuban")).unwrap();
        dir
    }

    fn rule(kind: Kind, pattern: &str) -> PatternRule {
        PatternRule { kind, pattern: pattern.into(), lang: Lang::Ts, method: None }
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
    fn broken_pattern_is_an_error() {
        let err = compile(&rule(Kind::Call, "this.call(($PATH"), SupportLang::TypeScript).unwrap_err();
        assert!(err.contains("this.call(($PATH"), "{err}");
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
    }
}
