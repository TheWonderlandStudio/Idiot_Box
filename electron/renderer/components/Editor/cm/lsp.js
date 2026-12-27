// cm/lsp.js — free, local Language Server Protocol support for the editor.
//
// Uses the official CodeMirror LSP client (@codemirror/lsp-client) and talks
// to language servers that run in the main process (see electron/main/lsp.js):
//   • TypeScript / JavaScript / JSX / TSX   (typescript-language-server)
//   • HTML, CSS / SCSS / LESS, JSON         (vscode-langservers-extracted)
//   • YAML                                  (yaml-language-server)
//   • Python                                (pyright)
//   • PHP                                   (intelephense, free tier)
//   • Shell                                 (bash-language-server)
//   • Dockerfile                            (dockerfile-language-server)
//
// All servers are local and free — no account or API key. They give
// completions, hover docs, signature help, go-to-definition, rename,
// formatting (Shift+Alt+F), and diagnostics (shown in the editor and the
// Problems panel).

import { LSPClient, LSPPlugin, Workspace, languageServerExtensions } from "@codemirror/lsp-client";
import DOMPurify from "dompurify";
import { publishLspDiagnostics } from "./diagnostics.js";

const baseName = (p) => { try { return String(p || "").split(/[\\/]/).pop() || ""; } catch { return ""; } };
const extOf = (p) => {
  try {
    const b = baseName(p);
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(i + 1).toLowerCase() : "";
  } catch { return ""; }
};
const dirOf = (p) => {
  try {
    const s = String(p || "");
    const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return i > 0 ? s.slice(0, i) : s;
  } catch { return ""; }
};

