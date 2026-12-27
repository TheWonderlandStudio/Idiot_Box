// cm/colors.js — colour swatches + colour picker for CSS/web colour values.
//
// Scans the visible lines for hex, rgb()/rgba(), hsl()/hsla() values and (in
// style languages) CSS named colours. Each colour gets a small swatch after
// it. Click the swatch to open the native system colour picker; the chosen
// colour replaces the token in the document with the same style (hex stays
// hex, rgb() stays rgb(), ...). The edit is a normal editor transaction, so it
// is undoable and marks the file dirty.

import { Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  NAMED_COLORS, parseHex, parseColor, formatColor, toHex6, toRgbaCss,
} from "./colorMath.js";

const STYLE_LANG_RE = /^(css|scss|less|sass|stylus)$/i;
const WEB_LANG_RE = /^(css|scss|less|sass|stylus|html|xml|javascript|jsx|typescript|tsx|json|php)$/i;

// Show swatches in style files and in web files that carry colours
// (HTML/Vue/Svelte/Astro, JS/TS/JSX/TSX, JSON, SVG/XML, PHP).
export const supportsColorDecorators = (languageId) => WEB_LANG_RE.test(String(languageId || ""));

// One pass over the viewport text: hex → rgb()/hsl() → words (named colours).
const TOKEN_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|\b(?:rgba?|hsla?)\(\s*[^()\n]{1,90}\)|\b[A-Za-z]{3,20}\b/g;

const trimStartLen = (s) => s.length - s.replace(/^\s+/, "").length;

function looksLikeComment(tree, pos) {
  if (!tree) return false;
  try {
    for (let n = tree.resolveInner(pos, 1); n; n = n.parent) {
      const name = String(n.type?.name || n.name || "");
      if (/comment/i.test(name)) return true;
      if (n.type?.isTop) break;
    }
  } catch {}
  return false;
}

// Style languages: is this token a value, not a selector / property / id?
function styleValueContext(before, after) {
  const next = after.slice(trimStartLen(after));
  if (next[0] === ":") return false; // pseudo-selector or property name
  const term = /[;{}]/.exec(after);
  if (term && term[0] === "{") return false; // selector ("#abc {" / "#abc, #def {")
  const blockStart = Math.max(before.lastIndexOf("{"), before.lastIndexOf("}"), before.lastIndexOf(";"));
  const seg = before.slice(blockStart + 1);
  if (seg.includes(":")) return true;
  // Multi-line function value, e.g. linear-gradient(\n #fff, ...
  const opens = (before.match(/\(/g) || []).length;
  const closes = (before.match(/\)/g) || []).length;
  return opens > closes;
}

