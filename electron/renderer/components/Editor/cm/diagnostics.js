// cm/diagnostics.js — Lezer syntax errors → Problems panel markers.
//
// No LSP or lint package: every language package already ships a Lezer
// parser, which produces ⚠ (isError) nodes on invalid code. We pick up
// those nodes and publish them on the `codemirror:diagnostics` event —
// the Problems panel listens on this contract:
//   { path, markers: [{ path, message, severity:8, startLineNumber, startColumn, source }] }
// Empty markers = clear that file's entry. No new npm dep needed:
// syntaxTree comes from @codemirror/language, and iteration is Tree's own method.

import { syntaxTree } from "@codemirror/language";

const MAX_MARKERS = 50;
const MAX_DOC = 600000; // larger files → skip lint (perf)

export const collectSyntaxDiagnostics = (view) => {
  const markers = [];
  try {
    if (!view?.state) return markers;
    const doc = view.state.doc;
    if (!doc || doc.length === 0 || doc.length > MAX_DOC) return markers;
    let tree = null;
    try { tree = syntaxTree(view.state); } catch { return markers; }
    if (!tree) return markers;
    const errs = [];
    try {
      tree.iterate({
        enter(n) {
          try {
            if (n?.type?.isError && errs.length < 200) {
              errs.push({ from: n.from, to: n.to });
            }
          } catch {}
        },
      });
    } catch { return markers; }
    if (!errs.length) return markers;
    // Keep only the outermost nested error nodes (less spam on half-typed lines).
    const outer = errs.filter(
      (e, i) => !errs.some((o, j) => j !== i && o.from <= e.from && o.to >= e.to && (o.from < e.from || o.to > e.to)),
    );
    for (const e of outer.slice(0, MAX_MARKERS)) {
      try {
        const at = Math.max(0, Math.min(e.from, doc.length));
        const line = doc.lineAt(at);
        const col = at - line.from + 1;
        const snippet = String(line.text || "").trim().slice(0, 80);
        markers.push({
          message: snippet ? `Syntax error near '${snippet}'` : "Syntax error",
          severity: 8,
          startLineNumber: line.number,
          startColumn: Math.max(1, col),
          source: "syntax",
        });
      } catch {}
    }
  } catch {}
  return markers;
};

// ── LSP diagnostics (from the language servers) ─────────────────────────────
// Kept per path and merged with the Lezer syntax markers, so a syntax re-lint
// never clears the language server's diagnostics (and the other way round).
const lspByPath = new Map();
const LSP_SEVERITY = { 1: 8, 2: 4, 3: 2, 4: 1 };

export const lspMarkersFromDiagnostics = (diagnostics = []) => {
  const out = [];
  for (const d of Array.isArray(diagnostics) ? diagnostics : []) {
    try {
      const start = d?.range?.start || {};
      const end = d?.range?.end || start;
      out.push({
        message: String(d?.message || "Problem").slice(0, 600),
        severity: LSP_SEVERITY[d?.severity] || 8,
        startLineNumber: (Number.isFinite(start.line) ? start.line : 0) + 1,
        startColumn: (Number.isFinite(start.character) ? start.character : 0) + 1,
        endLineNumber: (Number.isFinite(end.line) ? end.line : start.line || 0) + 1,
        endColumn: (Number.isFinite(end.character) ? end.character : start.character || 0) + 1,
        source: d?.source || "lsp",
      });
    } catch {}
    if (out.length >= 500) break;
  }
  return out;
};

const mergeMarkers = (syntax = [], lsp = []) => {
  const seen = new Set();
  const out = [];
  for (const m of [...(lsp || []), ...(syntax || [])]) {
    const k = `${m.startLineNumber}:${m.startColumn}:${m.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
};

let lastSyntaxByPath = new Map();

const emit = (path) => {
  try {
    if (!path) return;
    const merged = mergeMarkers(lastSyntaxByPath.get(path) || [], lspByPath.get(path) || []);
    window.dispatchEvent(new CustomEvent("codemirror:diagnostics", { detail: { path, markers: merged } }));
  } catch {}
};

// Send to the Problems panel (path is also on the marker — the panel reads both).
export const publishDiagnostics = (path, markers) => {
  try {
    if (!path) return;
    const list = (Array.isArray(markers) ? markers : []).map((m) => ({ ...m, path }));
    if (list.length) lastSyntaxByPath.set(path, list);
    else lastSyntaxByPath.delete(path);
    emit(path);
  } catch {}
};

// Publish diagnostics from a language server for one file path.
export const publishLspDiagnostics = (path, diagnostics) => {
  try {
    if (!path) return;
    const markers = lspMarkersFromDiagnostics(diagnostics).map((m) => ({ ...m, path }));
    if (markers.length) lspByPath.set(path, markers);
    else lspByPath.delete(path);
    emit(path);
  } catch {}
};

// Forget everything for a path (file closed).
export const clearLspDiagnostics = (path) => {
  try {
    if (!path) return;
    lspByPath.delete(path);
    lastSyntaxByPath.delete(path);
    window.dispatchEvent(new CustomEvent("codemirror:diagnostics", { detail: { path, markers: [] } }));
  } catch {}
};
