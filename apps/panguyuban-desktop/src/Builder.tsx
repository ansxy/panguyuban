import React, { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  builderAgents,
  builderBuildStory,
  builderStopBuild,
  builderDesign,
  builderInterviewTurn,
  builderModels,
  builderPlan,
  builderReviewStep,
  builderSavePrd,
  HarnessStatus,
} from "./api";
import { modelsForHarness, useProviders } from "./providers";
import { TeamFlow } from "./TeamFlow";
import type { ReviewRole } from "./api";
import {
  earlierFor,
  interrupt,
  isStale,
  nextWave,
  retryFrom,
  reviewState,
  reviewSummary,
  setNode,
  startReview,
  type TeamReview,
} from "./team_review";
import {
  agentById,
  agentModel,
  agentFailed,
  agentFor,
  AgentDef,
  allAgents,
  setAgentModel,
  answeredCount,
  applyAgentReply,
  applyDesign,
  applyPlan,
  approvePrd,
  record,
  askEngineer,
  AssignMode,
  assignStory,
  awaitingApproval,
  blockedStories,
  buildCurrentStory,
  realBuild,
  startStoryBuild,
  addBuildStep,
  applyStoryBuild,
  storyBuildFailed,
  canChooseBuild,
  canConfirmStory,
  canFinishPrototype,
  canStartSetup,
  canTick,
  canUndo,
  chooseBuild,
  canHandOver,
  clearStory,
  confirmStory,
  createProject,
  currentStory,
  DEMO_QUESTIONS,
  failedTask,
  finishPrototype,
  finishSetup,
  handOver,
  isLive,
  keepDesign,
  linesLeft,
  LEGACY_STORE_KEY,
  parseProjects,
  lockedDesign,
  looksLikePrd,
  moveStoryToLater,
  needsAgentTurn,
  needsDesign,
  needsPlan,
  planWithRules,
  prdMarkdown,
  Project,
  QUESTIONS,
  redoInterview,
  resolveChange,
  retryAgent,
  SETUP_STEPS,
  setAssignMode,
  sharePreview,
  stageIndex,
  stagesFor,
  startSetup,
  Story,
  toggleCriterion,
  transcriptFor,
  undoLastStep,
  userSays,
} from "./builder_flow";
import { usePersisted } from "./persisted";

type Tab = "steps" | "preview" | "prd" | "record";

const SETUP_STEP_MS = 700;