// Non-style web files: reject private fields, entities, href/src/id values.
function webHexContext(before) {
  const prev = before[before.length - 1] || "";
  if (/[\w.&]/.test(prev)) return false;
  if (/(?:^|[\s<])(?:href|src|xlink:href|id|for|name|url)\s*=\s*["']?$/i.test(before)) return false;
  if (/url\(\s*["']?$/i.test(before)) return false;
  return true;
}

// Style languages: named colour must be in a declaration value, not a word
// that is part of an identifier, class, variable or function.
function namedColorContext(before, after) {
  const prev = before[before.length - 1] || "";
  if (/[-.#@$%&\\]/.test(prev)) return false;
  if (/(?:url|var|attr)\(\s*["']?$/i.test(before)) return false;
  const next = after.slice(trimStartLen(after));
  if (next[0] === ":" || next[0] === "-" || next[0] === "." || next[0] === "(") return false;
  const blockStart = Math.max(before.lastIndexOf("{"), before.lastIndexOf("}"), before.lastIndexOf(";"));
  return before.slice(blockStart + 1).includes(":");
}

// ── Native colour picker (one at a time) ────────────────────────────────────
let activePicker = null;

function closePicker() {
  if (!activePicker) return;
  const p = activePicker;
  activePicker = null;
  try { p.cleanup(); } catch {}
  try { p.input.remove(); } catch {}
}

// Opens the system colour picker (HTML color input) at the swatch. The chosen
// colour is written when the picker is confirmed; alpha is kept from the token.
function openColorPicker(view, token, anchor) {
  closePicker();
  const parsed = parseColor(token.raw);
  if (!parsed) return;

  const input = document.createElement("input");
  input.type = "color";
  input.className = "ibx-color-native";
  input.tabIndex = -1;
  input.value = toHex6(parsed);
  input.setAttribute("aria-label", `Pick colour ${token.raw}`);

  const commit = () => {
    const c = parseHex(input.value);
    if (!c) return;
    const next = formatColor({ ...c, a: parsed.a }, parsed);
    const { from, to } = token;
    if (view.state.sliceDoc(from, to) !== token.raw) return;
    view.dispatch({
      changes: { from, to, insert: next },
      selection: { anchor: from + next.length },
      userEvent: "input.color",
      scrollIntoView: false,
    });
  };

  let focusTimer = 0;
  const onOutside = (event) => {
    if (event.target === input) return;
    closePicker();
  };
  // When the native dialog closes without a change, the window gets focus back.
  const onFocus = () => {
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      if (activePicker?.input === input) { closePicker(); view.focus(); }
    }, 200);
  };

  input.addEventListener("change", () => {
    commit();
    closePicker();
    view.focus();
  });

  document.body.appendChild(input);
  activePicker = {
    input,
    cleanup: () => {
      clearTimeout(focusTimer);
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("resize", closePicker);
    },
  };
  document.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("focus", onFocus);
  window.addEventListener("resize", closePicker);

  // Anchor the native dialog at the swatch.
  const rect = anchor.getBoundingClientRect();
  input.style.left = `${Math.round(rect.left)}px`;
  input.style.top = `${Math.round(rect.bottom)}px`;
  try {
    if (typeof input.showPicker === "function") input.showPicker();
    else input.click();
  } catch {
    // showPicker needs a direct user gesture; the input stays for a click.
  }
}

// ── Swatch widget ───────────────────────────────────────────────────────────
class SwatchWidget extends WidgetType {
  constructor(token) { super(); this.token = token; }
  eq(other) {
    return other.token.raw === this.token.raw &&
      other.token.from === this.token.from &&
      other.token.to === this.token.to;
  }
  toDOM(view) {
    const span = document.createElement("span");
    span.className = "ibx-color-swatch";
    span.style.setProperty("--ibx-c", toRgbaCss(this.token.rgba));
    span.title = `Pick colour: ${this.token.raw}`;
    span.setAttribute("role", "button");
    span.setAttribute("aria-label", `Pick colour ${this.token.raw}`);
    span.addEventListener("mousedown", (event) => event.preventDefault());
    span.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openColorPicker(view, this.token, span);
    });
    return span;
  }
  ignoreEvent() { return true; }
}

// ── Viewport scan → swatch decorations ──────────────────────────────────────
function buildDecorations(view, style) {
  const builder = new RangeSetBuilder();
  try {
    const { from, to } = view.viewport;
    const text = view.state.doc.sliceString(from, to);
    const docLen = view.state.doc.length;
    let tree = null;
    try { tree = syntaxTree(view.state); } catch {}
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(text)) !== null) {
      const raw = m[0];
      const start = from + m.index;
      const end = start + raw.length;
      let kind = null;
      if (raw[0] === "#") kind = "hex";
      else if (/^(?:rgba?|hsla?)\(/i.test(raw)) kind = /^rgb/i.test(raw) ? "rgb" : "hsl";
      else if (style) kind = "named";
      else continue;
      const color = parseColor(raw);
      if (!color) continue;
      if (looksLikeComment(tree, start)) continue;

      const before = () => view.state.doc.sliceString(Math.max(0, start - 400), start);
      const after = () => view.state.doc.sliceString(end, Math.min(docLen, end + 400));
      if (kind === "hex") {
        if (style) {
          if (!styleValueContext(before(), after())) continue;
        } else if (!webHexContext(before())) continue;
      } else if (kind === "named") {
        if (!NAMED_COLORS[raw.toLowerCase()]) continue;
        if (!namedColorContext(before(), after())) continue;
      }

      const token = { raw, from: start, to: end, format: color.format, rgba: color };
      builder.add(end, end, Decoration.widget({ widget: new SwatchWidget(token), side: 1 }));
    }
  } catch {}
  return builder.finish();
}

// One shared plugin class per language group (style rules vs web rules).
const pluginCache = new Map();

export const colorDecoratorExtension = (languageId = "") => {
  const style = STYLE_LANG_RE.test(String(languageId || ""));
  const key = style ? "style" : "web";
  if (!pluginCache.has(key)) {
    pluginCache.set(key, ViewPlugin.fromClass(class {
      constructor(view) { this.decorations = buildDecorations(view, style); }
      update(u) {
        if (u.docChanged || u.viewportChanged) {
          closePicker();
          this.decorations = buildDecorations(u.view, style);
        }
      }
      destroy() { closePicker(); }
    }, { decorations: (v) => v.decorations }));
  }
  return pluginCache.get(key);
};
