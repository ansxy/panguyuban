import React, { useState } from "react";
import { Logo } from "./ui";
import {
  availableOverviewWidgets,
  defaultOverviewWidgets,
  type OverviewWidgetKey,
  type WorkspaceMode,
} from "./workspace_mode";

export type OnboardingResult = {
  mode: WorkspaceMode;
  widgets: Record<OverviewWidgetKey, boolean>;
  calendarUrl: string;
};

const MODE_OPTIONS: {
  mode: WorkspaceMode;
  title: string;
  summary: string;
  details: string;
}[] = [
  {
    mode: "non-developer",
    title: "Non-Developer",
    summary: "Calm workspace without terminals or git clutter.",
    details: "Meetings, Prototypes, Design, and simplified Tickets. Switch anytime in Settings.",
  },
  {
    mode: "developer",
    title: "Developer",
    summary: "Full workspace for shipping software.",
    details: "Spaces (terminals), Pull requests, coding Agents, Tickets, Prototypes, Design, and full Settings.",
  },
];

export function OnboardingView(props: {
  initialMode?: WorkspaceMode;
  initialWidgets?: Record<OverviewWidgetKey, boolean>;
  initialCalendarUrl?: string;
  canCancel?: boolean;
  availableAgentsCount: number;
  onImportCalendar: (file: File | undefined) => Promise<void>;
  onComplete: (result: OnboardingResult) => Promise<void> | void;
  onCancel?: () => void;
}): React.JSX.Element {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [pickedMode, setPickedMode] = useState<WorkspaceMode | null>(props.initialMode ?? null);
  const [widgets, setWidgets] = useState<Record<OverviewWidgetKey, boolean>>(() =>
    props.initialWidgets ?? defaultOverviewWidgets(props.initialMode ?? "non-developer")
  );
  const [calendarUrl, setCalendarUrl] = useState<string>(props.initialCalendarUrl ?? "");
  const [importNote, setImportNote] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  const activeMode: WorkspaceMode = pickedMode ?? "non-developer";
  const modeWidgets = availableOverviewWidgets(activeMode);

  function selectMode(next: WorkspaceMode) {
    setPickedMode(next);
    if (props.initialMode && props.initialWidgets && next === props.initialMode) {
      setWidgets(props.initialWidgets);
    } else {
      setWidgets(defaultOverviewWidgets(next));
    }
  }

  async function handleFinish(skipCalendar: boolean) {
    if (!pickedMode || submitting) return;
    setSubmitting(true);
    try {
      await props.onComplete({
        mode: pickedMode,
        widgets,
        calendarUrl: skipCalendar ? "" : calendarUrl.trim(),
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleFileChange(file: File | undefined) {
    if (!file) return;
    setImportNote("Importing calendar…");
    try {
      await props.onImportCalendar(file);
      setImportNote(`Imported ${file.name}`);
    } catch (err) {
      setImportNote(String(err));
    }
  }

  return (
    <div className="onboarding-shell">
      <div className="onboarding-card" role="region" aria-label="Workspace setup">
        <header className="onboarding-head">
          <div className="onboarding-brand">
            <Logo />
            <span className="measured">Step {step} of 3</span>
          </div>
          {props.canCancel && props.onCancel && (
            <button type="button" className="btn" onClick={props.onCancel}>
              Cancel
            </button>
          )}
        </header>

        <div className="onboarding-steps" aria-hidden="true">
          <span className="onboarding-step-bar" data-active={step >= 1 || undefined} />
          <span className="onboarding-step-bar" data-active={step >= 2 || undefined} />
          <span className="onboarding-step-bar" data-active={step >= 3 || undefined} />
        </div>

        {step === 1 && (
          <div className="onboarding-body">
            <h1>Choose how you work</h1>
            <p className="lead">
              Panguyuban adapts its navigation, Overview, and Settings to match your workflow.
            </p>
            <div className="onboarding-modes" role="group" aria-label="Workspace mode">
              {MODE_OPTIONS.map((opt) => {
                const selected = pickedMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    aria-pressed={selected}
                    className="onboarding-mode-card"
                    data-selected={selected || undefined}
                    onClick={() => selectMode(opt.mode)}
                  >
                    <span className="onboarding-mode-title">{opt.title}</span>
                    <span className="onboarding-mode-summary">{opt.summary}</span>
                    <span className="onboarding-mode-details">{opt.details}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="onboarding-body">
            <h1>Customize your Overview</h1>
            <p className="lead">
              Pick what shows up on your home screen. You can change this anytime from Overview.
            </p>
            <ul className="feature-list">
              {modeWidgets.map((w) => {
                const checked = widgets[w.key] !== false;
                return (
                  <li key={w.key}>
                   <label className="feature-row">
                    <button
                      type="button"
                      role="switch"
                      className="switch"
                      aria-checked={checked}
                      aria-labelledby={`ob-${w.key}`}
                      onClick={() => setWidgets((prev) => ({ ...prev, [w.key]: !checked }))}
                    />
                    <div className="feature-text">
                      <span className="feature-name" id={`ob-${w.key}`}>{w.label}</span>
                    </div>
                   </label>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {step === 3 && (
          <div className="onboarding-body">
            <h1>Connect essentials (optional)</h1>
            <p className="lead">
              Everything here is optional—you can skip now and set it up later in Settings.
            </p>

            <div className="onboarding-essential">
              <h2>Calendar</h2>
              <p className="field-help">
                On macOS, calendars in the Calendar app appear automatically. Add a private iCal link or import an .ics file for other calendars.
              </p>
              <div className="field-group">
                <label className="field-label" htmlFor="onboarding-calendar-url">
                  Calendar link (iCal / ICS)
                </label>
                <input
                  id="onboarding-calendar-url"
                  type="password"
                  autoComplete="off"
                  className="input-field"
                  placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
                  value={calendarUrl}
                  onChange={(e) => setCalendarUrl(e.target.value)}
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="onboarding-calendar-file">
                  Or import an .ics file
                </label>
                <input
                  id="onboarding-calendar-file"
                  type="file"
                  accept=".ics,text/calendar"
                  className="input-field"
                  onChange={(e) => void handleFileChange(e.target.files?.[0])}
                />
                {importNote && <span className="field-help">{importNote}</span>}
              </div>
            </div>

            <div className="onboarding-essential">
              <h2>AI Provider (for Prototypes)</h2>
              <p className="field-help">
                {props.availableAgentsCount > 0
                  ? `${props.availableAgentsCount} AI agent${props.availableAgentsCount === 1 ? "" : "s"} detected and ready for Prototypes. You can add more providers anytime in Settings → Providers.`
                  : "No local CLI or API provider detected yet. You can add an API key anytime in Settings → Providers."}
              </p>
            </div>
          </div>
        )}

        <footer className="onboarding-footer">
          <div>
            {step > 1 && (
              <button
                type="button"
                className="btn"
                disabled={submitting}
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
              >
                Back
              </button>
            )}
          </div>
          <div className="onboarding-footer-actions">
            {step === 1 && (
              <button
                type="button"
                className="btn btn--primary"
                disabled={!pickedMode}
                onClick={() => setStep(2)}
              >
                Continue
              </button>
            )}
            {step === 2 && (
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => setStep(3)}
              >
                Continue
              </button>
            )}
            {step === 3 && (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting}
                  onClick={() => void handleFinish(true)}
                >
                  Skip for now
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={submitting}
                  onClick={() => void handleFinish(false)}
                >
                  {submitting ? "Saving…" : "Get started"}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