/** Prototypes kept on this machine, with the one being worked on. */
export function useBuilder(enabled = true) {
  const interrupted = useRef<string[]>([]);
  const [projects, setProjects, loaded, loadError] = usePersisted<Project[]>(
    "builder",
    LEGACY_STORE_KEY,
    (raw) => {
      try {
        interrupted.current = (JSON.parse(raw) as Project[]).filter((p) => p.buildRun).map((p) => p.id);
      } catch {
        /* parseProjects reports the unreadable value */
      }
      return parseProjects(raw);
    },
    []
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [harnesses, setHarnesses] = useState<HarnessStatus[]>([]);
  const providers = useProviders();

  // Models per harness, fetched once and kept; "error" means the tool could not list them.
  const [models, setModels] = useState<Record<string, { id: string; label: string }[] | "error">>({});
  const asked = useRef(new Set<string>());
  const [, bump] = useState(0);

  useEffect(() => {
    if (loaded) setSelectedId((id) => id ?? projects[0]?.id ?? null);
  }, [loaded]);

  // A run saved mid-build was cleared on load, but Rust may still be running it: stop it.
  const stopped = useRef(false);
  useEffect(() => {
    if (!loaded || stopped.current) return;
    stopped.current = true;
    for (const p of interrupted.current) void builderStopBuild(p).catch(() => false);
  }, [loaded]);

  useEffect(() => {
    if (!enabled) return;
    builderAgents()
      .then(setHarnesses)
      .catch(() => setHarnesses([]));
  }, [enabled]);

  const project = projects.find((p) => p.id === selectedId) ?? null;
  // Latest projects, readable from async loops that outlive a render.
  const latest = useRef(projects);
  latest.current = projects;
  const projectById = (id: string): Project | undefined => latest.current.find((p) => p.id === id);

  /** Models for a harness: undefined while loading, "error" if it could not be listed. */
  function modelsFor(harness: string) {
    const isProvider = harness.startsWith("provider:");
    // A provider's URL arrives with the saved list, so it cannot be asked about before then.
    if (!asked.current.has(harness) && (!isProvider || providers.some((p) => `provider:${p.id}` === harness))) {
      asked.current.add(harness);
      (isProvider ? modelsForHarness(harness) : builderModels(harness))
        .then((list) => setModels((m) => ({ ...m, [harness]: list })))
        .catch(() => setModels((m) => ({ ...m, [harness]: "error" })));
    }
    return models[harness];
  }

  function setModel(agentId: string, model: string | null) {
    setAgentModel(agentId, model);
    bump((n) => n + 1);
  }

  function updateById(id: string, change: (p: Project) => Project) {
    setProjects((all) => all.map((p) => (p.id === id ? change(p) : p)));
  }

  function update(change: (p: Project) => Project) {
    if (selectedId) updateById(selectedId, change);
  }

  function create(name: string, client: string, author: string, description: string, agentId: string | null) {
    const created = createProject(name, client, author, description, agentId);
    setProjects((all) => [created, ...all]);
    setSelectedId(created.id);
  }

  /** Removes a prototype from the app; its saved files in Documents/Panguyuban stay. */
  function remove(id: string) {
    const rest = projects.filter((p) => p.id !== id);
    setProjects(rest);
    if (selectedId === id) setSelectedId(rest[0]?.id ?? null);
  }

  /** Agents whose command-line tool is installed here, lead first, then saved providers (always available). */
  const liveAgents = allAgents()
    .filter((a) => a.harness.startsWith("provider:") || harnesses.some((h) => h.harness === a.harness && h.available))
    .map((a) => agentById(a.id) ?? a);

  return {
    loaded,
    loadError,
    projects,
    project,
    selectedId,
    select: setSelectedId,
    update,
    updateById,
    projectById,
    create,
    remove,
    liveAgents,
    modelsFor,
    setModel,
  };
}

/** Prototypes with an agent turn running. Module-level so a re-mount cannot start a second one. */
const turnsInFlight = new Set<string>();

/**
 * Runs the agent whenever the prototype is waiting on it: an interview turn, or
 * the plan after the PRD is approved. Returns what it is doing, if anything.
 */
export function useAgentTurn(builder: Builder, project: Project): "interview" | "plan" | "design" | null {
  const [, rerender] = useState(0);
  const waiting = needsAgentTurn(project);
  const planning = needsPlan(project);
  const designing = needsDesign(project);

  useEffect(() => {
    const agent = agentById(project.interviewAgent);
    if (!designing || !agent || turnsInFlight.has(project.id)) return;
    const id = project.id;
    turnsInFlight.add(id);
    rerender((n) => n + 1);
    builderDesign({
      projectId: id,
      projectName: project.name,
      harness: agent.harness,
      model: agent.model,
      prd: prdMarkdown(project),
      current: project.designHtml,
      changes: project.designChanges,
    })
      .then((design) => builder.updateById(id, (p) => applyDesign(p, design.message, design.html, design.path)))
      .catch((err) => builder.updateById(id, (p) => agentFailed(p, String(err))))
      .finally(() => {
        turnsInFlight.delete(id);
        rerender((n) => n + 1);
      });
  }, [project.id, designing, project.designChanges.length]);

  useEffect(() => {
    const agent = agentById(project.interviewAgent);
    if (!planning || !agent || turnsInFlight.has(project.id)) return;
    const id = project.id;
    turnsInFlight.add(id);
    rerender((n) => n + 1);
    builderPlan({
      projectId: id,
      projectName: project.name,
      harness: agent.harness,
      model: agent.model,
      prd: prdMarkdown(project),
    })
      .then((plan) => builder.updateById(id, (p) => applyPlan(p, plan.summary, plan.steps)))
      .catch((err) => builder.updateById(id, (p) => agentFailed(p, String(err))))
      .finally(() => {
        turnsInFlight.delete(id);
        rerender((n) => n + 1);
      });
  }, [project.id, planning]);

  useEffect(() => {
    const agent = agentById(project.interviewAgent);
    if (!waiting || !agent || turnsInFlight.has(project.id)) return;
    const id = project.id;
    turnsInFlight.add(id);
    rerender((n) => n + 1);
    builderInterviewTurn({
      projectId: id,
      projectName: project.name,
      client: project.client,
      author: project.author,
      harness: agent.harness,
      model: agent.model,
      transcript: transcriptFor(project),
    })
      .then((reply) => builder.updateById(id, (p) => applyAgentReply(p, reply.message, reply.prd, reply.prd_path)))
      .catch((err) => builder.updateById(id, (p) => agentFailed(p, String(err))))
      .finally(() => {
        turnsInFlight.delete(id);
        rerender((n) => n + 1);
      });
  }, [project.id, waiting, project.messages.length]);

  if (!turnsInFlight.has(project.id)) return null;
  if (project.stage === "prototype") return "design";
  return project.stage === "plan" ? "plan" : "interview";
}

/** Reviews running. Module-level so a re-mount cannot start a second run for one project. */
const reviewsInFlight = new Set<string>();
const reviewListeners = new Set<() => void>();
const setInFlight = (id: string, on: boolean) => {
  if (on) reviewsInFlight.add(id);
  else reviewsInFlight.delete(id);
  reviewListeners.forEach((l) => l());
};

export function isReviewInFlight(projectId: string): boolean {
  return reviewsInFlight.has(projectId);
}

/** Rerenders the caller whenever any review starts or stops. */
export function useReviewInFlight(): void {
  const [, rerender] = useState(0);
  useEffect(() => {
    const l = () => rerender((n) => n + 1);
    reviewListeners.add(l);
    return () => void reviewListeners.delete(l);
  }, []);
}

/** Runs the review wave by wave, saving each result as it lands; late results for a changed PRD or newer review are dropped. */
export async function runTeamReview(builder: Builder, projectId: string, review: TeamReview): Promise<void> {
  if (reviewsInFlight.has(projectId)) return;
  setInFlight(projectId, true);
  let local = review;
  /** Returns false when the loop must stop: the review was replaced, or the PRD changed or was approved. */
  const save = (next: TeamReview, note?: string): boolean => {
    const before = local;
    local = next;
    const cur = builder.projectById(projectId);
    if (!cur) return false;
    // ">" not "!==": the ref lags render, so a missing or older review is not-yet-rendered, not replaced.
    if (cur.teamReview && cur.teamReview.startedAt > local.startedAt) return false;
    // Approving rewrites the PRD's Status line, so a PRD approved mid-run counts as changed too.
    if (isStale(local, prdMarkdown(cur))) {
      // The wave's results are dropped: interrupt the state from before them.
      const stopped = interrupt(before, Date.now());
      builder.updateById(projectId, (p) =>
        p.teamReview?.startedAt === stopped.startedAt ? { ...p, teamReview: stopped } : p,
      );
      return false;
    }
    builder.updateById(projectId, (p) => {
      if (!p.teamReview || p.teamReview.startedAt !== next.startedAt) return p;
      if (isStale(p.teamReview, prdMarkdown(p))) return p;
      const saved = { ...p, teamReview: next };
      return note ? record(saved, "review", note) : saved;
    });
    return true;
  };
  try {
    for (;;) {
      const wave = nextWave(local);
      if (!wave.length) break;
      let marked = local;
      for (const role of wave) marked = setNode(marked, role, { status: "working", error: null }, Date.now());
      if (!save(marked)) break;
      const agent = agentById(builder.projectById(projectId)?.interviewAgent ?? null);
      const base = local;
      const results = await Promise.allSettled(
        wave.map((role) => {
          if (!agent) return Promise.reject("No agent connected");
          return builderReviewStep({
            projectId,
            projectName: builder.projectById(projectId)?.name ?? "",
            harness: agent.harness,
            model: agent.model,
            role,
            prd: base.prd,
            earlier: earlierFor(base, role),
          });
        }),
      );
      let next = local;
      results.forEach((r, i) => {
        next = setNode(
          next,
          wave[i],
          r.status === "fulfilled"
            ? { status: "done", result: r.value, error: null }
            : { status: "failed", error: r.reason instanceof Error ? r.reason.message : String(r.reason) },
          Date.now(),
        );
      });
      const finished = reviewState(local) === "running" && reviewState(next) !== "running";
      if (!save(next, finished ? "Team review: " + reviewSummary(next) : undefined)) break;
    }
  } finally {
    setInFlight(projectId, false);
  }
}

export type Builder = ReturnType<typeof useBuilder>;

/** A team can review any PRD an agent wrote, approved or not; on an approved one it only advises. */
export function canTeamReview(p: Project): boolean {
  return isLive(p) && !!p.prdText;
}

/** Starts a fresh review of the project's current PRD, from the PRD tab or the Agents page. */
export function startTeamReview(builder: Builder, projectId: string): void {
  const p = builder.projectById(projectId);
  if (!p || !canTeamReview(p) || isReviewInFlight(projectId)) return;
  const fresh = startReview(prdMarkdown(p), Date.now());
  builder.updateById(projectId, (q) => ({ ...q, teamReview: fresh }));
  void runTeamReview(builder, projectId, fresh);
}

/** At this width the conversation gets its own column beside the detail instead of being one of its views. */
const SPLIT_W = 1200;

export function BuilderView({ builder }: { builder: Builder }) {
  const { project, loaded, loadError } = builder;
  const [creating, setCreating] = useState(false);
  // One column (the panel, a narrow window): the list or one prototype, never both squeezed side by side.
  const [drill, setDrill] = useState<"list" | "detail">("detail");
  // In one column the conversation is one of the prototype's views.
  const [chat, setChat] = useState(true);
  // Kept here so an unsent message survives switching prototypes.
  const [draft, setDraft] = useState("");
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [split, setSplit] = useState(false);
  const projectId = project?.id;
  // Picking a prototype anywhere (the explorer, Today) opens it.
  useEffect(() => setDrill("detail"), [projectId]);
  useEffect(() => {
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setSplit(e.contentRect.width >= SPLIT_W));
    ro.observe(root);
    return () => ro.disconnect();
  }, [root]);

  if (!loaded)
    return (
      <p className="req-empty" role={loadError ? "alert" : undefined}>
        {loadError ? `Could not read saved prototypes: ${loadError}` : "Loading prototypes…"}
      </p>
    );

  if (!project || creating) {
    return (
      <div className="proto proto--new">
      <NewPrototype
        canCancel={!!project}
        onCancel={() => setCreating(false)}
        builder={builder}
        liveAgents={builder.liveAgents}
        onCreate={(name, client, author, description, agentId) => {
          builder.create(name, client, author, description, agentId);
          setCreating(false);
        }}
      />
      </div>
    );
  }

  return (
    <div className="proto" ref={setRoot} data-drill={drill} data-split={split || undefined}>
      <div className="proto-frame">
        <ProtoList
          builder={builder}
          project={project}
          onNew={() => setCreating(true)}
          onOpen={(id) => {
            builder.select(id);
            setDrill("detail");
          }}
        />
        <InspectorPane
          key={project.id}
          builder={builder}
          project={project}
          split={split}
          chat={chat}
          setChat={setChat}
          draft={draft}
          setDraft={setDraft}
          onBack={() => setDrill("list")}
        />
      </div>
    </div>
  );
}

