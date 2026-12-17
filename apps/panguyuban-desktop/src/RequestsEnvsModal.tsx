import React, { useRef, useState } from "react";
import { ReqResizer } from "./RequestsControls";
import type { EnvColor, EnvironmentConfig, EnvironmentsDoc, EnvVariable } from "./requests_types";

const ENV_COLORS: { id: EnvColor; label: string }[] = [
  { id: "none", label: "Neutral" },
  { id: "green", label: "Green (Local)" },
  { id: "blue", label: "Blue (Dev)" },
  { id: "amber", label: "Amber (Staging)" },
  { id: "red", label: "Red (Prod)" },
];

interface Props {
  doc: EnvironmentsDoc;
  providerName: string;
  onSave: (doc: EnvironmentsDoc) => Promise<void>;
  onImportPostmanEnv: (text: string) => Promise<void>;
  onClose: () => void;
}

export function RequestsEnvsModal({ doc, providerName, onSave, onImportPostmanEnv, onClose }: Props) {
  const [draft, setDraft] = useState<EnvironmentsDoc>(() => structuredClone(doc));
  const [selected, setSelected] = useState<string>(() => doc.activeId ?? doc.environments[0]?.id ?? "globals");
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [importErr, setImportErr] = useState<string | null>(null);
  const [railWidth, setRailWidth] = useState(200);
  const fileRef = useRef<HTMLInputElement>(null);

  const selectedEnv: EnvironmentConfig | null =
    selected === "globals" ? null : draft.environments.find((e) => e.id === selected) ?? null;

  function addEnv() {
    const env: EnvironmentConfig = {
      id: crypto.randomUUID(),
      name: `Environment ${draft.environments.length + 1}`,
      color: "none",
      isProtected: false,
      variables: [],
    };
    const next = { ...draft, environments: [...draft.environments, env] };
    setDraft(next);
    setSelected(env.id);
  }

  function updateEnv(id: string, patch: Partial<EnvironmentConfig>) {
    setDraft((prev) => ({
      ...prev,
      environments: prev.environments.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    }));
  }

  function deleteEnv(id: string) {
    setDraft((prev) => {
      const remaining = prev.environments.filter((e) => e.id !== id);
      const nextActive = prev.activeId === id ? null : prev.activeId;
      return { ...prev, activeId: nextActive, environments: remaining };
    });
    setSelected("globals");
  }

  function setRows(nextRows: EnvVariable[]) {
    if (selected === "globals") {
      setDraft((prev) => ({ ...prev, globals: nextRows }));
    } else if (selectedEnv) {
      updateEnv(selectedEnv.id, { variables: nextRows });
    }
  }

  const rows: EnvVariable[] = selected === "globals" ? draft.globals : (selectedEnv?.variables ?? []);
  const shown = [...rows, { key: "", value: "", enabled: true, secret: false }];

  function patchRow(i: number, change: Partial<EnvVariable>) {
    setRows(
      i === rows.length
        ? [...rows, { ...shown[i], ...change }]
        : rows.map((r, j) => (j === i ? { ...r, ...change } : r))
    );
  }

  return (
    <div className="req-modal-backdrop" onClick={onClose}>
      <div className="req-modal req-modal--envs" onClick={(e) => e.stopPropagation()}>
        <div className="req-modal-head">
          <h3>Environments & Variables</h3>
          <div className="req-modal-head-actions">
            <button type="button" className="refresh-btn" onClick={() => fileRef.current?.click()}>
              ⇣ Import Postman Env
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={async (e) => {
                const input = e.currentTarget;
                const file = input.files?.[0];
                if (!file) {
                  input.value = "";
                  return;
                }
                try {
                  await onImportPostmanEnv(await file.text());
                  setImportErr(null);
                  onClose();
                } catch (err) {
                  setImportErr(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
                } finally {
                  input.value = "";
                }
              }}
            />
            <button type="button" className="req-icon-btn" aria-label="Close" onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        {importErr && (
          <p className="req-error" role="alert">
            {importErr}
          </p>
        )}

        <div className="req-envs-layout">
          <div className="req-envs-rail" style={{ width: `${railWidth}px` }}>
            <button
              type="button"
              className="req-envs-item"
              data-active={selected === "globals" || undefined}
              onClick={() => setSelected("globals")}
            >
              <span>Globals</span>
              <span className="req-tree-badge">{draft.globals.filter((g) => g.enabled && g.key).length}</span>
            </button>
            <div className="req-envs-divider">Environments</div>
            {draft.environments.map((env) => (
              <button
                key={env.id}
                type="button"
                className="req-envs-item"
                data-active={selected === env.id || undefined}
                onClick={() => setSelected(env.id)}
              >
                <span className="req-env-dot" data-color={env.color} />
                <span className="req-tree-name">{env.name}</span>
                {env.isProtected && (
                  <span className="req-shield" title="Protected environment">
                    ⚑
                  </span>
                )}
              </button>
            ))}
            <button type="button" className="refresh-btn req-envs-add" onClick={addEnv}>
              + New environment
            </button>
          </div>

          <ReqResizer
            orientation="vertical"
            label="Resize environments list"
            value={railWidth}
            min={140}
            max={360}
            defaultValue={200}
            onChange={setRailWidth}
          />

          <div className="req-envs-editor">
            {selected === "globals" ? (
              <div className="req-envs-header">
                <h4>Globals</h4>
                <p className="req-note">Lowest precedence fallback (Active Environment → Collection → Globals).</p>
              </div>
            ) : selectedEnv ? (
              <div className="req-envs-header">
                <div className="req-envs-title-row">
                  <input
                    className="req-cell"
                    aria-label="Environment name"
                    value={selectedEnv.name}
                    onChange={(e) => updateEnv(selectedEnv.id, { name: e.target.value })}
                  />
                  <button
                    type="button"
                    className="refresh-btn"
                    onClick={() => deleteEnv(selectedEnv.id)}
                  >
                    Delete
                  </button>
                </div>
                <div className="req-envs-options">
                  <div className="req-color-row">
                    {ENV_COLORS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="req-color-chip"
                        data-active={selectedEnv.color === c.id || undefined}
                        title={c.label}
                        onClick={() => updateEnv(selectedEnv.id, { color: c.id })}
                      >
                        <span className="req-env-dot" data-color={c.id} />
                      </button>
                    ))}
                  </div>
                  <label className="req-checkbox-label">
                    <input
                      type="checkbox"
                      checked={selectedEnv.isProtected}
                      onChange={(e) => updateEnv(selectedEnv.id, { isProtected: e.target.checked })}
                    />
                    Protected (confirm before POST / PUT / PATCH / DELETE)
                  </label>
                </div>
              </div>
            ) : null}

            <div className="req-env-table">
              <div className="req-env-row req-env-row--head">
                <span />
                <span>Variable</span>
                <span>Value</span>
                <span>Secret</span>
                <span />
              </div>
              {shown.map((row, i) => {
                const blank = i === rows.length;
                const rowKey = `${selected}:${i}`;
                const revealed = revealedKeys[rowKey] === true;
                return (
                  <div className="req-env-row" key={i} data-disabled={!row.enabled || undefined}>
                    <input
                      type="checkbox"
                      checked={row.enabled}
                      disabled={blank}
                      onChange={(e) => patchRow(i, { enabled: e.target.checked })}
                    />
                    <input
                      className="req-cell"
                      placeholder="KEY_NAME"
                      spellCheck={false}
                      value={row.key}
                      onChange={(e) => patchRow(i, { key: e.target.value })}
                    />
                    <div className="req-env-val-wrap">
                      <input
                        className="req-cell"
                        type={row.secret && !revealed ? "password" : "text"}
                        placeholder="Value"
                        spellCheck={false}
                        value={row.value}
                        onChange={(e) => patchRow(i, { value: e.target.value })}
                      />
                      {row.secret && !blank && (
                        <button
                          type="button"
                          className="req-icon-btn"
                          title={revealed ? "Hide secret" : "Reveal secret"}
                          onClick={() => setRevealedKeys((r) => ({ ...r, [rowKey]: !r[rowKey] }))}
                        >
                          {revealed ? "◉" : "◎"}
                        </button>
                      )}
                    </div>
                    <input
                      type="checkbox"
                      title="Mask secret value in UI and auto-redact when saving examples"
                      checked={row.secret}
                      disabled={blank}
                      onChange={(e) => patchRow(i, { secret: e.target.checked })}
                    />
                    {blank ? (
                      <span />
                    ) : (
                      <button
                        type="button"
                        className="refresh-btn"
                        aria-label="Remove variable"
                        onClick={() => setRows(rows.filter((_, j) => j !== i))}
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="req-modal-foot req-modal-foot--split">
          <span className="req-note">
            Stored in {providerName} — never written to your git collections folder.
          </span>
          <div className="req-modal-foot-btns">
            <button type="button" className="refresh-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={async () => {
                await onSave(draft);
                onClose();
              }}
            >
              Save environments
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
