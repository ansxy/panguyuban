import React, { useCallback, useEffect, useId, useMemo, useRef } from "react";
import {
  formatVariableTooltip,
  hasVariableTokens,
  MAX_JSON_HIGHLIGHT_CHARS,
  tokenizeJson,
  tokenizeVariables,
  type JsonToken,
  type VarMap,
  type VarToken,
} from "./requests_logic";
import type { KeyValueRow } from "./requests_types";

/** Shared modal shell: backdrop, dialog semantics, Escape-to-close, initial focus. */
export function Dialog(props: {
  onClose: () => void;
  className: string;
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement & HTMLFormElement>(null);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  const id = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const h = el.querySelector("h3");
    if (h) {
      h.id = id;
      el.setAttribute("aria-labelledby", id);
    }
    // ponytail: first field, else first footer button (Cancel, safe for destructive confirms)
    if (!el.contains(document.activeElement)) {
      (
        el.querySelector<HTMLElement>(
          "input:not([hidden]):not([disabled]):not([type=hidden]),textarea:not([disabled]),select:not([disabled])",
        ) ??
        el.querySelector<HTMLElement>(".req-modal-foot button") ??
        el.querySelector<HTMLElement>("button")
      )?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id]);
  const Tag = props.onSubmit ? "form" : "div";
  return (
    <div className="req-modal-backdrop" onClick={props.onClose}>
      <Tag
        ref={ref}
        role="dialog"
        aria-modal="true"
        className={props.className}
        onClick={(e: React.MouseEvent) => e.stopPropagation()}
        onSubmit={props.onSubmit as never}
      >
        {props.children}
      </Tag>
    </div>
  );
}

function renderVarTokens(tokens: VarToken[]): React.ReactNode {
  return tokens.map((tok, i) => {
    if (tok.kind === "text") return <React.Fragment key={i}>{tok.text}</React.Fragment>;
    const state =
      tok.kind === "pathParam"
        ? tok.status === "resolved"
          ? "path-resolved"
          : "path-unresolved"
        : tok.status === "resolved"
          ? "resolved"
          : "unresolved";
    return (
      <mark key={i} className="req-var-token" data-var-state={state}>
        {tok.text}
      </mark>
    );
  });
}

/** Single-line input that highlights `{{var}}` (and optionally `:pathParam`) inline with zero caret drift. */
export function VarInput(
  props: React.InputHTMLAttributes<HTMLInputElement> & {
    vars: VarMap;
    highlightPathParams?: boolean;
    pathParams?: KeyValueRow[];
    wrapClassName?: string;
  }
) {
  const {
    vars,
    highlightPathParams = false,
    pathParams,
    wrapClassName,
    className,
    value,
    title,
    onScroll,
    onKeyUp,
    onSelect,
    onChange,
    ...rest
  } = props;

  const text = typeof value === "string" ? value : "";
  const hasVars = hasVariableTokens(text, highlightPathParams);

  const tokens = useMemo(
    () => (hasVars ? tokenizeVariables(text, vars, { highlightPathParams, pathParams }) : []),
    [hasVars, text, vars, highlightPathParams, pathParams]
  );

  const computedTitle = useMemo(() => {
    const varTip = hasVars ? formatVariableTooltip(tokens) : undefined;
    if (title && varTip) return `${title}\n${varTip}`;
    return varTip ?? title;
  }, [hasVars, tokens, title]);

  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLSpanElement>(null);

  const syncScroll = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    mirror.style.transform = `translate3d(${-input.scrollLeft}px, 0, 0)`;
  }, []);

  useEffect(() => {
    if (hasVars) syncScroll();
  }, [hasVars, text, syncScroll]);

  return (
    <div
      className={wrapClassName ? `req-var-wrap ${wrapClassName}` : "req-var-wrap"}
      data-has-vars={hasVars || undefined}
    >
      {hasVars && (
        <div className="req-var-backdrop" aria-hidden="true">
          <span ref={mirrorRef} className="req-var-mirror">
            {renderVarTokens(tokens)}
          </span>
        </div>
      )}
      <input
        {...rest}
        ref={inputRef}
        className={className ? `req-var-input ${className}` : "req-var-input"}
        value={value}
        title={computedTitle}
        onScroll={(e) => {
          syncScroll();
          onScroll?.(e);
        }}
        onKeyUp={(e) => {
          syncScroll();
          onKeyUp?.(e);
        }}
        onSelect={(e) => {
          syncScroll();
          onSelect?.(e);
        }}
        onChange={(e) => {
          onChange?.(e);
          requestAnimationFrame(syncScroll);
        }}
      />
    </div>
  );
}

function renderJsonWithVars(tokens: JsonToken[], vars: VarMap, hasVars: boolean): React.ReactNode {
  return tokens.map((tok, i) => {
    const content =
      hasVars && tok.text.includes("{{")
        ? renderVarTokens(tokenizeVariables(tok.text, vars))
        : tok.text;
    if (tok.kind === "plain") {
      return <React.Fragment key={i}>{content}</React.Fragment>;
    }
    return (
      <span key={i} className="req-json-tok" data-json={tok.kind}>
        {content}
      </span>
    );
  });
}

