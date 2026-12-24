import React, { useEffect, useState } from "react";
import {
  ContainerAction,
  ContainerItem,
  killPortProcess,
  openLocalPort,
  PortItem,
  runContainerAction,
  RuntimeSnapshot,
  runtimeSnapshot,
} from "./api";
import { DrillBack, shortPath } from "./Agents";
import { FilterTabs } from "./ui";

const RUNTIME_POLL_MS = 5_000;

const EMPTY_SNAPSHOT: RuntimeSnapshot = {
  backend: "None",
  engine_running: false,
  container_error: null,
  containers: [],
  ports: [],
};

export type RuntimeTab = "containers" | "ports";

export function isContainerRunning(c: ContainerItem): boolean {
  return c.state.toLowerCase() === "running";
}

/** Live local containers (Docker/OrbStack/Podman) and listening TCP ports. */
export function useRuntime(active: boolean, enabled = true) {
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot>(EMPTY_SNAPSHOT);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [tab, setTab] = useState<RuntimeTab>("containers");
  const [selectedKey, setSelectedKey] = useState("");

  async function load() {
    try {
      setSnapshot(await runtimeSnapshot());
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    if (!enabled) {
      setSnapshot(EMPTY_SNAPSHOT);
      return;
    }
    void load();
    if (!active) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, RUNTIME_POLL_MS);
    return () => clearInterval(timer);
  }, [active, enabled]);

  async function refresh() {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }

  function setBusy(key: string, on: boolean) {
    setBusyKeys((prev) => {
      if (on) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  async function actContainer(item: ContainerItem, action: ContainerAction) {
    const key = `c:${item.id}`;
    setActionError(null);
    setBusy(key, true);
    try {
      await runContainerAction(item.id, item.cli, action);
      await new Promise((r) => setTimeout(r, 250));
      await load();
    } catch (err) {
      setActionError(String(err));
    } finally {
      setBusy(key, false);
    }
  }

  async function killPort(item: PortItem, force = false) {
    const key = `p:${item.pid}`;
    setActionError(null);
    setBusy(key, true);
    try {
      await killPortProcess(item.pid, force);
      await new Promise((r) => setTimeout(r, 250));
      await load();
    } catch (err) {
      setActionError(String(err));
    } finally {
      setBusy(key, false);
    }
  }

  async function openPort(port: number) {
    setActionError(null);
    try {
      await openLocalPort(port);
    } catch (err) {
      setActionError(String(err));
    }
  }

  function selectContainer(id: string) {
    setTab("containers");
    setSelectedKey(`c:${id}`);
  }

  function selectPort(pid: number) {
    setTab("ports");
    setSelectedKey(`p:${pid}`);
  }

  const runningContainers = snapshot.containers.filter(isContainerRunning);
  const activeCount = runningContainers.length + snapshot.ports.length;

  return {
    snapshot,
    containers: snapshot.containers,
    runningContainers,
    ports: snapshot.ports,
    activeCount,
    error,
    actionError,
    dismissActionError: () => setActionError(null),
    refreshing,
    busyKeys,
    tab,
    setTab,
    selectedKey,
    setSelectedKey,
    selectContainer,
    selectPort,
    refresh,
    actContainer,
    killPort,
    openPort,
  };
}

export type RuntimeState = ReturnType<typeof useRuntime>;

type ContainerFilter = "all" | "running" | "stopped";

function folderName(cwd: string | null): string | null {
  if (!cwd) return null;
  const trimmed = cwd.replace(/\/+$/, "");
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || null;
}

export function RuntimeView(props: {
  runtime: RuntimeState;
  splitter: React.ReactNode;
  focusButton: React.ReactNode;
  refreshButton?: React.ReactNode;
}) {
  const {
    snapshot,
    containers,
    runningContainers,
    ports,
    error,
    actionError,
    dismissActionError,
    busyKeys,
    tab,
    setTab,
    selectedKey,
    setSelectedKey,
    actContainer,
    killPort,
    openPort,
  } = props.runtime;

  const [containerFilter, setContainerFilter] = useState<ContainerFilter>("all");
  const [query, setQuery] = useState("");
  // In a narrow panel the list and the detail take turns (see DrillBack).
  const [open, setOpen] = useState(false);
  const needle = query.trim().toLowerCase();

  const stoppedCount = containers.length - runningContainers.length;
  const filteredContainers = containers.filter((c) => {
    const running = isContainerRunning(c);
    if (containerFilter === "running" && !running) return false;
    if (containerFilter === "stopped" && running) return false;
    if (!needle) return true;
    return (
      c.name.toLowerCase().includes(needle) ||
      c.image.toLowerCase().includes(needle) ||
      (c.compose_project ?? "").toLowerCase().includes(needle) ||
      c.ports.some((p) => String(p).includes(needle))
    );
  });

  const filteredPorts = ports.filter((p) => {
    if (!needle) return true;
    return (
      p.name.toLowerCase().includes(needle) ||
      p.command.toLowerCase().includes(needle) ||
      (p.cwd ?? "").toLowerCase().includes(needle) ||
      String(p.pid).includes(needle) ||
      p.ports.some((port) => String(port).includes(needle))
    );
  });

  const selectedContainer =
    tab === "containers"
      ? filteredContainers.find((c) => `c:${c.id}` === selectedKey) ?? filteredContainers[0] ?? null
      : null;

  const selectedPort =
    tab === "ports"
      ? filteredPorts.find((p) => `p:${p.pid}` === selectedKey) ?? filteredPorts[0] ?? null
      : null;

  return (
    <>
      <section id="runtime-list" className="pane pane--list" aria-label="Runtime">
        {props.splitter}
        <div className="pane-header">
          <h1>Runtime</h1>
          <div className="pane-tools">
            {snapshot.backend !== "None" && (
              <span className={snapshot.engine_running ? "chip chip--ok" : "chip"}>
                {snapshot.backend}
              </span>
            )}
            {props.refreshButton}
          </div>
        </div>

        <div className="req-subtabs agents-tabs" role="tablist" aria-label="Runtime view">
          <button
            type="button"
            role="tab"
            className="req-subtab"
            aria-selected={tab === "containers"}
            onClick={() => setTab("containers")}
          >
            Containers
            <span className="req-subtab-count">{containers.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="req-subtab"
            aria-selected={tab === "ports"}
            onClick={() => setTab("ports")}
          >
            Ports
            <span className="req-subtab-count">{ports.length}</span>
          </button>
        </div>

        {tab === "containers" && (
          <FilterTabs
            label="Container status filter"
            value={containerFilter}
            onChange={setContainerFilter}
            options={[
              { value: "all", label: "All", count: containers.length },
              { value: "running", label: "Running", count: runningContainers.length },
              { value: "stopped", label: "Stopped", count: stoppedCount },
            ]}
          />
        )}

        <div className="filter-bar">
          <label htmlFor="runtime-search" className="visually-hidden">
            Filter {tab}
          </label>
          <input
            id="runtime-search"
            className="input-field"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tab === "containers" ? "Filter…" : "Filter…"}
          />
        </div>

        {error && <p className="agent-error">Could not read runtime: {error}</p>}
        {actionError && (
          <p className="agent-error" role="alert">
            {actionError}{" "}
            <button type="button" className="refresh-btn" aria-label="Dismiss error" onClick={dismissActionError}>
              ×
            </button>
          </p>
        )}

        {tab === "containers" ? (
          <>
            {!snapshot.engine_running && snapshot.container_error && (
              <p className="agent-empty">{snapshot.container_error}</p>
            )}
            {snapshot.engine_running && filteredContainers.length === 0 ? (
              <p className="agent-empty">
                {containers.length === 0
                  ? "No containers found."
                  : "No containers match this filter."}
              </p>
            ) : (
              <ul className="ticket-rows">
                {filteredContainers.map((c) => {
                  const running = isContainerRunning(c);
                  const selected = selectedContainer?.id === c.id;
                  return (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="ticket-row"
                        data-selected={selected ? "true" : "false"}
                        aria-current={selected ? "true" : undefined}
                        onClick={() => {
                          setSelectedKey(`c:${c.id}`);
                          setOpen(true);
                        }}
                      >
                        <span className="ticket-row-top">
                          <span className="agents-name">{c.name}</span>
                          <span
                            className="agents-since"
                            data-status={running ? "busy" : "idle"}
                          >
                            {running ? "Running" : c.state}
                          </span>
                        </span>
                        <span className="agents-meta">
                          <span>{c.image}</span>
                          {c.compose_project && <span>{c.compose_project}</span>}
                          {c.ports.length > 0 && (
                            <span className="measured">
                              {c.ports.map((p) => `:${p}`).join(" ")}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : filteredPorts.length === 0 ? (
          <p className="agent-empty">
            {ports.length === 0
              ? "No active listening ports found."
              : "No ports match this filter."}
          </p>
        ) : (
          <ul className="ticket-rows">
            {filteredPorts.map((p) => {
              const selected = selectedPort?.pid === p.pid;
              const proj = folderName(p.cwd);
              return (
                <li key={p.pid}>
                  <button
                    type="button"
                    className="ticket-row"
                    data-selected={selected ? "true" : "false"}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      setSelectedKey(`p:${p.pid}`);
                      setOpen(true);
                    }}
                  >
                    <span className="ticket-row-top">
                      <span className="agents-name">
                        {p.ports.map((port) => `:${port}`).join(", ")} · {p.name}
                      </span>
                      <span className="agents-since" data-status="busy">
                        PID {p.pid}
                      </span>
                    </span>
                    <span className="agents-meta">
                      {proj && <span>{proj}</span>}
                      <span>{p.memory_mb.toFixed(0)} MB</span>
                      <span className="agents-meta-path">
                        {p.cwd ? shortPath(p.cwd) : p.command}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="pane pane--detail ticket-detail" data-drill={open ? "open" : "closed"} aria-label="Runtime details">
        <DrillBack open={open} label={tab === "containers" ? "Containers" : "Ports"} onBack={() => setOpen(false)} />
        {tab === "containers" && selectedContainer ? (
          <ContainerDetail
            item={selectedContainer}
            busy={Boolean(busyKeys[`c:${selectedContainer.id}`])}
            focusButton={props.focusButton}
            onAction={(action) => void actContainer(selectedContainer, action)}
            onOpenPort={(port) => void openPort(port)}
          />
        ) : tab === "ports" && selectedPort ? (
          <PortDetail
            key={selectedPort.pid}
            item={selectedPort}
            busy={Boolean(busyKeys[`p:${selectedPort.pid}`])}
            focusButton={props.focusButton}
            onKill={(force) => void killPort(selectedPort, force)}
            onOpenPort={(port) => void openPort(port)}
          />
        ) : (
          <div className="state-box">
            <div className="ticket-head">
              <span className="measured-ink">Runtime</span>
              {props.focusButton}
            </div>
            <h2>{tab === "containers" ? "No container selected" : "No port selected"}</h2>
            <p className="lead">
              {tab === "containers"
                ? "Select a container to start, stop, restart, or open its mapped ports."
                : "Select a listening port to open it in your browser or kill the process."}
            </p>
          </div>
        )}
      </section>
    </>
  );
}

function ContainerDetail(props: {
  item: ContainerItem;
  busy: boolean;
  focusButton: React.ReactNode;
  onAction: (action: ContainerAction) => void;
  onOpenPort: (port: number) => void;
}) {
  const { item, busy } = props;
  const running = isContainerRunning(item);
  return (
    <>
      <div className="ticket-head">
        <span className="measured-ink">
          {item.id} · {item.cli}
        </span>
        <div className="pane-tools">
          <span className={running ? "chip chip--ok" : "chip"}>{item.state}</span>
          {props.focusButton}
        </div>
      </div>

      <h2 className="ticket-title">{item.name}</h2>
      <p className="pr-byline">
        {item.image} · {item.status}
      </p>

      <div className="action-group">
        {running ? (
          <>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => props.onAction("stop")}
            >
              {busy ? "Working…" : "Stop"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => props.onAction("restart")}
            >
              Restart
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy}
            onClick={() => props.onAction("start")}
          >
            {busy ? "Starting…" : "Start"}
          </button>
        )}
        {running &&
          item.ports.map((port) => (
            <button
              key={port}
              type="button"
              className="btn"
              onClick={() => props.onOpenPort(port)}
            >
              Open :{port}
            </button>
          ))}
      </div>

      <dl className="pr-facts">
        <div>
          <dt>State</dt>
          <dd>{item.state}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>{item.status}</dd>
        </div>
        <div>
          <dt>Image</dt>
          <dd>{item.image}</dd>
        </div>
        {item.compose_project && (
          <div>
            <dt>Compose project</dt>
            <dd>{item.compose_project}</dd>
          </div>
        )}
        <div>
          <dt>Ports</dt>
          <dd>{item.raw_ports || "None"}</dd>
        </div>
      </dl>
    </>
  );
}

function PortDetail(props: {
  item: PortItem;
  busy: boolean;
  focusButton: React.ReactNode;
  onKill: (force: boolean) => void;
  onOpenPort: (port: number) => void;
}) {
  const { item, busy } = props;
  const [confirmForce, setConfirmForce] = useState(false);
  const proj = folderName(item.cwd);
  return (
    <>
      <div className="ticket-head">
        <span className="measured-ink">PID {item.pid}</span>
        <div className="pane-tools">
          <span className="chip chip--ok">Listening</span>
          {props.focusButton}
        </div>
      </div>

      <h2 className="ticket-title">
        {item.ports.map((p) => `:${p}`).join(", ")} — {item.name}
      </h2>
      {proj && (
        <p className="pr-byline">{item.cwd ? shortPath(item.cwd) : proj}</p>
      )}

      <div className="action-group">
        {item.ports.map((port, idx) => (
          <button
            key={port}
            type="button"
            className={idx === 0 ? "btn btn--primary" : "btn"}
            onClick={() => props.onOpenPort(port)}
          >
            Open :{port}
          </button>
        ))}
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => props.onKill(false)}
        >
          {busy ? "Stopping…" : "Kill"}
        </button>
        {confirmForce ? (
          <>
            <button
              type="button"
              className="btn btn--danger"
              disabled={busy}
              onClick={() => {
                setConfirmForce(false);
                props.onKill(true);
              }}
            >
              Confirm force kill
            </button>
            <button type="button" className="btn" onClick={() => setConfirmForce(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirmForce(true)}>
            Force kill
          </button>
        )}
      </div>

      <dl className="pr-facts">
        <div>
          <dt>Ports</dt>
          <dd>{item.ports.map((p) => `:${p}`).join(", ")}</dd>
        </div>
        <div>
          <dt>Process</dt>
          <dd>
            {item.name} (PID {item.pid}, PPID {item.ppid})
          </dd>
        </div>
        <div>
          <dt>Resources</dt>
          <dd>
            {item.cpu_percent.toFixed(1)}% CPU · {item.memory_mb.toFixed(1)} MB · up {item.elapsed}
          </dd>
        </div>
        {item.cwd && (
          <div>
            <dt>Folder</dt>
            <dd>{shortPath(item.cwd)}</dd>
          </div>
        )}
        <div>
          <dt>Command</dt>
          <dd className="runtime-cmd">{item.command}</dd>
        </div>
      </dl>
    </>
  );
}