// Local file path <-> file:// URI (Windows + POSIX).
export const toLspUri = (p) => {
  let s = String(p || "").replace(/\\/g, "/");
  if (!s.startsWith("/")) s = "/" + s;
  return "file://" + encodeURI(s).replace(/#/g, "%23").replace(/\?/g, "%3F");
};
export const fromLspUri = (u) => {
  try {
    let p = decodeURIComponent(String(u || "").replace(/^file:\/\//i, ""));
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p.replace(/\//g, "\\");
  } catch { return null; }
};

// Which free server handles this editor language, and with which LSP id.
export const lspTargetFor = (cmLangId, filePath) => {
  const ext = extOf(filePath);
  switch (cmLangId) {
    case "javascript": return { server: "typescript", languageId: "javascript" };
    case "jsx":        return { server: "typescript", languageId: "javascriptreact" };
    case "typescript": return { server: "typescript", languageId: "typescript" };
    case "tsx":        return { server: "typescript", languageId: "typescriptreact" };
    case "json":       return { server: "json", languageId: (ext === "jsonc" || ext === "ipynb") ? "jsonc" : "json" };
    case "html":       return { server: "html", languageId: "html" };
    case "css":        return {
      server: "css",
      languageId: (ext === "scss" || ext === "sass") ? "scss" : ext === "less" ? "less" : "css",
    };
    case "yaml":       return { server: "yaml", languageId: "yaml" };
    case "python":     return { server: "pyright", languageId: "python" };
    case "php":        return { server: "php", languageId: "php" };
    case "shell":      return { server: "bash", languageId: "shellscript" };
    case "dockerfile": return { server: "dockerfile", languageId: "dockerfile" };
    default:           return null;
  }
};

// Workspace that allows the same file to be open in more than one editor view
// (the default workspace throws on a second view for the same URI).
class MultiViewWorkspace extends Workspace {
  constructor(client) {
    super(client);
    this.files = [];
    this.versions = Object.create(null);
  }
  nextVersion(uri) {
    const v = (this.versions[uri] ?? -1) + 1;
    this.versions[uri] = v;
    return v;
  }
  getFile(uri) {
    return this.files.find((f) => f.uri === uri) || null;
  }
  syncFiles() {
    const updates = [];
    for (const file of this.files) {
      const plugin = LSPPlugin.get(file.view);
      if (!plugin) continue;
      const changes = plugin.unsyncedChanges;
      if (changes.empty) continue;
      updates.push({ file, prevDoc: file.doc, changes });
      const nextDoc = file.view.state.doc;
      const version = this.nextVersion(file.uri);
      for (const f of this.files) {
        if (f.uri !== file.uri) continue;
        f.doc = nextDoc;
        f.version = version;
      }
      plugin.clear();
    }
    return updates;
  }
  requestFile(uri) {
    return Promise.resolve(this.getFile(uri));
  }
  openFile(uri, languageId, view) {
    if (this.files.some((f) => f.uri === uri && f.view === view)) return;
    const first = !this.files.some((f) => f.uri === uri);
    const file = {
      uri,
      languageId,
      version: this.nextVersion(uri),
      doc: view.state.doc,
      view,
      getView: () => view,
    };
    this.files.push(file);
    if (first) this.client.didOpen(file);
  }
  closeFile(uri, view) {
    const idx = view
      ? this.files.findIndex((f) => f.uri === uri && f.view === view)
      : this.files.findIndex((f) => f.uri === uri);
    if (idx < 0) return;
    this.files.splice(idx, 1);
    if (!this.files.some((f) => f.uri === uri)) this.client.didClose(uri);
  }
  connected() {
    const opened = new Set();
    for (const file of this.files) {
      if (opened.has(file.uri)) continue;
      opened.add(file.uri);
      this.client.didOpen(file);
    }
  }
  displayFile() { return Promise.resolve(null); }
}

// One shared LSP client per (server, workspace root). File editors reuse it.
const clients = new Map();

const makeTransport = (id) => {
  const handlers = new Set();
  let off = null;
  try {
    off = window.electronAPI.onLspEvent((payload) => {
      if (!payload || payload.id !== id) return;
      if (payload.exit) {
        try { off?.(); } catch {}
        return;
      }
      if (typeof payload.message === "string") {
        for (const h of [...handlers]) {
          try { h(payload.message); } catch {}
        }
      }
    });
  } catch {}
  return {
    send(message) {
      window.electronAPI.lspSend(id, String(message));
    },
    subscribe(handler) { handlers.add(handler); },
    unsubscribe(handler) { handlers.delete(handler); },
  };
};

const createClient = async (server, rootPath) => {
  const res = await window.electronAPI.lspRequest(server, rootPath);
  if (!res || res.error || res.id == null) throw new Error(res?.error || "Language server did not start");
  const transport = makeTransport(res.id);
  const client = new LSPClient({
    rootUri: toLspUri(rootPath),
    initializationOptions: res.initOptions,
    timeout: 15000,
    workspace: (c) => new MultiViewWorkspace(c),
    extensions: languageServerExtensions(),
    sanitizeHTML: (html) => DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }),
    notificationHandlers: {
      "textDocument/publishDiagnostics": (_client, params) => {
        try {
          const p = fromLspUri(params?.uri);
          if (p) publishLspDiagnostics(p, params.diagnostics || []);
        } catch {}
        return false; // still let the built-in handler show squiggles in the editor
      },
    },
  });
  client.connect(transport);
  try { client.initializing?.catch?.(() => {}); } catch {}
  return client;
};

const getClient = (server, rootPath) => {
  const key = `${server}|${rootPath}`;
  let entry = clients.get(key);
  if (!entry) {
    entry = createClient(server, rootPath);
    clients.set(key, entry);
    entry.catch(() => { if (clients.get(key) === entry) clients.delete(key); });
  }
  return entry;
};

// CodeMirror extension that connects this file editor to its language server.
// Returns [] when the language has no free server or the server cannot start.
export const getLspExtension = async ({ filePath, cmLangId, rootPath }) => {
  try {
    if (!filePath || !window.electronAPI?.lspRequest) return [];
    const target = lspTargetFor(cmLangId, filePath);
    if (!target) return [];
    const root = rootPath || dirOf(filePath) || ".";
    const client = await getClient(target.server, root);
    if (!client || !client.connected) return [];
    return [client.plugin(toLspUri(filePath), target.languageId)];
  } catch {
    return [];
  }
};
