import React, { useEffect, useMemo, useRef, useState } from "react";
import { PDFDocument } from "pdf-lib";
import {
  computeImagePlacement,
  formatJson,
  formatPagesAsRanges,
  type JsonIndent,
  minifyJson,
  parsePageRanges,
  type PdfOrientation,
  type PdfPageSize,
} from "./tools_logic";

export type ToolId = "json-prettier" | "image-to-pdf" | "split-pdf";

type ToolDef = {
  id: ToolId;
  category: "Data" | "PDF";
  label: string;
  description: string;
};

const TOOLS: ToolDef[] = [
  {
    id: "json-prettier",
    category: "Data",
    label: "JSON Prettier",
    description: "Format, minify and validate JSON",
  },
  {
    id: "image-to-pdf",
    category: "PDF",
    label: "Image to PDF",
    description: "Combine images into a PDF",
  },
  {
    id: "split-pdf",
    category: "PDF",
    label: "Split PDF",
    description: "Extract pages or split ranges",
  },
];

const ACTIVE_TOOL_KEY = "panguyuban.tools.active";

function loadActiveTool(): ToolId {
  try {
    const saved = localStorage.getItem(ACTIVE_TOOL_KEY);
    if (TOOLS.some((t) => t.id === saved)) return saved as ToolId;
  } catch {
    // storage unavailable
  }
  return "json-prettier";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadPdfBytes(bytes: Uint8Array, filename: string): void {
  downloadBlob(new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), filename);
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, "") || "document";
}

