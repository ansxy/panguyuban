#!/usr/bin/env node
/**
 * Throwaway benchmark spike: Classic MCP Tool-Calling vs. Cloudflare Code Mode
 * against live Plane tickets + GitHub PRs from Panguyuban's local state.db.
 *
 * Usage:
 *   node scripts/codemode-bench.mjs --inspect
 *   node scripts/codemode-bench.mjs [--provider <name|id>] [--model <model-id>] [--task <1|2|3|all>]
 *
 * Env overrides (optional — otherwise uses Panguyuban's saved provider + macOS keychain):
 *   BENCH_BASE_URL, BENCH_API_KEY, BENCH_MODEL, BENCH_DB_PATH
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";

function defaultDbPath() {
  if (process.env.BENCH_DB_PATH) return process.env.BENCH_DB_PATH;
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "panguyuban", "state.db");
  }
  return path.join(home, ".local", "share", "panguyuban", "state.db");
}

function loadLiveData(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Panguyuban state.db not found at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const ticketRows = db.prepare("SELECT payload FROM tickets").all();
    const prRows = db.prepare("SELECT payload FROM pull_requests_v2").all();
    const tickets = ticketRows.map((r) => JSON.parse(r.payload));
    const prs = prRows.map((r) => JSON.parse(r.payload));

    const providersRow = db.prepare("SELECT value FROM app_data WHERE key = 'providers'").get();
    const providers = providersRow?.value ? JSON.parse(providersRow.value) : [];

    const lastChoiceRow = db.prepare("SELECT value FROM app_data WHERE key = 'pangu_last_model'").get();
    const lastChoice = lastChoiceRow?.value ? JSON.parse(lastChoiceRow.value) : null;

    return { tickets, prs, providers, lastChoice };
  } finally {
    db.close();
  }
}

function readKeychainProviderKey(providerId) {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-s", "com.ansar.panguyuban", "-a", `provider:${providerId}`, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Realistic Plane + GitHub MCP tool catalog (14 tools). */
function createToolbox(tickets, prs) {
  const catalog = [
    {
      name: "plane_list_tickets",
      namespace: "plane",
      method: "listTickets",
      ts: "plane.listTickets(opts?: { state?: string; assignee?: string; priority?: string; limit?: number; offset?: number }): Ticket[]",
      description:
        "List Plane tickets with optional filtering by state (Backlog, Todo, InProgress, InReview, Done, Cancelled), assignee, or priority. Returns full ticket objects including description, state, status, assignee, priority, updated_at, url, assigned_to_me.",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", description: "Filter by state bucket (Backlog, Todo, InProgress, InReview, Done, Cancelled)" },
          assignee: { type: "string", description: "Case-insensitive substring match on assignee name" },
          priority: { type: "string", description: "Filter by priority (urgent, high, medium, low, none)" },
          limit: { type: "integer", description: "Max tickets to return (default 50)" },
          offset: { type: "integer", description: "Pagination offset (default 0)" },
        },
      },
      run: (args = {}) => {
        let out = tickets;
        if (args.state) out = out.filter((t) => String(t.state).toLowerCase() === String(args.state).toLowerCase());
        if (args.assignee) {
          const q = String(args.assignee).toLowerCase();
          out = out.filter((t) => (t.assignee ?? "").toLowerCase().includes(q));
        }
        if (args.priority) {
          const q = String(args.priority).toLowerCase();
          out = out.filter((t) => (t.priority ?? "none").toLowerCase() === q);
        }
        const offset = Number(args.offset ?? 0) || 0;
        const limit = Number(args.limit ?? 50) || 50;
        return out.slice(offset, offset + limit);
      },
    },
    {
      name: "plane_get_ticket",
      namespace: "plane",
      method: "getTicket",
      ts: "plane.getTicket(key: string): Ticket | null",
      description: "Fetch a single Plane ticket by its key (e.g. PAN-42), including full description and metadata.",
      parameters: {
        type: "object",
        properties: { key: { type: "string", description: "Ticket key, e.g. PAN-42" } },
        required: ["key"],
      },
      run: (args = {}) => {
        const k = String(args.key ?? "").toLowerCase();
        return tickets.find((t) => t.key.toLowerCase() === k) ?? null;
      },
    },
    {
      name: "plane_search_tickets",
      namespace: "plane",
      method: "searchTickets",
      ts: "plane.searchTickets(query: string): Ticket[]",
      description: "Search Plane tickets by keyword across key, title, and description.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search text" } },
        required: ["query"],
      },
      run: (args = {}) => {
        const q = String(args.query ?? "").toLowerCase();
        return tickets.filter(
          (t) =>
            t.key.toLowerCase().includes(q) ||
            t.title.toLowerCase().includes(q) ||
            (t.description ?? "").toLowerCase().includes(q)
        );
      },
    },
    {
      name: "plane_list_assignees",
      namespace: "plane",
      method: "listAssignees",
      ts: "plane.listAssignees(): string[]",
      description: "Return distinct assignee names found across all synced Plane tickets.",
      parameters: { type: "object", properties: {} },
      run: () => [...new Set(tickets.map((t) => t.assignee).filter(Boolean))],
    },
    {
      name: "plane_list_states",
      namespace: "plane",
      method: "listStates",
      ts: "plane.listStates(): string[]",
      description: "Return distinct ticket states present in the workspace.",
      parameters: { type: "object", properties: {} },
      run: () => [...new Set(tickets.map((t) => t.state))],
    },
    {
      name: "plane_my_tickets",
      namespace: "plane",
      method: "myTickets",
      ts: "plane.myTickets(): Ticket[]",
      description: "Return all Plane tickets assigned to the current user.",
      parameters: { type: "object", properties: {} },
      run: () => tickets.filter((t) => t.assigned_to_me),
    },
    {
      name: "github_list_prs",
      namespace: "github",
      method: "listPrs",
      ts: "github.listPrs(opts?: { repo?: string; review_state?: string; author?: string; limit?: number; offset?: number }): PullRequest[]",
      description:
        "List open GitHub pull requests with optional filtering by repo (owner/name), review_state (ReviewRequired, Approved, ChangesRequested), or author. Returns full PR objects including additions, deletions, ci_state, review_state, linked_ticket_key, branches, diff_preview.",
      parameters: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Filter by repo owner/name" },
          review_state: { type: "string", description: "ReviewRequired, Approved, or ChangesRequested" },
          author: { type: "string", description: "Case-insensitive author filter" },
          limit: { type: "integer", description: "Max PRs to return (default 50)" },
          offset: { type: "integer", description: "Pagination offset (default 0)" },
        },
      },
      run: (args = {}) => {
        let out = prs;
        if (args.repo) out = out.filter((p) => p.repo.toLowerCase() === String(args.repo).toLowerCase());
        if (args.review_state) {
          out = out.filter((p) => String(p.review_state).toLowerCase() === String(args.review_state).toLowerCase());
        }
        if (args.author) {
          const q = String(args.author).toLowerCase();
          out = out.filter((p) => p.author.toLowerCase().includes(q));
        }
        const offset = Number(args.offset ?? 0) || 0;
        const limit = Number(args.limit ?? 50) || 50;
        return out.slice(offset, offset + limit);
      },
    },
    {
      name: "github_get_pr",
      namespace: "github",
      method: "getPr",
      ts: "github.getPr(number: number, repo?: string): PullRequest | null",
      description: "Fetch a single GitHub pull request by PR number (and optional repo).",
      parameters: {
        type: "object",
        properties: {
          number: { type: "integer", description: "PR number" },
          repo: { type: "string", description: "Optional owner/name" },
        },
        required: ["number"],
      },
      run: (args = {}) => {
        const n = Number(args.number);
        return (
          prs.find((p) => p.number === n && (!args.repo || p.repo.toLowerCase() === String(args.repo).toLowerCase())) ??
          null
        );
      },
    },
    {
      name: "github_list_repos",
      namespace: "github",
      method: "listRepos",
      ts: "github.listRepos(): string[]",
      description: "Return distinct GitHub repositories present in synced pull requests.",
      parameters: { type: "object", properties: {} },
      run: () => [...new Set(prs.map((p) => p.repo).filter(Boolean))],
    },
    {
      name: "github_list_failing_ci",
      namespace: "github",
      method: "listFailingCi",
      ts: "github.listFailingCi(): PullRequest[]",
      description: "Return open GitHub pull requests whose CI checks are currently failing.",
      parameters: { type: "object", properties: {} },
      run: () => prs.filter((p) => typeof p.ci_state === "object" && p.ci_state !== null && "Failing" in p.ci_state),
    },
    {
      name: "github_list_review_requested",
      namespace: "github",
      method: "listReviewRequested",
      ts: "github.listReviewRequested(): PullRequest[]",
      description: "Return open GitHub pull requests where the current user's review is requested.",
      parameters: { type: "object", properties: {} },
      run: () => prs.filter((p) => p.review_requested),
    },
    {
      name: "github_list_mergeable",
      namespace: "github",
      method: "listMergeable",
      ts: "github.listMergeable(): PullRequest[]",
      description: "Return approved and mergeable GitHub pull requests.",
      parameters: { type: "object", properties: {} },
      run: () => prs.filter((p) => p.review_state === "Approved" && p.mergeable),
    },
    {
      name: "github_prs_for_ticket",
      namespace: "github",
      method: "prsForTicket",
      ts: "github.prsForTicket(ticketKey: string): PullRequest[]",
      description: "Find GitHub pull requests linked to a specific Plane ticket key.",
      parameters: {
        type: "object",
        properties: { ticketKey: { type: "string", description: "Plane ticket key" } },
        required: ["ticketKey"],
      },
      run: (args = {}) => {
        const k = String(args.ticketKey ?? "").toLowerCase();
        return prs.filter((p) => (p.linked_ticket_key ?? "").toLowerCase() === k);
      },
    },
    {
      name: "github_search_prs",
      namespace: "github",
      method: "searchPrs",
      ts: "github.searchPrs(query: string): PullRequest[]",
      description: "Search GitHub pull requests by keyword across title, branch, repo, or author.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search text" } },
        required: ["query"],
      },
      run: (args = {}) => {
        const q = String(args.query ?? "").toLowerCase();
        return prs.filter(
          (p) =>
            p.title.toLowerCase().includes(q) ||
            p.source_branch.toLowerCase().includes(q) ||
            p.repo.toLowerCase().includes(q) ||
            p.author.toLowerCase().includes(q)
        );
      },
    },
  ];

  const byName = new Map(catalog.map((t) => [t.name, t]));
  return { catalog, byName };
}

