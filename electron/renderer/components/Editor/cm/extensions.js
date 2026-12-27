// cm/extensions.js — plain CodeMirror extensions (@uiw basicSetup={false}).
//
// Fixed sensible set; only a few flags come from settings (theme, font,
// tabSize, indentUnit, lineNumbers, lineWrapping, autocompletion,
// tabAcceptsCompletion, vim, snippets). No LSP, lint, custom highlights,
// or whitespace-dots — you get whatever the language package provides.
// Find = CodeMirror's built-in search panel (openSearchPanel);
// Tab = accept suggestion (when open), otherwise indent.

import { EditorState, Prec } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightActiveLine,
  keymap,
  ViewPlugin,
} from "@codemirror/view";
import {
  history,
  historyKeymap,
  defaultKeymap,
  toggleComment,
  deleteLine,
  moveLineUp,
  moveLineDown,
  addCursorAbove,
  addCursorBelow,
} from "@codemirror/commands";
import {
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
} from "@codemirror/language";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  acceptCompletion,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap, selectNextOccurrence } from "@codemirror/search";
import { vim } from "@replit/codemirror-vim";
import { vscodeDark, vscodeLight } from "@uiw/codemirror-theme-vscode";
import { oneDark } from "@codemirror/theme-one-dark";
import { getSnippetCompletionSource } from "./snippets.js";
import {
  minimapExtension,
  indentGuidesExtension,
  bracketColorExtension,
  whitespaceExtension,
  typographyExtension,
} from "./visual.js";
import { linksExtension } from "./goto.js";
import { colorDecoratorExtension, supportsColorDecorators } from "./colors.js";
import { emmetExtension } from "./emmet.js";
import { gitGutterExtension } from "./gitgutter.js";
import { buildEditorKeymap } from "./keybindings.js";
import { breakpointGutterExtension } from "./breakpoints.js";

export const themeExtensionFor = (theme) => {
  if (theme === "light") return vscodeLight;
  if (theme === "oneDark") return oneDark;
  return vscodeDark; // "dark" default
};

// CodeMirror's a11y "tab focus mode": pressing Escape (e.g. to dismiss the
// completion popup) makes the next 2 seconds of Tab do nothing — no accept,
// no indent. That reads as broken suggestions, so clear the window as soon as
// Tab is pressed and let the normal Tab keymap run.
const tabAfterEscapeGuard = ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.onKeyDown = (event) => {
      if (event.key !== "Tab") return;
      try {
        const input = this.view.inputState;
        if (input && input.tabFocusMode > 0 && Date.now() <= input.tabFocusMode) input.tabFocusMode = -1;
      } catch {}
    };
    view.contentDOM.addEventListener("keydown", this.onKeyDown, true);
  }
  destroy() {
    this.view.contentDOM.removeEventListener("keydown", this.onKeyDown, true);
  }
});

const withMonoFallback = (f) => {
  const s = String(f || "").trim();
  if (!s) return s;
  return /monospace/i.test(s) ? s : `${s}, monospace`;
};