/** Converts any browser-decodable image (WebP, GIF, BMP, etc.) into PNG bytes for pdf-lib. */
async function imageFileToPngBytes(file: File): Promise<Uint8Array> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Could not decode ${file.name}`));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable");
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error(`Could not encode ${file.name} as PNG`);
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function readImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const el = new Image();
    el.onload = () => resolve({ width: el.naturalWidth || 0, height: el.naturalHeight || 0 });
    el.onerror = () => resolve({ width: 0, height: 0 });
    el.src = url;
  });
}

const SAMPLE_JSON = `{"workspace":"Panguyuban","offline":true,"tools":["JSON Prettier","Image to PDF","Split PDF"]}`;

function JsonPrettierTool(): React.JSX.Element {
  const [input, setInput] = useState<string>("");
  const [indent, setIndent] = useState<JsonIndent>(2);
  const [sortKeys, setSortKeys] = useState<boolean>(false);
  const [mode, setMode] = useState<"pretty" | "minify">("pretty");
  const [status, setStatus] = useState<string>("");
  const [dragOver, setDragOver] = useState<boolean>(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const result = useMemo(() => {
    if (!input.trim()) return null;
    return mode === "minify" ? minifyJson(input, sortKeys) : formatJson(input, indent, sortKeys);
  }, [input, indent, sortKeys, mode]);

  async function handleCopy() {
    if (!result?.ok) return;
    try {
      await navigator.clipboard.writeText(result.output);
      setStatus("Copied to clipboard");
    } catch {
      setStatus("Could not access clipboard");
    }
  }

  function handleDownload() {
    if (!result?.ok) return;
    downloadBlob(new Blob([result.output], { type: "application/json;charset=utf-8" }), "formatted.json");
    setStatus("Downloaded formatted.json");
  }

  async function loadJsonFile(file: File | undefined) {
    if (!file) return;
    try {
      const text = await file.text();
      setInput(text);
      setStatus(`Loaded ${file.name}`);
    } catch (err) {
      setStatus(`Could not read file: ${String(err)}`);
    }
  }

  return (
    <div className="tool-panel">
      <header className="tool-header">
        <div>
          <h1>JSON Prettier</h1>
          <p className="tool-subtitle">Format, minify, and validate JSON locally.</p>
        </div>
        <div className="tool-actions">
          <label className="tool-inline-field">
            <span>Indent</span>
            <select
              value={String(indent)}
              onChange={(e) => {
                const v = e.target.value;
                setIndent(v === "tab" ? "tab" : (Number(v) as 2 | 4));
                setMode("pretty");
              }}
            >
              <option value="2">2 spaces</option>
              <option value="4">4 spaces</option>
              <option value="tab">Tab</option>
            </select>
          </label>
          <label className="tool-check">
            <input
              type="checkbox"
              checked={sortKeys}
              onChange={(e) => setSortKeys(e.target.checked)}
            />
            <span>Sort keys</span>
          </label>
          <button
            type="button"
            className={mode === "pretty" ? "btn btn--primary" : "btn"}
            onClick={() => setMode("pretty")}
          >
            Format
          </button>
          <button
            type="button"
            className={mode === "minify" ? "btn btn--primary" : "btn"}
            onClick={() => setMode("minify")}
          >
            Minify
          </button>
          <button type="button" className="btn" disabled={!result?.ok} onClick={() => void handleCopy()}>
            Copy
          </button>
          <button type="button" className="btn" disabled={!result?.ok} onClick={handleDownload}>
            Save .json
          </button>
        </div>
      </header>

      <div className="tool-body">
        <div className="tools-json-grid">
          <section
            className="tools-editor"
            data-drag={dragOver || undefined}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void loadJsonFile(e.dataTransfer.files?.[0]);
            }}
          >
            <div className="tools-editor-bar">
              <span>Input</span>
              <div className="tools-editor-bar-actions">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".json,application/json,text/plain"
                  hidden
                  onChange={(e) => {
                    void loadJsonFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                <button type="button" className="btn btn--small" onClick={() => fileRef.current?.click()}>
                  Open file
                </button>
                <button type="button" className="btn btn--small" onClick={() => setInput(SAMPLE_JSON)}>
                  Sample
                </button>
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={!input}
                  onClick={() => {
                    setInput("");
                    setStatus("");
                  }}
                >
                  Clear
                </button>
              </div>
            </div>
            <textarea
              className="tools-code-input"
              spellCheck={false}
              placeholder="Paste JSON here or drop a .json file…"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (status) setStatus("");
              }}
            />
          </section>

          <section className="tools-editor">
            <div className="tools-editor-bar">
              <span>Output</span>
              <div className="tools-editor-bar-actions">
                {result?.ok && (
                  <>
                    <span className="chip chip--ok">Valid JSON</span>
                    <span className="measured">
                      {result.stats.lines} {result.stats.lines === 1 ? "line" : "lines"} · {result.stats.keys} keys ·{" "}
                      {formatBytes(result.stats.bytes)}
                    </span>
                  </>
                )}
                {result && !result.ok && <span className="chip chip--bad">Invalid JSON</span>}
                <span role="status" className="tools-status-inline" data-bad={/^Could not/.test(status) || undefined}>
                  {status}
                </span>
              </div>
            </div>

            {result && !result.ok ? (
              <div className="tools-error-pane" role="alert">
                <strong>Syntax error</strong>
                {result.line !== undefined && (
                  <span className="measured">
                    Line {result.line}
                    {result.column !== undefined ? `, column ${result.column}` : ""}
                  </span>
                )}
                <p>{result.error}</p>
              </div>
            ) : (
              <pre className="tools-code-output">
                {result?.ok ? result.output : "Formatted JSON will appear here."}
              </pre>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

type ImageItem = {
  id: string;
  file: File;
  url: string;
  width: number;
  height: number;
};

function ImageToPdfTool(): React.JSX.Element {
  const [items, setItems] = useState<ImageItem[]>([]);
  const [pageSize, setPageSize] = useState<PdfPageSize>("a4");
  const [orientation, setOrientation] = useState<PdfOrientation>("auto");
  const [marginPt, setMarginPt] = useState<number>(24);
  const [filename, setFilename] = useState<string>("images.pdf");
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [dragOver, setDragOver] = useState<boolean>(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const urlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      for (const u of urlsRef.current) URL.revokeObjectURL(u);
      urlsRef.current.clear();
    };
  }, []);

  async function addFiles(fileList: FileList | File[]) {
    const incoming = [...fileList].filter((f) => f.type.startsWith("image/"));
    if (incoming.length === 0) {
      setError("Pick PNG, JPG, WebP, or other image files.");
      return;
    }
    setError("");
    setStatus("");
    const added = await Promise.all(
      incoming.map(async (file) => {
        const url = URL.createObjectURL(file);
        urlsRef.current.add(url);
        const dims = await readImageDimensions(url);
        return {
          id: crypto.randomUUID(),
          file,
          url,
          width: dims.width,
          height: dims.height,
        };
      })
    );
    setItems((prev) => [...prev, ...added]);
  }

  function removeItem(id: string) {
    setItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) {
        URL.revokeObjectURL(target.url);
        urlsRef.current.delete(target.url);
      }
      return prev.filter((i) => i.id !== id);
    });
  }

  function clearAll() {
    for (const item of items) {
      URL.revokeObjectURL(item.url);
      urlsRef.current.delete(item.url);
    }
    setItems([]);
    setStatus("");
    setError("");
  }

  function moveItem(index: number, delta: -1 | 1) {
    setItems((prev) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      copy.splice(nextIndex, 0, moved);
      return copy;
    });
  }

  async function handleExport() {
    if (items.length === 0 || busy) return;
    setBusy(true);
    setError("");
    setStatus("Building PDF…");
    try {
      const pdfDoc = await PDFDocument.create();
      for (const item of items) {
        const type = item.file.type.toLowerCase();
        let embedded;
        if (type === "image/jpeg" || type === "image/jpg") {
          const bytes = new Uint8Array(await item.file.arrayBuffer());
          embedded = await pdfDoc.embedJpg(bytes);
        } else if (type === "image/png") {
          const bytes = new Uint8Array(await item.file.arrayBuffer());
          embedded = await pdfDoc.embedPng(bytes);
        } else {
          const pngBytes = await imageFileToPngBytes(item.file);
          embedded = await pdfDoc.embedPng(pngBytes);
        }

        const placement = computeImagePlacement(
          embedded.width,
          embedded.height,
          pageSize,
          orientation,
          marginPt
        );
        const page = pdfDoc.addPage([placement.pageWidth, placement.pageHeight]);
        page.drawImage(embedded, {
          x: placement.x,
          y: placement.y,
          width: placement.width,
          height: placement.height,
        });
      }

      const pdfBytes = await pdfDoc.save();
      const outName = filename.trim().endsWith(".pdf")
        ? filename.trim()
        : `${filename.trim() || "images"}.pdf`;
      downloadPdfBytes(pdfBytes, outName);
      setStatus(`Saved ${outName} (${items.length} ${items.length === 1 ? "page" : "pages"}, ${formatBytes(pdfBytes.byteLength)})`);
    } catch (err) {
      setError(`Could not build PDF: ${String(err)}`);
      setStatus("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="tool-panel">
      <header className="tool-header">
        <div>
          <h1>Image to PDF</h1>
          <p className="tool-subtitle">Combine PNG, JPG, or WebP images into a single local PDF.</p>
        </div>
        <div className="tool-actions">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
            Add images
          </button>
          <button type="button" className="btn" disabled={items.length === 0 || busy} onClick={clearAll}>
            Clear
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={items.length === 0 || busy}
            onClick={() => void handleExport()}
          >
            {busy ? "Building…" : `Export PDF${items.length > 0 ? ` (${items.length})` : ""}`}
          </button>
        </div>
      </header>

      <div className="tool-body">
        <div
          className="tools-dropzone"
          data-drag={dragOver || undefined}
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files);
          }}
        >
          <strong>Drop images here</strong> or click to browse (PNG, JPG, WebP, GIF)
        </div>

        <div className="tools-options-bar">
          <label className="tool-inline-field">
            <span>Page size</span>
            <select value={pageSize} onChange={(e) => setPageSize(e.target.value as PdfPageSize)}>
              <option value="a4">A4</option>
              <option value="letter">Letter</option>
              <option value="fit">Fit to image</option>
            </select>
          </label>
          <label className="tool-inline-field">
            <span>Orientation</span>
            <select
              value={orientation}
              disabled={pageSize === "fit"}
              onChange={(e) => setOrientation(e.target.value as PdfOrientation)}
            >
              <option value="auto">Auto</option>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </label>
          <label className="tool-inline-field">
            <span>Margin</span>
            <select value={String(marginPt)} onChange={(e) => setMarginPt(Number(e.target.value))}>
              <option value="0">None</option>
              <option value="24">Small</option>
              <option value="48">Normal</option>
            </select>
          </label>
          <label className="tool-inline-field">
            <span>File name</span>
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              placeholder="images.pdf"
            />
          </label>
        </div>

        {error && (
          <div className="tools-banner tools-banner--bad" role="alert">
            {error}
          </div>
        )}
        {status && !error && <div className="tools-banner tools-banner--ok" role="status">{status}</div>}

        {items.length > 0 && (
          <div className="tools-thumb-grid">
            {items.map((item, idx) => (
              <div key={item.id} className="tools-thumb-card">
                <div className="tools-thumb-preview">
                  <img src={item.url} alt={item.file.name} />
                  <span className="tools-thumb-index">{idx + 1}</span>
                </div>
                <div className="tools-thumb-info">
                  <span className="tools-thumb-name" title={item.file.name}>
                    {item.file.name}
                  </span>
                  <span className="measured">
                    {item.width > 0 ? `${item.width}×${item.height} · ` : ""}
                    {formatBytes(item.file.size)}
                  </span>
                </div>
                <div className="tools-thumb-controls">
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={idx === 0}
                    aria-label={`Move ${item.file.name} earlier`}
                    onClick={() => moveItem(idx, -1)}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    disabled={idx === items.length - 1}
                    aria-label={`Move ${item.file.name} later`}
                    onClick={() => moveItem(idx, 1)}
                  >
                    →
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    aria-label={`Remove ${item.file.name}`}
                    onClick={() => removeItem(item.id)}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type LoadedPdf = {
  name: string;
  size: number;
  pageCount: number;
  bytes: Uint8Array;
};

function SplitPdfTool(): React.JSX.Element {
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const [mode, setMode] = useState<"ranges" | "every-page">("ranges");
  const [rangeText, setRangeText] = useState<string>("");
  const [separateFiles, setSeparateFiles] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [status, setStatus] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [dragOver, setDragOver] = useState<boolean>(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const parsedRanges = useMemo(() => {
    if (!pdf || mode !== "ranges") return null;
    return parsePageRanges(rangeText, pdf.pageCount);
  }, [pdf, mode, rangeText]);

  const selectedSet = useMemo(() => {
    if (!parsedRanges?.ok) return new Set<number>();
    return new Set(parsedRanges.uniquePages);
  }, [parsedRanges]);

  async function loadPdfFile(file: File | undefined) {
    if (!file) return;
    setError("");
    setStatus("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: false });
      const pageCount = doc.getPageCount();
      setPdf({ name: file.name, size: file.size, pageCount, bytes });
      setRangeText(pageCount > 1 ? `1-${pageCount}` : "1");
    } catch (err) {
      setPdf(null);
      setError(`Could not open PDF: ${String(err)}`);
    }
  }

  function togglePage(pageNum: number) {
    if (!pdf) return;
    const next = new Set(selectedSet);
    if (next.has(pageNum)) next.delete(pageNum);
    else next.add(pageNum);
    setRangeText(formatPagesAsRanges([...next]));
    setStatus("");
  }

  async function handleSplit() {
    if (!pdf || busy) return;
    setBusy(true);
    setError("");
    setStatus("Splitting PDF…");
    try {
      const srcDoc = await PDFDocument.load(pdf.bytes);
      const baseName = stripExt(pdf.name);

      if (mode === "every-page") {
        for (let p = 1; p <= pdf.pageCount; p++) {
          const out = await PDFDocument.create();
          const [copied] = await out.copyPages(srcDoc, [p - 1]);
          out.addPage(copied);
          const outBytes = await out.save();
          downloadPdfBytes(outBytes, `${baseName}-page-${p}.pdf`);
        }
        setStatus(`Exported ${pdf.pageCount} separate PDF files.`);
      } else {
        const res = parsePageRanges(rangeText, pdf.pageCount);
        if (!res.ok) {
          setError(res.error);
          setStatus("");
          return;
        }
        if (separateFiles) {
          for (let i = 0; i < res.groups.length; i++) {
            const group = res.groups[i];
            const out = await PDFDocument.create();
            const copied = await out.copyPages(
              srcDoc,
              group.map((p) => p - 1)
            );
            for (const page of copied) out.addPage(page);
            const outBytes = await out.save();
            const label =
              group.length === 1 ? `p${group[0]}` : `p${group[0]}-${group[group.length - 1]}`;
            downloadPdfBytes(outBytes, `${baseName}-${label}.pdf`);
          }
          setStatus(`Exported ${res.groups.length} PDF ${res.groups.length === 1 ? "file" : "files"}.`);
        } else {
          const out = await PDFDocument.create();
          const copied = await out.copyPages(
            srcDoc,
            res.uniquePages.map((p) => p - 1)
          );
          for (const page of copied) out.addPage(page);
          const outBytes = await out.save();
          const outName = `${baseName}-split.pdf`;
          downloadPdfBytes(outBytes, outName);
          setStatus(
            `Saved ${outName} (${res.uniquePages.length} ${res.uniquePages.length === 1 ? "page" : "pages"}, ${formatBytes(outBytes.byteLength)})`
          );
        }
      }
    } catch (err) {
      setError(`Could not split PDF: ${String(err)}`);
      setStatus("");
    } finally {
      setBusy(false);
    }
  }

  const canSplit =
    Boolean(pdf) &&
    !busy &&
    (mode === "every-page" || Boolean(parsedRanges?.ok));

  return (
    <div className="tool-panel">
      <header className="tool-header">
        <div>
          <h1>Split PDF</h1>
          <p className="tool-subtitle">Extract specific pages or split a PDF into separate files locally.</p>
        </div>
        <div className="tool-actions">
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,application/pdf"
            hidden
            onChange={(e) => {
              void loadPdfFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
            {pdf ? "Change PDF" : "Choose PDF"}
          </button>
          {pdf && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setPdf(null);
                setRangeText("");
                setStatus("");
                setError("");
              }}
            >
              Clear
            </button>
          )}
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canSplit}
            onClick={() => void handleSplit()}
          >
            {busy ? "Splitting…" : "Split & Save"}
          </button>
        </div>
      </header>

      <div className="tool-body">
        {!pdf ? (
          <div
            className="tools-dropzone"
            data-drag={dragOver || undefined}
            onClick={() => fileRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void loadPdfFile(e.dataTransfer.files?.[0]);
            }}
          >
            <strong>Drop a PDF file here</strong> or click to browse
          </div>
        ) : (
          <>
            <div className="tools-options-bar tools-options-bar--between">
              <div className="tools-pdf-meta">
                <strong>{pdf.name}</strong>
                <span className="measured">
                  {pdf.pageCount} {pdf.pageCount === 1 ? "page" : "pages"} · {formatBytes(pdf.size)}
                </span>
              </div>
              <div className="tools-mode-tabs" role="group" aria-label="Split mode">
                <button
                  type="button"
                  className={mode === "ranges" ? "btn btn--small btn--primary" : "btn btn--small"}
                  onClick={() => setMode("ranges")}
                >
                  Pages / ranges
                </button>
                <button
                  type="button"
                  className={mode === "every-page" ? "btn btn--small btn--primary" : "btn btn--small"}
                  onClick={() => setMode("every-page")}
                >
                  Every page
                </button>
              </div>
            </div>

            {mode === "ranges" && (
              <>
                <div className="tools-options-bar">
                  <label className="tool-inline-field tool-inline-field--grow">
                    <span>Pages / ranges</span>
                    <input
                      type="text"
                      value={rangeText}
                      placeholder="e.g. 1-3, 5, 7-8"
                      onChange={(e) => {
                        setRangeText(e.target.value);
                        setStatus("");
                      }}
                    />
                  </label>
                  <label className="tool-check">
                    <input
                      type="checkbox"
                      checked={separateFiles}
                      onChange={(e) => setSeparateFiles(e.target.checked)}
                    />
                    <span>Separate PDF per range</span>
                  </label>
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => setRangeText(pdf.pageCount > 1 ? `1-${pdf.pageCount}` : "1")}
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => setRangeText("")}
                  >
                    Clear selection
                  </button>
                </div>

                {parsedRanges && !parsedRanges.ok && rangeText.trim() !== "" && (
                  <div className="tools-banner tools-banner--bad" role="alert">
                    {parsedRanges.error}
                  </div>
                )}

                <div className="tools-page-grid" role="group" aria-label="PDF pages">
                  {Array.from({ length: pdf.pageCount }, (_, i) => i + 1).map((pageNum) => {
                    const picked = selectedSet.has(pageNum);
                    return (
                      <button
                        key={pageNum}
                        type="button"
                        className="tools-page-tile"
                        aria-pressed={picked}
                        data-picked={picked || undefined}
                        onClick={() => togglePage(pageNum)}
                      >
                        <span>Page {pageNum}</span>
                        {picked && <span className="tools-page-check" aria-hidden="true">✓</span>}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {mode === "every-page" && (
              <div className="tools-banner">
                Every page (1–{pdf.pageCount}) will be exported as its own PDF file.
              </div>
            )}
          </>
        )}

        {error && (
          <div className="tools-banner tools-banner--bad" role="alert">
            {error}
          </div>
        )}
        {status && !error && <div className="tools-banner tools-banner--ok" role="status">{status}</div>}
      </div>
    </div>
  );
}

export function ToolsView(): React.JSX.Element {
  const [activeTool, setActiveTool] = useState<ToolId>(loadActiveTool);

  function selectTool(id: ToolId) {
    setActiveTool(id);
    try {
      localStorage.setItem(ACTIVE_TOOL_KEY, id);
    } catch {
      // storage unavailable
    }
  }

  const categories: ("Data" | "PDF")[] = ["Data", "PDF"];

  return (
    <div className="tools-layout">
      <aside className="tools-sidebar" aria-label="Tools list">
        <div className="tools-sidebar-head">
          <div className="tools-sidebar-title">Tools</div>
          <div className="tools-sidebar-sub">Local utilities</div>
        </div>
        <nav className="tools-sidebar-list">
          {categories.map((cat) => (
            <div key={cat} className="tools-sidebar-group">
              <div className="tools-sidebar-cat">{cat}</div>
              {TOOLS.filter((t) => t.category === cat).map((tool) => {
                const current = activeTool === tool.id;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    className="tools-nav-btn"
                    aria-current={current ? "page" : undefined}
                    data-current={current || undefined}
                    onClick={() => selectTool(tool.id)}
                  >
                    <span className="tools-nav-label">{tool.label}</span>
                    <span className="tools-nav-desc">{tool.description}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      <section className="tools-canvas" aria-label="Tool workspace">
        {activeTool === "json-prettier" && <JsonPrettierTool />}
        {activeTool === "image-to-pdf" && <ImageToPdfTool />}
        {activeTool === "split-pdf" && <SplitPdfTool />}
      </section>
    </div>
  );
}