function executeInSandbox(code, toolbox) {
  const plane = {};
  const github = {};
  let sandboxCalls = 0;

  for (const tool of toolbox.catalog) {
    const target = tool.namespace === "plane" ? plane : github;
    target[tool.method] = (...fnArgs) => {
      sandboxCalls++;
      // Allow ergonomic positional or object args in sandboxed JS.
      let args = fnArgs[0];
      if (tool.method === "getTicket" && typeof args === "string") args = { key: args };
      if (tool.method === "searchTickets" && typeof args === "string") args = { query: args };
      if (tool.method === "getPr" && typeof args === "number") args = { number: args, repo: fnArgs[1] };
      if (tool.method === "prsForTicket" && typeof args === "string") args = { ticketKey: args };
      if (tool.method === "searchPrs" && typeof args === "string") args = { query: args };
      // Return deep clone so sandbox cannot mutate host arrays.
      return JSON.parse(JSON.stringify(tool.run(args ?? {})));
    };
  }

  const logs = [];
  const sandbox = {
    plane,
    github,
    console: {
      log: (...a) => logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")),
    },
  };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const wrapped = `(function() {\n${code}\n})()`;
  const result = vm.runInContext(wrapped, ctx, { timeout: 5000 });
  return { result, logs, sandboxCalls };
}