export const buildCmExtensions = ({ settings, languageSupport = [], languageId = "plaintext", getPath = null }) => {
  const s = settings || {};
  const ext = [];

  // ── Theme + font ──
  ext.push(themeExtensionFor(s.theme));
  try {
    const fs = Number.isFinite(s.fontSize) ? Math.min(32, Math.max(8, s.fontSize)) : 14;
    const ff = withMonoFallback(s.fontFamily || 'Consolas, "Courier New", monospace');
    ext.push(EditorView.theme({
      "&": { fontSize: `${fs}px` },
      ".cm-content, .cm-gutters": { fontFamily: ff },
      ".cm-scroller": { fontFamily: ff },
    }));
  } catch {}

  // ── Tab size + indent unit ──
  try {
    const ts = Number.isFinite(s.tabSize) ? Math.min(8, Math.max(1, s.tabSize)) : 2;
    ext.push(EditorState.tabSize.of(ts));
  } catch {}
  try {
    ext.push(indentUnit.of(typeof s.indentUnit === "string" && s.indentUnit ? s.indentUnit : "  "));
  } catch {}

  // ── Language ──
  if (Array.isArray(languageSupport) && languageSupport.length) ext.push(...languageSupport);

  // ── Visual helpers (each is a no-op when its setting is off) ──
  try { ext.push(typographyExtension(s)); } catch {}
  if (s.minimap !== false) { try { ext.push(minimapExtension()); } catch {} }
  if (s.indentGuides !== false) { try { ext.push(...indentGuidesExtension()); } catch {} }
  if (s.bracketPairColorization !== false) { try { ext.push(bracketColorExtension()); } catch {} }
  if (s.highlightWhitespace) { try { ext.push(whitespaceExtension()); } catch {} }
  if (s.colorDecorators !== false && supportsColorDecorators(languageId)) {
    try { ext.push(colorDecoratorExtension(languageId)); } catch {}
  }
  try { ext.push(...linksExtension()); } catch {}
  if (s.gitGutter !== false) { try { ext.push(gitGutterExtension()); } catch {} }

  // ── Gutter / view (lineNumbers + wrapping from settings, rest fixed on) ──
  if (getPath) { try { ext.push(...breakpointGutterExtension(getPath)); } catch {} }
  if (s.lineNumbers !== false) ext.push(lineNumbers());
  ext.push(highlightActiveLineGutter());
  ext.push(highlightSpecialChars());
  ext.push(drawSelection());
  ext.push(dropCursor());
  ext.push(rectangularSelection());
  ext.push(crosshairCursor());
  ext.push(highlightActiveLine());
  try { ext.push(highlightSelectionMatches()); } catch {}

  // ── Editing ──
  ext.push(EditorState.allowMultipleSelections.of(true));
  ext.push(indentOnInput());
  try { ext.push(syntaxHighlighting(defaultHighlightStyle, { fallback: true })); }
  catch { ext.push(syntaxHighlighting(defaultHighlightStyle)); }
  ext.push(bracketMatching());
  ext.push(foldGutter());
  if (s.autocompletion !== false) {
    ext.push(autocompletion());
    // Snippets are added alongside the language package's completions —
    // do NOT use `override`; it replaces the languageData sources
    // (console./import completions then disappeared).
    const snippetSource = s.snippets ? getSnippetCompletionSource(languageId) : null;
    if (snippetSource) ext.push(EditorState.languageData.of(() => [{ autocomplete: snippetSource }]));
  }
  if (s.vim) ext.push(vim());
  ext.push(closeBrackets());
  ext.push(history());
  if (s.lineWrapping !== false) ext.push(EditorView.lineWrapping);

  // ── Base search (built-in panel + F3 + gotoLine state) ──
  try { ext.push(search()); } catch {}

  // ── Keymaps, flattened into one ──
  ext.push(keymap.of([
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    ...foldKeymap,
    ...completionKeymap,
    ...closeBracketsKeymap,
  ]));

  // ── Tab: accept when a suggestion is open, else return false and fall through to
  // normal indent — both jobs on one key. Prec.high is required,
  // otherwise the default indent keymap wins. (Toggled via the tabAcceptsCompletion
  // flag. NOTE: call acceptCompletion directly — do not add a wrapper; a wrapper
  // resets the interaction timestamp and makes accept fail.)
  if (s.tabAcceptsCompletion !== false) {
    ext.push(Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])));
  }
  try { ext.push(tabAfterEscapeGuard); } catch {}

  // ── Custom keys (VS Code-style: comment / multi-cursor / delete / move line) ──
  ext.push(keymap.of([
    { key: "Mod-/", run: toggleComment },
    { key: "Mod-d", run: selectNextOccurrence },
    { key: "Mod-Shift-k", run: deleteLine },
    { key: "Ctrl-Alt-ArrowUp", run: addCursorAbove },
    { key: "Ctrl-Alt-ArrowDown", run: addCursorBelow },
    { key: "Alt-ArrowUp", run: moveLineUp },
    { key: "Alt-ArrowDown", run: moveLineDown },
  ]));

  // ── User-editable editor keybindings (settings.keybindings) ──
  try { ext.push(...buildEditorKeymap(s.keybindings, getPath)); } catch {}

  // Emmet gets the last word on Tab (abbreviation expand) — when no Emmet
  // abbreviation is active its handler returns false and Tab falls through
  // to the acceptCompletion / indent handling above.
  if (s.emmet !== false) {
    try { ext.push(...emmetExtension(languageId)); } catch {}
  }

  return ext;
};