function ProtoList(props: { builder: Builder; project: Project; onNew: () => void; onOpen: (id: string) => void }) {
  const { builder, project } = props;
  return (
    <section className="pane pane--list proto-list" aria-label="Prototypes">
      <div className="proto-bar">
        <h1 className="proto-bar-title">
          Prototypes <span className="measured">{builder.projects.length}</span>
        </h1>
        <button type="button" className="btn proto-btn" onClick={props.onNew}>
          New
        </button>
      </div>
      <ul className="proto-rows" aria-label="Prototypes">
        {builder.projects.map((p) => {
          const current = p.id === project.id;
          const stages = stagesFor(p);
          const at = stageIndex(p);
          return (
            <li key={p.id}>
              <button
                type="button"
                className="proto-row"
                data-selected={current || undefined}
                aria-current={current || undefined}
                onClick={() => props.onOpen(p.id)}
              >
                <span className="proto-row-top">
                  <span className="proto-row-name">{p.name}</span>
                  <span className="proto-row-stage">{p.stage === "done" ? "Handed over" : stages[at]?.label}</span>
                </span>
                <span className="proto-row-sub">For {p.client}</span>
                <span
                  className="proto-row-meter"
                  aria-hidden="true"
                  style={{ "--at": Math.min(at + 1, stages.length), "--steps": stages.length } as CSSProperties}
                />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Which model an agent runs. "" keeps the agent's default. Per agent, not per prototype. */
function ModelPick(props: { builder: Builder; agentId: string; className?: string }) {
  const base = agentById(props.agentId);
  const list = base ? props.builder.modelsFor(base.harness) : undefined;
  const chosen = base ? agentModel(base.id) ?? "" : "";
  // A provider has no default model, so the first one is picked until the user chooses.
  const needsModel = !!base?.harness.startsWith("provider:");
  const first = Array.isArray(list) ? list[0]?.id : undefined;
  useEffect(() => {
    if (base && needsModel && !chosen && first) props.builder.setModel(base.id, first);
  }, [base?.id, needsModel, chosen, first]);
  if (!base) return null;
  return (
    <>
      <select
        className={`input-field ${props.className ?? ""}`}
        aria-label={`Model for ${base.label}`}
        value={chosen}
        onChange={(e) => props.builder.setModel(base.id, e.target.value || null)}
      >
        {!needsModel && <option value="">Default ({base.model ?? "tool default"})</option>}
        {list === undefined && <option disabled>Loading models…</option>}
        {list === "error" && <option disabled>Could not list models</option>}
        {Array.isArray(list) &&
          list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        {/* A saved choice the tool no longer lists stays visible instead of silently resetting. */}
        {chosen && !(Array.isArray(list) && list.some((m) => m.id === chosen)) && (
          <option value={chosen}>{chosen}</option>
        )}
      </select>
      {needsModel && Array.isArray(list) && !list.length && (
        <span className="field-help">This provider lists no models. Check it in Settings.</span>
      )}
      {needsModel && list === "error" && (
        <span className="field-help">Could not list this provider’s models. Test it in Settings.</span>
      )}
      {needsModel && chosen && chosen === first && (
        <span className="field-help">Using the first model in the list; pick another if you want.</span>
      )}
    </>
  );
}

function NewPrototype(props: {
  builder: Builder;
  canCancel: boolean;
  onCancel: () => void;
  liveAgents: AgentDef[];
  onCreate: (name: string, client: string, author: string, description: string, agentId: string | null) => void;
}) {
  const [name, setName] = useState("");
  const [client, setClient] = useState("");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  // null = not chosen yet: use the first installed agent, or the stand-in if there is none.
  const [picked, setPicked] = useState<string | null>(null);
  const agentId = picked ?? props.liveAgents[0]?.id ?? "";
  const isPrd = looksLikePrd(description);
  const [fileError, setFileError] = useState<string | null>(null);

  function loadFile(file: File | undefined) {
    if (!file) return;
    file
      .text()
      .then((text) => {
        setDescription(text);
        setFileError(null);
      })
      .catch(() => setFileError(`Could not read ${file.name}`));
  }

  const ready = name.trim() !== "" && client.trim() !== "";

  return (
    <section className="pane builder-new" aria-label="New prototype">
      <div className="pane-header">
        <h1 className="builder-title">New prototype</h1>
      </div>
      <p className="builder-lead">
        Tell me what you want to show and who it is for. If you already know the details,
        write them below and I will only ask about what is missing. Nothing is built until
        you approve the plan, and engineering is told that this prototype exists.
      </p>
      <form
        className="settings-page"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) props.onCreate(name, client, author, description, agentId || null);
        }}
      >
        <section className="settings-section">
          <div className="settings-aside">
            <h2>What it is</h2>
            <p>The name in the list, and who the prototype is for.</p>
          </div>
          <div className="settings-body">
            <label className="field-group">
              <span className="field-label">What is it called?</span>
              <input
                className="input-field"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Orders tracking demo"
                autoFocus
              />
            </label>
            <label className="field-group">
              <span className="field-label">Which client is it for?</span>
              <input
                className="input-field"
                value={client}
                onChange={(e) => setClient(e.target.value)}
                placeholder="Client name"
              />
            </label>
            <label className="field-group">
              <span className="field-label">Your name and team</span>
              <input
                className="input-field"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="Optional"
              />
            </label>
          </div>
        </section>
        <section className="settings-section">
          <div className="settings-aside">
            <h2>What you know</h2>
            <p>Anything you already have. Leave it empty and the interview starts from nothing.</p>
          </div>
          <div className="settings-body">
            <label className="field-group">
              <span className="field-label">What do you want to build?</span>
              <textarea
                className="input-field chat-box builder-describe"
                rows={8}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={"Optional. Paste what you already know, or a PRD you already have: the problem, who uses it, the steps you will show (one per line), when the demo is."}
              />
              <span className="field-help" role="status">
                {fileError ??
                  (isPrd
                    ? "This is already a PRD in our format. It will be used as it is, with no interview, and you approve it before anything is built."
                    : description.trim()
                      ? "I will work from this and only ask about what is missing."
                      : "Leave it empty and I will ask one question at a time.")}
              </span>
            </label>
            <label className="btn builder-file">
              Load a PRD or notes from a file
              <input
                type="file"
                accept=".md,.markdown,.txt,text/markdown,text/plain"
                onChange={(e) => {
                  loadFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
        </section>
        <section className="settings-section">
          <div className="settings-aside">
            <h2>Who interviews</h2>
            <p>The agent that asks the questions and writes the PRD.</p>
          </div>
          <div className="settings-body">
            <label className="field-group">
              <span className="field-label">Who runs the interview?</span>
              <select className="input-field" value={agentId} onChange={(e) => setPicked(e.target.value)}>
                {props.liveAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                    {a.model ? `, ${a.model}` : ""}
                    {a.harness === "antigravity" ? " (untested)" : ""}
                  </option>
                ))}
                <option value="">Quick mock-up (no AI agent)</option>
              </select>
              {agentId && (
                <>
                  <span className="field-label">Model</span>
                  <ModelPick builder={props.builder} agentId={agentId} />
                  <span className="field-help">The model applies to this agent in every prototype.</span>
                </>
              )}
              <span className="field-help">
                {props.liveAgents.length
                  ? "A real agent asks the questions and writes the PRD. It cannot run commands or touch your files."
                  : "No agent was found on this machine, so the interview uses scripted questions."}
                {!agentId && " Quick mock-up: a canned prototype built from your steps, not written by an AI."}
              </span>
            </label>
          </div>
        </section>
        <div className="action-bar builder-submit">
          <div className="action-group">
            <button type="submit" className="btn btn--primary" disabled={!ready}>
              {isPrd ? "Use this PRD" : description.trim() ? "Start from this description" : "Start the interview"}
            </button>
            {props.canCancel && (
              <button type="button" className="btn" onClick={props.onCancel}>
                Cancel
              </button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}

function StageRail({ project }: { project: Project }) {
  const at = stageIndex(project);
  const stages = stagesFor(project);
  return (
    <ol className="ticket-track" aria-label="Progress" style={{ "--steps": stages.length } as CSSProperties}>
      {stages.map((s, i) => (
        <li
          key={s.key}
          title={`${i + 1}. ${s.label}`}
          data-step={i < at ? "past" : i === at ? "current" : "later"}
          aria-current={i === at ? "step" : undefined}
        >
          <span className="measured">{i + 1}</span>
          <span className="ticket-track-label">{s.label}</span>
        </li>
      ))}
    </ol>
  );
}

function inputHint(p: Project, agentBusy: boolean): string | null {
  if (agentBusy) return "Waiting for the agent…";
  if (needsPlan(p) || needsDesign(p)) return "Waiting for the agent…";
  if (p.stage === "done") return "Handed over. This prototype is read-only.";
  if (p.stage === "setup") return "Setting up…";
  if (p.pendingChange) return "Choose what kind of change this is first.";
  return null;
}

function inputPlaceholder(p: Project): string {
  if (p.stage === "interview") {
    if (isLive(p)) return p.prdText ? "Anything wrong with the PRD?" : "Your answer";
    return p.interviewStep < QUESTIONS.length ? "Your answer" : "Anything wrong with the summary?";
  }
  if (p.stage === "show" && p.previewShared && p.demoStep < DEMO_QUESTIONS.length) return "Your answer";
  if (p.stage === "build") return "Ask for a change";
  if (p.stage === "prototype") return "Ask for a change to the prototype";
  if (p.stage === "show") return "Ask for a change before you show it";
  return "Leave a note for engineering";
}

/** The interview and change requests. Always mounted (hidden when another view is shown) so agent turns keep running. */
function Conversation(props: {
  builder: Builder;
  project: Project;
  draft: string;
  setDraft: (text: string) => void;
  hidden: boolean;
}) {
  const { builder, project, draft, setDraft } = props;
  const logRef = useRef<HTMLDivElement>(null);
  const agentTask = useAgentTurn(builder, project);
  const agentBusy = agentTask !== null;
  const blockedReason = inputHint(project, agentBusy);
  const interviewer = agentById(project.interviewAgent);

  // Scrolls the log itself, not the panel around it; again when the view is shown.
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [project.id, project.messages.length, agentBusy, project.agentError, props.hidden]);

  function send() {
    if (!draft.trim() || blockedReason) return;
    builder.update((p) => userSays(p, draft));
    setDraft("");
  }

  return (
    <section className="proto-chat" aria-label="Conversation" hidden={props.hidden}>
      <p className="builder-standin" role="note">
        {interviewer
          ? `Interview and prototype by ${interviewer.label}. Building the real app here is still simulated.`
          : "Stand-in agent: scripted replies, no code is generated yet."}
      </p>

      <div className="chat-log" role="log" aria-live="polite" ref={logRef}>
        {project.messages.map((m, i) => (
          <div key={i} className="chat-msg" data-from={m.from}>
            {/* Notes are events in the log, not a speaker: no name on them. */}
            {m.from !== "system" && (
              <span className="chat-who">{m.from === "user" ? "You" : (interviewer?.label ?? "Agent")}</span>
            )}
            <p className="chat-text">{m.text}</p>
          </div>
        ))}
        {agentBusy && (
          <div className="chat-msg" data-from="system" role="status">
            <p className="chat-text">
              {interviewer?.label ?? "The agent"} is{" "}
              {agentTask === "plan" ? "planning the steps" : agentTask === "design" ? "making the prototype" : "thinking"}…
            </p>
          </div>
        )}
        {project.agentError && !agentBusy && (
          <div className="chat-error" role="alert">
            <p className="chat-text">
              The agent could not {failedTask(project)}: {project.agentError}
            </p>
            <div className="action-group">
              <button type="button" className="btn proto-btn" onClick={() => builder.update(retryAgent)}>
                Try again
              </button>
              {project.stage === "plan" && (
                <button type="button" className="btn proto-btn" onClick={() => builder.update(planWithRules)}>
                  Continue without the agent’s plan
                </button>
              )}
              {project.stage === "prototype" && project.designHtml && (
                <button type="button" className="btn proto-btn" onClick={() => builder.update(keepDesign)}>
                  Keep the prototype as it is
                </button>
              )}
            </div>
          </div>
        )}
        {project.pendingChange && (
          <div className="chat-choice" role="group" aria-label="Kind of change">
            <button type="button" className="btn proto-btn" onClick={() => builder.update((p) => resolveChange(p, "tweak"))}>
              Small fix
            </button>
            <button type="button" className="btn proto-btn" onClick={() => builder.update((p) => resolveChange(p, "new"))}>
              Something new
            </button>
            <button type="button" className="btn proto-btn" onClick={() => builder.update((p) => resolveChange(p, "later"))}>
              Save for later
            </button>
          </div>
        )}
      </div>

      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <div className="chat-composer">
          <textarea
            className="chat-box"
            rows={2}
            value={draft}
            disabled={!!blockedReason}
            placeholder={blockedReason ?? inputPlaceholder(project)}
            aria-label="Message"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="chat-composer-foot">
            <span className="chat-composer-hint">⌘ Enter to send</span>
            <button type="submit" className="btn btn--primary proto-btn" disabled={!!blockedReason || !draft.trim()}>
              Send
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

interface PrimaryAction {
  label: string;
  run?: (p: Project) => Project;
  /** Starts the async part after `run` has been applied (a real build). */
  then?: (builder: Builder, p: Project) => void;
  /** Why the button is disabled, in the user's terms. */
  blocked?: string;
}

/** The single primary action for the current stage, and what is holding it back. */
function primaryAction(p: Project): PrimaryAction | null {
  const story = currentStory(p);
  switch (p.stage) {
    case "interview":
      return awaitingApproval(p)
        ? { label: "Approve PRD", run: approvePrd }
        : {
            label: "Approve PRD",
            blocked: isLive(p)
              ? p.prdText
                ? "Wait for the agent to finish the PRD"
                : "The agent writes the PRD once it has what it needs"
              : `Answer the questions first (${answeredCount(p)} of ${QUESTIONS.length})`,
          };
    case "prototype": {
      if (canFinishPrototype(p)) return { label: "Ready to show the client", run: finishPrototype };
      const left = linesLeft(p);
      return {
        label: "Ready to show the client",
        blocked: p.agentError
          ? "The agent could not make the prototype. Try again in the chat."
          : !p.designHtml
            ? "The agent is making the prototype"
            : p.designPending
              ? "The agent is changing the prototype"
              : `Try each step and tick what is true (${left} line${left === 1 ? "" : "s"} left)`,
      };
    }
    case "plan": {
      const blocked = blockedStories(p);
      if (p.planned === "no") {
        return {
          label: "Start set up",
          blocked: p.agentError ? "The agent could not plan the steps. Try again in the chat." : "The agent is planning the steps",
        };
      }
      return canStartSetup(p)
        ? { label: "Start set up", run: startSetup }
        : { label: "Start set up", blocked: `${blocked.map((s) => s.id).join(", ")} must be cleared by an engineer or moved to later` };
    }
    case "setup":
      return { label: "Setting up…", blocked: "Wait for set up to finish" };
    case "build":
      if (!story) return null;
      if (p.pendingChange) return { label: `Build ${story.id}`, blocked: "Choose what kind of change this is first" };
      if (p.buildRun) return { label: `Building ${p.buildRun.storyId}…`, blocked: `${p.buildRun.storyId} is being built` };
      if (story.status === "todo") {
        const real = realBuild(p, story);
        if (real && "blocked" in real) return { label: `Build ${story.id}`, blocked: real.blocked };
        if (real && !(story.needsEngineer && !story.engineerCleared)) {
          const runId = String(Date.now());
          return {
            label: `Build ${story.id}`,
            run: (q) => startStoryBuild(q, real.agent.id, runId),
            then: (b, q) => runStoryBuild(b, q, real.agent, story.id, runId),
          };
        }
        return story.needsEngineer && !story.engineerCleared
          ? { label: `Build ${story.id}`, blocked: `${story.id} must be cleared by an engineer or moved to later` }
          : { label: `Build ${story.id}`, run: buildCurrentStory };
      }
      return canConfirmStory(p)
        ? { label: `Confirm ${story.id}`, run: confirmStory }
        : { label: `Confirm ${story.id}`, blocked: "Tick each line that is true in the preview" };
    case "show":
      return p.previewShared
        ? { label: "Hand over to engineering", blocked: "Answer the after-demo questions first" }
        : { label: "I have shown it to the client", run: sharePreview };
    case "handover":
      return canHandOver(p)
        ? { label: "Hand over to engineering", run: handOver }
        : { label: "Hand over to engineering", blocked: "Standards checks must pass first" };
    case "done":
      return null;
  }
}

/** Runs the harness for one step; every result lands through updateById so leaving the project is safe. */
function runStoryBuild(builder: Builder, p: Project, agent: AgentDef, storyId: string, runId: string) {
  const id = p.id;
  builderBuildStory(
    {
      projectId: id,
      projectName: p.name,
      harness: agent.harness,
      agentLabel: agent.label,
      model: agent.model,
      prd: prdMarkdown(p),
      storyId,
    },
    (e) =>
      builder.updateById(id, (q) =>
        addBuildStep(q, e.kind === "step" ? `${e.ok ? "" : "✗ "}${e.summary}` : e.text, runId)
      )
  )
    .then((r) => builder.updateById(id, (q) => applyStoryBuild(q, r, runId)))
    .catch((err) => builder.updateById(id, (q) => storyBuildFailed(q, String(err), runId)));
}

function InspectorPane(props: {
  builder: Builder;
  project: Project;
  split: boolean;
  chat: boolean;
  setChat: (on: boolean) => void;
  draft: string;
  setDraft: (text: string) => void;
  onBack: () => void;
}) {
  const { builder, project, split } = props;
  const [tab, setTab] = useState<Tab>("steps");
  // Deleting cannot be undone in the app, so it takes a second click.
  const [confirmDelete, setConfirmDelete] = useState(false);
  const more = useRef<HTMLDetailsElement>(null);
  // Beside the conversation (split) every view is the detail; in one column the conversation is one of them.
  const showChat = split || props.chat;
  const showTab = split || !props.chat;
  function show(next: Tab) {
    setTab(next);
    props.setChat(false);
  }
  function fromMenu(run: () => void) {
    if (more.current) more.current.open = false;
    run();
  }

  // A new or revised design is the thing to look at, so bring it forward.
  const hadDesign = useRef(project.designHtml);
  useEffect(() => {
    if (project.designHtml && project.designHtml !== hadDesign.current && project.stage === "prototype") show("preview");
    hadDesign.current = project.designHtml;
  }, [project.designHtml, project.stage]);
  const [setupAt, setSetupAt] = useState(0);
  const action = primaryAction(project);
  const confirmedCount = project.stories.filter((s) => s.status === "confirmed").length;
  const stages = stagesFor(project);
  const at = stageIndex(project);

  // Set up runs by itself once started; the gate to Build is the checks passing.
  useEffect(() => {
    if (project.stage !== "setup") {
      setSetupAt(0);
      return;
    }
    if (setupAt >= SETUP_STEPS.length) {
      builder.update(finishSetup);
      return;
    }
    const timer = setTimeout(() => setSetupAt((n) => n + 1), SETUP_STEP_MS);
    return () => clearTimeout(timer);
  }, [project.stage, setupAt]);

  const views: { value: Tab; label: string; count: number }[] = [
    { value: "steps", label: "Steps", count: project.stories.length },
    { value: "preview", label: "Preview", count: confirmedCount },
    { value: "prd", label: "PRD", count: project.openQuestions.length },
    { value: "record", label: "Record", count: project.log.length },
  ];

  return (
    <section className="pane pane--detail proto-detail" aria-label="Prototype">
      <button type="button" className="proto-back" onClick={props.onBack}>
        <span aria-hidden="true">‹</span> Prototypes
      </button>

      <header className="proto-head">
        <div className="proto-head-text">
          <h2 className="proto-name" title={project.name}>
            {project.name}
          </h2>
          <p className="proto-sub">
            <span className="proto-client">For {project.client}</span>
            {project.building ? (
              <span role="status" className="proto-status" data-ok={project.checksPassing || undefined}>
                Standards {project.checksPassing ? "passing" : "not run yet"}
              </span>
            ) : (
              <span role="status" className="proto-status">
                Made-up data only
              </span>
            )}
          </p>
        </div>
        <div className="proto-head-tools">
          {canChooseBuild(project) && (
            <button
              type="button"
              className="btn proto-btn"
              title="For engineers: build the real app from the PRD and the prototype, in this same prototype"
              onClick={() => {
                builder.update(chooseBuild);
                show("steps");
              }}
            >
              Build it here
            </button>
          )}
          {canUndo(project) && (
            <button type="button" className="btn btn--quiet proto-btn" onClick={() => builder.update(undoLastStep)}>
              Undo last step
            </button>
          )}
          <details
            className="proto-more"
            ref={more}
            onKeyDown={(e) => {
              if (e.key === "Escape" && more.current?.open) {
                more.current.open = false;
                more.current.querySelector("summary")?.focus();
              }
            }}
          >
            <summary className="btn btn--quiet proto-btn" aria-label="More actions" title="More actions">
              <span aria-hidden="true">⋯</span>
            </summary>
            <div className="proto-menu">
              {project.stage !== "done" && (
                <button type="button" onClick={() => fromMenu(() => builder.update(askEngineer))}>
                  Ask an engineer
                </button>
              )}
              <button type="button" data-danger onClick={() => fromMenu(() => setConfirmDelete(true))}>
                Delete prototype…
              </button>
            </div>
          </details>
        </div>
      </header>

      {confirmDelete && (
        <div className="proto-confirm" role="alert">
          <span>Delete {project.name} and its PRD and prototype?</span>
          <div className="action-group">
            <button type="button" className="btn btn--danger proto-btn" onClick={() => builder.remove(project.id)}>
              Delete
            </button>
            <button type="button" className="btn proto-btn" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="proto-gates">
        <p className="proto-step-now">
          {project.stage === "done" ? (
            `All ${stages.length} steps done`
          ) : (
            <>
              <span className="measured">
                Step {at + 1} of {stages.length}
              </span>{" "}
              · <strong>{stages[at]?.label}</strong>
            </>
          )}
        </p>
        <StageRail project={project} />
        {action && (
          <button
            type="button"
            className="btn btn--primary proto-go"
            disabled={!action.run}
            onClick={() => {
              if (!action.run) return;
              const next = action.run(project);
              builder.update(action.run);
              action.then?.(builder, next);
              saveApproved(builder, project, next);
              // The handover goes in the prototype's folder, beside the PRD and the prototype.
              if (!project.handover && next.handover) {
                void builderSavePrd({
                  projectId: project.id,
                  projectName: project.name,
                  content: next.handover,
                  file: "handover.md",
                }).catch(() => undefined);
              }
            }}
          >
            {action.label}
          </button>
        )}
        {action?.blocked && <span className="proto-why">{action.blocked}</span>}
        {project.stage === "done" && <span className="chip chip--ok proto-go">Handed over</span>}
      </div>

      <div className="proto-seg" role="group" aria-label="View">
        {!split && (
          <button type="button" className="proto-seg-btn" aria-pressed={props.chat} onClick={() => props.setChat(true)}>
            Conversation
          </button>
        )}
        {views.map((v) => (
          <button
            key={v.value}
            type="button"
            className="proto-seg-btn"
            aria-pressed={showTab && tab === v.value}
            onClick={() => show(v.value)}
          >
            {v.label}
            {v.count > 0 && <span className="measured">{v.count}</span>}
          </button>
        ))}
      </div>

      <Conversation
        builder={builder}
        project={project}
        draft={props.draft}
        setDraft={props.setDraft}
        hidden={!showChat}
      />

      <div className="builder-body" hidden={!showTab}>
        {tab === "steps" && <StepsTab builder={builder} project={project} setupAt={setupAt} />}
        {tab === "preview" && <PreviewTab project={project} />}
        {tab === "prd" && <PrdTab builder={builder} project={project} />}
        {tab === "record" && <RecordTab project={project} />}
      </div>
    </section>
  );
}

function StepsTab(props: { builder: Builder; project: Project; setupAt: number }) {
  const { builder, project } = props;
  const current = currentStory(project);

  if (project.stories.length === 0) {
    return (
      <div className="builder-empty">
        <strong>No steps yet</strong>
        <p className="builder-lead">
          The steps come from your walkthrough. Answer the interview questions and they will
          appear here.
        </p>
      </div>
    );
  }

  return (
    <>
      {project.stage === "setup" && (
        <ul className="builder-rows" aria-label="Set up">
          {SETUP_STEPS.map((step, i) => (
            <li key={step} className="builder-row">
              <span className={`chip ${i < props.setupAt ? "chip--ok" : ""}`}>
                {i < props.setupAt ? "done" : i === props.setupAt ? "working" : "waiting"}
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ul>
      )}

      {project.building && (
        <div className="assign-bar">
          <div className="filter-tabs" role="group" aria-label="Who picks the agent">
            {(["autopilot", "manual"] as AssignMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className="filter-tab"
                aria-pressed={project.assignMode === mode}
                disabled={project.stage === "done"}
                onClick={() => builder.update((p) => setAssignMode(p, mode))}
              >
                {mode === "autopilot" ? "Autopilot" : "Assign by hand"}
              </button>
            ))}
          </div>
          <span className="field-help">
            {project.assignMode === "autopilot"
              ? "The orchestrator gives hard steps to the lead agent and small ones to a worker."
              : "Pick an agent per step. Steps left on Auto follow the orchestrator."}
          </span>
        </div>
      )}

      {project.buildRun && (
        <div className="builder-run" role="status" aria-label="Build progress">
          <ol className="builder-rows">
            {project.buildRun.steps.map((line, i) => (
              <li key={i} className="builder-row">
                {line}
              </li>
            ))}
          </ol>
          <button type="button" className="btn" onClick={() => void builderStopBuild(project.id)}>
            Stop
          </button>
        </div>
      )}

      <ul className="builder-rows" aria-label="Steps">
        {project.stories.map((story) => (
          <StoryRow
            key={story.id}
            builder={builder}
            story={story}
            project={project}
            onAssign={(agentId) => builder.update((p) => assignStory(p, story.id, agentId))}
            isCurrent={project.stage === "build" && story.id === current?.id}
            canMove={
              (project.stage === "plan" || project.stage === "build") &&
              story.status !== "confirmed" &&
              project.stories.length > 1
            }
            canClear={project.building && project.stage !== "done"}
            onToggle={(i) => builder.update((p) => toggleCriterion(p, story.id, i))}
            onClear={() => builder.update((p) => clearStory(p, story.id))}
            onLater={() => builder.update((p) => moveStoryToLater(p, story.id))}
          />
        ))}
      </ul>

      {project.later.length > 0 && (
        <div className="builder-later">
          <span className="field-label">Later, not part of this prototype</span>
          <ul className="builder-plain-list">
            {project.later.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function StoryRow(props: {
  builder: Builder;
  story: Story;
  project: Project;
  onAssign: (agentId: string | null) => void;
  isCurrent: boolean;
  canMove: boolean;
  canClear: boolean;
  onToggle: (index: number) => void;
  onClear: () => void;
  onLater: () => void;
}) {
  const { story, project } = props;
  const planned = agentFor(project, story);
  const builtBy = story.status === "todo" ? null : agentById(story.builtBy);
  const canAssign =
    project.assignMode === "manual" && story.status !== "confirmed" && project.stage !== "done";
  const flagged = project.building && story.needsEngineer && !story.engineerCleared;
  const tickable = canTick(project, story);
  const allTicked = story.criteria.every((c) => c.done);
  // Before the real build, a step is something to check against the prototype.
  const label = !project.building
    ? project.stage === "interview"
      ? "planned"
      : allTicked
        ? "checked"
        : "to check"
    : story.status === "confirmed"
      ? "confirmed"
      : story.status === "built"
        ? "check it"
        : flagged
          ? "needs engineer"
          : "to do";
  const tone = !project.building
    ? allTicked && project.stage !== "interview"
      ? "chip--ok"
      : ""
    : story.status === "confirmed"
      ? "chip--ok"
      : flagged
        ? "chip--bad"
        : story.status === "built"
          ? "chip--person"
          : "";
  const showLines = project.building ? story.status !== "todo" : project.stage !== "interview";

  return (
    <li className="story-item" data-current={props.isCurrent || undefined}>
      <div className="record-top">
        <span className="measured-ink">{story.id}</span>
        <span className="record-title">{story.title}</span>
        <span className={`chip ${tone}`}>{label}</span>
      </div>

      {project.building && (
      <div className="story-agent">
        <span className="chip">{story.size === "hard" ? "hard step" : "small step"}</span>
        {canAssign ? (
          <>
            <select
              className="input-field story-agent-pick"
              aria-label={`Agent for ${story.id}`}
              value={story.assignedTo ?? ""}
              onChange={(e) => props.onAssign(e.target.value || null)}
            >
              <option value="">Auto</option>
              {allAgents().map((a) => agentById(a.id) ?? a).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                  {a.model ? `, ${a.model}` : ""}
                </option>
              ))}
            </select>
            {story.assignedTo && (
              <ModelPick builder={props.builder} agentId={story.assignedTo} className="story-agent-pick" />
            )}
          </>
        ) : (
          <span className="chip chip--instrument">
            {builtBy ? `built by ${builtBy.label}` : planned.agent.label}
          </span>
        )}
        {!builtBy && (
          <span className="field-help">{planned.byHand ? "assigned by hand" : "picked by the orchestrator"}</span>
        )}
      </div>
      )}
      {story.note && <p className="story-note">{story.note}</p>}

      {showLines && (
        <ul className="criteria-list">
          {story.criteria.map((c, i) => (
            <li key={i}>
              <label className="criterion">
                <input
                  type="checkbox"
                  checked={c.done}
                  disabled={!tickable}
                  onChange={() => props.onToggle(i)}
                />
                <span>{c.text}</span>
              </label>
            </li>
          ))}
        </ul>
      )}

      {(flagged || props.canMove) && (
        <div className="action-group">
          {flagged && props.canClear && (
            <button
              type="button"
              className="btn"
              title="Stand-in: in the connected app this comes from an engineer, not from you"
              onClick={props.onClear}
            >
              Engineer cleared it
            </button>
          )}
          {props.canMove && (
            <button type="button" className="btn" onClick={props.onLater}>
              Move to later
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function PreviewTab({ project }: { project: Project }) {
  const shown = project.stories.filter((s) => s.status !== "todo");
  const app = project.stage === "build" || project.stage === "handover" || project.built ? project.appHtml ?? null : null;
  if (app ?? project.designHtml) {
    return (
      <>
        <span className="field-help">
          {project.stage === "prototype"
            ? "Your prototype. It works on made-up data and resets when reopened. Try each step, then tick it in the Steps tab."
            : app
            ? "The app as built so far. It is one file that opens in any browser."
            : "The prototype the client was shown. It is one file that opens in any browser."}
          {project.designPath ? ` Saved to ${project.designPath}` : ""}
        </span>
        {/*
          Scripts and form events only. Without same-origin the frame cannot reach the app or
          any storage, and the policy added by lockedDesign blocks the network and real submits.
        */}
        <iframe
          className="design-frame"
          title="Prototype"
          sandbox="allow-scripts allow-forms"
          srcDoc={lockedDesign((app ?? project.designHtml)!)}
        />
        {app && <span className="field-help">Standards checks are not run yet.</span>}
      </>
    );
  }
  return (
    <div className="builder-empty">
      <strong>The prototype appears here</strong>
      <p className="builder-lead">
        It is made once you approve the PRD: one working page on made-up data that you can try
        step by step and then show to the client.
      </p>
      {shown.length > 0 && (
        <ul className="builder-plain-list">
          {shown.map((s) => (
            <li key={s.id}>
              <span className="measured-ink">{s.id}</span> {s.title}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Approval changes the document, so the saved prd.md is brought in line. */
function saveApproved(builder: Builder, project: Project, next: Project) {
  if (project.prdText && !project.prdApproved && next.prdApproved) {
    const id = project.id;
    builderSavePrd({ projectId: id, projectName: project.name, content: prdMarkdown(next) })
      .then((path) => builder.updateById(id, (p) => ({ ...p, prdPath: path })))
      .catch(() => undefined);
  }
}

function PrdTab({ builder, project }: { builder: Builder; project: Project }) {
  // Ticks only while a review runs, for the elapsed time.
  const [now, setNow] = useState(Date.now());
  useReviewInFlight();
  const running = isReviewInFlight(project.id);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  if (isLive(project) ? !project.prdText : answeredCount(project) === 0) {
    return (
      <div className="builder-empty">
        <strong>No PRD yet</strong>
        <p className="builder-lead">It is written from your answers to the interview.</p>
      </div>
    );
  }
  const review = project.teamReview;
  const canReview = canTeamReview(project);
  const stale = !!review && isStale(review, prdMarkdown(project));
  const waiting = awaitingApproval(project);
  const fixes =
    review && reviewState(review) === "done" && waiting && !stale ? (review.nodes.leader.result?.fixes ?? "") : "";
  function start() {
    startTeamReview(builder, project.id);
  }
  function retry(role: ReviewRole) {
    if (!review) return;
    const again = retryFrom(review, role);
    builder.update((p) => ({ ...p, teamReview: again }));
    void runTeamReview(builder, project.id, again);
  }
  return (
    <>
      {project.prdPath && <span className="field-help">Saved to {project.prdPath}</span>}
      {canReview && (
        <div className="action-group">
          <button type="button" className="btn" disabled={running} onClick={start}>
            {review ? "Run again" : "Review with team"}
          </button>
        </div>
      )}
      {review && (
        <TeamFlow
          key={review.startedAt}
          review={review}
          now={now}
          running={running}
          onRetry={!stale ? retry : undefined}
        />
      )}
      {review && (
        <div className="action-group">
          {fixes && (
            <button type="button" className="btn" onClick={() => builder.update((p) => userSays(p, fixes))}>
              Apply fixes
            </button>
          )}
          {canReview && waiting && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                builder.update(approvePrd);
                saveApproved(builder, project, approvePrd(project));
              }}
            >
              Approve anyway
            </button>
          )}
        </div>
      )}
      {review && stale && (
        <p className="team-flow-note">
          PRD changed since this review.{" "}
          {canReview && (
            <button type="button" className="btn" disabled={running} onClick={start}>
              Run again
            </button>
          )}
        </p>
      )}
      {review && reviewState(review) === "stopped" && (
        <p className="team-flow-note">No specialist could finish, so the review stopped.</p>
      )}
      <pre className="doc-view">{prdMarkdown(project)}</pre>
      {project.stage === "interview" && !isLive(project) && !project.prdText && (
        <div className="action-group">
          <button type="button" className="btn" onClick={() => builder.update(redoInterview)}>
            Redo the interview
          </button>
        </div>
      )}
    </>
  );
}

function RecordTab({ project }: { project: Project }) {
  return (
    <>
      <div className="trail-list">
        {project.log.map((entry, i) => (
          <div key={i} className="trail-row builder-trail">
            <span className="measured">{new Date(entry.at).toLocaleString()}</span>
            <span className="chip">{entry.kind}</span>
            <span>{entry.text}</span>
          </div>
        ))}
      </div>
      {project.handover && <pre className="doc-view">{project.handover}</pre>}
    </>
  );
}
