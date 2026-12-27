// cm/languages.js — language + CodeMirror syntax support from extension/filename.
//
// Plain mapping: file extension (or well-known filename) -> canonical id ->
// language extension. Modern grammars come from the @codemirror/lang-* packages;
// extra languages (Go, Ruby, Shell, PowerShell, …) come from the official
// @codemirror/legacy-modes stream parsers. Rich LSP features (completion, hover,
// diagnostics, go-to-definition) are added separately in ./lsp.js.

import { StreamLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { php } from "@codemirror/lang-php";
import { rust } from "@codemirror/lang-rust";
import { markdown } from "@codemirror/lang-markdown";
import { sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";

// Legacy stream modes (syntax highlighting for many more languages).
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { go } from "@codemirror/legacy-modes/mode/go";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { r } from "@codemirror/legacy-modes/mode/r";
import { julia } from "@codemirror/legacy-modes/mode/julia";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { haskell } from "@codemirror/legacy-modes/mode/haskell";
import { erlang } from "@codemirror/legacy-modes/mode/erlang";
import { clojure } from "@codemirror/legacy-modes/mode/clojure";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { http } from "@codemirror/legacy-modes/mode/http";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { pascal } from "@codemirror/legacy-modes/mode/pascal";
import { fortran } from "@codemirror/legacy-modes/mode/fortran";
import { vb } from "@codemirror/legacy-modes/mode/vb";
import { tcl } from "@codemirror/legacy-modes/mode/tcl";
import { scheme } from "@codemirror/legacy-modes/mode/scheme";
import { crystal } from "@codemirror/legacy-modes/mode/crystal";
import { d } from "@codemirror/legacy-modes/mode/d";
import { elm } from "@codemirror/legacy-modes/mode/elm";
import { haxe } from "@codemirror/legacy-modes/mode/haxe";
import { octave } from "@codemirror/legacy-modes/mode/octave";
import { stylus } from "@codemirror/legacy-modes/mode/stylus";
import { pug } from "@codemirror/legacy-modes/mode/pug";
import { jinja2 } from "@codemirror/legacy-modes/mode/jinja2";
import { wast } from "@codemirror/legacy-modes/mode/wast";
import { verilog } from "@codemirror/legacy-modes/mode/verilog";
import { vhdl } from "@codemirror/legacy-modes/mode/vhdl";

const LEGACY_MODES = {
  shell, dockerfile: dockerFile, go, ruby, lua, perl, r, julia, swift, toml,
  properties, protobuf, haskell, erlang, clojure, groovy, powershell: powerShell,
  diff, http, nginx, cmake, pascal, fortran, vb, tcl, scheme, crystal, d, elm,
  haxe, octave, stylus, pug, jinja2, wast, verilog, vhdl,
};

export const CM_LANG_IDS = [
  "plaintext", "javascript", "jsx", "typescript", "tsx", "json",
  "html", "css", "python", "java", "cpp", "php", "rust",
  "markdown", "mdx", "sql", "xml", "yaml",
  "shell", "powershell", "dockerfile", "go", "ruby", "lua", "perl", "r",
  "julia", "swift", "toml", "properties", "protobuf", "haskell", "erlang",
  "clojure", "groovy", "diff", "http", "nginx", "cmake", "pascal", "fortran",
  "vb", "tcl", "scheme", "crystal", "d", "elm", "haxe", "octave", "stylus",
  "pug", "jinja2", "wast", "verilog", "vhdl",
];

const EXT_MAP = {
  js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "jsx", ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  json: "json", jsonc: "json", ipynb: "json",
  html: "html", htm: "html", vue: "html", svelte: "html", astro: "html",
  css: "css", scss: "css", sass: "css", less: "css",
  py: "python", pyw: "python",
  java: "java",
  c: "cpp", h: "cpp", cpp: "cpp", hpp: "cpp", cc: "cpp", cxx: "cpp", ino: "cpp",
  php: "php",
  rs: "rust",
  md: "markdown", markdown: "markdown", mdown: "markdown", mdx: "mdx",
  sql: "sql",
  xml: "xml", xsl: "xml", svg: "xml",
  yaml: "yaml", yml: "yaml",
  sh: "shell", bash: "shell", zsh: "shell", ksh: "shell",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  go: "go",
  rb: "ruby", gemspec: "ruby", rake: "ruby",
  lua: "lua",
  pl: "perl", pm: "perl",
  r: "r",
  jl: "julia",
  swift: "swift",
  toml: "toml",
  ini: "properties", cfg: "properties", conf: "properties", properties: "properties",
  proto: "protobuf",
  hs: "haskell",
  erl: "erlang", hrl: "erlang",
  clj: "clojure", cljs: "clojure", cljc: "clojure", edn: "clojure",
  groovy: "groovy", gradle: "groovy",
  diff: "diff", patch: "diff",
  http: "http",
  cmake: "cmake",
  pas: "pascal", pp: "pascal",
  f: "fortran", f90: "fortran", f95: "fortran", f03: "fortran",
  vb: "vb",
  tcl: "tcl",
  scm: "scheme", ss: "scheme",
  cr: "crystal",
  d: "d",
  elm: "elm",
  hx: "haxe",
  m: "octave", matlab: "octave",
  styl: "stylus",
  pug: "pug", jade: "pug",
  j2: "jinja2", jinja: "jinja2", jinja2: "jinja2",
  wat: "wast", wast: "wast",
  v: "verilog", vh: "verilog", sv: "verilog",
  vhd: "vhdl", vhdl: "vhdl",
};

const FILENAME_MAP = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  "cmakelists.txt": "cmake",
  "nginx.conf": "nginx",
  makefile: "plaintext", gnumakefile: "plaintext", jenkinsfile: "plaintext",
  vagrantfile: "plaintext", gemfile: "ruby", rakefile: "ruby",
};

const DISPLAY_NAMES = {
  plaintext: "Plain Text", javascript: "JavaScript", jsx: "JavaScript React",
  typescript: "TypeScript", tsx: "TypeScript React", json: "JSON",
  html: "HTML", css: "CSS", python: "Python", java: "Java", cpp: "C++",
  php: "PHP", rust: "Rust", markdown: "Markdown", mdx: "MDX", sql: "SQL",
  xml: "XML", yaml: "YAML",
  shell: "Shell Script", powershell: "PowerShell", dockerfile: "Dockerfile",
  go: "Go", ruby: "Ruby", lua: "Lua", perl: "Perl", r: "R", julia: "Julia",
  swift: "Swift", toml: "TOML", properties: "Properties / INI",
  protobuf: "Protocol Buffers", haskell: "Haskell", erlang: "Erlang",
  clojure: "Clojure", groovy: "Groovy", diff: "Diff", http: "HTTP",
  nginx: "Nginx", cmake: "CMake", pascal: "Pascal", fortran: "Fortran",
  vb: "Visual Basic", tcl: "Tcl", scheme: "Scheme", crystal: "Crystal",
  d: "D", elm: "Elm", haxe: "Haxe", octave: "Octave / MATLAB",
  stylus: "Stylus", pug: "Pug", jinja2: "Jinja2", wast: "WebAssembly",
  verilog: "Verilog / SystemVerilog", vhdl: "VHDL",
};

const baseName = (p) => { try { return String(p || "").split(/[\\/]/).pop() || ""; } catch { return ""; } };
const extOf = (p) => {
  try {
    const b = baseName(p);
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(i + 1).toLowerCase() : "";
  } catch { return ""; }
};

// filePath -> canonical id (unknown -> plaintext).
export const resolveCmLanguage = (filePath) => {
  const base = baseName(filePath).toLowerCase();
  if (base && FILENAME_MAP[base]) return FILENAME_MAP[base];
  for (const [k, v] of Object.entries(FILENAME_MAP)) {
    if (base === k || base.startsWith(k + ".")) return v;
  }
  const e = extOf(filePath);
  if (e && EXT_MAP[e]) return EXT_MAP[e];
  return "plaintext";
};

export const displayNameFor = (cmId) => DISPLAY_NAMES[cmId] || cmId || "Plain Text";

export const getLanguageSupport = (cmId) => {
  switch (cmId) {
    case "javascript": return [javascript({ jsx: false, typescript: false })];
    case "jsx":        return [javascript({ jsx: true })];
    case "typescript": return [javascript({ typescript: true })];
    case "tsx":        return [javascript({ jsx: true, typescript: true })];
    case "json":       return [json()];
    case "html":       return [html()];
    case "css":        return [css()];
    case "python":     return [python()];
    case "java":       return [java()];
    case "cpp":        return [cpp()];
    case "php":        return [php()];
    case "rust":       return [rust()];
    case "markdown":
    case "mdx":        return [markdown()];
    case "sql":        return [sql()];
    case "xml":        return [xml()];
    case "yaml":       return [yaml()];
    default: {
      const mode = LEGACY_MODES[cmId];
      return mode ? [StreamLanguage.define(mode)] : [];
    }
  }
};