async function callChat({ baseUrl, apiKey, model, messages, tools }) {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = { model, messages, temperature: 0 };
  if (tools?.length) body.tools = tools;

  const t0 = Date.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  const ms = Date.now() - t0;
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 400)}`);
  }
  const json = JSON.parse(text);
  return {
    message: json.choices?.[0]?.message ?? {},
    usage: json.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    ms,
  };
}

async function runClassic({ baseUrl, apiKey, model, prompt, toolbox }) {
  const tools = toolbox.catalog.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
  const messages = [
    {
      role: "system",
      content:
        "You are a helpful workspace analyst. Use the provided Plane and GitHub tools to answer accurately using live data. Keep your final answer concise and structured.",
    },
    { role: "user", content: prompt },
  ];

  let turns = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  const started = Date.now();

  while (turns < 15) {
    turns++;
    const reply = await callChat({ baseUrl, apiKey, model, messages, tools });
    promptTokens += reply.usage.prompt_tokens ?? 0;
    completionTokens += reply.usage.completion_tokens ?? 0;
    totalTokens += reply.usage.total_tokens ?? (reply.usage.prompt_tokens ?? 0) + (reply.usage.completion_tokens ?? 0);

    const msg = reply.message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      return {
        mode: "classic",
        turns,
        toolCalls,
        sandboxCalls: 0,
        promptTokens,
        completionTokens,
        totalTokens,
        latencyMs: Date.now() - started,
        answer: msg.content ?? "",
      };
    }

    for (const tc of msg.tool_calls) {
      toolCalls++;
      const def = toolbox.byName.get(tc.function.name);
      let output;
      try {
        const args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        output = def ? def.run(args) : { error: `Unknown tool ${tc.function.name}` };
      } catch (err) {
        output = { error: String(err) };
      }
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(output),
      });
    }
  }
  throw new Error("Classic mode exceeded 15 turns");
}

async function runCodeMode({ baseUrl, apiKey, model, prompt, toolbox }) {
  const tools = [
    {
      type: "function",
      function: {
        name: "search_tools",
        description: "Search available Plane and GitHub sandbox APIs. Pass a keyword or empty string to list all compact TypeScript signatures.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Keyword filter (e.g. 'plane', 'github', 'pr', or '' for all)" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "run_code",
        description:
          "Execute synchronous JavaScript inside an isolated sandbox with `plane` and `github` globals. Filter, join, sort, and aggregate data in code, then `return` ONLY the compact final data needed to answer the user.",
        parameters: {
          type: "object",
          properties: {
            code: { type: "string", description: "JavaScript function body ending with `return ...`" },
          },
          required: ["code"],
        },
      },
    },
  ];

  const messages = [
    {
      role: "system",
      content:
        "You are a helpful workspace analyst using Code Mode. First call `search_tools` if you need API signatures, then write ONE concise `run_code` JavaScript snippet that fetches, joins, filters, and aggregates the data in the sandbox and returns only the compact result. Keep your final answer concise and structured.",
    },
    { role: "user", content: prompt },
  ];

  let turns = 0;
  let toolCalls = 0;
  let sandboxCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  const started = Date.now();

  while (turns < 10) {
    turns++;
    const reply = await callChat({ baseUrl, apiKey, model, messages, tools });
    promptTokens += reply.usage.prompt_tokens ?? 0;
    completionTokens += reply.usage.completion_tokens ?? 0;
    totalTokens += reply.usage.total_tokens ?? (reply.usage.prompt_tokens ?? 0) + (reply.usage.completion_tokens ?? 0);

    const msg = reply.message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      return {
        mode: "code-mode",
        turns,
        toolCalls,
        sandboxCalls,
        promptTokens,
        completionTokens,
        totalTokens,
        latencyMs: Date.now() - started,
        answer: msg.content ?? "",
      };
    }

    for (const tc of msg.tool_calls) {
      toolCalls++;
      let output;
      try {
        const args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        if (tc.function.name === "search_tools") {
          const q = String(args.query ?? "").toLowerCase();
          const matches = toolbox.catalog
            .filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
            .map((t) => t.ts);
          output = {
            types: {
              Ticket: "{ key, title, state, status, assignee, priority, updated_at, assigned_to_me }",
              PullRequest: "{ repo, number, title, author, additions, deletions, review_state, ci_state, mergeable, linked_ticket_key, review_requested }",
            },
            apis: matches,
          };
        } else if (tc.function.name === "run_code") {
          const exec = executeInSandbox(String(args.code ?? ""), toolbox);
          sandboxCalls += exec.sandboxCalls;
          output = { result: exec.result, logs: exec.logs.slice(0, 20) };
        } else {
          output = { error: `Unknown tool ${tc.function.name}` };
        }
      } catch (err) {
        output = { error: String(err) };
      }
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(output),
      });
    }
  }
  throw new Error("Code Mode exceeded 10 turns");
}

const BENCH_TASKS = [
  {
    id: "1",
    name: "Status & PR cross-join",
    prompt:
      "Give me a count of all Plane tickets grouped by state and by priority, and list every InProgress or InReview ticket that has a linked GitHub PR along with the PR number, CI status, and review state.",
  },
  {
    id: "2",
    name: "Blockers & workload report",
    prompt:
      "Which assignees currently have the most active (InProgress or InReview) Plane tickets, and which open GitHub PRs have failing CI or ChangesRequested? Return a concise executive summary table.",
  },
  {
    id: "3",
    name: "Top 5 largest PRs + ticket context",
    prompt:
      "Find the top 5 largest open GitHub PRs by total lines changed (additions + deletions). For each PR, check if it links to a Plane ticket and include the ticket's priority, state, and assignee.",
  },
];

function parseArgs(argv) {
  const out = { inspect: false, provider: null, model: null, task: "all" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--inspect") out.inspect = true;
    else if (a === "--provider") out.provider = argv[++i];
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--task") out.task = argv[++i];
  }
  return out;
}

async function resolveProvider(args, providers, lastChoice) {
  if (process.env.BENCH_BASE_URL && process.env.BENCH_MODEL) {
    return {
      name: "env",
      baseUrl: process.env.BENCH_BASE_URL,
      apiKey: process.env.BENCH_API_KEY ?? null,
      model: args.model ?? process.env.BENCH_MODEL,
    };
  }
  let chosen = null;
  if (args.provider) {
    const q = args.provider.toLowerCase();
    chosen = providers.find((p) => p.id.toLowerCase() === q || (p.name ?? "").toLowerCase() === q);
  } else if (lastChoice?.provider) {
    chosen = providers.find((p) => p.id === lastChoice.provider || p.name === lastChoice.provider);
  }
  chosen ??= providers[0];
  if (!chosen) {
    throw new Error("No saved AI provider in Panguyuban Settings and no BENCH_BASE_URL/BENCH_MODEL env vars set.");
  }
  const apiKey = readKeychainProviderKey(chosen.id);
  let model = args.model ?? process.env.BENCH_MODEL ?? lastChoice?.model ?? null;
  if (!model) {
    // Pick first model from /models
    const url = `${chosen.baseUrl.replace(/\/+$/, "")}/models`;
    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch(url, { headers });
    if (res.ok) {
      const json = await res.json();
      model = json.data?.[0]?.id ?? null;
    }
  }
  if (!model) {
    throw new Error(`Could not determine a model for provider "${chosen.name || chosen.id}". Pass --model <id>.`);
  }
  return { name: chosen.name || chosen.id, baseUrl: chosen.baseUrl, apiKey, model };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = defaultDbPath();
  const { tickets, prs, providers, lastChoice } = loadLiveData(dbPath);

  if (args.inspect) {
    console.log(
      JSON.stringify(
        {
          dbPath,
          ticketsCount: tickets.length,
          prsCount: prs.length,
          providers: providers.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl })),
          lastChoice,
        },
        null,
        2
      )
    );
    return;
  }

  const provider = await resolveProvider(args, providers, lastChoice);
  const toolbox = createToolbox(tickets, prs);
  const tasks = args.task === "all" ? BENCH_TASKS : BENCH_TASKS.filter((t) => t.id === String(args.task));

  console.log(`\nLive dataset: ${tickets.length} Plane tickets, ${prs.length} GitHub PRs`);
  console.log(`Provider: ${provider.name} (${provider.baseUrl}) | Model: ${provider.model}\n`);

  const rows = [];
  for (const task of tasks) {
    console.log(`=== Task ${task.id}: ${task.name} ===`);
    const classic = await runClassic({ ...provider, prompt: task.prompt, toolbox });
    const codemode = await runCodeMode({ ...provider, prompt: task.prompt, toolbox });
    const savedPct = classic.totalTokens
      ? (((classic.totalTokens - codemode.totalTokens) / classic.totalTokens) * 100).toFixed(1)
      : "0.0";

    rows.push({ task: `${task.id}. ${task.name}`, classic, codemode, savedPct });
    console.log(
      `  Classic  : ${classic.totalTokens} tokens (in ${classic.promptTokens} / out ${classic.completionTokens}), ${classic.turns} turns, ${classic.toolCalls} tool calls, ${classic.latencyMs}ms`
    );
    console.log(
      `  Code Mode: ${codemode.totalTokens} tokens (in ${codemode.promptTokens} / out ${codemode.completionTokens}), ${codemode.turns} turns, ${codemode.toolCalls} tool calls (${codemode.sandboxCalls} sandbox calls), ${codemode.latencyMs}ms`
    );
    console.log(`  Savings  : ${savedPct}% fewer tokens\n`);
  }

  console.log("### Summary Table\n");
  console.log("| Task | Classic Tokens | Code Mode Tokens | Token Savings | Classic Turns | Code Mode Turns | Classic Latency | Code Mode Latency |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of rows) {
    console.log(
      `| ${r.task} | ${r.classic.totalTokens} | ${r.codemode.totalTokens} | **${r.savedPct}%** | ${r.classic.turns} | ${r.codemode.turns} | ${(r.classic.latencyMs / 1000).toFixed(1)}s | ${(r.codemode.latencyMs / 1000).toFixed(1)}s |`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