/** Multi-line textarea that highlights `{{var}}` tokens (and optionally JSON syntax) inline. */
export function VarTextarea(
  props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
    vars: VarMap;
    syntax?: "json";
    wrapClassName?: string;
  }
) {
  const { vars, syntax, wrapClassName, className, value, title, onScroll, onChange, ...rest } = props;
  const text = typeof value === "string" ? value : "";
  const hasVars = hasVariableTokens(text, false);
  const useJsonSyntax = syntax === "json" && text.length > 0 && text.length <= MAX_JSON_HIGHLIGHT_CHARS;
  const hasOverlay = hasVars || useJsonSyntax;

  const varTokens = useMemo(() => (hasVars ? tokenizeVariables(text, vars) : []), [hasVars, text, vars]);
  const jsonTokens = useMemo(() => (useJsonSyntax ? tokenizeJson(text) : []), [useJsonSyntax, text]);

  const computedTitle = useMemo(() => {
    const varTip = hasVars ? formatVariableTooltip(varTokens) : undefined;
    if (title && varTip) return `${title}\n${varTip}`;
    return varTip ?? title;
  }, [hasVars, varTokens, title]);

  const taRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);

  const syncMetrics = useCallback(() => {
    const ta = taRef.current;
    const bd = backdropRef.current;
    if (!ta || !bd) return;
    bd.scrollTop = ta.scrollTop;
    bd.scrollLeft = ta.scrollLeft;
    if (ta.clientWidth > 0) {
      bd.style.width = `${ta.clientWidth}px`;
    }
  }, []);

  useEffect(() => {
    if (!hasOverlay) return;
    syncMetrics();
    const ta = taRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncMetrics);
    ro.observe(ta);
    return () => ro.disconnect();
  }, [hasOverlay, text, syncMetrics]);

  return (
    <div
      className={wrapClassName ? `req-var-ta-wrap ${wrapClassName}` : "req-var-ta-wrap"}
      data-has-vars={hasOverlay || undefined}
      data-syntax={useJsonSyntax ? "json" : undefined}
    >
      {hasOverlay && (
        <div ref={backdropRef} className="req-var-ta-backdrop" aria-hidden="true">
          {useJsonSyntax ? renderJsonWithVars(jsonTokens, vars, hasVars) : renderVarTokens(varTokens)}
          {text.endsWith("\n") ? "\u200b" : null}
        </div>
      )}
      <textarea
        {...rest}
        ref={taRef}
        className={className ? `req-var-ta ${className}` : "req-var-ta"}
        value={value}
        title={computedTitle}
        onScroll={(e) => {
          syncMetrics();
          onScroll?.(e);
        }}
        onChange={(e) => {
          onChange?.(e);
          requestAnimationFrame(syncMetrics);
        }}
      />
    </div>
  );
}

/**
 * Draggable pane divider (vertical = left/right resize, horizontal = top/bottom resize).
 * Supports pointer drag, arrow keys, Home/End, and Enter/double-click reset.
 */
export function ReqResizer(props: {
  orientation: "vertical" | "horizontal";
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  containerRef?: React.RefObject<HTMLElement>;
  onChange: (next: number) => void;
}) {
  const { orientation, label, value, min, max, defaultValue, containerRef, onChange } = props;
  const isVertical = orientation === "vertical";
  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)));

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const startPos = isVertical ? e.clientX : e.clientY;
    const startValue = value;
    handle.setPointerCapture(e.pointerId);
    document.documentElement.dataset.resizing = isVertical ? "col" : "row";

    const move = (ev: PointerEvent) => {
      if (containerRef?.current) {
        const rect = containerRef.current.getBoundingClientRect();
        const total = isVertical ? rect.width : rect.height;
        if (total <= 0) return;
        const offset = isVertical ? ev.clientX - rect.left : ev.clientY - rect.top;
        onChange(clamp((offset / total) * 100));
      } else {
        const delta = (isVertical ? ev.clientX : ev.clientY) - startPos;
        onChange(clamp(startValue + delta));
      }
    };

    const up = () => {
      delete document.documentElement.dataset.resizing;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };

    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = containerRef ? (e.shiftKey ? 10 : 2) : e.shiftKey ? 48 : 16;
    const decKey = isVertical ? "ArrowLeft" : "ArrowUp";
    const incKey = isVertical ? "ArrowRight" : "ArrowDown";
    if (e.key === decKey) {
      e.preventDefault();
      onChange(clamp(value - step));
    } else if (e.key === incKey) {
      e.preventDefault();
      onChange(clamp(value + step));
    } else if (e.key === "Home") {
      e.preventDefault();
      onChange(min);
    } else if (e.key === "End") {
      e.preventDefault();
      onChange(max);
    } else if (e.key === "Enter") {
      e.preventDefault();
      onChange(defaultValue);
    }
  }

  return (
    <div
      className="req-resizer"
      data-orientation={orientation}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${label} (double-click to reset)`}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onChange(defaultValue)}
    />
  );
}
