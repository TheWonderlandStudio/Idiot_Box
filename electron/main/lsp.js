// lsp.js — free, local language servers (LSP) for the editor.
//
// Servers are plain npm packages shipped with the app. They run as child
// processes of the main process (Electron's own binary with
// ELECTRON_RUN_AS_NODE), speak LSP over stdio, and are proxied to the renderer
// over IPC. No account, no API key, no network at runtime.
//
// IPC contract (renderer -> main):
//   lsp:request { server, rootPath }        -> { id, initOptions } | { error }
//   lsp:send    { id, message }             (JSON string, no LSP headers)
//   lsp:stop    { id }
// main -> renderer:
//   lsp:event   { id, message } | { id, exit: true, error? }

const { ipcMain, app } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

const SERVERS = {
  typescript: { pkg: "typescript-language-server", bin: "lib/cli.mjs", args: ["--stdio"] },
  html: { pkg: "vscode-langservers-extracted", bin: "bin/vscode-html-language-server", args: ["--stdio"] },
  css: { pkg: "vscode-langservers-extracted", bin: "bin/vscode-css-language-server", args: ["--stdio"] },
  json: { pkg: "vscode-langservers-extracted", bin: "bin/vscode-json-language-server", args: ["--stdio"] },
  yaml: { pkg: "yaml-language-server", bin: "bin/yaml-language-server", args: ["--stdio"] },
  bash: { pkg: "bash-language-server", bin: "out/cli.js", args: ["start"] },
  dockerfile: { pkg: "dockerfile-language-server-nodejs", bin: "bin/docker-langserver", args: ["--stdio"] },
  pyright: { pkg: "pyright", bin: "langserver.index.js", args: ["--stdio"] },
  php: { pkg: "intelephense", bin: "lib/intelephense.js", args: ["--stdio"] },
};

const instances = new Map(); // key -> instance
let nextId = 1;

const sendFrame = (proc, message) => {
  if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
  const body = Buffer.from(String(message), "utf8");
  proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  proc.stdin.write(body);
  return true;
};

// Parse Content-Length framed JSON-RPC messages from a readable stream.
const attachParser = (stream, onMessage) => {
  let buf = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    try {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (true) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) break;
        const headers = buf.slice(0, sep).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(headers);
        if (!m) { buf = buf.slice(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        const total = sep + 4 + len;
        if (buf.length < total) break;
        const body = buf.slice(sep + 4, total).toString("utf8");
        buf = buf.slice(total);
        try { onMessage(body); } catch {}
      }
    } catch {}
  });
  stream.on("error", () => {});
};

const initOptionsFor = (server) => {
  const appPath = app.getAppPath();
  if (server === "typescript") {
    return {
      hostInfo: "idiot-box",
      tsserver: { path: path.join(appPath, "node_modules", "typescript", "lib", "tsserver.js") },
    };
  }
  if (server === "php") {
    return { storagePath: path.join(app.getPath("userData"), "lsp-intelephense") };
  }
  return undefined;
};

const emit = (sender, payload) => {
  try { if (sender && !sender.isDestroyed()) sender.send("lsp:event", payload); } catch {}
};

const killInstance = (inst) => {
  try { inst.alive = false; } catch {}
  try { inst.proc?.kill(); } catch {}
  try { inst.proc?.stdin?.end(); } catch {}
  if (instances.get(inst.key) === inst) instances.delete(inst.key);
};

const startInstance = (sender, server, rootPath) => {
  const def = SERVERS[server];
  if (!def) return { error: "Unknown language server" };
  const script = path.join(app.getAppPath(), "node_modules", def.pkg, def.bin);
  try { fs.accessSync(script); } catch { return { error: `Language server file missing: ${def.pkg}` }; }
  let cwd = rootPath;
  try { if (!cwd || !fs.statSync(cwd).isDirectory()) cwd = app.getPath("home"); } catch { cwd = app.getPath("home"); }

  let proc;
  try {
    proc = spawn(process.execPath, [script, ...def.args], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    return { error: `Could not start language server: ${e?.message || e}` };
  }

  const id = nextId++;
  const inst = { id, key: "", server, proc, alive: true, sender };
  inst.key = `${sender.id}|${server}|${String(rootPath || "").toLowerCase()}`;
  instances.set(inst.key, inst);

  attachParser(proc.stdout, (message) => emit(sender, { id, message }));
  proc.stderr.on("data", () => {});
  proc.on("error", (err) => {
    inst.alive = false;
    if (instances.get(inst.key) === inst) instances.delete(inst.key);
    emit(sender, { id, exit: true, error: String(err?.message || err) });
  });
  proc.on("exit", (code) => {
    inst.alive = false;
    if (instances.get(inst.key) === inst) instances.delete(inst.key);
    emit(sender, { id, exit: true, error: code ? `Language server exited (${code})` : undefined });
  });

  try {
    sender.once("destroyed", () => killInstance(inst));
  } catch {}

  return { id, initOptions: initOptionsFor(server) };
};

let registered = false;
const registerLsp = () => {
  if (registered) return;
  registered = true;

  ipcMain.handle("lsp:request", (e, payload) => {
    try {
      const server = String(payload?.server || "");
      if (!SERVERS[server]) return { error: "Unknown language server" };
      const rootPath = String(payload?.rootPath || "");
      const sender = e.sender;
      const key = `${sender.id}|${server}|${rootPath.toLowerCase()}`;
      const existing = instances.get(key);
      if (existing && existing.alive) {
        return { id: existing.id, initOptions: initOptionsFor(server) };
      }
      if (existing) killInstance(existing);
      return startInstance(sender, server, rootPath);
    } catch (err) {
      return { error: String(err?.message || err) };
    }
  });

  ipcMain.on("lsp:send", (e, payload) => {
    try {
      const id = payload?.id;
      const senderId = e.sender.id;
      for (const inst of instances.values()) {
        if (inst.id === id && inst.sender?.id === senderId && inst.alive) {
          sendFrame(inst.proc, payload.message);
          return;
        }
      }
    } catch {}
  });

  ipcMain.on("lsp:stop", (e, payload) => {
    try {
      const id = payload?.id;
      const senderId = e.sender.id;
      for (const inst of instances.values()) {
        if (inst.id === id && inst.sender?.id === senderId) { killInstance(inst); return; }
      }
    } catch {}
  });

  app.on("before-quit", () => {
    for (const inst of [...instances.values()]) killInstance(inst);
  });
};

module.exports = { registerLsp, SERVERS };
