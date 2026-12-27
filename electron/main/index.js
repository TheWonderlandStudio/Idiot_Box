// Main process entry point
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, nativeImage, clipboard, protocol, net: electronNet, session, webContents } = require("electron");
// TEMP DEBUG (remove after investigation): capture main-process crash dump locally.
try { require("electron").crashReporter.start({ uploadToServer: false, compress: false }); } catch (e) { console.warn("[crashReporter]", e && e.message); }
const path    = require("path");
const fs      = require("fs");
const { pathToFileURL, fileURLToPath } = require("url");
const { spawn, execFile } = require("child_process");
const { setupTitlebarAndAttachToWindow } = require("custom-electron-titlebar/main");
const projectSearch = require("./search");
const localHistory = require("./local-history");
const devTunnels = require("./dev-tunnels");
const testRunner = require("./test-runner");
const debuggerService = require("./debugger");
const browserRegistry = require("./browser-registry");
const browserPickSessions = new Map();

devTunnels.subscribe((evt) => {
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send("devtunnels:event", evt);
    }
  } catch {}
});

const finishBrowserPick = async (pick, payload) => {
  if (pick.finished) return;
  pick.finished = true;
  if (browserPickSessions.get(pick.webContentsId) === pick) browserPickSessions.delete(pick.webContentsId);
  try { pick.wc.debugger.removeListener("message", pick.onMessage); } catch {}
  try { await pick.wc.debugger.sendCommand("Overlay.setInspectMode", { mode: "none" }); } catch {}
  try { await pick.wc.debugger.sendCommand("Overlay.disable"); } catch {}
  if (pick.ownsDebugger) {
    try { if (pick.wc.debugger.isAttached()) pick.wc.debugger.detach(); } catch {}
  }
  try {
    if (payload && pick.host && !pick.host.isDestroyed()) {
      pick.host.webContents.send("browser:componentPicked", {
        webContentsId: pick.webContentsId,
        ...payload,
      });
    }
  } catch {}
};

// ─── Dev builds get their own Chromium profile ──────────────────────────────
// Chromium's HTTP cache, Service Worker and QuotaManager databases cannot be
// shared by two Electron processes. If an installed build and `npm start` run
// at once (different executables, same %APPDATA%\<name>), the loser logs
//
//   net\disk_cache: Unable to move the cache: Access is denied. (0x5)
//   service_worker_storage: Failed to delete the database: Database IO error
//   quota_database: Could not open the quota database, resetting.
//
// and the OpenCode panel fails to load. Point only Chromium's session data at
// a dev-only folder; settings.json / projects / mcp.json stay shared, so the
// IDE still opens with the same projects and layout.
if (!app.isPackaged) {
  try {
    const sharedRoot = app.getPath("userData");
    const devSession = path.join(sharedRoot, "session-dev");
    if (!fs.existsSync(devSession)) {
      fs.mkdirSync(devSession, { recursive: true });
      // One-time carry-over of profile data that holds logins. Caches,
      // Service Worker and QuotaManager are deliberately not copied — they
      // are rebuilt, and the old ones are what got corrupted.
      for (const name of ["Network", "Local Storage", "WebStorage", "Shared Dictionary", "DIPS", "SharedStorage", "Partitions"]) {
        const from = path.join(sharedRoot, name);
        if (!fs.existsSync(from)) continue;
        try { fs.cpSync(from, path.join(devSession, name), { recursive: true }); }
        catch (e) { console.warn("[main] dev profile copy skipped:", name, e && e.message); }
      }
    }
    app.setPath("sessionData", devSession);
    console.log("[main] dev sessionData:", devSession);
  } catch (e) {
    console.warn("[main] dev sessionData setup failed:", e && e.message);
  }
}
let ipcInvoke = null;
try { ipcInvoke = require("./ipc-invoke"); } catch (e) { console.warn("[main] ipc-invoke not available:", e.message); }
let mcpServer = null;
try { mcpServer = require("./mcp-server"); } catch (e) { console.warn("[main] mcp-server not available:", e.message); }
// Windows taskbar icon notes:
// - The taskbar button icon comes NOT from the live window but from the process exe identity
//   (embedded icon + AUMID shortcut lookup).
// - In a packaged app it must match the installer shortcut + exe icon — this
//   value must equal package.json build.appId.
// - In dev (`electron .`) the exe is node_modules' electron.exe; the app icon is
//   embedded by `tools/stamp-dev-icon.cjs` (postinstall + `npm run dev:icon`).
//   The BrowserWindow `icon` option covers Alt-Tab/titlebar,
//   the exe icon covers the taskbar button — both are needed.
try { app.setAppUserModelId("com.thewonderlandstudio.idiotbox"); } catch (e) { console.warn("[main] setAppUserModelId:", e && e.message); }
// Platform-aware app icon: .ico on Windows (taskbar + Alt-Tab), .png elsewhere.
// In a packaged app build/icons/ is not inside the asar (files contains only
// electron/**/*), but extraResources puts electron/renderer/assets/* at a
// real disk path under <resources>/assets/. The Windows shell (taskbar)
// cannot pick an icon from inside the asar — so in packaged builds check
// process.resourcesPath first, then the dev paths (build/icons, renderer/assets).
function getAppIcon() {
  let packagedAssets = null;
  try {
    if (app.isPackaged && process.resourcesPath) {
      packagedAssets = path.join(process.resourcesPath, "assets");
    }
  } catch {}
  const iconsDir = path.join(__dirname, "../../build/icons");
  const assetDir = path.join(__dirname, "../renderer/assets");
  // Real-disk locations first (packaged), then dev locations.
  const dirs = packagedAssets ? [packagedAssets, iconsDir, assetDir] : [iconsDir, assetDir];
  if (process.platform === "win32") {
    for (const d of dirs) {
      const ico = path.join(d, "icon.ico");
      if (fs.existsSync(ico)) return ico;
    }
  }
  if (process.platform === "darwin") {
    for (const d of dirs) {
      const icns = path.join(d, "icon.icns");
      if (fs.existsSync(icns)) return icns;
    }
  }
  for (const d of dirs) {
    const png = path.join(d, "icon.png");
    if (fs.existsSync(png)) return png;
  }
  // Last resort: the large source asset that has always been packaged
  return path.join(assetDir, "idot_box.png");
}
let setupCsp = null;
try { ({ setupCsp } = require("./csp")); } catch (e) { console.warn("[main] csp module not available:", e.message); }
let chokidar = null;
try { chokidar = require("chokidar"); } catch (e) { console.warn("[main] chokidar not available:", e.message); }
let pty = null;
try { pty = require("node-pty"); } catch (e) { console.warn("[main] node-pty not available:", e.message); }
// ─── esbuild binary path in packaged app (asar ENOENT fix) ─────────────────
// esbuild resolves its service binary via __dirname → app.asar/node_modules/…
// but child_process.spawn bypasses Electron's asar shim, so the spawn fails
// with "The service was stopped: spawn …app.asar…esbuild.exe ENOENT" even
// though the binary IS unpacked (asarUnpack) at app.asar.unpacked/….
// Fix: point esbuild at the unpacked exe via ESBUILD_BINARY_PATH (honored by
// esbuild's lib/main.js). Must run BEFORE require("esbuild") reads the env.
try {
  if (!process.env.ESBUILD_BINARY_PATH) {
    let resourcesPath = null;
    try { resourcesPath = process.resourcesPath || null; } catch {}
    if (!resourcesPath) {
      try { if (app.isPackaged) resourcesPath = path.join(path.dirname(app.getPath("exe")), "resources"); } catch {}
    }
    if (resourcesPath) {
      const exeName = process.platform === "win32" ? "esbuild.exe" : "esbuild";
      const plat = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
      const arch = process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "ia32" : "x64";
      const unpackedExe = path.join(resourcesPath, "app.asar.unpacked", "node_modules", "@esbuild", `${plat}-${arch}`, exeName);
      try {
        if (fs.existsSync(unpackedExe)) {
          process.env.ESBUILD_BINARY_PATH = unpackedExe;
        }
      } catch {}
    }
  }
} catch {}
let esbuild = null;
try { esbuild = require("esbuild"); } catch (e) { console.warn("[main] esbuild not available:", e.message); }
let ElectronChromeExtensions = null;
try { ({ ElectronChromeExtensions } = require("electron-chrome-extensions")); } catch (e) { console.warn("[main] electron-chrome-extensions not available:", e.message); }
let autoUpdater = null;
try { ({ autoUpdater } = require("electron-updater")); } catch (e) { console.warn("[main] electron-updater not available:", e.message); }
let miseService = null;
try { miseService = require("./mise-service"); } catch (e) { console.warn("[main] mise-service not available:", e.message); }
let androidManager = null;
try { androidManager = require("./android"); } catch (e) { console.warn("[main] android manager not available:", e.message); }
let qemuManager = null;
try { qemuManager = require("./qemu"); } catch (e) { console.warn("[main] qemu manager not available:", e.message); }
// Anonymous usage tracking (install counter + online heartbeat) — opt-out via
// Settings → General → Telemetry. See electron/main/tracking.js.
let tracking = null;
try { tracking = require("./tracking"); } catch (e) { console.warn("[main] tracking not available:", e.message); }
// Hub chat → Pollinations free AI (fetched from the main process, not the renderer)
try { require("./ai-chat").registerAiChat(); } catch (e) { console.warn("[main] ai-chat not available:", e.message); }
// ─── Project path tracking ───────────────────────────────────────────────────────
let lastProjectPath = null;
try { require("./opencode-panel").registerOpenCodePanel(() => lastProjectPath); } catch (e) { console.warn("[main] OpenCode panel not available:", e.message); }
// Free local language servers (LSP) for the editor — completion, hover, diagnostics.
try { require("./lsp").registerLsp(); } catch (e) { console.warn("[main] LSP not available:", e.message); }
// App extension host — local folder installs, vscode-shim activation.
let extHost = null;
try {
  extHost = require("./extensions");
  extHost.registerExtensions({ getProjectPath: () => lastProjectPath });
} catch (e) { console.warn("[main] extension host not available:", e.message); }

// ─── Guard stdio EPIPE — prevent crash when parent closes pipes ──────────────
// When stdout/stderr is a pipe whose reader has gone away, writes throw EPIPE
// and must not crash the service. This is especially important for the
// packaged Electron main process.
try {
  process.stdout.on("error", (err) => {
    if (err && err.code === "EPIPE") return;
    try { console.error("[stdout error]", err); } catch {}
  });
  process.stderr.on("error", (err) => {
    if (err && err.code === "EPIPE") return;
    try { console.error("[stderr error]", err); } catch {}
  });
} catch {}

// ─── Global error handlers — prevent crash on missing optional deps ──────────
process.on("uncaughtException", (err) => {
  // Broken pipe from a closed stdio, socket, or pty is not fatal — swallow
  // to keep the app alive (service's log consumer may legitimately disappear)
  if (err && (err.code === "EPIPE" || String(err?.message || "").includes("EPIPE") || String(err).includes("write EPIPE") || String(err).includes("The service is no longer running"))) {
    try { console.error("[uncaughtException:EPIPE suppressed]", err?.message || err); } catch {}
    return;
  }
  try { console.error("[uncaughtException]", err); } catch {}
  if (!app.isPackaged) {
    try {
      dialog.showErrorBox("Idiot Box — Error", String(err?.message || err));
    } catch {}
  }
});
process.on("unhandledRejection", (reason) => {
  const msg = String(reason?.message || reason || "");
  if (reason && (reason.code === "EPIPE" || msg.includes("EPIPE") || msg.includes("The service is no longer running") || msg.includes("The service was stopped"))) {
    try { console.error("[unhandledRejection:EPIPE suppressed]", msg); } catch {}
    return;
  }
  try { console.error("[unhandledRejection]", reason); } catch {}
});

// ─── Deep link: idiotbox:// protocol (website "Update my app" button) ──────
// The landing page (chatlog) "Update my app" button opens `idiotbox://update`
// → the OS launches the installed app (or hands it to the running instance).
// The NSIS installer creates the registry entry from `protocols` (package.json).
// Flow: second-instance / open-url / cold-start argv → handleIbxProtocolUrl
// → window focus + updater:manualCheck + checkForUpdatesProper (latest.yml).
const IBX_PROTOCOL = "idiotbox";

function focusMainWindow() {
  try {
    let win = null;
    try { win = BrowserWindow.getFocusedWindow() || null; } catch {}
    if (!win || win.isDestroyed()) {
      try { win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) || null; } catch { win = null; }
    }
    if (!win) {
      try { createWindow(); } catch {}
      try { win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) || null; } catch { win = null; }
    }
    if (win && !win.isDestroyed()) {
      try { if (win.isMinimized()) win.restore(); } catch {}
      try { win.show(); } catch {}
      try { win.focus(); } catch {}
    }
    return win;
  } catch { return null; }
}

function findProtocolUrlInArgs(argv) {
  try {
    const list = Array.isArray(argv) ? argv : [];
    return list.find((a) => typeof a === "string" && /^idiotbox:\/\//i.test(a.trim())) || null;
  } catch { return null; }
}

async function handleIbxProtocolUrl(raw) {
  let action = "";
  try {
    const u = String(raw || "").trim().replace(/\/+$/, "");
    const m = u.match(/^idiotbox:\/\/([^?#]*)/i);
    action = (m ? m[1] : "").toLowerCase();
  } catch {}
  if (action !== "update" && action !== "extensions") return false;
  if (action === "extensions") {
    console.log("[protocol] idiotbox://extensions — opening extensions page");
    const win = focusMainWindow();
    try { if (win && !win.isDestroyed()) win.webContents.send("add-browser-panel", { url: "idiotbox://extensions/" }); } catch {}
    return true;
  }
  console.log("[protocol] idiotbox://update — triggering update check");
  try { logOutput("Updater", "Update requested from website (idiotbox://update)"); } catch {}
  const win = focusMainWindow();
  // Store builds must not check GitHub — only focus the window.
  if (isStoreBuild()) {
    console.log("[protocol] Store build — skipping update check (managed by Microsoft Store)");
    return true;
  }
  // Give the renderer manual-check-like UX (center modal/banner), then check the feed.
  try { if (win && !win.isDestroyed()) win.webContents.send("updater:manualCheck"); } catch {}
  try { await checkForUpdatesProper(win); } catch (e) { console.warn("[protocol] update check failed:", e?.message || e); }
  return true;
}

// ─── "Open With Idiot Box" — OS file opens ────────────────────────────────
// Windows/Linux: files arrive via process.argv / second-instance argv.
// macOS: "open-file" event (can arrive even before app ready).
// Files arriving before the renderer flex model is ready stay in a pending queue;
// once the renderer model exists it sends "editor:rendererReady" →
// main pings → the renderer pulls the pending files and opens them in tabs.
// Every open is pull-driven, so no file is ever dropped in a reload/delivery race
// (the queue clears only after the renderer has taken it).
const pendingOpenFiles = [];
let osFilesRendererReady = false;
// Taskbar jump-list action that arrived before the renderer was ready.
let pendingJumpListAction = null;

function normalizeOsFilePath(raw) {
  try {
    if (typeof raw !== "string" || !raw) return null;
    let p = raw;
    if (/^file:\/\//i.test(p)) {                        // Linux %U → file:// URI
      try { p = fileURLToPath(p); } catch { return null; }
    }
    p = path.resolve(p);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  } catch {}
  return null;
}

function extractOsOpenFiles(argv) {
  try {
    const list = Array.isArray(argv) ? argv : [];
    // Packaged: argv[0] = exe, file args argv[1..]. Dev (`electron .`):
    // argv[1] = app dir/script — skip so it never becomes a file.
    const start = app.isPackaged ? 1 : 2;
    const out = [];
    for (let i = start; i < list.length; i++) {
      const a = list[i];
      if (typeof a !== "string" || !a) continue;
      if (a.startsWith("-")) continue;                 // --switches
      if (/^idiotbox:\/\//i.test(a)) continue;         // protocol URL (handled separately)
      const p = normalizeOsFilePath(a);
      if (p) out.push(p);
    }
    return out;
  } catch { return []; }
}

function queueOsFiles(paths) {
  try {
    const files = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p);
    if (!files.length) return;
    let added = false;
    for (const p of files) { if (!pendingOpenFiles.includes(p)) { pendingOpenFiles.push(p); added = true; } }
    if (!added) return;
    console.log(`[open-with] queued ${pendingOpenFiles.length} file(s)`);
    if (!osFilesRendererReady) return;                 // the renderer pulls them itself once ready
    let win = null;
    try { win = focusMainWindow(); } catch {}
    if (win && !win.isDestroyed()) win.webContents.send("editor:osFilesPending");
  } catch (e) { console.warn("[open-with] queue failed:", e?.message || e); }
}

function takePendingOsFiles() {
  try { return pendingOpenFiles.splice(0); } catch { return []; }
}

// Renderer: once the flex model is ready, request pending files (or pull on a live ping).
ipcMain.handle("editor:rendererReady", (event) => {
  try {
    osFilesRendererReady = true;
    if (pendingOpenFiles.length) {
      event.sender.send("editor:osFilesPending");
      console.log(`[open-with] renderer ready — flushing ${pendingOpenFiles.length} pending file(s)`);
    }
    if (pendingJumpListAction) {
      const action = pendingJumpListAction;
      pendingJumpListAction = null;
      setTimeout(() => { try { runJumpListAction(action); } catch {} }, 250);
    }
    return true;
  } catch { return false; }
});
ipcMain.handle("editor:takePendingFiles", () => {
  const files = takePendingOsFiles();
  if (files.length) console.log(`[open-with] renderer took ${files.length} file(s)`);
  return files;
});

try {
  if (process.defaultApp) {
    // Dev (`electron .`): register with an explicit path
    if (process.argv.length >= 2) {
      try { app.setAsDefaultProtocolClient(IBX_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]); } catch {}
    }
  } else {
    app.setAsDefaultProtocolClient(IBX_PROTOCOL);
  }
} catch (e) { console.warn("[protocol] register failed:", e?.message || e); }

// Single instance — a second launch / protocol click always lands in the first instance.
// (Without the lock a protocol click would open a new window and never trigger the update.)
const _ibxGotSingleLock = app.requestSingleInstanceLock();
if (!_ibxGotSingleLock) {
  // Exit hard. `app.quit()` before `ready` does NOT stop the rest of this
  // module from initialising, so a duplicate launch used to keep creating
  // windows, bind the MCP port and run the updater against the same userData
  // folder as the first instance. That is what produces the Chromium
  // "Unable to move the cache: Access is denied (0x5)", ServiceWorker
  // "Database IO error" and QuotaManager "Could not open/reset the quota
  // database" spam when the app is opened twice.
  try { app.exit(0); } catch {}
  process.exit(0);
}
if (_ibxGotSingleLock) {
  app.on("second-instance", (_event, argv) => {
    // Taskbar jump-list task (New Window / Open Project / Close Project…)
    try {
      const action = findJumpListAction(argv);
      if (action) { dispatchJumpListAction(action); return; }
    } catch {}
    try {
      const url = findProtocolUrlInArgs(argv);
      if (url) { handleIbxProtocolUrl(url); return; }
    } catch {}
    // "Open With Idiot Box" (running instance) → open files in the existing window.
    try {
      const files = extractOsOpenFiles(argv);
      if (files.length) { queueOsFiles(files); return; }
    } catch {}
    try { focusMainWindow(); } catch {}
  });
  // macOS: dock/protocol open
  try {
    app.on("open-url", (event, url) => {
      try { event.preventDefault(); } catch {}
      try { handleIbxProtocolUrl(url); } catch {}
    });
  } catch {}
  // macOS: "Open With Idiot Box" from Finder (can arrive before ready on cold start)
  try {
    app.on("open-file", (event, filePath) => {
      try { event.preventDefault(); } catch {}
      try {
        const p = normalizeOsFilePath(filePath);
        if (p) queueOsFiles([p]);
      } catch {}
    });
  } catch {}
}

// ─── Custom scheme: extension-host file access ───────────────────────────────
// The web-worker extension host runs in a sandboxed worker that cannot
// fetch(file://...) — serve extension files through this privileged scheme
// so workers can fetch() them like regular http resources.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "ibx-file",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    // Internal app pages (idiotbox://extensions) + same-origin JSON API.
    // standard+secure: localStorage/fetch work; supportFetchAPI: page fetches api/*.
    scheme: "idiotbox",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

// ─── Component Bundling for Canvas/Preview ──────────────────────────────────
// Real module resolution: esbuild bundles the component with the project's
// node_modules (clsx, class-variance-authority, @radix-ui/*, react-day-picker,
// date-fns, ...) plus local imports and the "@" -> src alias, leaving only
// react/react-dom as externals. The renderer evals the CJS output with a
// sandbox require() that maps those to the host React.
const BUNDLE_CONCURRENCY = 4;
let bundleActive = 0;
const bundleQueue = [];
const nextBundle = () => {
  while (bundleQueue.length && bundleActive < BUNDLE_CONCURRENCY) {
    const task = bundleQueue.shift();
    bundleActive++;
    (async () => {
      try { task.resolve(await task.fn()); } catch (err) { task.reject(err); }
      finally {
        bundleActive--;
        nextBundle();
      }
    })();
  }
};
const queuedBundle = (fn) => new Promise((resolve, reject) => {
  bundleQueue.push({ fn, resolve, reject });
  nextBundle();
});

ipcMain.handle("component:bundle", async (_e, { source, filePath, projectRoot } = {}) => {
  if (!esbuild) {
    return { ok: false, error: "esbuild not available - run `npm install` or reinstall the app" };
  }
  if (typeof source !== "string" || !source.trim()) {
    return { ok: false, error: "Empty source" };
  }
  if (typeof filePath !== "string" || !filePath) {
    return { ok: false, error: "Missing file path" };
  }
  return queuedBundle(async () => {
    const tryBuild = async (useAlias) => {
      const opts = {
        stdin: {
          contents: source,
          resolveDir: path.dirname(filePath),
          sourcefile: filePath,
          loader: "tsx",
        },
        bundle: true,
        format: "cjs",
        platform: "browser",
        target: "es2020",
        jsx: "automatic",
        loader: {
          ".js": "jsx",
          ".jsx": "jsx",
          ".ts": "tsx",
          ".tsx": "tsx",
          // CSS imports are bundled into a SEPARATE css output (the renderer
          // injects it into the iframe) — with "empty" no stylesheet applied
          // in the preview. scss/less are not compiled, so they stay empty.
          ".css": "css", ".scss": "empty", ".less": "empty", ".pcss": "empty",
          ".png": "dataurl", ".jpg": "dataurl", ".jpeg": "dataurl", ".gif": "dataurl", ".webp": "dataurl", ".svg": "dataurl",
          // Keep CSS url() references (fonts) from breaking
          ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".eot": "dataurl", ".otf": "dataurl",
        },
        external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        absWorkingDir: projectRoot || path.dirname(filePath),
        // An outdir is needed for the CSS bundle output (write:false — writes
        // nothing to disk, only names the outputFiles)
        outdir: "ibx-preview-out",
        write: false,
        logLevel: "silent",
        define: { "process.env.NODE_ENV": '"development"' },
      };
      if (useAlias) {
        try {
          const srcDir = path.join(projectRoot || path.dirname(filePath), "src");
          if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
            opts.alias = { "@": srcDir };
          }
        } catch {}
      }
      return esbuild.build(opts);
    };
    const isEpipe = (err) => {
      const m = String(err?.message || err || "");
      return m.includes("EPIPE") || m.includes("The service is no longer running") || m.includes("The service was stopped") || m.includes("write EPIPE");
    };
    const isEnoent = (err) => {
      const m = String(err?.message || err || "");
      return err?.code === "ENOENT" || err?.errno === -4058 || m.includes("ENOENT") || (m.includes("spawn") && m.includes("esbuild"));
    };
    const buildWithRecovery = async (useAlias) => {
      try {
        return await tryBuild(useAlias);
      } catch (err) {
        if (isEnoent(err)) throw err; // binary missing — retry is pointless
        if (isEpipe(err)) {
          // esbuild service died (antivirus, closed pipe, OOM). Restart service and retry once.
          try { if (esbuild && typeof esbuild.stop === "function") esbuild.stop(); } catch {}
          try { await new Promise((r) => setTimeout(r, 200)); } catch {}
          // one retry
          return await tryBuild(useAlias);
        }
        throw err;
      }
    };
    try {
      let result;
      try {
        result = await buildWithRecovery(true);
      } catch (aliasErr) {
        if (isEpipe(aliasErr)) {
          // Already retried inside buildWithRecovery; surface friendly message
          throw aliasErr;
        }
        // retry without alias - alias often fails if src not found
        const msg = aliasErr?.errors?.[0]?.text || aliasErr?.message || "";
        if (msg.includes("@") || msg.includes("src")) {
          result = await buildWithRecovery(false);
        } else {
          throw aliasErr;
        }
      }
      if (!result.outputFiles?.length) throw new Error("Empty bundle output");
      // Also extract the CSS bundle alongside the JS (a .css entry in outputFiles) — so
      // all of the component's CSS imports (relative / package / @import chain /
      // CSS modules) apply in the preview. "" when there is no CSS.
      let jsText = "", cssText = "";
      try {
        for (const f of result.outputFiles || []) {
          const p = f.path || "";
          if (p.endsWith(".css")) { if (!cssText) cssText = f.text || ""; }
          else if (!jsText) { jsText = f.text || ""; }
        }
      } catch {}
      if (!jsText) throw new Error("Empty bundle output");
      return { ok: true, code: jsText, css: cssText };
    } catch (err) {
      const e = err?.errors?.[0];
      const loc = e?.location;
      const where = loc ? ` (${path.basename(loc.file || filePath)}:${loc.line}:${loc.column})` : "";
      const detail = e?.text || err?.message || String(err);
      // Provide more helpful hint for common failures
      let hint = "";
      if (isEnoent(err)) {
        hint = "\nHint: esbuild binary not found (ENOENT). In the installed app this means the update didn't unpack the binary — reinstall Idiot Box from the latest release. In dev, run `npm ci` to restore node_modules/@esbuild.";
      } else if (isEpipe(err)) {
        hint = "\nHint: esbuild service crashed (write EPIPE) — often caused by antivirus blocking the esbuild binary, a closed stdio pipe, or the service being killed. Try disabling antivirus temporarily, running `npm ci`, or restarting Idiot Box. The app has already retried once automatically.";
      } else if (detail.includes("Could not resolve")) hint = "\nHint: check import path / missing node_modules. Run `npm install` in project.";
      else if (detail.includes("Unexpected")) hint = "\nHint: JSX syntax error — check component file.";
      try { console.error("[component:bundle] failed:", detail); } catch {}
      return { ok: false, error: `${detail}${where}${hint}` };
    }
  });
});

// ─── Long path helper (Windows) ──────────────────────────────────────────────
const toLongPath = (p) => {
  if (process.platform !== "win32" || !p) return p;
  let n = p.replace(/\//g, "\\");
  if (n.startsWith("\\\\?\\")) return n;
  if (n.startsWith("\\\\")) return "\\\\?\\UNC\\" + n.slice(2);
  if (n.length >= 250 && path.isAbsolute(n) && !n.startsWith("\\\\?\\")) {
    return "\\\\?\\" + n;
  }
  return n;
};

// ─── Safe rename (handles EXDEV cross-device) ────────────────────────────────
function safeRename(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err.code === "EXDEV") {
      const st = fs.statSync(src);
      if (st.isDirectory()) fs.cpSync(src, dest, { recursive: true });
      else fs.copyFileSync(src, dest);
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

// ─── Project storage — app memory (userData) instead of polluting project ───
// Human-readable layout (v2):
//   <userData>/projects/
//     README.txt                  ← what this folder is (for humans)
//     index.json                  ← { version: 2, folders: { "<ProjectName>": { path, addedAt } } }
//     <ProjectName>/              ← folder named after the project (same name → " (2)", " (3)")
//       project.json              ← { projectPath, addedAt } (self-describing)
//       tabs.json / pinconfig.json / canvas-layout.json / drawing.excalidraw / visual-tokens.json
// Old `<name>-<hash12>` folders auto-migrate on first access
// (rename only — data safe, project files untouched).
const crypto = require("crypto");
const STORE_INDEX_VERSION = 2;
const getProjectStoreRoot = () => path.join(app.getPath("userData"), "projects");

const STORE_README =
  "Idiot Box — Main Storage Folder\r\n" +
  "================================\r\n" +
  "Each project's app data lives here (pins, tabs, canvas layout, drawings).\r\n" +
  "- Each folder is named after its project; project.json inside holds the original path.\r\n" +
  "- Deleting these files keeps PROJECT FILES safe — only app state (pins/tabs/canvas) resets.\r\n" +
  "- Open this same folder from the app via Storage menu -> \"Open Main Storage Folder\".\r\n";

// Create the root + README.txt (idempotent) — "Open Main Storage" opens this root,
// which lists all project folders.
function ensureStoreRoot() {
  try {
    const root = getProjectStoreRoot();
    fs.mkdirSync(root, { recursive: true });
    const readme = path.join(root, "README.txt");
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, STORE_README, "utf8");
    return root;
  } catch { return getProjectStoreRoot(); }
}

function sanitizeStoreName(name) {
  let s = String(name || "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").trim().slice(0, 48);
  if (!s) s = "project";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = "_" + s; // Windows reserved names
  return s;
}

// Read index.json — normalize the old format ({ "<absPath>": "<folder>", "_folder:<folder>": "<absPath>" })
// to the new format. Returns { folderName: { path, addedAt } }.
function readStoreIndex() {
  const root = getProjectStoreRoot();
  const idxFile = path.join(root, "index.json");
  const folders = {};
  try {
    const raw = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    if (raw && typeof raw === "object") {
      if (raw.folders && typeof raw.folders === "object") {
        for (const [folder, entry] of Object.entries(raw.folders)) {
          const p = typeof entry === "string" ? entry : entry?.path;
          if (folder && p) folders[folder] = typeof entry === "string" ? { path: p } : entry;
        }
      } else {
        for (const [k, v] of Object.entries(raw)) {
          if (!k.startsWith("_folder:") && typeof v === "string" && v) {
            if (!folders[v]) folders[v] = { path: k };
          }
        }
      }
    }
  } catch {}
  return folders;
}

function writeStoreIndex(folders) {
  try {
    const root = ensureStoreRoot();
    fs.writeFileSync(
      path.join(root, "index.json"),
      JSON.stringify({ version: STORE_INDEX_VERSION, folders }, null, 2)
    );
    return true;
  } catch { return false; }
}

function removeFromStoreIndex(resolvedPath) {
  try {
    const folders = readStoreIndex();
    let changed = false;
    for (const [f, entry] of Object.entries(folders)) {
      if (entry?.path === resolvedPath) { delete folders[f]; changed = true; break; }
    }
    if (changed) writeStoreIndex(folders);
  } catch {}
}

// Rebuild the old hashed name (for migration only)
function legacyStoreDirName(resolved) {
  try {
    const hash = crypto.createHash("md5").update(resolved).digest("hex").slice(0, 12);
    const safe = (path.basename(resolved) || "project").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "project";
    return `${safe}-${hash}`;
  } catch { return null; }
}

// Pick a human folder — on collision with another project append " (2)", " (3)"
function pickStoreFolder(root, base, resolved, folders) {
  const taken = (name) => {
    if (folders[name] && folders[name].path !== resolved) return true;
    try {
      if (fs.existsSync(path.join(root, name))) {
        // On disk but not in the index (orphan) — reuse it when project.json inside
        // holds our path, otherwise treat it as taken
        try {
          const pj = JSON.parse(fs.readFileSync(path.join(root, name, "project.json"), "utf8"));
          if (pj?.projectPath === resolved) return false;
        } catch {}
        return true;
      }
    } catch {}
    return false;
  };
  if (!taken(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base} (${i})`;
    if (!taken(cand)) return cand;
  }
  return `${base} (${Date.now().toString(36)})`;
}

function writeProjectJson(dir, folder, resolved, addedAt) {
  try {
    fs.writeFileSync(
      path.join(dir, "project.json"),
      JSON.stringify({ projectPath: resolved, folder, addedAt, app: "Idiot Box" }, null, 2)
    );
  } catch {}
}

// Recognize the old `<name>-<12hex>` style name (for migration)
const LEGACY_SUFFIX_RE = /-[0-9a-f]{12}$/;

function getProjectStoreDir(rootPath) {
  if (!rootPath) return null;
  try {
    const root = ensureStoreRoot();
    const resolved = path.resolve(rootPath);
    const folders = readStoreIndex();

    // 1) already mapped in the index?
    for (const [folder, entry] of Object.entries(folders)) {
      if (entry?.path === resolved) {
        // Migrate an old hashed name to a human name (rename, data safe)
        if (LEGACY_SUFFIX_RE.test(folder)) {
          const base = sanitizeStoreName(path.basename(resolved));
          const rest = { ...folders };
          delete rest[folder];
          const target = pickStoreFolder(root, base, resolved, rest);
          if (target !== folder) {
            const oldDir = path.join(root, folder);
            const newDir = path.join(root, target);
            try {
              if (fs.existsSync(oldDir)) fs.renameSync(oldDir, newDir);
              else fs.mkdirSync(newDir, { recursive: true });
              delete folders[folder];
              folders[target] = { ...entry, migratedFrom: folder };
              writeStoreIndex(folders);
              writeProjectJson(newDir, target, resolved, folders[target].addedAt || new Date().toISOString());
              return newDir;
            } catch {
              // fallback below: keep using the old folder
            }
          }
        }
        const dir = path.join(root, folder);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        try {
          if (!fs.existsSync(path.join(dir, "project.json"))) {
            writeProjectJson(dir, folder, resolved, entry.addedAt || new Date().toISOString());
          }
        } catch {}
        return dir;
      }
    }

    // 2) old hashed folder? → migrate to a human name (rename, data safe)
    const legacyName = legacyStoreDirName(resolved);
    if (legacyName && fs.existsSync(path.join(root, legacyName))) {
      const base = sanitizeStoreName(path.basename(resolved));
      const folder = pickStoreFolder(root, base, resolved, folders);
      try {
        fs.renameSync(path.join(root, legacyName), path.join(root, folder));
      } catch {
        // rename failed (locked?) → keep using the old folder, just map it
        folders[legacyName] = { path: resolved };
        writeStoreIndex(folders);
        return path.join(root, legacyName);
      }
      const addedAt = new Date().toISOString();
      folders[folder] = { path: resolved, addedAt, migratedFrom: legacyName };
      writeStoreIndex(folders);
      writeProjectJson(path.join(root, folder), folder, resolved, addedAt);
      return path.join(root, folder);
    }

    // 3) new human-readable folder
    const base = sanitizeStoreName(path.basename(resolved));
    const folder = pickStoreFolder(root, base, resolved, folders);
    const dir = path.join(root, folder);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const addedAt = new Date().toISOString();
    folders[folder] = { path: resolved, addedAt };
    writeStoreIndex(folders);
    writeProjectJson(dir, folder, resolved, addedAt);
    return dir;
  } catch { return null; }
}

// Migrate legacy files from project folder to new store (one-time, keeps project clean)
function migrateLegacyFile(rootPath, legacyRel, storeFileName) {
  try {
    if (!rootPath || !legacyRel || !storeFileName) return;
    const legacy = path.join(rootPath, legacyRel);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir || !fs.existsSync(legacy)) return;
    const dest = path.join(storeDir, storeFileName);
    if (fs.existsSync(dest)) return; // already migrated
    const st = fs.statSync(legacy);
    if (st.isDirectory()) {
      fs.cpSync(legacy, dest, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(legacy, dest);
    }
    // remove legacy after successful copy — keep project clean
    try { fs.rmSync(legacy, { recursive: true, force: true }); } catch {}
  } catch {}
}
function migrateLegacyIfNeeded(rootPath) {
  if (!rootPath) return;
  migrateLegacyFile(rootPath, path.join(".project_config", "tabs.json"), "tabs.json");
  migrateLegacyFile(rootPath, path.join(".project_config", ".pinconfig"), "pinconfig.json");
  migrateLegacyFile(rootPath, path.join(".canvas", "layout.json"), "canvas-layout.json");
  // No internal trash — deletes go to OS Recycle Bin via shell.trashItem.
  // Legacy .bin/.trash folders are left on disk (hidden from panel) and
  // cleaned only via projectStorage:clearTrash / clearAll.
}

// In-memory cache for project configs (app memory) — speeds up reads + survives until app quit
const memPinCache = new Map(); // rootPath -> data
const memTabsCache = new Map();
const memCanvasCache = new Map();

// ─── Settings ─────────────────────────────────────────────────────────────────
const SETTINGS_FILE = path.join(app.getPath("userData"), "settings.json");
const readSettings  = () => { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch { return {}; } };
const writeSettings = (d) => { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(d, null, 2)); return true; } catch { return false; } };
ipcMain.handle("settings:read",  () => readSettings());
ipcMain.handle("settings:write", (_e, data) => {
  const ok = writeSettings(data);
  if (ok) {
    // Broadcast to all windows — BroadcastChannel doesn't work across file:// origins in Electron,
    // so we use ipc to notify every renderer (editor, settings, etc.)
    for (const win of BrowserWindow.getAllWindows()) {
      try { win.webContents.send("settings:updated", data); } catch {}
    }
    // Editable keybindings rebuild the application menu so native
    // accelerators match what the user recorded.
    if (data && typeof data === "object" && Object.prototype.hasOwnProperty.call(data, "keybindings")) {
      try { rebuildMenu(); } catch {}
    }
  }
  return ok;
});

// ─── mise — on-demand runtimes for the Run button (https://mise.jdx.dev) ───
try {
  if (miseService && typeof miseService.setupMiseIpc === "function") {
    miseService.setupMiseIpc({ ipcMain });
  }
} catch (e) { console.warn("[main] mise-service setup failed:", e.message); }

// ─── Android Emulator — SDK rooted at <userData>/.appdata/android ───────────
// All sdkmanager/avdmanager/emulator/adb spawns use absolute sdk paths (no PATH).
try {
  if (androidManager && typeof androidManager.setupAndroidIpc === "function") {
    androidManager.setupAndroidIpc();
  }
} catch (e) { console.warn("[main] android setup failed:", e.message); }

// ─── Desktop Emulator — QEMU VMs rooted at <userData>/.appdata/qemu ─────────
try {
  if (qemuManager && typeof qemuManager.setupQemuIpc === "function") {
    qemuManager.setupQemuIpc();
  }
} catch (e) { console.warn("[main] qemu setup failed:", e.message); }

// ─── UI Zoom (View → UI Size — Ctrl + + / Ctrl + -) ──────────────────────────
// Whole-app zoom via Electron's webContents zoomFactor (0.25x to 3x).
// Persisted to settings.json as uiZoomFactor so it restores on next launch.
const ZOOM_MIN  = 0.25;
const ZOOM_MAX  = 3.0;
const ZOOM_STEP = 0.1;

function getUiZoomFactor() {
  try {
    const s = readSettings();
    const v = parseFloat(s.uiZoomFactor);
    if (Number.isFinite(v) && v >= ZOOM_MIN && v <= ZOOM_MAX) return Math.round(v * 100) / 100;
  } catch {}
  return 1;
}
function saveUiZoomFactor(factor) {
  try {
    const s = readSettings();
    s.uiZoomFactor = Math.round(factor * 100) / 100;
    writeSettings(s);
  } catch {}
}
function getFocusedWin() {
  try { return BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null; } catch { return null; }
}
// ── rebuildMenu: set application menu AND tell all renderer windows to
// re-fetch it via cet:refreshMenu. custom-electron-titlebar caches the
// serialized menu (with commandIds) in the renderer; if the menu is rebuilt
// without notifying the renderer, commandIds go stale and menu clicks silently
// fail. Call this instead of Menu.setApplicationMenu(buildMenu()) everywhere.
function rebuildMenu() {
  try { Menu.setApplicationMenu(buildMenu()); } catch {}
  try {
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    for (const w of wins) { try { w.webContents.send("cet:refreshMenu"); } catch {} }
  } catch {}
}
let _lastZoomAt = 0;
function applyUiZoom(win, factor) {
  // win may be null when called from IPC without sender; fallback to first window
  const targetWins = win && !win.isDestroyed() ? [win] : BrowserWindow.getAllWindows().filter(w=>!w.isDestroyed());
  // For global UI zoom, apply to all windows so Settings etc. stay in sync
  const allWins = BrowserWindow.getAllWindows().filter(w=>!w.isDestroyed());
  const now = Date.now();
  // Debounce rapid duplicate triggers (Menu accelerator + renderer fallback for same keypress)
  if (now - _lastZoomAt < 90) return;
  _lastZoomAt = now;
  factor = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(factor * 100) / 100));
  for (const w of (allWins.length ? allWins : targetWins)) {
    try { w.webContents.setZoomFactor(factor); } catch {}
  }
  saveUiZoomFactor(factor);
  rebuildMenu();
  for (const w of allWins) {
    try { w.webContents.send("zoom:changed", factor); } catch {}
  }
}
function zoomIn(win) {
  const w = win || getFocusedWin();
  if (!w) return;
  const cur = w.webContents.getZoomFactor();
  applyUiZoom(w, Math.min(ZOOM_MAX, +(cur + ZOOM_STEP).toFixed(2)));
}
function zoomOut(win) {
  const w = win || getFocusedWin();
  if (!w) return;
  const cur = w.webContents.getZoomFactor();
  applyUiZoom(w, Math.max(ZOOM_MIN, +(cur - ZOOM_STEP).toFixed(2)));
}
function zoomReset(win) {
  const w = win || getFocusedWin();
  if (!w) return;
  applyUiZoom(w, 1);
}

// IPC for renderer-initiated zoom (Ctrl+wheel, key fallback, status bar etc.)
ipcMain.handle("zoom:in",    (e) => { const w = BrowserWindow.fromWebContents(e.sender) || getFocusedWin(); zoomIn(w); return w ? w.webContents.getZoomFactor() : 1; });
ipcMain.handle("zoom:out",   (e) => { const w = BrowserWindow.fromWebContents(e.sender) || getFocusedWin(); zoomOut(w); return w ? w.webContents.getZoomFactor() : 1; });
ipcMain.handle("zoom:reset", (e) => { const w = BrowserWindow.fromWebContents(e.sender) || getFocusedWin(); zoomReset(w); return 1; });
ipcMain.handle("zoom:get",   (e) => { try { const w = BrowserWindow.fromWebContents(e.sender) || getFocusedWin(); return w ? w.webContents.getZoomFactor() : getUiZoomFactor(); } catch { return getUiZoomFactor(); } });
ipcMain.handle("zoom:set",   (e, factor) => { const w = BrowserWindow.fromWebContents(e.sender) || getFocusedWin(); if (w && Number.isFinite(factor)) applyUiZoom(w, factor); return w ? w.webContents.getZoomFactor() : getUiZoomFactor(); });

// ─── Editors (open files externally) ──────────────────────────────────────────
const KNOWN_EDITORS = [
  { id: "vscode",   label: "Visual Studio Code", commands: ["code"]               },
  { id: "cursor",   label: "Cursor",             commands: ["cursor"]             },
  { id: "windsurf", label: "Windsurf",           commands: ["windsurf"]           },
  { id: "zed",      label: "Zed",                commands: ["zed"]                },
  { id: "sublime",  label: "Sublime Text",       commands: ["subl","sublime_text"]},
  { id: "npp",      label: "Notepad++",          commands: ["notepad++"]          },
  { id: "webstorm", label: "WebStorm",           commands: ["webstorm"]           },
  { id: "idea",     label: "IntelliJ IDEA",      commands: ["idea"]               },
  { id: "rider",    label: "Rider",              commands: ["rider"]              },
  { id: "vstudio",  label: "Visual Studio",      commands: ["devenv"]             },
  { id: "android",  label: "Android Studio",     commands: ["studio"]             },
  { id: "vim",      label: "Vim",                commands: ["vim"]                },
  { id: "nvim",     label: "Neovim",             commands: ["nvim"]               },
  { id: "editor",   label: "Editor",               commands: []                     },
  { id: "system",   label: "System Default",       commands: []                     },
];
let _availableEditors = null;
const getAvailableEditors = () => {
  if (_availableEditors) return _availableEditors;
  const cmdExists = (cmd) => { try { require("child_process").execSync(process.platform === "win32" ? `where ${cmd}` : `which ${cmd}`, { stdio: "ignore" }); return true; } catch { return false; } };
  _availableEditors = [
    { id: "editor", label: "Editor" },
    ...KNOWN_EDITORS
      .filter((e) => e.id !== "system" && e.id !== "editor" && e.commands.some(cmdExists))
      .map((e) => ({ id: e.id, label: e.label }))
  ];
  return _availableEditors;
};
ipcMain.handle("editors:list", () => getAvailableEditors().map((e) => ({ id: e.id, label: e.label, available: true })));

ipcMain.handle("fs:openFile", async (event, { filePath, editorId }) => {
  if (editorId === "editor") {
    const win = (event.sender && !event.sender.isDestroyed?.() && BrowserWindow.fromWebContents(event.sender)) || focusMainWindow();
    if (win && !win.isDestroyed()) {
      try { win.webContents.send("editor:openFile", { filePath }); } catch {}
    }
    return { success: true, filePath };
  }
  const editor = KNOWN_EDITORS.find((e) => e.id === editorId);
  if (!editor || editor.id === "system" || !editor.commands.length) { await shell.openPath(filePath); return { success: true }; }
  try {
    // Windows editors are .cmd shims (code.cmd etc.) — spawn needs a shell to resolve them
    const child = spawn(editor.commands[0], [filePath], { detached: true, stdio: "ignore", shell: process.platform === "win32" });
    child.on("error", () => { shell.openPath(filePath).catch(() => {}); });
    child.unref();
    return { success: true };
  }
  catch { await shell.openPath(filePath); return { success: true }; }
});

ipcMain.handle("tabs:list", async (event) => {
  const win = (event.sender && !event.sender.isDestroyed?.() && BrowserWindow.fromWebContents(event.sender)) || focusMainWindow();
  if (!win || win.isDestroyed()) return [];
  try {
    const list = await win.webContents.executeJavaScript(`(() => {
      const m = window.__flexModel?.current;
      if (!m) return [];
      const tabs = [];
      const activeTabset = m.getActiveTabset?.();
      const activeSelectedNode = activeTabset?.getSelectedNode?.();
      const activeId = activeSelectedNode?.getId?.();
      const walk = (node) => {
        if (node.getType?.() === "tab") {
          const cfg = node.getConfig?.() || {};
          tabs.push({
            id: node.getId(),
            name: node.getName(),
            component: node.getComponent(),
            filePath: cfg.filePath || null,
            url: cfg.url || null,
            active: node.getId() === activeId || (node.getParent?.()?.getSelectedNode?.() === node),
          });
        }
        const ch = node.getChildren?.();
        if (ch) ch.forEach(walk);
      };
      walk(m.getRoot());
      return tabs;
    })()`);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
});

ipcMain.handle("tabs:open", async (event, { type, path: filePath, url, title, config } = {}) => {
  const win = (event.sender && !event.sender.isDestroyed?.() && BrowserWindow.fromWebContents(event.sender)) || focusMainWindow();
  if (!win || win.isDestroyed()) throw new Error("Main window not available");

  if (type === "settings") {
    openSettingsWindow(url || "general");
    return { success: true, tab: "settings" };
  }

  if (type === "editor" || (!type && filePath)) {
    const absPath = filePath ? (path.isAbsolute(filePath) ? filePath : path.resolve(lastProjectPath || process.cwd(), filePath)) : null;
    if (absPath) {
      try { win.webContents.send("editor:openFile", { filePath: absPath }); } catch {}
      return { success: true, tab: "editor", filePath: absPath };
    }
  }

  const script = `(() => {
    const t = ${JSON.stringify(type)};
    const p = ${JSON.stringify(filePath)};
    const u = ${JSON.stringify(url)};
    const title = ${JSON.stringify(title)};
    const cfg = ${JSON.stringify(config || {})};

    if (t === "terminal") {
      window.dispatchEvent(new CustomEvent("add-terminal-panel"));
      return { success: true, tab: "terminal" };
    }
    if (t === "browser") {
      const pageUrl = u || "https://www.google.com";
      window.dispatchEvent(new CustomEvent("add-browser-panel", { detail: { url: pageUrl, config: { type: "browser", title: title || "Browser", url: pageUrl } } }));
      return { success: true, tab: "browser", url: pageUrl };
    }
    if (t === "canvas") {
      window.dispatchEvent(new CustomEvent("add-canvas-panel", { detail: { filePath: p } }));
      return { success: true, tab: "canvas", filePath: p };
    }
    if (t === "openPencil") {
      window.dispatchEvent(new CustomEvent("add-open-pencil-panel"));
      return { success: true, tab: "openPencil" };
    }
    if (t === "git" || t === "gitPanel") {
      window.dispatchEvent(new CustomEvent("add-git-panel"));
      return { success: true, tab: "git" };
    }
    if (t === "ports") {
      window.dispatchEvent(new CustomEvent("add-ports-panel"));
      return { success: true, tab: "ports" };
    }
    if (t === "problems") {
      window.dispatchEvent(new CustomEvent("add-problems-panel"));
      return { success: true, tab: "problems" };
    }
    if (t === "output") {
      window.dispatchEvent(new CustomEvent("add-output-panel"));
      return { success: true, tab: "output" };
    }
    if (t === "runDebug" || t === "run") {
      window.dispatchEvent(new CustomEvent("add-run-panel"));
      return { success: true, tab: "runDebug" };
    }
    if (t === "androidEmulator" || t === "android") {
      window.dispatchEvent(new CustomEvent("add-android-panel"));
      return { success: true, tab: "androidEmulator" };
    }
    if (t === "extensions") {
      window.dispatchEvent(new CustomEvent("add-extensions-panel"));
      return { success: true, tab: "extensions" };
    }
    if (t === "componentPreview") {
      window.dispatchEvent(new CustomEvent("add-component-preview-panel"));
      return { success: true, tab: "componentPreview" };
    }
    if (t === "community") {
      window.dispatchEvent(new CustomEvent("add-community-panel"));
      return { success: true, tab: "community" };
    }
    if (t === "aiAgent" || t === "ai") {
      window.dispatchEvent(new CustomEvent("add-ai-agent-panel"));
      return { success: true, tab: "aiAgent" };
    }
    return { success: false, error: "Unknown tab type: " + t };
  })()`;
  return await win.webContents.executeJavaScript(script);
});

ipcMain.handle("tabs:close", async (event, { tabId, name, path: filePath } = {}) => {
  const win = (event.sender && !event.sender.isDestroyed?.() && BrowserWindow.fromWebContents(event.sender)) || focusMainWindow();
  if (!win || win.isDestroyed()) throw new Error("Main window not available");
  const script = `(() => {
    const m = window.__flexModel?.current;
    const Actions = window.__flexActions;
    if (!m) return { success: false, error: "Model not found" };
    const tid = ${JSON.stringify(tabId || null)};
    const tname = ${JSON.stringify(name ? String(name).toLowerCase() : null)};
    const tpath = ${JSON.stringify(filePath ? String(filePath).toLowerCase() : null)};

    let target = null;
    if (tid) target = m.getNodeById(tid);
    if (!target) {
      const walk = (node) => {
        if (target) return;
        if (node.getType?.() === "tab") {
          const cfg = node.getConfig?.() || {};
          const fp = (cfg.filePath || "").toLowerCase();
          const n = (node.getName?.() || "").toLowerCase();
          if (tpath && fp && (fp === tpath || fp.endsWith(tpath) || fp.includes(tpath))) target = node;
          else if (tname && (n === tname || n.includes(tname))) target = node;
        }
        const ch = node.getChildren?.();
        if (ch) ch.forEach(walk);
      };
      walk(m.getRoot());
    }
    if (target) {
      const id = target.getId();
      const n = target.getName();
      if (Actions?.deleteTab) m.doAction(Actions.deleteTab(id));
      return { success: true, closed: id, name: n };
    }
    return { success: false, error: "Tab not found" };
  })()`;
  return await win.webContents.executeJavaScript(script);
});

ipcMain.handle("tabs:select", async (event, { tabId, name, path: filePath } = {}) => {
  const win = (event.sender && !event.sender.isDestroyed?.() && BrowserWindow.fromWebContents(event.sender)) || focusMainWindow();
  if (!win || win.isDestroyed()) throw new Error("Main window not available");
  const script = `(() => {
    const m = window.__flexModel?.current;
    const Actions = window.__flexActions;
    if (!m) return { success: false, error: "Model not found" };
    const tid = ${JSON.stringify(tabId || null)};
    const tname = ${JSON.stringify(name ? String(name).toLowerCase() : null)};
    const tpath = ${JSON.stringify(filePath ? String(filePath).toLowerCase() : null)};

    let target = null;
    if (tid) target = m.getNodeById(tid);
    if (!target) {
      const walk = (node) => {
        if (target) return;
        if (node.getType?.() === "tab") {
          const cfg = node.getConfig?.() || {};
          const fp = (cfg.filePath || "").toLowerCase();
          const n = (node.getName?.() || "").toLowerCase();
          if (tpath && fp && (fp === tpath || fp.endsWith(tpath) || fp.includes(tpath))) target = node;
          else if (tname && (n === tname || n.includes(tname))) target = node;
        }
        const ch = node.getChildren?.();
        if (ch) ch.forEach(walk);
      };
      walk(m.getRoot());
    }
    if (target) {
      const id = target.getId();
      const n = target.getName();
      if (Actions?.selectTab) m.doAction(Actions.selectTab(id));
      return { success: true, selected: id, name: n };
    }
    return { success: false, error: "Tab not found" };
  })()`;
  return await win.webContents.executeJavaScript(script);
});

// Binary/media extensions never enter local history.
const NON_TEXT_HISTORY_RE = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|avif|pdf|zip|gz|tgz|7z|rar|exe|dll|so|dylib|node|db|sqlite3?|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|flac|webm|mov|avi|mkv|wasm|class|jar|pyc)$/i;

/** Snapshot the previous on-disk content before an overwrite (best effort). */
function snapshotBeforeWrite(filePath, nextText, reason = "Saved") {
  try {
    if (!filePath || NON_TEXT_HISTORY_RE.test(filePath)) return;
    const full = toLongPath(filePath);
    if (!fs.existsSync(full)) return;
    const old = fs.readFileSync(full, "utf8");
    if (old === nextText) return;
    localHistory.recordSnapshotSync(full, old, reason);
  } catch {}
}

ipcMain.handle("fs:writeFile", async (_e, { filePath, text }) => {
  try {
    const full = toLongPath(filePath);
    snapshotBeforeWrite(filePath, text, "Saved");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, "utf8");
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── Live Edit (Browser edit-mode) — text-only, auto detection html/js/jsx/ts/tsx ─
const LIVE_EDIT_EXTS = new Set([".html", ".htm", ".js", ".jsx", ".ts", ".tsx"]);
const LIVE_EDIT_IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "out", "coverage", ".cache", ".parcel-cache", ".turbo", ".vscode", ".idea", ".output", ".trash", ".project_config", ".canvas", "trash"]);

function decodeIbxFileUrl(url) {
  try {
    if (!url || typeof url !== "string") return null;
    let p = url.trim();
    // ibx-file://file/C:/...  or ibx-file://file//C:/...
    if (p.startsWith("ibx-file://")) {
      p = p.replace(/^ibx-file:\/\/file\//, "").replace(/^ibx-file:\/\//, "");
      // remove leading slash for Windows drive
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
      // decode URI components and hash fragments
      p = decodeURI(p.replace(/#/g, "%23").split("?")[0].split("#")[0]);
      // ibx-file urls encode backslashes as / still
      p = p.replace(/\//g, path.sep);
      // on Windows, ensure drive letter
      if (process.platform === "win32" && /^[A-Za-z]:/.test(p)) p = p.replace(/\//g, "\\");
      return p;
    }
    if (p.startsWith("file://")) {
      try { return path.normalize(decodeURI(new URL(p).pathname).replace(/^\/([A-Za-z]:)/, "$1")); } catch { return null; }
    }
    return null;
  } catch { return null; }
}

function liveEditAlreadyApplied({ projectRoot, url, newStr }) {
  try {
    const n = String(newStr || "").trim();
    if (!n) return null;
    const p = decodeIbxFileUrl(url);
    if (!p || !fs.existsSync(toLongPath(p))) return null;
    const st = fs.statSync(toLongPath(p));
    if (!st.isFile()) return null;
    const c = fs.readFileSync(toLongPath(p), "utf8");
    if (!c.includes(n)) return null;
    const root = projectRoot || lastProjectPath;
    const rel = root ? path.relative(root, p).replace(/\\/g, "/") : path.basename(p);
    return { ok: true, filePath: p, rel, ext: path.extname(p).toLowerCase(), replaced: n, alreadyApplied: true };
  } catch { return null; }
}

function scoreLiveEditContext(content, pos, outerSnippet, tagName, oldText) {
  try {
    const ctxStart = Math.max(0, pos - 400);
    const ctxEnd = Math.min(content.length, pos + oldText.length + 400);
    const ctx = content.slice(ctxStart, ctxEnd);
    const ctxLow = ctx.toLowerCase();
    const snippetLow = String(outerSnippet || "").toLowerCase().slice(0, 800);
    let score = 0;
    // Exact snippet overlap (outerHTML)
    if (snippetLow && ctxLow.includes(snippetLow.slice(0, 80))) score += 100;
    else if (snippetLow) {
      // token overlap
      const tokens = snippetLow.split(/[^a-z0-9]+/).filter(t => t.length >= 3).slice(0, 20);
      let hits = 0;
      for (const tok of tokens) if (ctxLow.includes(tok)) hits++;
      score += hits * 6;
    }
    // tagName proximity
    if (tagName) {
      const tn = String(tagName).toLowerCase();
      if (ctxLow.includes("<" + tn)) score += 18;
      if (ctxLow.includes("</" + tn)) score += 10;
    }
    // Prefer occurrence where oldText is inside JSX/HTML tag content: check surrounding chars
    const before = content.slice(Math.max(0, pos - 4), pos);
    const after = content.slice(pos + oldText.length, pos + oldText.length + 4);
    if (before.includes(">") || before.includes('"') || before.includes("'") || before.includes("`") || before.includes("{")) score += 4;
    if (after.includes("<") || after.includes('"') || after.includes("'") || after.includes("`") || after.includes("}")) score += 4;
    // Prefer closer to snippet tag
    // Smaller distance? not needed
    return score;
  } catch { return 0; }
}

// ── Live Edit file search (shared by apply/locate/html/revert callers) ───
// needles: strings — file matches if it contains ANY of them (exact), else
// the first needle's normalized-whitespace form. Pure fs/path (testable).
// Returns { root, directPath, found: [{ path, content }], error }.
function liveEditFindFiles({ projectRoot, url, needles = [], exts = LIVE_EDIT_EXTS } = {}) {
  const clean = [];
  for (const s of needles || []) {
    const t = String(s || "");
    if (t && t.trim() && clean.indexOf(t) === -1) clean.push(t);
  }
  if (!clean.length) return { root: null, directPath: null, found: [], error: "Empty search text" };
  const normFirst = clean[0].trim().replace(/\s+/g, " ");
  // 1) ibx-file direct path first
  let directPath = null;
  try {
    const ibxPath = decodeIbxFileUrl(url);
    if (ibxPath && fs.existsSync(toLongPath(ibxPath))) {
      const st = fs.statSync(toLongPath(ibxPath));
      if (st.isFile() && exts.has(path.extname(ibxPath).toLowerCase())) {
        const contentCheck = fs.readFileSync(toLongPath(ibxPath), "utf8");
        const hitExact = clean.some((t) => contentCheck.includes(t));
        const hitNorm = !hitExact && normFirst.length >= 3 &&
          contentCheck.replace(/\s+/g, " ").includes(normFirst);
        if (hitExact || hitNorm) directPath = ibxPath;
      }
    }
  } catch {}
  if (directPath) {
    let content = "";
    try { content = fs.readFileSync(toLongPath(directPath), "utf8"); } catch {}
    return { root: projectRoot || lastProjectPath, directPath, found: [{ path: directPath, content }] };
  }
  // 2) iterative project walk
  const root = projectRoot || lastProjectPath;
  if (!root || !fs.existsSync(toLongPath(root))) {
    return { root, directPath: null, found: [], error: "No project open — open a project or load a project file via ibx-file" };
  }
  const stack = [path.resolve(root)];
  const visited = new Set();
  const found = [];
  const limitFiles = 8000;
  let scanned = 0;
  while (stack.length && found.length < 80 && scanned < limitFiles) {
    const dir = stack.pop();
    let real = dir;
    try { real = fs.realpathSync(toLongPath(dir)); } catch {}
    if (visited.has(real)) continue;
    visited.add(real);
    let entries = [];
    try { entries = fs.readdirSync(toLongPath(dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".env" && e.name !== ".env.example") continue;
      if (LIVE_EDIT_IGNORE_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!exts.has(ext)) continue;
        scanned++;
        if (scanned > limitFiles) break;
        try {
          const st = fs.statSync(toLongPath(full));
          if (st.size > 2 * 1024 * 1024) continue; // skip huge
          const content = fs.readFileSync(toLongPath(full), "utf8");
          if (clean.some((t) => content.includes(t))) {
            found.push({ path: full, content });
            if (found.length >= 80) break;
          } else if (normFirst.length >= 3) {
            // normalized whitespace fallback
            const snippet = normFirst.slice(0, 60);
            if (content.includes(snippet)) {
              const normContent = content.replace(/\s+/g, " ");
              if (normContent.includes(normFirst)) found.push({ path: full, content });
            }
          }
        } catch {}
        if (found.length >= 80) break;
      }
    }
  }
  return { root, directPath: null, found };
}

ipcMain.handle("liveEdit:applyTextChange", async (_e, { projectRoot, url, oldText, newText, outerSnippet, tagName } = {}) => {
  try {
    const o = String(oldText || "");
    const n = String(newText || "");
    if (!o || !o.trim()) return { ok: false, error: "Empty original text" };
    if (o === n) return { ok: false, error: "No change" };
    if (n.length > 5000) return { ok: false, error: "New text too long" };
    const oldTrim = o.trim();
    const newTrim = n.trim();
    // Shared finder: ibx-file direct path, else project walk.
    const search = liveEditFindFiles({ projectRoot, url, needles: [oldTrim, o] });
    if (search.error && !search.found.length) return { ok: false, error: search.error };
    const found = search.found;
    let candidates = [];
    if (search.directPath) {
      candidates = [search.directPath];
    } else {
      if (!found.length) {
        const aa = liveEditAlreadyApplied({ projectRoot, url, newStr: newTrim });
        if (aa) return aa;
        const rname = search.root ? path.basename(search.root) : "(unknown)";
        return { ok: false, error: `Text "${oldTrim.slice(0, 40)}" not found in project (${rname}). Auto detection searched html/js/jsx/ts/tsx.` };
      }
      if (found.length === 1) {
        candidates = [found[0].path];
        // keep content for scoring optimization
      } else {
        // rank by context score
        let best = null;
        let bestScore = -1;
        let bestPos = -1;
        let bestContent = null;
        for (const { path: fp, content } of found) {
          let pos = content.indexOf(oldTrim);
          let localBestPos = -1;
          let localBestScore = -1;
          let idx = pos;
          let iter = 0;
          while (idx !== -1 && iter < 12) {
            const sc = scoreLiveEditContext(content, idx, outerSnippet, tagName, oldTrim);
            if (sc > localBestScore) { localBestScore = sc; localBestPos = idx; }
            idx = content.indexOf(oldTrim, idx + 1);
            iter++;
          }
          // also try original o (untrimmed) if different
          if (o !== oldTrim) {
            let idx2 = content.indexOf(o);
            let it2 = 0;
            while (idx2 !== -1 && it2 < 6) {
              const sc = scoreLiveEditContext(content, idx2, outerSnippet, tagName, o);
              if (sc > localBestScore) { localBestScore = sc; localBestPos = idx2; }
              // store which oldText matched best for replacement
              idx2 = content.indexOf(o, idx2 + 1);
              it2++;
            }
          }
          if (localBestScore > bestScore) {
            bestScore = localBestScore;
            best = fp;
            bestPos = localBestPos;
            bestContent = content;
          }
        }
        // If scores are tied low (0), prefer shortest path or recently modified? Prefer file with smaller size or jsx/tsx first
        if (bestScore <= 0) {
          // fallback: prefer .tsx/.jsx/.html over .js/.ts, and shorter path depth
          found.sort((a, b) => {
            const rank = (p) => {
              const e = path.extname(p.path).toLowerCase();
              if (e === ".tsx" || e === ".jsx") return 0;
              if (e === ".html" || e === ".htm") return 1;
              return 2;
            };
            const ra = rank(a), rb = rank(b);
            if (ra !== rb) return ra - rb;
            return a.path.length - b.path.length;
          });
          best = found[0].path;
          bestContent = found[0].content;
          bestPos = bestContent.indexOf(oldTrim) !== -1 ? bestContent.indexOf(oldTrim) : bestContent.indexOf(o);
        }
        candidates = best ? [best] : found.slice(0, 1).map(f=>f.path);
        // store bestPos for precise replacement
        if (best && bestPos !== -1) {
          // attach via map
          global.__liveEditBestPos = { file: best, pos: bestPos, oldUsed: (bestContent.indexOf(oldTrim, bestPos)===bestPos ? oldTrim : o) };
        }
      }
    }

    const targetPath = candidates[0];
    if (!targetPath) return { ok: false, error: "No candidate file found" };

    // Read, replace at best position if available, else global first occurrence
    let content = fs.readFileSync(toLongPath(targetPath), "utf8");
    let oldUsed = oldTrim;
    let pos = -1;
    const bestInfo = global.__liveEditBestPos && global.__liveEditBestPos.file === targetPath ? global.__liveEditBestPos : null;
    if (bestInfo && typeof bestInfo.pos === "number" && bestInfo.pos >= 0) {
      pos = bestInfo.pos;
      oldUsed = bestInfo.oldUsed || oldTrim;
      // verify still at position
      if (content.slice(pos, pos + oldUsed.length) !== oldUsed) {
        pos = content.indexOf(oldTrim);
        if (pos === -1) pos = content.indexOf(o);
        if (pos !== -1) oldUsed = content.slice(pos, pos + (content.indexOf(oldTrim) !== -1 ? oldTrim.length : o.length));
      }
    } else {
      pos = content.indexOf(oldTrim);
      if (pos === -1) { pos = content.indexOf(o); if (pos !== -1) oldUsed = o; }
      // try normalized fallback: find via regex whitespace flexible
      if (pos === -1) {
        const esc = oldTrim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pat = esc.replace(/\s+/g, "\\s+");
        try {
          const re = new RegExp(pat);
          const m = content.match(re);
          if (m && m.index !== undefined) { pos = m.index; oldUsed = m[0]; }
        } catch {}
      }
    }
    if (pos === -1) {
      const nT = String(newTrim || "").trim();
      if (nT && content.includes(nT)) {
        const rootAA = projectRoot || lastProjectPath;
        return { ok: true, filePath: targetPath, rel: rootAA ? path.relative(rootAA, targetPath).replace(/\\/g, "/") : path.basename(targetPath), ext: path.extname(targetPath).toLowerCase(), replaced: nT, alreadyApplied: true };
      }
      return { ok: false, error: `Text "${oldTrim.slice(0,40)}" not found at expected location in ${path.basename(targetPath)}` };
    }

    const newContent = content.slice(0, pos) + newTrim + content.slice(pos + oldUsed.length);
    // safety: ensure file still valid? For html/jsx we could do light check, but skip
    localHistory.recordSnapshotSync(targetPath, content, "Live edit");
    fs.writeFileSync(toLongPath(targetPath), newContent, "utf8");
    // clear cache
    try { global.__liveEditBestPos = null; } catch {}
    const rel = (projectRoot || lastProjectPath) ? path.relative(projectRoot || lastProjectPath, targetPath).replace(/\\/g, "/") : path.basename(targetPath);
    // notify renderer for live update (Monaco etc.)
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send("liveEdit:fileChanged", { filePath: targetPath, rel, oldText: oldUsed, newText: newTrim });
      }
    } catch {}
    // replaced: the exact slice that was in the file (for undo — whitespace-safe).
    return { ok: true, filePath: targetPath, rel, ext: path.extname(targetPath).toLowerCase(), replaced: oldUsed };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// ── Live Edit: locate only (hover hint — no writes) ────────────────
// Returns { ok, filePath, rel, candidates } — best guess for where the patch goes.
ipcMain.handle("liveEdit:locate", async (_e, { projectRoot, url, oldText, outerSnippet, tagName } = {}) => {
  try {
    const needle = String(oldText || "").trim();
    if (!needle) return { ok: false };
    const search = liveEditFindFiles({ projectRoot, url, needles: [needle] });
    if (!search.found.length) return { ok: false };
    let best = search.directPath || search.found[0].path;
    let bestScore = -1;
    if (!search.directPath && search.found.length > 1) {
      // Cheap rank: context score on the first occurrence (cap 10 files).
      for (const { path: fp, content } of search.found.slice(0, 10)) {
        const pos = content.indexOf(needle);
        if (pos === -1) continue;
        let sc = 0;
        try { sc = scoreLiveEditContext(content, pos, outerSnippet, tagName, needle); } catch {}
        if (sc > bestScore) { bestScore = sc; best = fp; }
      }
    }
    const root = search.root || projectRoot || lastProjectPath;
    const rel = root ? path.relative(root, best).replace(/\\/g, "/") : path.basename(best);
    return { ok: true, filePath: best, rel, candidates: search.found.length };
  } catch {
    return { ok: false };
  }
});

// ── Live Edit: whole-element HTML replace (attributes / inline styles) ───
// oldHtml: the element's ORIGINAL outerHTML; newHtml: the edited outerHTML.
// Whitespace-normalized matching (file formatting may differ).
ipcMain.handle("liveEdit:applyHtmlChange", async (_e, { projectRoot, url, oldHtml, newHtml, tagName } = {}) => {
  try {
    const o = String(oldHtml || "");
    const n = String(newHtml || "");
    if (!o.trim() || !n.trim()) return { ok: false, error: "Empty element" };
    if (o === n) return { ok: false, error: "No change" };
    if (n.length > 20000) return { ok: false, error: "Element too large (20KB max)" };
    const oTrim = o.trim();
    const search = liveEditFindFiles({ projectRoot, url, needles: [oTrim] });
    if (search.error && !search.found.length) return { ok: false, error: search.error };
    if (!search.found.length) {
      const aa = liveEditAlreadyApplied({ projectRoot, url, newStr: n });
      if (aa) return aa;
      const rname = search.root ? path.basename(search.root) : "(unknown)";
      return { ok: false, error: `Element not found in project (${rname})` };
    }
    // Rank candidates with the same context scorer (outerSnippet = new html).
    let files = search.found;
    if (!search.directPath && files.length > 1) {
      const ranked = files.map(({ path: fp, content }) => {
        const pos = content.indexOf(oTrim);
        let sc = -1;
        if (pos !== -1) {
          try { sc = scoreLiveEditContext(content, pos, n.slice(0, 800), tagName, oTrim); } catch {}
        }
        return { fp, content, sc };
      }).sort((a, b) => b.sc - a.sc);
      files = ranked.map(({ fp, content }) => ({ path: fp, content }));
    }
    const targetPath = search.directPath || files[0].path;
    let content = fs.readFileSync(toLongPath(targetPath), "utf8");
    // 1) exact, 2) whitespace-normalized regex.
    let pos = content.indexOf(oTrim);
    let oldUsed = oTrim;
    if (pos === -1) {
      const esc = oTrim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      try {
        const m = content.match(new RegExp(esc.replace(/\s+/g, "\\s+")));
        if (m && m.index !== undefined) { pos = m.index; oldUsed = m[0]; }
      } catch {}
    }
    if (pos === -1) {
      const nT = String(n || "").trim();
      if (nT && content.includes(nT)) {
        const rootAA = projectRoot || lastProjectPath;
        return { ok: true, filePath: targetPath, rel: rootAA ? path.relative(rootAA, targetPath).replace(/\\/g, "/") : path.basename(targetPath), ext: path.extname(targetPath).toLowerCase(), replaced: nT, alreadyApplied: true };
      }
      return { ok: false, error: `Element not found at expected location in ${path.basename(targetPath)}` };
    }
    const newContent = content.slice(0, pos) + n.trim() + content.slice(pos + oldUsed.length);
    localHistory.recordSnapshotSync(targetPath, content, "Live edit");
    fs.writeFileSync(toLongPath(targetPath), newContent, "utf8");
    const root = projectRoot || lastProjectPath;
    const rel = root ? path.relative(root, targetPath).replace(/\\/g, "/") : path.basename(targetPath);
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send("liveEdit:fileChanged", { filePath: targetPath, rel, oldText: oldUsed.slice(0, 120), newText: n.trim().slice(0, 120) });
      }
    } catch {}
    return { ok: true, filePath: targetPath, rel, ext: path.extname(targetPath).toLowerCase(), replaced: oldUsed };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// ── Live Edit: undo (if the applied text is still there, write back the original) ───
ipcMain.handle("liveEdit:revert", async (_e, { filePath, appliedText, originalText } = {}) => {
  try {
    const a = String(appliedText ?? "");
    const o = String(originalText ?? "");
    if (!filePath || !a || !o || a === o) return { ok: false, error: "Nothing to revert" };
    if (!fs.existsSync(toLongPath(filePath))) return { ok: false, error: "File no longer exists" };
    let content = fs.readFileSync(toLongPath(filePath), "utf8");
    let pos = content.indexOf(a);
    let used = a;
    if (pos === -1) {
      const t = a.trim();
      if (t && t !== a) { pos = content.indexOf(t); if (pos !== -1) used = t; }
    }
    if (pos === -1) return { ok: false, error: "File changed since edit — revert manually in the editor" };
    content = content.slice(0, pos) + o + content.slice(pos + used.length);
    localHistory.recordSnapshotSync(filePath, content, "Live edit revert");
    fs.writeFileSync(toLongPath(filePath), content, "utf8");
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send("liveEdit:fileChanged", { filePath, rel: path.basename(filePath), oldText: used.slice(0, 120), newText: o.slice(0, 120) });
      }
    } catch {}
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("fs:saveFileAs", async (event, { filePath, text }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const defaultName = filePath ? filePath.replace(/.*[\\/]/, "") : "untitled.txt";
  const { canceled, filePath: newPath } = await dialog.showSaveDialog(win, {
    title: "Save As",
    defaultPath: defaultName,
  });
  if (canceled || !newPath) return { canceled: true };
  try {
    snapshotBeforeWrite(newPath, text, "Saved");
    fs.writeFileSync(toLongPath(newPath), text, "utf8");
    return { canceled: false, path: newPath };
  } catch (err) {
    return { canceled: false, error: err.message };
  }
});

ipcMain.handle("dialog:confirm", async (event, message) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["Cancel", "OK"],
    defaultId: 1,
    cancelId: 0,
    message,
  });
  return response === 1;
});

// ─── Media Viewer: edited image save (binary dataURL → file) ───────────────
function parseImageDataUrl(dataUrl) {
  const m = String(dataUrl || "").match(/^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/);
  if (!m) return null;
  return { mime: m[1], buf: Buffer.from(m[2], "base64") };
}
ipcMain.handle("media:saveImage", async (_e, { filePath, dataUrl }) => {
  try {
    const p = parseImageDataUrl(dataUrl);
    if (!filePath || !p) return { ok: false, error: "Bad image data" };
    fs.writeFileSync(toLongPath(filePath), p.buf);
    return { ok: true, path: filePath };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle("media:saveImageAs", async (event, { filePath, dataUrl, defaultName }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const p = parseImageDataUrl(dataUrl);
  if (!p) return { ok: false, error: "Bad image data" };
  const ext = p.mime === "image/png" ? "png" : p.mime === "image/webp" ? "webp" : "jpg";
  const { canceled, filePath: newPath } = await dialog.showSaveDialog(win, {
    title: "Save Image As",
    defaultPath: defaultName || (filePath ? filePath.replace(/.*[\\/]/, "") : `image.${ext}`),
    filters: [
      { name: "PNG Image", extensions: ["png"] },
      { name: "JPEG Image", extensions: ["jpg", "jpeg"] },
      { name: "WebP Image", extensions: ["webp"] },
      { name: "All Files", extensions: ["*"] },
    ],
  });
  if (canceled || !newPath) return { canceled: true };
  try {
    fs.writeFileSync(toLongPath(newPath), p.buf);
    return { canceled: false, ok: true, path: newPath };
  } catch (err) { return { canceled: false, ok: false, error: err.message }; }
});

// 3-way unsaved-changes guard for editor tab close (Save / Don't Save / Cancel)
ipcMain.handle("dialog:confirmSave", async (event, fileName) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const name = String(fileName || "Untitled").split(/[\\/]/).pop() || "Untitled";
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["Save", "Don't Save", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    message: `"${name}" has unsaved changes.`,
    detail: "Do you want to save your changes before closing?",
  });
  return ["save", "dontSave", "cancel"][response] || "cancel";
});

ipcMain.handle("dialog:alert", async (event, message) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  await dialog.showMessageBox(win, {
    type: "error",
    buttons: ["OK"],
    defaultId: 0,
    message,
  });
});

// ─── Dialog ───────────────────────────────────────────────────────────────────
ipcMain.handle("dialog:openFolder", async (event) => {
  const r = await dialog.showOpenDialog({ properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths.length) return null;
  const folderPath = r.filePaths[0];
  const res = openProjectDirect(folderPath, event.sender);
  return res.ok ? folderPath : null;
});
// Drop-import + Open button shared path — no dialog, open directly.
// (dialog:openFolder passes through a dialog first, drop passes the path directly — both end up here.)
function openProjectDirect(folderPath, sender) {
  try {
    if (!folderPath || typeof folderPath !== "string") return { ok: false, error: "No path provided" };
    let st = null;
    try { st = fs.statSync(toLongPath(folderPath)); } catch {}
    if (!st || !st.isDirectory()) return { ok: false, error: "Not a folder" };
    lastProjectPath = folderPath;
    addRecentProject(folderPath);
    // Broadcast to the renderer — sender may be a stub (from MCP), so also
    // fall back to the real main-window webContents if the send fails.
    let sent = false;
    try { sender.send("menu:openProject", folderPath); sent = true; } catch {}
    if (!sent) {
      try {
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
        const main = wins.find((w) => {
          const u = w.webContents?.getURL?.() || "";
          return !u.includes("popout.html") && !u.includes("settings.html");
        }) || wins[0];
        if (main) main.webContents.send("menu:openProject", folderPath);
      } catch {}
    }
    // Re-sync the OpenCode MCP config so AI tools target the new project root.
    try {
      if (mcpServer && typeof mcpServer.getMcpUrl === "function" && typeof mcpServer.syncOpenCodeConfig === "function") {
        mcpServer.syncOpenCodeConfig(mcpServer.getMcpUrl(), folderPath);
      }
    } catch {}
    return { ok: true };
  } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}
ipcMain.handle("project:openDirect", async (event, folderPath) => {
  return openProjectDirect(folderPath, event.sender);
});
ipcMain.handle("dialog:browseFolder", async (_e, opts) => {
  const o = opts && typeof opts === "object" ? opts : {};
  const r = await dialog.showOpenDialog({
    title: typeof o.title === "string" && o.title ? o.title : "Select folder",
    ...(o.defaultPath ? { defaultPath: o.defaultPath } : {}),
    properties: ["openDirectory", "createDirectory"],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
ipcMain.handle("dialog:openImage", async () => {
  const r = await dialog.showOpenDialog({
    title: "Choose wallpaper",
    properties: ["openFile"],
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
ipcMain.handle("dialog:getDefaultLocation", async () => {
  try {
    // Prefer Documents/Projects, fallback to home
    const docs = app.getPath("documents");
    return docs;
  } catch {
    try { return app.getPath("home"); } catch { return ""; }
  }
});

// ─── Directory reads ──────────────────────────────────────────────────────────
const sortByName = (arr) => arr.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

ipcMain.handle("fs:readDir", async (_e, dirPath) => {
  try {
    return sortByName(fs.readdirSync(toLongPath(dirPath), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .filter((e) => e.name !== ".bin" && e.name !== ".trash")
      .map((e) => ({ name: e.name, path: path.join(dirPath, e.name) })));
  } catch { return []; }
});

ipcMain.handle("fs:readDirAll", async (_e, dirPath, options) => {
  try {
    const entries = fs.readdirSync(toLongPath(dirPath), { withFileTypes: true }).filter((e) => e.name !== ".bin" && e.name !== ".trash");
    return [
      ...sortByName(entries.filter((e) => e.isDirectory()).map((e) => ({ name: e.name, path: path.join(dirPath, e.name), isDir: true }))),
      ...sortByName(entries.filter((e) => e.isFile()).map((e)      => ({ name: e.name, path: path.join(dirPath, e.name), isDir: false }))),
    ];
  } catch (err) {
    if (options?.reportErrors) throw err;
    return [];
  }
});

// ─── File finder (Ctrl+P) and text search (Ctrl+Shift+F) ───────────────────────
const FIND_IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", "out", "coverage", ".cache", ".parcel-cache", ".turbo", ".vscode", ".idea", ".output", ".trash", ".bin"]);
const FIND_IGNORE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".svg", ".ico", ".mp4", ".webm", ".avi", ".mov", ".mkv", ".woff", ".woff2", ".ttf", ".eot", ".zip", ".tar", ".gz", ".pdf", ".exe", ".dll", ".lock", ".map", ".wasm"]);
function shouldIgnoreFile(name, isDir) {
  if (name.startsWith(".")) return name !== ".env" && name !== ".env.example" && name !== ".project_config" && name !== ".canvas";
  if (isDir) return FIND_IGNORE_DIRS.has(name);
  const ext = path.extname(name).toLowerCase();
  return FIND_IGNORE_EXTS.has(ext);
}
ipcMain.handle("fs:findFiles", async (_e, rootPath, query = "", limit = 100) => {
  if (!rootPath || !fs.existsSync(rootPath)) return [];
  const q = String(query || "").toLowerCase().trim();
  const results = [];
  const stack = [rootPath];
  const visitedDirs = new Set();
  const gitignore = (() => {
    try {
      const gi = fs.readFileSync(path.join(rootPath, ".gitignore"), "utf8");
      return gi.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.replace(/\/$/, ""));
    } catch { return []; }
  })();
  const gitignoreWildcardMatch = (value, pattern) => {
    const parts = String(pattern).split("*");
    let pos = 0;

    if (parts[0] && !value.startsWith(parts[0])) return false;
    pos = parts[0] ? parts[0].length : 0;

    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (i === parts.length - 1 && !pattern.endsWith("*")) {
        return value.endsWith(part) && pos <= value.length - part.length;
      }
      const matchAt = value.indexOf(part, pos);
      if (matchAt < 0) return false;
      pos = matchAt + part.length;
    }

    return true;
  };

  const isIgnoredByGitignore = (rel) => gitignore.some((pat) => {
    if (pat.includes("*")) {
      return gitignoreWildcardMatch(rel, pat) || gitignoreWildcardMatch(path.basename(rel), pat);
    }
    return rel === pat || rel.startsWith(pat + "/") || path.basename(rel) === pat;
  });
  while (stack.length && results.length < limit * 3) {
    const dir = stack.pop();
    try {
      const real = fs.realpathSync(dir);
      if (visitedDirs.has(real)) continue;
      visitedDirs.add(real);
    } catch {}
    let entries = [];
    try { entries = fs.readdirSync(toLongPath(dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (shouldIgnoreFile(e.name, e.isDirectory())) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(rootPath, full).replace(/\\/g, "/");
      if (isIgnoredByGitignore(rel)) continue;
      if (e.isDirectory()) {
        stack.push(full);
      } else {
        if (!q || rel.toLowerCase().includes(q) || e.name.toLowerCase().includes(q)) {
          results.push({ path: full, rel, name: e.name });
          if (results.length >= limit) break;
        } else if (q) {
          // Fuzzy: check if query chars appear in order
          let qi = 0;
          const nameLow = e.name.toLowerCase();
          for (let i = 0; i < nameLow.length && qi < q.length; i++) if (nameLow[i] === q[qi]) qi++;
          if (qi === q.length) results.push({ path: full, rel, name: e.name });
        }
      }
    }
  }
  results.sort((a, b) => {
    const aName = a.name.toLowerCase(), bName = b.name.toLowerCase();
    const aExact = aName === q, bExact = bName === q;
    if (aExact !== bExact) return aExact ? -1 : 1;
    const aStarts = aName.startsWith(q), bStarts = bName.startsWith(q);
    if (aStarts !== bStarts) return aStarts ? -1 : 1;
    return a.rel.localeCompare(b.rel);
  });
  return results.slice(0, limit);
});

ipcMain.handle("fs:searchText", async (_e, rootPath, query, limit = 200) => {
  if (!rootPath || !query || !query.trim()) return [];
  const q = String(query).trim();
  if (q.length < 2) return [];
  const tryRg = () => new Promise((resolve) => {
    const rg = spawn("rg", ["--no-heading", "--line-number", "--color", "never", "--max-count", String(limit), "--glob", "!.git/*", "--glob", "!node_modules/*", "--glob", "!.bin/*", "--glob", "!.trash/*", "-i", q, rootPath], { timeout: 8000, windowsHide: true });
    let out = "";
    let err = "";
    rg.stdout.on("data", (d) => { out += d.toString(); if (out.length > 500000) rg.kill(); });
    rg.stderr.on("data", (d) => { err += d.toString(); });
    rg.on("error", () => resolve(null));
    rg.on("close", (code) => {
      if (code !== 0 && code !== 1 && !out) return resolve(null);
      const results = [];
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        const m = line.match(/^((?:[A-Za-z]:)?[^:]+):(\d+):(.*)$/);
        if (m) {
          const file = m[1];
          const rel = path.relative(rootPath, file).replace(/\\/g, "/");
          if (rel.includes("node_modules") || rel.startsWith(".git/") || rel === ".bin" || rel.startsWith(".bin/") || rel === ".trash" || rel.startsWith(".trash/")) continue;
          results.push({ path: file, rel, line: parseInt(m[2], 10), text: m[3].trim().slice(0, 300), preview: m[3].trim().slice(0, 120) });
          if (results.length >= limit) break;
        }
      }
      resolve(results);
    });
    setTimeout(() => { try { rg.kill(); } catch {}; resolve(null); }, 7500);
  });
  const rgRes = await tryRg();
  if (rgRes && rgRes.length) return rgRes;
  const results = [];
  const stack = [rootPath];
  const visitedDirs = new Set();
  const qLower = q.toLowerCase();
  while (stack.length && results.length < limit) {
    const dir = stack.pop();
    try {
      const real = fs.realpathSync(dir);
      if (visitedDirs.has(real)) continue;
      visitedDirs.add(real);
    } catch {}
    let entries = [];
    try { entries = fs.readdirSync(toLongPath(dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (shouldIgnoreFile(e.name, e.isDirectory())) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(rootPath, full).replace(/\\/g, "/");
      if (rel.includes("node_modules") || rel.startsWith(".git/")) continue;
      if (e.isDirectory()) {
        stack.push(full);
      } else {
        const ext = path.extname(e.name).toLowerCase();
        if ([".json", ".js", ".jsx", ".ts", ".tsx", ".html", ".css", ".scss", ".py", ".md", ".txt", ".yaml", ".yml", ".xml", ".php", ".rs", ".go", ".java", ".c", ".cpp", ".h"].includes(ext) || !ext) {
          try {
            const st = fs.statSync(toLongPath(full));
            if (st.size > 5 * 1024 * 1024) continue;
            const content = fs.readFileSync(toLongPath(full), "utf8");
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(qLower)) {
                results.push({ path: full, rel, line: i + 1, text: lines[i].trim().slice(0, 300), preview: lines[i].trim().slice(0, 120) });
                if (results.length >= limit) break;
              }
            }
          } catch {}
        }
        if (results.length >= limit) break;
      }
    }
  }
  return results.slice(0, limit);
});

// ─── Project search & replace ─────────────────────────────────────────────────
ipcMain.handle("search:project", (_e, payload) => projectSearch.searchProject(payload || {}));
ipcMain.handle("search:replace", (_e, payload) => projectSearch.replaceProject(payload || {}));
ipcMain.handle("search:undoReplace", (_e, payload) => projectSearch.undoReplace(payload || {}));

// ─── Local history ────────────────────────────────────────────────────────────
ipcMain.handle("history:list", (_e, filePath) => {
  if (typeof filePath !== "string" || !filePath) return [];
  return localHistory.listHistory(filePath);
});
ipcMain.handle("history:read", (_e, { filePath, id } = {}) => {
  if (typeof filePath !== "string" || !filePath) return { ok: false, error: "No file" };
  return localHistory.readHistory(filePath, String(id || ""));
});
ipcMain.handle("history:snapshot", (_e, { filePath, reason } = {}) => {
  if (typeof filePath !== "string" || !filePath) return { ok: false, error: "No file" };
  const entry = localHistory.recordDiskSnapshotSync(filePath, reason || "Manual snapshot");
  return entry ? { ok: true, entry } : { ok: false, error: "No change to snapshot" };
});
ipcMain.handle("history:restore", (_e, { filePath, id } = {}) => {
  if (typeof filePath !== "string" || !filePath) return { ok: false, error: "No file" };
  return localHistory.restoreHistory(filePath, String(id || ""));
});
ipcMain.handle("history:delete", (_e, { filePath, id } = {}) => {
  if (typeof filePath !== "string" || !filePath) return { ok: false, error: "No file" };
  return localHistory.deleteHistory(filePath, String(id || ""));
});
ipcMain.handle("history:clear", (_e, filePath) => {
  if (typeof filePath !== "string" || !filePath) return { ok: false, error: "No file" };
  return localHistory.clearHistory(filePath);
});
ipcMain.handle("history:stats", () => localHistory.stats());

// ─── Test Explorer ────────────────────────────────────────────────────────────
ipcMain.handle("test:detect", (_e, rootPath) => testRunner.detectFrameworks(rootPath));
ipcMain.handle("test:collect", (_e, payload) => testRunner.collectTests(payload || {}));
ipcMain.handle("test:run", (event, payload) => testRunner.startRun(event, payload || {}));
ipcMain.handle("test:stop", (_e, { runId } = {}) => testRunner.stopRun(runId));
ipcMain.handle("test:command", (_e, payload) => testRunner.buildRunCommand(payload || {}));
ipcMain.handle("test:debugCommand", (_e, payload) => testRunner.buildDebugCommand(payload || {}));

// ─── Debugger ────────────────────────────────────────────────────────────────
ipcMain.handle("debug:start", (_e, payload) => debuggerService.startDebug(payload || {}));
ipcMain.handle("debug:control", (_e, { sessionId, action } = {}) => debuggerService.control(sessionId, action));
ipcMain.handle("debug:stop", (_e, { sessionId } = {}) => debuggerService.stopSession(sessionId));
ipcMain.handle("debug:stack", (_e, { sessionId } = {}) => debuggerService.getStack(sessionId));
ipcMain.handle("debug:scopes", (_e, { sessionId, frameId } = {}) => debuggerService.getScopes(sessionId, frameId));
ipcMain.handle("debug:variables", (_e, { sessionId, variablesReference } = {}) => debuggerService.getVariables(sessionId, variablesReference));
ipcMain.handle("debug:evaluate", (_e, { sessionId, expression, frameId } = {}) => debuggerService.evaluate(sessionId, expression, frameId));
ipcMain.handle("debug:setBreakpoints", (_e, { sessionId, file, breakpoints } = {}) => debuggerService.setBreakpoints(sessionId, file, breakpoints));
ipcMain.handle("debug:threads", (_e, { sessionId } = {}) => debuggerService.getThreads(sessionId));
ipcMain.handle("debug:installDebugpy", () => debuggerService.installDebugpy());
ipcMain.handle("debug:availability", (_e, opts = {}) => debuggerService.availability(opts || {}));
ipcMain.handle("debug:sessions", () => ({ ok: true, sessions: debuggerService.listSessions() }));

// ─── Git helpers — lightweight async (non-blocking) ────────────────────────────
function gitExec(args, cwd, timeout = 4000, env = null) {
  return new Promise((resolve, reject) => {
    const opts = { cwd, timeout, encoding: "utf8", windowsHide: true };
    if (env && typeof env === "object") opts.env = { ...process.env, ...env };
    execFile("git", args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}
// gitExec wrapper that logs the command + outcome to the Output panel's Git channel.
// Only mutating handlers (commit/push/pull/...) use it —
// polled reads (status/diff/log) stay silent to avoid spam.
function gitRunLogged(rootPath, args, timeout = 6000) {
  const short = (s) => String(s || "").trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const cmd = "$ git " + args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(" ");
  try { logOutput("Git", `${cmd} — ${String(rootPath || "").split(/[\\/]/).pop() || rootPath}`); } catch {}
  return gitExec(args, rootPath, timeout).then(
    (out) => {
      const lines = short(out);
      try { logOutput("Git", lines.length ? lines.slice(-3).join(" | ").slice(0, 300) : "ok"); } catch {}
      return out;
    },
    (e) => {
      try { logOutput("Git", `FAILED ${cmd}: ${humanGitError(e.stderr?.toString() || e.message || String(e))}`, "error"); } catch {}
      throw e;
    }
  );
}
function humanGitError(raw) {
  const s = String(raw || "").toLowerCase();
  if (!s) return "Git operation failed";
  if (s.includes("not a git repository")) return "Not a git repository. Initialize with “git init” or open a git project.";
  if (s.includes("no remote") || s.includes("no configured push destination") || s.includes("fatal: no remote")) return "No remote configured. Add a remote with “git remote add origin <url>”.";
  if (s.includes("authentication failed") || s.includes("could not read username") || s.includes("could not read password") || s.includes("invalid username or password") || s.includes("401") || s.includes("403")) return "Authentication failed — check your git credentials or remote URL.";
  if (s.includes("could not resolve host") || s.includes("unable to access") && s.includes("could not resolve")) return "Network error — could not reach the git remote. Check your internet connection.";
  if (s.includes("network is unreachable") || s.includes("connection timed out") || s.includes("timed out") || s.includes("failed to connect")) return "Network error — remote is unreachable.";
  if (s.includes("merge conflict") || s.includes("automatic merge failed") || s.includes("fix conflicts") || s.includes("conflict")) return "Merge conflict — resolve conflicts, stage the files, then commit.";
  if (s.includes("rebase conflict") || s.includes("could not apply")) return "Rebase conflict — resolve conflicts and continue the rebase.";
  if (s.includes("non-fast-forward") || s.includes("fetch first") || s.includes("rejected") && s.includes("fetch first")) return "Push rejected — remote has newer commits. Pull (or fetch + rebase) first, then push again.";
  if (s.includes("rejected") && s.includes("non-fast-forward")) return "Push rejected (non-fast-forward) — pull/merge first.";
  if (s.includes("nothing to commit") || s.includes("no changes added to commit")) return "Nothing to commit — stage some changes first.";
  if (s.includes("please tell me who you are") || s.includes("author identity unknown")) return "Git user not configured. Run: git config --global user.name and git config --global user.email.";
  if (s.includes("pathspec") && s.includes("did not match")) return "File not found in git index — refresh and try again.";
  if (s.includes("permission denied")) return "Permission denied — check file permissions or remote access rights.";
  if (s.includes("would be overwritten by merge") || s.includes("overwritten by merge")) return "Local changes would be overwritten — stash or commit them first, then pull.";
  if (s.includes("branch") && s.includes("already exists")) return "Branch already exists — pick a different name or switch to it.";
  if (s.includes("cannot lock ref") || s.includes("unable to create")) return "Git lock error — another git operation may be running. Try again.";
  // fallback: first meaningful line
  const first = String(raw).split("\n").map(l=>l.trim()).filter(Boolean)[0];
  return first ? first.slice(0, 320) : "Git operation failed";
}
function sanitizeGitArg(v) {
  if (typeof v !== "string") return "";
  // allow letters, numbers, - _ / .  but also allow spaces for commit messages? caller handles -m separately
  return v.trim();
}
function validateRelPath(rel) {
  if (!rel || typeof rel !== "string") return false;
  if (rel.includes("..") || rel.includes("\0")) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}
function ensureInsideRoot(root, rel) {
  try {
    const joined = path.resolve(path.join(root, rel));
    const r = path.resolve(root);
    if (joined === r || joined.startsWith(r + path.sep)) return true;
  } catch {}
  return false;
}
// Git C-quotes paths containing non-ASCII bytes (e.g. "b/h\303\251llo.txt").
// Decode those escapes so hunk patches can be matched to the real file name.
function gitUnquotePath(value) {
  const s = String(value || "");
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  const body = s.slice(1, -1);
  const bytes = [];
  const pushText = (text) => { for (const b of Buffer.from(text, "utf8")) bytes.push(b); };
  const simple = { n: 0x0a, t: 0x09, r: 0x0d, '"': 0x22, "\\": 0x5c, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") { pushText(ch); continue; }
    const next = body[++i];
    if (next === undefined) break;
    if (next in simple) { bytes.push(simple[next]); continue; }
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(body[i + 1] || "")) oct += body[++i];
      bytes.push(parseInt(oct, 8));
      continue;
    }
    pushText(next);
  }
  return Buffer.from(bytes).toString("utf8");
}
// tiny cache to avoid hammering git when multiple panels poll simultaneously
const gitCache = new Map(); // key -> { data, time, promise }
function gitCacheGet(key, ttl) {
  const e = gitCache.get(key);
  if (!e) return null;
  if (e.promise && Date.now() - e.time < ttl) return e.promise; // in-flight
  if (e.data !== undefined && Date.now() - e.time < ttl) return e.data;
  return null;
}
function gitCacheSet(key, data, isPromise = false) {
  if (isPromise) gitCache.set(key, { promise: data, time: Date.now(), data: undefined });
  else gitCache.set(key, { data, time: Date.now() });
}
function gitCacheInvalidate(rootPath) {
  if (!rootPath) return;
  for (const k of [...gitCache.keys()]) {
    if (k.includes(rootPath)) gitCache.delete(k);
  }
}

ipcMain.handle("git:status", async (_e, rootPath) => {
  if (!rootPath) return [];
  const key = `status:${rootPath}`;
  const cached = gitCacheGet(key, 2500);
  if (cached) return cached instanceof Promise ? cached : cached;
  const p = (async () => {
    try {
      const raw = await gitExec(["status", "--porcelain", "-z", "-uall"], rootPath, 4000);
      if (!raw) return [];
      const out = [];
      const parts = raw.split("\0");
      for (let i = 0; i < parts.length; i++) {
        let entry = parts[i];
        if (!entry) continue;
        const x = entry[0] || " ", y = entry[1] || " ";
        let rawStatus = (x + y);
        let rel = entry.slice(3);
        // handle rename/copy: "R  old\0new\0"  -> second part is new path
        let origRel = null;
        if (x === "R" || x === "C" || y === "R" || y === "C") {
          origRel = rel.trim();
          // next NUL is destination
          const next = parts[i + 1] || "";
          if (next && !next.match(/^[ ?!A-Z][ ?!A-Z] /)) {
            // heuristic: if next doesn't look like a new git entry (2-char status), treat as dest
            // git -z for R/C emits: "R100\0old\0new\0" or "R  old -> new" depending on -z variant
            // With our slice(3), for normal it'd be orig; next is dest
            rel = next.trim();
            i++;
          } else {
            rel = rel.trim();
          }
        } else {
          rel = rel.trim();
        }
        if (!rel) continue;
        // filter out entries where rel is numeric score like "100"
        if (/^\d+$/.test(rel) && origRel) { rel = (parts[i+1]||"").trim(); if (!rel) continue; }
        const status = rawStatus.trim() || (x==="?" && y==="?" ? "??" : rawStatus);
        // conflict detection: UU, AA, DD, AU, UA, DU, UD etc.
        const isConflict = (x === "U" || y === "U" || (x==="A"&&y==="A") || (x==="D"&&y==="D"));
        const isUntracked = rawStatus === "??" || (x==="?" && y==="?") || status==="??";
        // detect partially staged: both x and y indicate changes (e.g., MM, AM, MD...)
        const stagedChange = x !== " " && x !== "?" && x !== "!" && x !== "U";
        const unstagedChange = y !== " " && y !== "?" && y !== "!" && y !== "U";
        const partiallyStaged = stagedChange && unstagedChange;
        out.push({
          status: isUntracked ? "??" : (rawStatus.trim() || rawStatus),
          x, y,
          path: path.join(rootPath, rel),
          rel,
          origRel: origRel || undefined,
          conflicted: !!isConflict,
          partiallyStaged: !!partiallyStaged,
        });
      }
      return out;
    } catch { return []; }
  })();
  gitCacheSet(key, p, true);
  p.then((d) => gitCacheSet(key, d)).catch(() => gitCache.delete(key));
  return p;
});

ipcMain.handle("git:diff", async (_e, rootPath, filePath) => {
  if (!rootPath || !filePath) return "";
  try {
    let rel = filePath;
    if (path.isAbsolute(filePath)) rel = path.relative(rootPath, filePath).replace(/\\/g, "/");
    else rel = String(filePath).replace(/\\/g, "/");
    if (!validateRelPath(rel)) rel = String(filePath).replace(/\\/g, "/").replace(/^\//, "");
    // ensure inside
    if (!ensureInsideRoot(rootPath, rel)) return "";
    // Try staged diff first, then unstaged, then combined with --no-color, handle binary
    // If file is untracked, diff returns empty -> try --no-index vs /dev/null handling
    try {
      const out = await gitExec(["diff", "--", rel], rootPath, 4000);
      if (out && out.trim()) return String(out);
    } catch {}
    try {
      const out2 = await gitExec(["diff", "--staged", "--", rel], rootPath, 4000);
      if (out2 && out2.trim()) return String(out2);
    } catch {}
    try {
      const out3 = await gitExec(["diff", "HEAD", "--", rel], rootPath, 4000);
      if (out3 && out3.trim()) return String(out3);
    } catch {}
    // check binary
    try {
      const check = await gitExec(["diff", "--numstat", "--", rel], rootPath, 2000);
      if (check && check.includes("-\t-\t")) return "Binary file — diff not displayed";
    } catch {}
    return "";
  } catch { return ""; }
});

ipcMain.handle("git:diffStaged", async (_e, rootPath, filePath) => {
  if (!rootPath || !filePath) return "";
  try {
    let rel = path.isAbsolute(filePath) ? path.relative(rootPath, filePath).replace(/\\/g, "/") : String(filePath).replace(/\\/g, "/");
    if (!ensureInsideRoot(rootPath, rel)) return "";
    const out = await gitExec(["diff", "--staged", "--", rel], rootPath, 4000);
    return String(out || "");
  } catch { return ""; }
});

ipcMain.handle("git:diffAll", async (_e, rootPath) => {
  if (!rootPath) return "";
  try {
    const out = await gitExec(["diff", "--unified=0"], rootPath, 4000);
    return String(out || "");
  } catch { return ""; }
});

ipcMain.handle("git:branch", async (_e, rootPath) => {
  if (!rootPath) return { branch: "", isRepo: false };
  const key = `branch:${rootPath}`;
  const cached = gitCacheGet(key, 5000);
  if (cached) return cached instanceof Promise ? cached : cached;
  const p = (async () => {
    try {
      await gitExec(["rev-parse", "--is-inside-work-tree"], rootPath, 2000);
    } catch { return { branch: "", isRepo: false }; }
    try {
      const branch = (await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], rootPath, 2000)).trim();
      let ahead = 0, behind = 0;
      try {
        const ab = (await gitExec(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], rootPath, 2000)).trim();
        const parts = ab.split(/\s+/); ahead = parseInt(parts[0] || "0", 10) || 0; behind = parseInt(parts[1] || "0", 10) || 0;
      } catch {}
      // also check remote existence
      let hasRemote = true;
      try { await gitExec(["remote"], rootPath, 1500); const r = (await gitExec(["remote"], rootPath, 1500)).trim(); hasRemote = !!r; } catch { hasRemote = false; }
      return { branch, isRepo: true, ahead, behind, hasRemote };
    } catch { return { branch: "HEAD", isRepo: true, ahead: 0, behind: 0, hasRemote: false }; }
  })();
  gitCacheSet(key, p, true);
  p.then((d) => gitCacheSet(key, d)).catch(() => gitCache.delete(key));
  return p;
});

ipcMain.handle("git:branches", async (_e, rootPath) => {
  if (!rootPath) return { local: [], remote: [], current: "" };
  try {
    await gitExec(["rev-parse", "--is-inside-work-tree"], rootPath, 2000);
  } catch { return { local: [], remote: [], current: "", isRepo: false }; }
  try {
    const [curRaw, localRaw, remoteRaw] = await Promise.all([
      gitExec(["rev-parse", "--abbrev-ref", "HEAD"], rootPath, 2000).catch(()=> ""),
      gitExec(["branch", "--format=%(refname:short)"], rootPath, 2500).catch(()=> ""),
      gitExec(["branch", "-r", "--format=%(refname:short)"], rootPath, 2500).catch(()=> ""),
    ]);
    const current = curRaw.trim();
    const local = localRaw.split("\n").map(s=>s.trim()).filter(Boolean);
    const remote = remoteRaw.split("\n").map(s=>s.trim()).filter(Boolean);
    return { current, local, remote, isRepo: true };
  } catch (e) {
    return { local: [], remote: [], current: "", error: humanGitError(e?.stderr||e?.message) };
  }
});

ipcMain.handle("git:createBranch", async (_e, rootPath, name) => {
  if (!rootPath || !name) return { ok: false, error: "Missing branch name" };
  const n = sanitizeGitArg(name);
  if (!n || /[\s~^:?*\[\\]/.test(n) || n.includes("..") || n.includes("//")) return { ok: false, error: "Invalid branch name" };
  try { await gitExec(["checkout", "-b", n], rootPath, 6000); gitCacheInvalidate(rootPath); return { ok: true, branch: n }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:switchBranch", async (_e, rootPath, name) => {
  if (!rootPath || !name) return { ok: false, error: "Missing branch name" };
  const n = String(name).trim();
  if (!n || n.includes("\0")) return { ok: false, error: "Invalid branch name" };
  try { await gitExec(["checkout", n], rootPath, 8000); gitCacheInvalidate(rootPath); return { ok: true, branch: n }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:deleteBranch", async (_e, rootPath, name, force) => {
  if (!rootPath || !name) return { ok: false, error: "Missing branch name" };
  const n = String(name).trim();
  try { await gitExec(["branch", force ? "-D" : "-d", n], rootPath, 5000); gitCacheInvalidate(rootPath); return { ok: true }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:renameBranch", async (_e, rootPath, oldName, newName) => {
  if (!rootPath || !oldName || !newName) return { ok: false, error: "Missing names" };
  const nn = sanitizeGitArg(newName);
  if (!nn) return { ok: false, error: "Invalid new name" };
  try { await gitExec(["branch", "-m", String(oldName).trim(), nn], rootPath, 5000); gitCacheInvalidate(rootPath); return { ok: true, branch: nn }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:init", async (_e, rootPath) => {
  if (!rootPath) return { ok: false, error: "Missing path" };
  try { await gitExec(["init"], rootPath, 5000); gitCacheInvalidate(rootPath); return { ok: true }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:conflicts", async (_e, rootPath) => {
  if (!rootPath) return [];
  try {
    const raw = await gitExec(["diff", "--name-only", "--diff-filter=U"], rootPath, 3000);
    const list = raw.split("\n").map(s=>s.trim()).filter(Boolean).map(rel=>({ rel, path: path.join(rootPath, rel) }));
    return list;
  } catch { return []; }
});

ipcMain.handle("git:markResolved", async (_e, rootPath, relPath) => {
  if (!rootPath || !relPath) return { ok: false, error: "missing path" };
  if (!validateRelPath(relPath) || !ensureInsideRoot(rootPath, relPath)) return { ok: false, error: "Invalid path" };
  try { await gitExec(["add", "--", relPath], rootPath, 4000); gitCacheInvalidate(rootPath); return { ok: true }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:commitShow", async (_e, rootPath, hash) => {
  if (!rootPath || !hash) return "";
  const h = String(hash).trim();
  if (!/^[0-9a-f]{4,40}$/i.test(h)) return "";
  try { const out = await gitExec(["show", "--stat", "--oneline", h], rootPath, 4000); return String(out||""); } catch { return ""; }
});
ipcMain.handle("git:commitDiff", async (_e, rootPath, hash) => {
  if (!rootPath || !hash) return "";
  const h = String(hash).trim();
  if (!/^[0-9a-f]{4,40}$/i.test(h)) return "";
  try { const out = await gitExec(["show", h], rootPath, 6000); return String(out||""); } catch { return ""; }
});

ipcMain.handle("git:log", async (_e, rootPath, limit = 20, skip = 0) => {
  if (!rootPath) return [];
  const key = `log:${rootPath}:${limit}:${skip}`;
  const cached = gitCacheGet(key, 8000);
  if (cached) return cached instanceof Promise ? cached : cached;
  const p = (async () => {
    try {
      const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 300);
      const off = Math.min(Math.max(parseInt(skip, 10) || 0, 0), 100000);
      const fmt = "%H%x1f%an%x1f%ae%x1f%ar%x1f%s%x1f%D%x1f%P";
      const logArgs = ["log", "--oneline", "-n", String(n), `--pretty=format:${fmt}`];
      if (off > 0) logArgs.push(`--skip=${off}`);
      const out = await gitExec(logArgs, rootPath, 3000);
      return out.split("\n").filter(Boolean).map((l) => {
        const [hash, author, email, relTime, msg, refs, parents] = l.split("\x1f");
        return { hash: hash?.slice(0, 7), fullHash: hash, author, email, relTime, msg, refs: refs || "", parents: (parents || "").trim() };
      });
    } catch { return []; }
  })();
  gitCacheSet(key, p, true);
  p.then((d) => gitCacheSet(key, d)).catch(() => gitCache.delete(key));
  return p;
});

ipcMain.handle("git:stage", async (_e, rootPath, relPath) => {
  if (!rootPath || !relPath) return { ok: false, error: "missing path" };
  if (!validateRelPath(relPath) || !ensureInsideRoot(rootPath, relPath)) return { ok: false, error: "Invalid path" };
  try { await gitExec(["add", "--", relPath], rootPath, 4000); gitCacheInvalidate(rootPath); return { ok: true }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:unstage", async (_e, rootPath, relPath) => {
  if (!rootPath || !relPath) return { ok: false, error: "missing path" };
  if (!validateRelPath(relPath) || !ensureInsideRoot(rootPath, relPath)) return { ok: false, error: "Invalid path" };
  try {
    try { await gitExec(["restore", "--staged", "--", relPath], rootPath, 4000); }
    catch { await gitExec(["reset", "HEAD", "--", relPath], rootPath, 4000); }
    gitCacheInvalidate(rootPath); return { ok: true };
  } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:stageAll", async (_e, rootPath) => {
  if (!rootPath) return { ok: false };
  try { await gitExec(["add", "-A"], rootPath, 5000); gitCacheInvalidate(rootPath); return { ok: true }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:unstageAll", async (_e, rootPath) => {
  if (!rootPath) return { ok: false };
  try { await gitExec(["reset", "HEAD"], rootPath, 5000); gitCacheInvalidate(rootPath); return { ok: true }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:discard", async (_e, rootPath, relPath) => {
  if (!rootPath || !relPath) return { ok: false };
  if (!validateRelPath(relPath) || !ensureInsideRoot(rootPath, relPath)) return { ok: false, error: "Invalid path" };
  try {
    // For untracked, clean handles removal; for tracked, restore
    try { await gitExec(["clean", "-fd", "--", relPath], rootPath, 4000); } catch {}
    try { await gitExec(["restore", "--", relPath], rootPath, 4000); } catch {}
    try { await gitExec(["checkout", "--", relPath], rootPath, 4000); } catch {}
    gitCacheInvalidate(rootPath); return { ok: true };
  } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});

ipcMain.handle("git:commit", async (_e, rootPath, message, opts) => {
  if (!rootPath || !message?.trim()) return { ok: false, error: "Empty message" };
  const amend = opts && opts.amend;
  try {
    if (amend) await gitRunLogged(rootPath, ["commit", "--amend", "-m", message.trim()], 6000);
    else await gitRunLogged(rootPath, ["commit", "-m", message.trim()], 6000);
    gitCacheInvalidate(rootPath); return { ok: true };
  } catch (e) { return { ok: false, error: humanGitError(e.stderr?.toString() || e.message || String(e)) }; }
});
ipcMain.handle("git:commitAmend", async (_e, rootPath, message) => {
  if (!rootPath || !message?.trim()) return { ok: false, error: "Empty message" };
  try { await gitRunLogged(rootPath, ["commit", "--amend", "-m", message.trim()], 6000); gitCacheInvalidate(rootPath); return { ok: true }; }
  catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});
ipcMain.handle("git:push", async (_e, rootPath) => {
  if (!rootPath) return { ok: false };
  try { const out = await gitRunLogged(rootPath, ["push"], 15000); gitCacheInvalidate(rootPath); return { ok: true, out }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});
ipcMain.handle("git:pull", async (_e, rootPath, opts) => {
  if (!rootPath) return { ok: false };
  const args = ["pull"];
  if (opts && opts.autostash) args.push("--autostash");
  try { const out = await gitRunLogged(rootPath, args, 15000); gitCacheInvalidate(rootPath); return { ok: true, out }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});
ipcMain.handle("git:fetch", async (_e, rootPath) => {
  if (!rootPath) return { ok: false };
  try { const out = await gitRunLogged(rootPath, ["fetch"], 15000); gitCacheInvalidate(rootPath); return { ok: true, out }; } catch (e) { return { ok: false, error: humanGitError(e.stderr||e.message) }; }
});
ipcMain.handle("git:blame", async (_e, rootPath, relPath) => {
  if (!rootPath || !relPath) return { ok: false, error: "Missing path" };
  const rel = sanitizeGitArg(relPath);
  if (!rel || rel.includes("\0")) return { ok: false, error: "Invalid path" };
  try {
    await gitExec(["rev-parse", "--is-inside-work-tree"], rootPath, 2000);
    const out = await gitExec(["blame", "--line-porcelain", "--", rel], rootPath, 10000);
    const lines = {};
    const rows = String(out).split("\n");
    let cur = null;
    let lineNo = 0;
    for (const row of rows) {
      if (/^[0-9a-f]{7,40} \d+ \d+( \d+)?$/.test(row)) {
        lineNo++;
        const parts = row.split(" ");
        cur = { hash: parts[0], line: parseInt(parts[2], 10) || lineNo, author: "", time: 0, summary: "" };
        lines[lineNo] = cur;
      } else if (cur) {
        if (row.startsWith("author ")) cur.author = row.slice(7);
        else if (row.startsWith("author-time ")) cur.time = parseInt(row.slice(12), 10) || 0;
        else if (row.startsWith("summary ")) cur.summary = row.slice(8);
      }
    }
    return { ok: true, lines };
  } catch (e) {
    return { ok: false, error: humanGitError(e.stderr || e.message) };
  }
});

// ── In-progress operations (merge / rebase / cherry-pick / revert / bisect) ──
// Reading the git dir is the only reliable cross-version way to detect these.
ipcMain.handle("git:operationState", async (_e, rootPath) => {
  if (!rootPath) return { operation: null, progress: null, conflicts: [] };
  try {
    await gitExec(["rev-parse", "--is-inside-work-tree"], rootPath, 2000);
    const rawGitDir = (await gitExec(["rev-parse", "--git-dir"], rootPath, 2000)).trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.join(rootPath, rawGitDir);
    const exists = (name) => { try { return fs.existsSync(path.join(gitDir, name)); } catch { return false; } };
    const readNum = (name) => {
      try { return parseInt(String(fs.readFileSync(path.join(gitDir, name), "utf8")).trim(), 10) || 0; } catch { return 0; }
    };
    let operation = null;
    let progress = null;
    if (exists("rebase-merge")) {
      operation = "rebase";
      progress = { step: readNum("rebase-merge/msgnum"), total: readNum("rebase-merge/end") };
    } else if (exists("rebase-apply")) {
      operation = "rebase";
      progress = { step: readNum("rebase-apply/next"), total: readNum("rebase-apply/last") };
    } else if (exists("MERGE_HEAD")) {
      operation = "merge";
    } else if (exists("CHERRY_PICK_HEAD")) {
      operation = "cherry-pick";
    } else if (exists("REVERT_HEAD")) {
      operation = "revert";
    } else if (exists("BISECT_LOG")) {
      operation = "bisect";
    }
    let conflicts = [];
    if (operation && operation !== "bisect") {
      try {
        const raw = await gitExec(["diff", "--name-only", "--diff-filter=U"], rootPath, 3000);
        conflicts = raw.split("\n").map((s) => s.trim()).filter(Boolean);
      } catch {}
    }
    return { operation, progress, conflicts };
  } catch {
    return { operation: null, progress: null, conflicts: [] };
  }
});

ipcMain.handle("git:operationAction", async (_e, rootPath, operation, action) => {
  const ops = new Set(["merge", "rebase", "cherry-pick", "revert", "bisect"]);
  const acts = new Set(["continue", "abort", "skip"]);
  if (typeof rootPath !== "string" || !rootPath || !ops.has(operation) || !acts.has(action)) {
    return { ok: false, error: "Invalid Git operation" };
  }
  // Editors must never block on a rebase/cherry-pick commit message.
  const env = { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };
  try {
    let out = "";
    if (operation === "merge") {
      if (action === "continue") out = await gitExec(["commit", "--no-edit"], rootPath, 15000, env);
      else if (action === "abort") out = await gitExec(["merge", "--abort"], rootPath, 15000, env);
      else return { ok: false, error: "A merge cannot be skipped — use Abort or finish resolving conflicts." };
    } else if (operation === "rebase") {
      out = await gitExec(["rebase", `--${action}`], rootPath, 20000, env);
    } else if (operation === "cherry-pick") {
      out = await gitExec(["cherry-pick", `--${action}`], rootPath, 20000, env);
    } else if (operation === "revert") {
      out = await gitExec(["revert", `--${action}`], rootPath, 20000, env);
    } else if (operation === "bisect") {
      if (action === "abort") out = await gitExec(["bisect", "reset"], rootPath, 15000);
      else return { ok: false, error: "Bisect can only be ended (reset) from here." };
    }
    gitCacheInvalidate(rootPath);
    return { ok: true, out: String(out || "") };
  } catch (e) {
    return { ok: false, error: humanGitError(e.stderr?.toString() || e.message || String(e)) };
  }
});

// Exact unstaged diff (index -> working tree) so hunks can be staged/discarded.
ipcMain.handle("git:diffUnstaged", async (_e, rootPath, filePath) => {
  if (!rootPath || !filePath) return "";
  try {
    const rel = path.isAbsolute(filePath)
      ? path.relative(rootPath, filePath).replace(/\\/g, "/")
      : String(filePath).replace(/\\/g, "/");
    if (!ensureInsideRoot(rootPath, rel)) return "";
    const out = await gitExec(["diff", "--no-color", "--", rel], rootPath, 4000);
    return String(out || "");
  } catch { return ""; }
});

// Apply a single hunk patch (built by the renderer from the diff).
// stage: index only | unstage: reverse index | discard: reverse working tree.
ipcMain.handle("git:applyHunk", async (_e, rootPath, relPath, patch, mode) => {
  if (!rootPath || !relPath || typeof patch !== "string") return { ok: false, error: "Missing arguments" };
  if (!["stage", "unstage", "discard"].includes(mode)) return { ok: false, error: "Invalid hunk operation" };
  if (!validateRelPath(relPath) || !ensureInsideRoot(rootPath, relPath)) return { ok: false, error: "Invalid path" };
  if (!patch.trim() || patch.length > 2_000_000 || patch.includes("\0")) return { ok: false, error: "Invalid patch" };
  // Never let a hunk patch touch a different file than the one it was built for.
  const plusLine = patch.split("\n").find((l) => l.startsWith("+++ "));
  if (plusLine) {
    let patchPath = plusLine.slice(4).trim();
    if (patchPath.includes("\t")) patchPath = patchPath.split("\t")[0];
    patchPath = gitUnquotePath(patchPath).replace(/^b\//, "").replace(/\\/g, "/");
    if (patchPath !== "/dev/null" && patchPath !== String(relPath).replace(/\\/g, "/")) {
      return { ok: false, error: "Patch path does not match the selected file" };
    }
  }
  const args = ["apply", "--whitespace=nowarn", "--recount"];
  if (mode === "stage") args.push("--cached");
  else if (mode === "unstage") args.push("--cached", "--reverse");
  else args.push("--reverse");
  try {
    await new Promise((resolve, reject) => {
      const child = spawn("git", args, { cwd: rootPath, windowsHide: true });
      let stderr = "";
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(Object.assign(new Error(stderr || `git apply exited ${code}`), { stderr }));
      });
      try {
        child.stdin.write(patch.endsWith("\n") ? patch : patch + "\n");
        child.stdin.end();
      } catch (err) {
        try { child.kill(); } catch {}
        reject(err);
      }
    });
    gitCacheInvalidate(rootPath);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: humanGitError(e.stderr?.toString() || e.message || String(e)) };
  }
});

// Checkout a remote branch using whatever remote it actually belongs to
// (the old UI hard-coded `origin/`, which broke `upstream` and other remotes).
ipcMain.handle("git:checkoutRemote", async (_e, rootPath, remoteRef) => {
  if (!rootPath || !remoteRef) return { ok: false, error: "Missing branch name" };
  const ref = String(remoteRef).trim();
  if (!ref || ref.includes("\0") || ref.startsWith("-")) return { ok: false, error: "Invalid branch name" };
  try {
    const remotes = (await gitExec(["remote"], rootPath, 2000))
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    let localName = ref;
    for (const r of remotes) {
      if (ref.startsWith(r + "/")) { localName = ref.slice(r.length + 1); break; }
    }
    const locals = (await gitExec(["branch", "--format=%(refname:short)"], rootPath, 3000))
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (locals.includes(localName)) {
      await gitExec(["checkout", localName], rootPath, 10000);
      gitCacheInvalidate(rootPath);
      return { ok: true, branch: localName, existing: true };
    }
    try {
      await gitExec(["checkout", "--track", ref], rootPath, 12000);
    } catch (e) {
      // Older git / unusual ref names: create the local branch explicitly.
      if (!localName || localName === ref) throw e;
      await gitExec(["checkout", "-b", localName, ref], rootPath, 12000);
    }
    gitCacheInvalidate(rootPath);
    return { ok: true, branch: localName };
  } catch (e) {
    return { ok: false, error: humanGitError(e.stderr?.toString() || e.message || String(e)) };
  }
});

ipcMain.handle("git:menuAction", async (_e, rootPath, action, value, opts) => {
  const actions = new Set(["remotes", "remote-add", "remote-remove", "stash-list", "stash-save", "stash-pop", "stash-apply", "stash-drop", "tags", "tag-create", "tag-delete", "tag-checkout", "sync", "fetch-all", "fetch-prune", "pull-rebase", "push-force-with-lease", "publish-branch"]);
  if (typeof rootPath !== "string" || !rootPath || !actions.has(action)) return { ok: false, error: "Invalid Git operation" };
  const arg = typeof value === "string" ? value.trim() : "";
  if (arg.length > 512 || arg.includes("\0")) return { ok: false, error: "Invalid Git argument" };
  const autostash = !!(opts && opts.autostash);
  try {
    await gitExec(["rev-parse", "--is-inside-work-tree"], rootPath, 2000);
    let args;
    let readOnly = false;
    switch (action) {
      case "sync": {
        try {
          const pullOut = await gitRunLogged(rootPath, ["pull", ...(autostash ? ["--autostash"] : [])], 15000);
          gitCacheInvalidate(rootPath);
          const pushOut = await gitRunLogged(rootPath, ["push"], 15000);
          return { ok: true, out: [pullOut, pushOut].filter(Boolean).join("\n") };
        } finally {
          gitCacheInvalidate(rootPath);
        }
      }
      case "fetch-all": args = ["fetch", "--all"]; break;
      case "fetch-prune": args = ["fetch", "--all", "--prune"]; break;
      case "pull-rebase": args = ["pull", "--rebase", ...(autostash ? ["--autostash"] : [])]; break;
      case "push-force-with-lease": args = ["push", "--force-with-lease"]; break;
      case "publish-branch": args = ["push", "--set-upstream", "origin", "HEAD"]; break;
      case "remotes": args = ["remote", "-v"]; readOnly = true; break;
      case "remote-add": {
        const [name, url] = arg.split(/\s+/, 2);
        if (!name || !url || !/^[A-Za-z0-9._-]+$/.test(name) || url.startsWith("-")) return { ok: false, error: "Enter a valid remote name and URL" };
        args = ["remote", "add", name, url]; break;
      }
      case "remote-remove":
        if (!/^[A-Za-z0-9._-]+$/.test(arg)) return { ok: false, error: "Invalid remote name" };
        args = ["remote", "remove", arg]; break;
      case "stash-list": args = ["stash", "list"]; readOnly = true; break;
      case "stash-save": args = ["stash", "push", ...(arg ? ["-m", arg] : [])]; break;
      case "stash-pop": args = ["stash", "pop"]; break;
      case "stash-apply": args = ["stash", "apply"]; break;
      case "stash-drop": args = ["stash", "drop"]; break;
      case "tags": args = ["tag", "--list"]; readOnly = true; break;
      case "tag-create":
        if (!arg || arg.startsWith("-") || arg.includes("..") || /[\s~^:?*\[\\]/.test(arg)) return { ok: false, error: "Invalid tag name" };
        args = ["tag", "-a", arg, "-m", arg]; break;
      case "tag-delete":
        if (!arg || arg.startsWith("-")) return { ok: false, error: "Invalid tag name" };
        args = ["tag", "-d", arg]; break;
      case "tag-checkout":
        if (!arg || arg.startsWith("-")) return { ok: false, error: "Invalid tag name" };
        args = ["checkout", "--detach", arg]; break;
      default: return { ok: false, error: "Unsupported Git operation" };
    }
    const out = readOnly ? await gitExec(args, rootPath, 5000) : await gitRunLogged(rootPath, args, 12000);
    if (!readOnly) gitCacheInvalidate(rootPath);
    return { ok: true, out: String(out || "") };
  } catch (e) {
    return { ok: false, error: humanGitError(e.stderr?.toString() || e.message || String(e)) };
  }
});
ipcMain.handle("git:clone", async (event, url, destPath) => {
  if (!url || !destPath) return { ok: false, error: "Missing url or destination" };
  try {
    const parent = path.dirname(destPath);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
    if (fs.existsSync(destPath)) return { ok: false, error: "Destination already exists: " + destPath };
    let logs = "";
    const sendLog = (chunk) => {
      const text = chunk.toString();
      logs += text;
      try { event.sender.send("git:clone:log", text); } catch {}
    };
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn("git", ["clone", "--progress", url, destPath], { cwd: parent });
      child.stdout.on("data", sendLog);
      child.stderr.on("data", sendLog);
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
      // safety timeout 5min
      setTimeout(() => { try { child.kill(); } catch {} }, 300000);
    });
    try { event.sender.send("git:clone:done", { code: exitCode, logs }); } catch {}
    if (exitCode !== 0) return { ok: false, error: logs || `git clone exited ${exitCode}`, logs };
    return { ok: true, path: destPath, logs };
  } catch (e) { try { event.sender.send("git:clone:done", { code: 1, error: e.message }); } catch {}
    return { ok: false, error: e.message || String(e), logs: e.logs || "" }; }
});

// ─── Project config (tabs state + pin config) — stored in appData/projects/ ───
// Legacy constants kept for migration only — new data lives in userData/projects/
const PIN_FILE = ".pinconfig";
const TABS_FILE = "tabs.json";

ipcMain.handle("projectConfig:readTabs", async (_e, rootPath) => {
  if (!rootPath) return null;
  try {
    if (memTabsCache.has(rootPath)) return memTabsCache.get(rootPath);
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return null;
    const filePath = path.join(storeDir, TABS_FILE);
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    memTabsCache.set(rootPath, data);
    return data;
  } catch { return null; }
});

ipcMain.handle("projectConfig:writeTabs", async (_e, rootPath, data) => {
  if (!rootPath) return false;
  try {
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return false;
    const filePath = path.join(storeDir, TABS_FILE);
    fs.mkdirSync(storeDir, { recursive: true });
    if (data == null) {
      try { fs.unlinkSync(filePath); } catch {}
      memTabsCache.delete(rootPath);
      return true;
    }
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    memTabsCache.set(rootPath, data);
    return true;
  } catch { return false;
  }
});

// ─── Panel layout presets (titlebar Layouts dropdown) ────────────────────────
// The user saves a panel arrangement under a name; it can be applied to any project.
// They live in userData/layout-presets.json.
const LAYOUT_PRESETS_FILE = path.join(app.getPath("userData"), "layout-presets.json");
let layoutPresetsCache = null;
function loadLayoutPresets() {
  if (Array.isArray(layoutPresetsCache)) return layoutPresetsCache;
  try {
    const data = JSON.parse(fs.readFileSync(LAYOUT_PRESETS_FILE, "utf8"));
    layoutPresetsCache = Array.isArray(data) ? data : [];
  } catch { layoutPresetsCache = []; }
  return layoutPresetsCache;
}
function saveLayoutPresets() {
  try { fs.writeFileSync(LAYOUT_PRESETS_FILE, JSON.stringify(layoutPresetsCache || [], null, 2)); } catch {}
}
ipcMain.handle("layoutPresets:list", async () => loadLayoutPresets());
ipcMain.handle("layoutPresets:save", async (_e, opts) => {
  try {
    const name = String(opts?.name || "").trim().slice(0, 60);
    const panels = opts?.panels;
    if (!panels || typeof panels !== "object" || !panels.layout) return loadLayoutPresets();
    const list = loadLayoutPresets();
    list.unshift({
      id: "lp_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: name || "Layout " + (list.length + 1),
      layout: opts?.layout === "blank" ? "blank" : null,
      savedAt: Date.now(),
      panels,
    });
    if (list.length > 50) list.length = 50;
    saveLayoutPresets();
    return list;
  } catch { return loadLayoutPresets(); }
});
ipcMain.handle("layoutPresets:delete", async (_e, id) => {
  try {
    layoutPresetsCache = loadLayoutPresets().filter((p) => p.id !== id);
    saveLayoutPresets();
    return layoutPresetsCache;
  } catch { return loadLayoutPresets(); }
});
ipcMain.handle("layoutPresets:export", async (e, opts) => {
  try {
    const win = BrowserWindow.fromWebContents(e.sender);
    const panels = opts?.panels;
    if (!panels || typeof panels !== "object" || !panels.layout) return { ok: false, error: "Nothing to export" };
    const name = String(opts?.name || "layout").trim().slice(0, 60) || "layout";
    const safe = name.replace(/[\\/:*?"<>|]+/g, "-");
    const r = await dialog.showSaveDialog(win, {
      title: "Export layout",
      defaultPath: path.join(app.getPath("documents"), safe + ".idiotbox-layout.json"),
      filters: [{ name: "Idiot Box layout", extensions: ["json"] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const payload = { app: "idiotbox-layout", version: 1, name, layout: opts?.layout === "blank" ? "blank" : null, panels };
    fs.writeFileSync(r.filePath, JSON.stringify(payload, null, 2));
    return { ok: true, filePath: r.filePath };
  } catch (err) { return { ok: false, error: "Could not write the layout file" }; }
});
ipcMain.handle("layoutPresets:import", async (e) => {
  try {
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await dialog.showOpenDialog(win, {
      title: "Import layout",
      properties: ["openFile"],
      filters: [{ name: "Idiot Box layout", extensions: ["json"] }],
    });
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true, list: loadLayoutPresets() };
    const raw = JSON.parse(fs.readFileSync(r.filePaths[0], "utf8"));
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.layouts) ? raw.layouts : [raw];
    const list = loadLayoutPresets();
    let added = 0;
    for (const it of entries) {
      const panels = it?.panels;
      if (!panels || typeof panels !== "object" || !panels.layout) continue;
      const base = String(it.name || path.basename(r.filePaths[0]).replace(/\.idiotbox-layout\.json$|\.json$/i, "")).trim().slice(0, 60) || "Imported layout";
      list.unshift({
        id: "lp_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: base,
        layout: it.layout === "blank" ? "blank" : null,
        savedAt: Date.now(),
        panels,
      });
      added++;
    }
    if (added) {
      if (list.length > 50) list.length = 50;
      layoutPresetsCache = list;
      saveLayoutPresets();
    }
    return { ok: added > 0, added, list: loadLayoutPresets(), error: added ? undefined : "No valid layout found in the file" };
  } catch { return { ok: false, list: loadLayoutPresets(), error: "Could not read the layout file" }; }
});

// ─── Pin config ────────────────────────────────────────────────────────────────
ipcMain.handle("fs:readPinConfig", async (_e, rootPath) => {
  if (!rootPath) return [];
  try {
    if (memPinCache.has(rootPath)) return memPinCache.get(rootPath);
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (storeDir) {
      const filePath = path.join(storeDir, "pinconfig.json");
      if (fs.existsSync(filePath)) {
        const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        memPinCache.set(rootPath, data);
        return data;
      }
    }
  } catch {}
  // fallback defaults - check legacy location once
  try {
    const legacy = path.join(rootPath, ".project_config", PIN_FILE);
    if (fs.existsSync(legacy)) {
      const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
      memPinCache.set(rootPath, data);
      // migrate immediately
      try {
        const storeDir = getProjectStoreDir(rootPath);
        if (storeDir) {
          fs.mkdirSync(storeDir, { recursive: true });
          fs.writeFileSync(path.join(storeDir, "pinconfig.json"), JSON.stringify(data, null, 2));
          memPinCache.set(rootPath, data);
        }
      } catch {}
      return data;
    }
  } catch {}
  const exists = (name) => fs.existsSync(path.join(rootPath, name));
  const def = ["assets", "components"].filter(exists);
  memPinCache.set(rootPath, def);
  return def;
});

ipcMain.handle("fs:writePinConfig", async (_e, rootPath, data) => {
  if (!rootPath) return false;
  try {
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return false;
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, "pinconfig.json"), JSON.stringify(data, null, 2));
    memPinCache.set(rootPath, data);
    // also clean up legacy file if exists — keep project clean
    try { fs.rmSync(path.join(rootPath, ".project_config", PIN_FILE), { force: true }); } catch {}
    try {
      const legacyDir = path.join(rootPath, ".project_config");
      if (fs.existsSync(legacyDir) && fs.readdirSync(legacyDir).length === 0) fs.rmdirSync(legacyDir);
    } catch {}
    return true;
  } catch { return false; }
});

// ─── Visual editor: project design tokens (Browser edit sidebar palette) ─────
// Store: <projectStore>/visual-tokens.json — array of "#rrggbb" strings.
ipcMain.handle("fs:readVisualTokens", async (_e, rootPath) => {
  if (!rootPath) return [];
  try {
    const storeDir = getProjectStoreDir(rootPath);
    if (storeDir) {
      const filePath = path.join(storeDir, "visual-tokens.json");
      if (fs.existsSync(filePath)) {
        const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(data)) return data.filter((x) => typeof x === "string").slice(0, 60);
      }
    }
  } catch {}
  return [];
});

ipcMain.handle("fs:writeVisualTokens", async (_e, rootPath, tokens) => {
  if (!rootPath) return false;
  try {
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return false;
    fs.mkdirSync(storeDir, { recursive: true });
    const arr = (Array.isArray(tokens) ? tokens : []).filter((x) => typeof x === "string").slice(0, 60);
    fs.writeFileSync(path.join(storeDir, "visual-tokens.json"), JSON.stringify(arr, null, 2));
    return true;
  } catch { return false; }
});

// ─── Canvas (Visual Project Map) ──────────────────────────────────────────────
const CANVAS_EXT_RE        = /\.(jsx|tsx|js|ts|vue|svelte|html?)$/i;
const CANVAS_EXCLUDE_DIRS  = new Set(["node_modules", "dist", "build", ".git", ".next", ".nuxt", ".output", ".cache", "coverage", "out"]);
const CANVAS_SCAN_NAMES    = ["pages", "components", "views", "widgets", "features", "ui"];
// Legacy dir/file for migration — new location is userData/projects/<hash>/canvas-layout.json
const CANVAS_LAYOUT_DIR    = ".canvas";
const CANVAS_LAYOUT_FILE   = "layout.json";

const detectFramework = (rootPath) => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootPath, "package.json"), "utf8"));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    if (names.includes("next")) return "next";
    if (names.includes("react") || names.includes("react-dom")) return "react";
    if (names.includes("vue")) return "vue";
    if (names.includes("svelte")) return "svelte";
    if (names.includes("solid-js")) return "solid";
    if (names.includes("preact")) return "preact";
    if (names.includes("@angular/core")) return "angular";
    return "unknown";
  } catch { return "unknown"; }
};

// Iterative scan — no recursion, so deeply nested trees can't overflow the
// call stack on large projects. Each directory fails soft (permission errors,
// long paths) without aborting the whole scan.
const scanCanvasDir = (rootAbs, rootRel) => {
  const root = { name: path.basename(rootAbs), relPath: rootRel, absPath: rootAbs, groups: [], children: [] };
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(toLongPath(node.absPath), { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && !CANVAS_EXCLUDE_DIRS.has(e.name));
    } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const e of entries) {
      const childAbs = path.join(node.absPath, e.name);
      const childRel = node.relPath ? `${node.relPath}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const g = { name: e.name, relPath: childRel, absPath: childAbs, groups: [], children: [] };
        node.groups.push(g);
        stack.push(g);
      } else if (CANVAS_EXT_RE.test(e.name)) {
        node.children.push({ name: e.name, relPath: childRel, absPath: childAbs, ext: e.name.slice(e.name.lastIndexOf(".")) });
      }
    }
  }
  return root;
};

// Root-level + public/ HTML files (index.html, landing pages, docs) — these live
// outside pages/components/..., so they are scanned separately.
// Pure fs (testable): returns child entries [{ name, relPath, absPath, ext }].
function scanRootHtmlFiles(rootPath) {
  const out = [];
  const seen = new Set();
  const pushFile = (abs, rel) => {
    try {
      const st = fs.statSync(toLongPath(abs));
      if (!st.isFile()) return;
      const key = String(abs).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const nm = String(abs).split(/[\\/]/).pop() || "";
      if (!/\.(html?)$/i.test(nm)) return;
      out.push({ name: nm, relPath: rel, absPath: abs, ext: nm.slice(nm.lastIndexOf(".")) });
    } catch {}
  };
  try {
    if (!rootPath || !fs.existsSync(toLongPath(rootPath))) return out;
    let entries = [];
    try { entries = fs.readdirSync(toLongPath(rootPath), { withFileTypes: true }); } catch {}
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!/\.(html?)$/i.test(e.name)) continue;
      pushFile(path.join(rootPath, e.name), e.name);
    }
    const pubDir = path.join(rootPath, "public");
    let pubEntries = [];
    try { pubEntries = fs.readdirSync(toLongPath(pubDir), { withFileTypes: true }); } catch {}
    for (const e of pubEntries) {
      if (!e.isFile()) continue;
      if (!/\.(html?)$/i.test(e.name)) continue;
      pushFile(path.join(pubDir, e.name), `public/${e.name}`);
    }
  } catch {}
  return out;
}

ipcMain.handle("canvas:scan", async (_e, rootPath) => {
  try {
    if (!rootPath || !fs.existsSync(rootPath)) return null;
    const srcExists = fs.existsSync(path.join(rootPath, "src"));
    const roots = [];
    for (const name of CANVAS_SCAN_NAMES) {
      const cand = srcExists ? path.join(rootPath, "src", name) : path.join(rootPath, name);
      const final = srcExists && !fs.existsSync(cand) ? path.join(rootPath, name) : cand;
      if (fs.existsSync(final)) roots.push(scanCanvasDir(final, path.relative(rootPath, final).replace(/\\/g, "/")));
    }
    // Standalone HTML (root + public) — under the "html" group so it shows in the sidebar.
    try {
      const htmlKids = scanRootHtmlFiles(rootPath);
      if (htmlKids.length) {
        roots.push({ name: "html", relPath: "", absPath: rootPath, groups: [], children: htmlKids });
      }
    } catch {}
    let count = 0;
    const tally = (n) => { count += n.children.length; n.groups.forEach(tally); };
    roots.forEach(tally);
    return { root: rootPath, framework: detectFramework(rootPath), roots, count };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
});

ipcMain.handle("canvas:saveLayout", async (_e, rootPath, data) => {
  if (!rootPath) return false;
  try {
    if (memCanvasCache.has(rootPath) && data == null) memCanvasCache.delete(rootPath);
    else if (data) memCanvasCache.set(rootPath, data);
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return false;
    const filePath = path.join(storeDir, "canvas-layout.json");
    if (data == null) {
      try { fs.unlinkSync(filePath); } catch {}
      return true;
    }
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data || {}, null, 2));
    // clean legacy
    try { fs.rmSync(path.join(rootPath, CANVAS_LAYOUT_DIR, CANVAS_LAYOUT_FILE), { force: true }); } catch {}
    try {
      const legacyDir = path.join(rootPath, CANVAS_LAYOUT_DIR);
      if (fs.existsSync(legacyDir) && fs.readdirSync(legacyDir).length === 0) fs.rmdirSync(legacyDir);
    } catch {}
    return true;
  } catch { return false; }
});

ipcMain.handle("canvas:loadLayout", async (_e, rootPath) => {
  if (!rootPath) return null;
  try {
    if (memCanvasCache.has(rootPath)) return memCanvasCache.get(rootPath);
    migrateLegacyIfNeeded(rootPath);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return null;
    const filePath = path.join(storeDir, "canvas-layout.json");
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      memCanvasCache.set(rootPath, data);
      return data;
    }
    // try legacy once
    try {
      const legacy = path.join(rootPath, CANVAS_LAYOUT_DIR, CANVAS_LAYOUT_FILE);
      if (fs.existsSync(legacy)) {
        const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
        memCanvasCache.set(rootPath, data);
        // migrate
        try {
          fs.mkdirSync(storeDir, { recursive: true });
          fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
        } catch {}
        return data;
      }
    } catch {}
    return null;
  } catch { return null; }
});

// ─── Canvas drawings (Excalidraw JSON / .excalidraw) ─────────────────────────
// Per-project scratch drawing persisted in app storage (userData) so the
// project folder stays clean. File-backed drawings (*.excalidraw inside the
// project) use the generic fs:readTextFile / fs:writeFile IPC instead.
const CANVAS_DRAWING_FILE = "drawing.excalidraw";
const memDrawingCache = new Map(); // rootPath -> raw JSON string

ipcMain.handle("canvas:saveDrawing", async (_e, rootPath, data) => {
  if (!rootPath) return { ok: false, error: "No project open" };
  try {
    const text = typeof data === "string" ? data : JSON.stringify(data || {}, null, 2);
    // Validate it's JSON before writing so a corrupt scene never lands on disk.
    try {
      JSON.parse(text);
    } catch {
      return { ok: false, error: "Invalid drawing JSON" };
    }
    memDrawingCache.set(rootPath, text);
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return { ok: false, error: "No storage" };
    fs.mkdirSync(storeDir, { recursive: true });
    // Atomic write (tmp + fsync + rename) so a crash mid-save can never
    // leave a zeroed/partial drawing.excalidraw on disk.
    const filePath = path.join(storeDir, CANVAS_DRAWING_FILE);
    const tmpPath = filePath + ".tmp";
    fs.writeFileSync(tmpPath, text, "utf8");
    try {
      const fd = fs.openSync(tmpPath, "r");
      try { fs.fsyncSync(fd); } catch {}
      try { fs.closeSync(fd); } catch {}
    } catch {}
    fs.renameSync(tmpPath, filePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("canvas:loadDrawing", async (_e, rootPath) => {
  if (!rootPath) return { ok: false, content: null };
  try {
    if (memDrawingCache.has(rootPath)) return { ok: true, content: memDrawingCache.get(rootPath) };
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return { ok: false, content: null };
    const filePath = path.join(storeDir, CANVAS_DRAWING_FILE);
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8");
      memDrawingCache.set(rootPath, text);
      return { ok: true, content: text };
    }
    return { ok: true, content: null };
  } catch (err) {
    return { ok: false, content: null, error: err?.message || String(err) };
  }
});

// ─── File system operations ───────────────────────────────────────────────────
ipcMain.handle("fs:newFolder", async (_e, { parentPath, name }) => {
  const lp = toLongPath(parentPath);
  let target = path.join(lp, name || "New Folder"), i = 1, final = target;
  while (fs.existsSync(final)) final = `${target} (${i++})`;
  fs.mkdirSync(final, { recursive: true }); return path.join(parentPath, path.basename(final));
});

ipcMain.handle("fs:newFile", async (_e, { parentPath, name }) => {
  const lp = toLongPath(parentPath);
  let target = path.join(lp, name || "New File.txt"), i = 1, final = target;
  while (fs.existsSync(final)) { const { name: n, ext } = path.parse(target); final = path.join(lp, `${n} (${i++})${ext}`); }
  fs.writeFileSync(final, ""); return path.join(parentPath, path.basename(final));
});

ipcMain.handle("fs:rename", async (_e, { oldPath, newName }) => {
  const po = toLongPath(oldPath);
  const np = path.join(path.dirname(po), newName);
  try { safeRename(po, np); return path.join(path.dirname(oldPath), newName); }
  catch (err) { throw new Error(`Cannot rename "${path.basename(oldPath)}": ${err.code === "EBUSY" ? "file is in use by another process" : err.message}`); }
});

// ─── Delete helpers — on Windows antivirus/indexer/terminal/Explorer can all
// briefly hold a file handle, so transient locks are cleared with
// retry + backoff and errors are made human-readable.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const existsItem = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "ENOTEMPTY", "ETXTBSY", "EMFILE", "ENFILE"]);
const isRetryableFsError = (err) => {
  if (!err) return false;
  if (RETRY_CODES.has(err.code)) return true;
  const m = String(err.message || "").toLowerCase();
  return m.includes("being used by another process") || m.includes("sharing violation") ||
         m.includes("access is denied") || m.includes("permission denied") ||
         m.includes("locked") || m.includes("in use") || m.includes("try again");
};

// The renderer shows "Cannot delete:\n<msg>" — so return only the reason.
const friendlyDeleteReason = (itemPath, err) => {
  const code = err?.code || "";
  const m = String(err?.message || "");
  if (code === "ENOENT" || /does not exist|cannot find|not found/i.test(m)) return "item not found (it may already be deleted)";
  if (code === "EBUSY" || /being used by another process|sharing violation/i.test(m))
    return "item is in use by another process — close it in the editor, terminal or Explorer and retry";
  if (code === "EACCES" || code === "EPERM" || /access is denied|permission denied/i.test(m))
    return "access denied — check the read-only flag, running programs or antivirus";
  if (code === "ENAMETOOLONG") return "path is too long for Windows";
  if (/failed to parse path/i.test(m)) return "invalid file path (Windows could not read it)";
  if (/parameter is incorrect|invalid/i.test(m)) return `Windows refused the operation (${m})`;
  return m || "unknown error";
};

ipcMain.handle("fs:delete", async (_e, { itemPath }) => {
  const lp = toLongPath(itemPath);
  for (let attempt = 0; ; attempt++) {
    try {
      const s = fs.lstatSync(lp);
      if (s.isDirectory()) fs.rmSync(lp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      else fs.unlinkSync(lp);
      return true;
    } catch (err) {
      // Already deleted — not an error, the UI just refreshes.
      if (err.code === "ENOENT") return true;
      if (attempt < 3 && isRetryableFsError(err)) { await sleepMs(150 * (attempt + 1)); continue; }
      throw new Error(friendlyDeleteReason(itemPath, err));
    }
  }
});

// ─── OS native trash — Project Panel Delete goes to OS Recycle Bin ───
// Delete → shell.trashItem (OS Recycle Bin). No <projectRoot>/.bin, no manifest.
// fs:delete → permanent.
ipcMain.handle("fs:trashItem", async (_e, { itemPath }) => {
  if (!itemPath) throw new Error("no item given");
  const plain = String(itemPath).replace(/\//g, "\\");
  // Electron's shell.trashItem rejects both the \\?\ extended prefix and forward slashes
  // ("Failed to parse path") — so always send a clean
  // Windows path. The prefix is only used for the existence check.
  const unprefix = plain.startsWith("\\\\?\\UNC\\") ? "\\\\" + plain.slice(8)
                 : plain.startsWith("\\\\?\\")     ? plain.slice(4)
                 : null;
  const target  = unprefix || plain;
  const stillThere = () => existsItem(toLongPath(target));
  // Already gone → don't show an error, the renderer just refreshes.
  if (!stillThere()) return { movedToTrash: true, originalPath: itemPath, alreadyGone: true };

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleepMs(150 * attempt);
    try {
      await shell.trashItem(target);
      return { movedToTrash: true, originalPath: itemPath };
    } catch (err) {
      lastErr = err;
      // Retry on a transient lock, otherwise stop.
      if (!isRetryableFsError(err)) break;
    }
  }
  // Gone after the retry → the item is already deleted (stale tree row case).
  if (!stillThere()) return { movedToTrash: true, originalPath: itemPath, alreadyGone: true };
  throw new Error(friendlyDeleteReason(itemPath, lastErr || new Error("operation failed by another program")));
});

ipcMain.handle("fs:restoreTrashItem", async () => {
  throw new Error("Restore not supported — item is in OS Recycle Bin, restore it from there");
});

// ─── Project storage management (app memory) — menu bar actions ──────────────
function getStorageInfo(rootPath) {
  try {
    if (!rootPath) return null;
    const storeDir = getProjectStoreDir(rootPath);
    if (!storeDir) return null;
    const pinPath = path.join(storeDir, "pinconfig.json");
    const tabsPath = path.join(storeDir, "tabs.json");
    const canvasPath = path.join(storeDir, "canvas-layout.json");
    // OS Recycle Bin in use — no internal trash
    const trashCount = 0;
    const trashSize = 0;
    const exists = (p) => fs.existsSync(p);
    return {
      storeDir,
      pinExists: exists(pinPath),
      tabsExists: exists(tabsPath),
      canvasExists: exists(canvasPath),
      trashCount,
      trashSize,
      pinPath,
      tabsPath,
      canvasPath,
      trashDir: null,
      manifestPath: null,
    };
  } catch { return null; }
}

ipcMain.handle("projectStorage:getInfo", async (_e, rootPath) => {
  return getStorageInfo(rootPath || lastProjectPath);
});

ipcMain.handle("projectStorage:getTrashList", async () => {
  // OS Recycle Bin in use — no internal list
  return [];
});

ipcMain.handle("projectStorage:reveal", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  const info = getStorageInfo(rp);
  const target = info?.storeDir || getProjectStoreRoot();
  try {
    if (fs.existsSync(target)) {
      await shell.openPath(target);
      return { ok: true, path: target };
    }
    return { ok: false, error: "Not found: " + target };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:revealTrash", async () => {
  return { ok: false, error: "OS Recycle Bin in use — open it from your OS" };
});

ipcMain.handle("projectStorage:clearPin", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  if (!rp) return { ok: false, error: "No project" };
  try {
    memPinCache.delete(rp);
    const p = path.join(getProjectStoreDir(rp), "pinconfig.json");
    try { fs.unlinkSync(p); } catch {}
    // legacy cleanup
    try { fs.rmSync(path.join(rp, ".project_config", ".pinconfig"), { force: true }); } catch {}
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:clearTabs", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  if (!rp) return { ok: false, error: "No project" };
  try {
    memTabsCache.delete(rp);
    const p = path.join(getProjectStoreDir(rp), "tabs.json");
    try { fs.unlinkSync(p); } catch {}
    try { fs.rmSync(path.join(rp, ".project_config", "tabs.json"), { force: true }); } catch {}
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:clearCanvas", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  if (!rp) return { ok: false, error: "No project" };
  try {
    memCanvasCache.delete(rp);
    try { memDrawingCache.delete(rp); } catch {}
    const p = path.join(getProjectStoreDir(rp), "canvas-layout.json");
    try { fs.unlinkSync(p); } catch {}
    try { fs.unlinkSync(path.join(getProjectStoreDir(rp), "drawing.excalidraw")); } catch {}
    try { fs.rmSync(path.join(rp, ".canvas", "layout.json"), { force: true }); } catch {}
    try {
      const legacyDir = path.join(rp, ".canvas");
      if (fs.existsSync(legacyDir) && fs.readdirSync(legacyDir).length === 0) fs.rmdirSync(legacyDir);
    } catch {}
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:clearTrash", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  if (!rp) return { ok: false, error: "No project" };
  try {
    // OS Recycle Bin in use — just clean legacy .bin/.trash leftovers
    try { fs.rmSync(path.join(rp, ".bin"), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(rp, ".trash"), { recursive: true, force: true }); } catch {}
    try {
      const storeDir = getProjectStoreDir(rp);
      if (storeDir) fs.rmSync(path.join(storeDir, "trash"), { recursive: true, force: true });
    } catch {}
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:clearAll", async (_e, rootPath) => {
  const rp = rootPath || lastProjectPath;
  if (!rp) return { ok: false, error: "No project" };
  try {
    memPinCache.delete(rp);
    memTabsCache.delete(rp);
    memCanvasCache.delete(rp);
    try { memDrawingCache.delete(rp); } catch {}
    const storeDir = getProjectStoreDir(rp);
    if (storeDir && fs.existsSync(storeDir)) {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
    // legacy cleanup — keep project folder clean (legacy .bin/.trash leftovers)
    try { fs.rmSync(path.join(rp, ".project_config"), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(rp, ".canvas"), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(rp, ".trash"), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(rp, ".bin"), { recursive: true, force: true }); } catch {}
    // remove from index
    try { removeFromStoreIndex(path.resolve(rp)); } catch {}
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("project:load-recent", async () => {
  try {
    const root = getProjectStoreRoot();
    let pinned = [];
    let recent = [];

    // Load from the projects index
    if (root && fs.existsSync(root)) {
      const idxFile = path.join(root, "index.json");
      let idx = {};
      try { idx = JSON.parse(fs.readFileSync(idxFile, "utf8")); } catch {}

      // pinned projects come from project pins config
      // (same file toggle-pin + broadcast use: userData/project-pins.json)
      const pinConfigPath = path.join(app.getPath("userData"), "project-pins.json");
      try {
        const pinData = JSON.parse(fs.readFileSync(pinConfigPath, "utf8"));
        if (pinData && Array.isArray(pinData)) pinned = pinData;
      } catch {}

      // recent projects from the existing recentProjects array (global)
      const userDataRoot = app.getPath("userData");
      const recentFile = path.join(userDataRoot, "recent-projects.json");
      try {
        const rData = JSON.parse(fs.readFileSync(recentFile, "utf8"));
        if (Array.isArray(rData)) {
          // support both string and object format
          recent = rData.map((e) => typeof e === "string" ? e : e?.path).filter(Boolean).slice(0, 10);
        }
      } catch {}
      // enrich with lastOpened from meta
      try {
        const meta = loadRecentMeta();
        recent = recent.map((p) => ({ path: p, lastOpened: meta[p] || null }));
      } catch {}
    }

    // Also check settings for any pinned projects
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "settings.json"), "utf8"));
      if (settings && settings.pinnedProjects) {
        pinned = Array.from(new Set([...pinned, ...(settings.pinnedProjects || [])]));
      }
    } catch {}

    return { ok: true, pinned, recent };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("project:add-recent", async (_, folderPath) => {
  if (!folderPath) return { ok: false, error: "No path provided" };
  try {
    addRecentProject(folderPath);
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("project:remove-recent", async (_, folderPath) => {
  if (!folderPath) return { ok: false, error: "No path provided" };
  try {
    const idx = recentProjects.indexOf(folderPath);
    if (idx >= 0) recentProjects.splice(idx, 1);
    saveRecentProjects();
    try {
      const meta = loadRecentMeta();
      if (meta[folderPath]) { delete meta[folderPath]; saveRecentMeta(meta); }
    } catch {}
try { rebuildMenu(); } catch {}
    broadcastRecentUpdated();
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("project:toggle-pin", async (_, folderPath) => {
  if (!folderPath) return { ok: false, error: "No path provided" };
  try {
    const pinConfigPath = path.join(app.getPath("userData"), "project-pins.json");
    let pins = [];
    try {
      const data = JSON.parse(fs.readFileSync(pinConfigPath, "utf8"));
      if (Array.isArray(data)) pins = data;
    } catch {}

    const idx = pins.indexOf(folderPath);
    if (idx >= 0) {
      pins.splice(idx, 1);
    } else {
      pins.push(folderPath);
    }
    fs.writeFileSync(pinConfigPath, JSON.stringify(pins, null, 2));

    broadcastRecentUpdated();
    for (const win of BrowserWindow.getAllWindows()) {
      try { win.webContents.send("project:pin-updated", folderPath); } catch {}
    }

    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("project:refresh-recent", async () => {
  try {
    loadRecentProjects();
    broadcastRecentUpdated();
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("menu:openProject", async (event, folderPath) => {
  return openProjectDirect(folderPath, event.sender);
});

ipcMain.handle("menu:newProject", async (event, folderPath) => {
  if (!folderPath) return { ok: false, error: "No path provided" };
  try {
    // Just ensure directory exists (don't create files)
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }
    lastProjectPath = folderPath;
    addRecentProject(folderPath);
    try { event.sender.send("menu:newProject", folderPath); } catch {}
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle("projectStorage:listAll", async () => {
  try {
    const root = ensureStoreRoot();
    const folders = readStoreIndex(); // folderName -> { path }
    const onDisk = fs.existsSync(root)
      ? fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
      : [];
    const seen = new Set();
    const out = [];
    const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
    // For unmapped (orphan/legacy) folders — don't call getProjectStoreDir
    // (it would create a junk folder), just check the files directly.
    const statFiles = (dir) => ({
      pinExists: exists(path.join(dir, "pinconfig.json")),
      tabsExists: exists(path.join(dir, "tabs.json")),
      canvasExists: exists(path.join(dir, "canvas-layout.json")),
    });
    const pushEntry = (folderName) => {
      // Resolve the canonical dir (a legacy one migrates here)
      let canonicalDir = path.join(root, folderName);
      const mappedPath = folders[folderName]?.path || null;
      let info = null;
      if (mappedPath) {
        try {
          const c = getProjectStoreDir(mappedPath);
          if (c) canonicalDir = c;
        } catch {}
        try { info = getStorageInfo(mappedPath); } catch {}
      }
      const canonName = path.basename(canonicalDir);
      if (seen.has(canonName)) return;
      seen.add(canonName);
      const st = info
        ? { pinExists: info.pinExists, tabsExists: info.tabsExists, canvasExists: info.canvasExists }
        : statFiles(canonicalDir);
      out.push({
        folder: canonName,
        storeDir: canonicalDir,
        originalPath: mappedPath || "(unknown)",
        exists: mappedPath ? exists(mappedPath) : false,
        pinExists: st.pinExists || false,
        tabsExists: st.tabsExists || false,
        canvasExists: st.canvasExists || false,
        trashCount: info?.trashCount || 0,
      });
    };
    for (const folder of Object.keys(folders)) pushEntry(folder);
    for (const dirName of onDisk) {
      if (dirName !== "node_modules" && !seen.has(dirName) && !folders[dirName]) pushEntry(dirName);
    }
    return out;
  } catch { return []; }
});

ipcMain.handle("projectStorage:revealAll", async () => {
  // Open the main storage ROOT — it lists all project folders
  const root = ensureStoreRoot();
  try {
    await shell.openPath(root);
    return { ok: true, path: root };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("projectStorage:clearAllProjects", async () => {
  try {
    const root = getProjectStoreRoot();
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    memPinCache.clear();
    memTabsCache.clear();
    memCanvasCache.clear();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("fs:duplicate", async (_e, { itemPath }) => {
  const lp = toLongPath(itemPath);
  try {
    const { dir, name, ext } = path.parse(lp);
    let dest = path.join(dir, `${name} copy${ext}`), i = 2;
    while (fs.existsSync(dest)) dest = path.join(dir, `${name} copy ${i++}${ext}`);
    const s = fs.statSync(lp);
    if (s.isDirectory()) fs.cpSync(lp, dest, { recursive: true }); else fs.copyFileSync(lp, dest);
    return path.join(path.dirname(itemPath), path.basename(dest));
  } catch (err) {
    throw new Error(`Cannot duplicate "${path.basename(itemPath)}": ${err.message}`);
  }
});

ipcMain.handle("fs:copyItem", async (_e, { srcPath, destDir }) => {
  const lpSrc = toLongPath(srcPath);
  const lpDst = toLongPath(destDir);
  try {
    const name = path.basename(lpSrc);
    let dest = path.join(lpDst, name), i = 2;
    while (fs.existsSync(dest)) dest = path.join(lpDst, `${path.parse(name).name} (${i++})${path.extname(name)}`);
    const s = fs.statSync(lpSrc);
    if (s.isDirectory()) fs.cpSync(lpSrc, dest, { recursive: true }); else fs.copyFileSync(lpSrc, dest);
    return path.join(destDir, path.basename(dest));
  } catch (err) {
    throw new Error(`Cannot copy "${path.basename(srcPath)}": ${err.code === "EBUSY" ? "item is in use by another process" : err.message}`);
  }
});

ipcMain.handle("fs:moveItem", async (_e, { srcPath, destDir }) => {
  const lpSrc = toLongPath(srcPath);
  const lpDst = toLongPath(destDir);
  try {
    const dest = path.join(lpDst, path.basename(lpSrc));
    safeRename(lpSrc, dest);
    return path.join(destDir, path.basename(srcPath));
  } catch (err) {
    throw new Error(`Cannot move "${path.basename(srcPath)}": ${err.code === "EBUSY" ? "item is in use by another process" : err.message}`);
  }
});

ipcMain.handle("fs:revealInExplorer", (_e, { itemPath }) => shell.showItemInFolder(itemPath));

ipcMain.handle("fs:stat", async (_e, itemPath) => {
  try { const s = fs.statSync(toLongPath(itemPath)); return { isDir: s.isDirectory(), exists: true, size: s.size, mtime: s.mtime, birthtime: s.birthtime }; }
  catch { return { isDir: false, exists: false }; }
});

ipcMain.handle("media:copyImage", async (_e, filePath) => {
  try {
    const img = nativeImage.createFromPath(toLongPath(filePath));
    clipboard.writeImage(img);
    return true;
  } catch {
    return false;
  }
});

// Synchronous clipboard bridge for preloads (works even when the renderer is
// sandboxed and the clipboard module is not available there).
ipcMain.on("clipboard:readText", (event) => {
  event.returnValue = clipboard.readText();
});
ipcMain.on("clipboard:writeText", (event, text) => {
  try { clipboard.writeText(String(text ?? "")); } catch {}
  event.returnValue = true;
});

// ─── Icons ────────────────────────────────────────────────────────────────────
const vsicons   = require("vscode-icons-js");
const VSICONS_B = "https://raw.githubusercontent.com/vscode-icons/vscode-icons/master/icons/";
ipcMain.handle("fs:getVscodeIcon", (_e, { name, isDir, isOpen }) => {
  try { return VSICONS_B + (isDir ? (isOpen ? vsicons.getIconForOpenFolder(name) : vsicons.getIconForFolder(name)) : vsicons.getIconForFile(name)); }
  catch { return VSICONS_B + (isDir ? "default_folder.svg" : "default_file.svg"); }
});
ipcMain.handle("fs:getIcon", async (_e, filePath) => {
  try { return (await app.getFileIcon(filePath, { size: "normal" })).toDataURL(); } catch { return null; }
});

const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".svg", ".ico"];
const VIDEO_EXTS = [".mp4", ".webm", ".avi", ".mov", ".mkv", ".wmv", ".flv"];

ipcMain.handle("fs:getFilePreview", async (_e, filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.includes(ext)) {
    try {
      const data = fs.readFileSync(toLongPath(filePath));
      if (data.length > 2 * 1024 * 1024) return { type: "image", data: null };
      const mime = ext === ".svg" ? "image/svg+xml"
        : ext === ".ico" ? "image/x-icon"
        : `image/${ext.slice(1)}`;
      return { type: "image", data: `data:${mime};base64,${data.toString("base64")}` };
    } catch { return null; }
  }
  if (VIDEO_EXTS.includes(ext)) return { type: "video" };
  return null;
});

ipcMain.handle("fs:readTextFile", async (_e, filePath) => {
  try { return fs.readFileSync(toLongPath(filePath), "utf8"); } catch { return null; }
});

// ── SQLite database manager (node:sqlite — built into Electron) ─────────────
try {
  require("./db-manager").registerDbManager({ ipcMain, dialog, BrowserWindow, toLongPath });
} catch (e) {
  console.warn("[main] db manager not available:", e.message);
}

ipcMain.handle("fs:readFileAsDataUrl", async (_e, filePath) => {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const data = fs.readFileSync(toLongPath(filePath));
    // pdf can be larger than images — allow 30MB for pdf, 10MB for others
    const limit = ext === ".pdf" ? 30 * 1024 * 1024 : 10 * 1024 * 1024;
    if (data.length > limit) return null;
    const mime = ext === ".svg" ? "image/svg+xml"
      : ext === ".ico" ? "image/x-icon"
      : ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".bmp" || ext === ".webp" ? `image/${ext.slice(1)}`
      : ext === ".mp4" ? "video/mp4"
      : ext === ".webm" ? "video/webm"
      : ext === ".pdf" ? "application/pdf"
      : null;
    if (!mime) return null;
    return `data:${mime};base64,${data.toString("base64")}`;
  } catch { return null; }
});

// ─── Chokidar filesystem watcher ─────────────────────────────────────────────
const watchers = new Map();

function watcherKey(rootPath, wcId) { return `${rootPath}::${wcId}`; }

function makeDebouncer(delay = 150) {
  const timers = new Map();
  return (key, fn) => {
    if (timers.has(key)) clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => { timers.delete(key); fn(); }, delay));
  };
}

ipcMain.handle("fs:watch", (event, rootPath) => {
  if (!chokidar) {
    console.warn("[fs:watch] chokidar not available, skipping watcher for", rootPath);
    return;
  }
  const wcId = event.sender.id;
  const key  = watcherKey(rootPath, wcId);
  if (watchers.has(key)) return;

  const debounce = makeDebouncer(200);

  const watcher = chokidar.watch(rootPath, {
    ignoreInitial:     true,
    ignored:           /(^|[/\\])\.(git|hg|svn)($|[/\\])|node_modules|(^|[/\\])\.bin($|[/\\])|(^|[/\\])\.trash($|[/\\])/,
    persistent:        true,
    usePolling:        false,
    awaitWriteFinish:  { stabilityThreshold: 100, pollInterval: 50 },
  });

  const notify = (changedPath) => {
    // Race: the file/folder may be deleted right as the event arrives — don't let statSync throw.
    let affectedDir = path.dirname(changedPath);
    try {
      if (fs.statSync(changedPath).isDirectory()) affectedDir = changedPath;
    } catch { affectedDir = path.dirname(changedPath); }

    debounce(affectedDir, () => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed() && !event.sender.isDestroyed()) {
        event.sender.send("fs:change", affectedDir, changedPath);
      }
    });
  };

  watcher.on("add",       notify);
  watcher.on("unlink",    notify);
  watcher.on("addDir",    notify);
  watcher.on("unlinkDir", notify);
  watcher.on("change",    notify);

  watchers.set(key, watcher);

  event.sender.once("destroyed", () => {
    const w = watchers.get(key);
    if (w) {
      try { w.close(); } catch {}
      watchers.delete(key);
    }
  });
});

ipcMain.handle("fs:unwatch", async (event, rootPath) => {
  const key = watcherKey(rootPath, event.sender.id);
  const w   = watchers.get(key);
  if (w) {
    try { await w.close(); } catch {}
    watchers.delete(key);
  }
});

// ─── Browser webview context menu ────────────────────────────────────────────
ipcMain.handle("browser:webviewContextMenu", (event, { hasSelection, selectionText, linkText, linkURL, srcURL, isEditable, pageURL, x, y, webContentsId }) => {
  return new Promise((resolve) => {
    const act = (action, data) => resolve({ action, data });
    const sep = { type: "separator" };
    const items = [];

    if (linkURL) {
      items.push({ label: "Open Link in New Tab",     click: () => act("openLinkNewTab", { url: linkURL }) });
      items.push({ label: "Open Link in New Window",  click: () => act("openLinkNewWindow", { url: linkURL }) });
      items.push({ label: "Save Link As…",            click: () => act("saveLinkAs", { url: linkURL }) });
      items.push({ label: "Copy Link Address",        click: () => act("copyLink",       { url: linkURL }) });
      items.push({ label: "Copy Link Text",           click: () => act("copyLinkText", { text: linkText || selectionText || linkURL }) });
      items.push(sep);
    }

    if (srcURL) {
      items.push({ label: "Open Image in New Tab",    click: () => act("openImageNewTab", { url: srcURL }) });
      items.push({ label: "Save Image As…",           click: () => act("saveImageAs", { url: srcURL }) });
      items.push({ label: "Copy Image",               click: () => act("copyImage", { url: srcURL, x, y }) });
      items.push({ label: "Copy Image Address",       click: () => act("copyImageURL",    { url: srcURL }) });
      items.push(sep);
    }

    if (hasSelection && selectionText) {
      const label = `Search Google for "${selectionText.slice(0, 30)}${selectionText.length > 30 ? "…" : ""}"`;
      items.push({ label, click: () => act("searchSelection", { text: selectionText }) });
      items.push(sep);
      items.push({ label: "Copy",                  accelerator: "Ctrl+C",  click: () => act("copy") });
      if (isEditable) items.push({ label: "Cut",   accelerator: "Ctrl+X",  click: () => act("cut")   });
      items.push({ label: "Select All",            accelerator: "Ctrl+A", click: () => act("selectAll") });
      items.push(sep);
    } else if (hasSelection) {
      items.push({ label: "Copy",                  accelerator: "Ctrl+C",  click: () => act("copy") });
      items.push(sep);
    }

    if (isEditable) {
      items.push({ label: "Undo",    accelerator: "Ctrl+Z",  click: () => act("undo") });
      items.push({ label: "Redo",    accelerator: "Ctrl+Y",  click: () => act("redo") });
      items.push(sep);
      items.push({ label: "Cut",     accelerator: "Ctrl+X",  click: () => act("cut")   });
      items.push({ label: "Copy",    accelerator: "Ctrl+C",  click: () => act("copy")  });
      items.push({ label: "Paste",   accelerator: "Ctrl+V",  click: () => act("paste") });
      items.push({ label: "Delete",  accelerator: "Delete", click: () => act("delete") });
      items.push({ label: "Select All", accelerator: "Ctrl+A", click: () => act("selectAll") });
      items.push(sep);
    }

    items.push({ label: "Back",    accelerator: "Alt+Left",  click: () => act("back"),    enabled: true });
    items.push({ label: "Forward", accelerator: "Alt+Right", click: () => act("forward"), enabled: true });
    items.push({ label: "Reload",  accelerator: "Ctrl+R",    click: () => act("reload") });
    items.push(sep);

    items.push({ label: "Save Page As…", accelerator: "Ctrl+S", click: () => act("saveAs") });
    items.push({ label: "Print…",        accelerator: "Ctrl+P", click: () => act("print") });
    items.push(sep);

    // Chrome extension contextMenus
    if (chromeExt && webContentsId) {
      try {
        const wc = require("electron").webContents.fromId(webContentsId);
        const extItems = wc ? chromeExt.getContextMenuItems(wc, { linkURL, srcURL, selectionText, isEditable, editable: isEditable, pageURL, x, y }) : [];
        if (extItems && extItems.length) {
          items.push(sep);
          items.push(...extItems);
          items.push(sep);
        }
      } catch {}
    }

    items.push({ label: "View Page Source", click: () => act("viewSource", { url: pageURL }) });
    items.push({ label: "Inspect Element",  click: () => act("inspect", { x, y }) });

    const menu = Menu.buildFromTemplate(items);
    const win  = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

// The Browser component marks its <webview> guests so the MCP browser tools
// know which webviews belong to the browser panel (OpenCode, Community and
// OpenPencil also use webviews but must not be driven as browser tabs).
ipcMain.handle("browser:registerGuest", (event, webContentsId) => {
  try {
    const wc = webContents.fromId(Number(webContentsId));
    if (!wc) return false;
    const marked = browserRegistry.markBrowser(wc);

    // Website popups (target="_blank", window.open) belong inside the browser
    // panel as new tabs. Only browser guests get this handler; the OpenCode,
    // Community and OpenPencil webviews keep Electron's normal popup behavior.
    const host = BrowserWindow.fromWebContents(event.sender);
    if (marked && host && !host.isDestroyed()) {
      try {
        wc.setWindowOpenHandler(({ url }) => {
          if (url && /^https?:\/\//i.test(url)) {
            // One channel only: the preload re-dispatches this as the renderer
            // "add-browser-panel" event.
            try { host.webContents.send("add-browser-panel", { url }); } catch {}
          }
          return { action: "deny" };
        });
      } catch {}
    }
    return marked;
  } catch {
    return false;
  }
});

ipcMain.handle("browser:pickComponent", async (event, webContentsId) => {
  const wc = browserRegistry.pick(webContentsId);
  if (!wc) return { ok: false, error: "Browser tab is no longer available." };
  const host = BrowserWindow.fromWebContents(event.sender);
  const previous = browserPickSessions.get(wc.id);
  if (previous) await finishBrowserPick(previous, { cancelled: true });

  const pick = {
    wc,
    host,
    webContentsId: wc.id,
    ownsDebugger: false,
    finished: false,
    onMessage: null,
  };
  pick.onMessage = (_event, method, params) => {
    if (method === "Overlay.inspectModeCanceled") {
      finishBrowserPick(pick, { cancelled: true });
      return;
    }
    if (method !== "Overlay.inspectNodeRequested" || pick.finished) return;
    (async () => {
      const backendNodeId = params?.backendNodeId;
      if (!backendNodeId) throw new Error("DevTools did not return a selected element.");
      const described = await wc.debugger.sendCommand("DOM.describeNode", { backendNodeId });
      const node = described?.node;
      if (!node || node.nodeType !== 1) throw new Error("Select an HTML element in the page.");
      if (["script", "style", "iframe", "frame", "object", "embed"].includes(String(node.localName || "").toLowerCase())) {
        throw new Error("Select a visible component instead of an embedded document or code element.");
      }
      let snapshot = null;
      let objectId = null;
      try {
        const resolved = await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId });
        objectId = resolved?.object?.objectId || null;
        if (objectId) {
          const value = await wc.debugger.sendCommand("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: `function(){
              const root=this;
              const nodes=[root,...root.querySelectorAll('*')];
              if(nodes.length>1200) throw new Error('Selected component contains too many nested elements. Select a smaller part.');
              const clone=root.cloneNode(true);
              const copies=[clone,...clone.querySelectorAll('*')];
              const rules=[];
              const customProperties=new Set();
              for(let el=root;el&&el.nodeType===1;el=el.parentElement){
                const inherited=getComputedStyle(el);
                for(let i=0;i<inherited.length;i++){
                  const name=inherited[i];
                  if(name&&name.startsWith('--')) customProperties.add(name);
                }
              }
              let cssLength=0;
              const maxCssLength=6*1024*1024;
              nodes.forEach((el,index)=>{
                const copy=copies[index];
                if(!copy) return;
                copy.setAttribute('data-ibx-picked',String(index));
                const style=getComputedStyle(el);
                const declarations=[];
                for(let i=0;i<style.length;i++){
                  const name=style[i];
                  const value=style.getPropertyValue(name);
                  if(name&&value) declarations.push(name+':'+value);
                }
                customProperties.forEach((name)=>{
                  const value=style.getPropertyValue(name);
                  if(value) declarations.push(name+':'+value);
                });
                if(!declarations.length) return;
                const rule='[data-ibx-picked="'+index+'"]{'+declarations.join(';')+'}';
                if(cssLength+rule.length>maxCssLength) throw new Error('Selected component styles exceed the preview size limit. Select a smaller part.');
                rules.push(rule);
                cssLength+=rule.length;
              });
              clone.querySelectorAll('script,style,iframe,frame,object,embed,link,meta,base').forEach((el)=>el.remove());
              [clone,...clone.querySelectorAll('*')].forEach((el)=>{
                for(const attr of [...el.attributes]){
                  const name=attr.name.toLowerCase();
                  const value=String(attr.value||'').trim();
                  if(name.startsWith('on') || name==='contenteditable' || name==='spellcheck' || ((name==='href'||name==='src'||name==='xlink:href'||name==='formaction') && /^javascript:/i.test(value))) el.removeAttribute(attr.name);
                }
              });
              const html=String(clone.outerHTML||'');
              if(html.length>1024*1024) throw new Error('Selected element is too large to preview. Select a smaller component.');
              return JSON.stringify({
                html:html,
                css:rules.join('\\n'),
                text:String(root.innerText||root.textContent||'').trim().slice(0,4000),
              });
            }`,
            returnByValue: true,
          });
          if (value?.exceptionDetails) throw new Error(value.exceptionDetails.text || "Could not capture selected element styles.");
          snapshot = JSON.parse(String(value?.result?.value || "null"));
          if (!snapshot) throw new Error("Could not capture selected element styles.");
        }
      } catch (error) {
        throw error;
      } finally {
        if (objectId) {
          try { await wc.debugger.sendCommand("Runtime.releaseObject", { objectId }); } catch {}
        }
      }
      await finishBrowserPick(pick, {
        url: wc.getURL(),
        tagName: String(node.localName || node.nodeName || "").toLowerCase(),
        html: String(snapshot?.html || ""),
        css: String(snapshot?.css || ""),
        text: String(snapshot?.text || ""),
      });
    })().catch((error) => {
      finishBrowserPick(pick, { error: error?.message || "Could not read the selected element." });
    });
  };

  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach("1.3");
      pick.ownsDebugger = true;
    }
    wc.debugger.on("message", pick.onMessage);
    browserPickSessions.set(wc.id, pick);
    await wc.debugger.sendCommand("DOM.enable");
    await wc.debugger.sendCommand("Overlay.enable");
    await wc.debugger.sendCommand("Overlay.setInspectMode", {
      mode: "searchForNode",
      highlightConfig: {
        showInfo: true,
        showStyles: true,
        contentColor: { r: 111, g: 168, b: 220, a: 0.62 },
        paddingColor: { r: 147, g: 196, b: 125, a: 0.58 },
        borderColor: { r: 255, g: 229, b: 153, a: 0.62 },
        marginColor: { r: 246, g: 178, b: 107, a: 0.58 },
      },
    });
    return { ok: true };
  } catch (error) {
    await finishBrowserPick(pick, null);
    return { ok: false, error: error?.message || "Could not start the DevTools element picker." };
  }
});

// Run edit commands on the webview guest from the main process. Copying from
// the renderer's <webview> element can race with focus restoration after the
// native context menu closes; webContents.* is deterministic.
ipcMain.handle("browser:guestEdit", async (_e, { webContentsId, action, x, y, url, text }) => {
  const wc = require("electron").webContents.fromId(Number(webContentsId));
  if (!wc) return false;

  const readSelection = async () => {
    try {
      return await wc.executeJavaScript(`(() => {
        const el = document.activeElement;
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
          try { return String(el.value).substring(el.selectionStart ?? 0, el.selectionEnd ?? 0); } catch {}
        }
        return String(window.getSelection ? window.getSelection().toString() : "");
      })()`);
    } catch { return ""; }
  };
  const readEditableState = async () => {
    try {
      return await wc.executeJavaScript(`(() => {
        const el = document.activeElement;
        if (!el) return null;
        const editable = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
        return {
          editable,
          value: el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? String(el.value) : String(el.innerText || ""),
        };
      })()`);
    } catch { return null; }
  };

  try {
    switch (action) {
      case "copy": {
        // webContents.copy() silently no-ops for some background webviews;
        // fall back to the selected text so Copy always lands on clipboard.
        try { wc.copy(); } catch {}
        const selected = text || await readSelection();
        if (selected) { clipboard.writeText(selected); return true; }
        return !!clipboard.readText();
      }
      case "cut": {
        const selected = text || await readSelection();
        try { wc.cut(); } catch {}
        if (selected && clipboard.readText() !== selected) clipboard.writeText(selected);
        return true;
      }
      case "paste": {
        const before = await readEditableState();
        try { wc.paste(); } catch {}
        if (before?.editable) {
          const after = await readEditableState();
          if (after && after.value === before.value) {
            try { wc.insertText(clipboard.readText()); } catch {}
          }
        }
        return true;
      }
      case "selectAll":  try { wc.selectAll(); } catch {} return true;
      case "undo":       try { wc.undo(); } catch {} return true;
      case "redo":       try { wc.redo(); } catch {} return true;
      case "delete":     try { wc.delete(); } catch {} return true;
      case "copyImageAt": {
        const px = Math.round(Number(x) || 0);
        const py = Math.round(Number(y) || 0);
        const beforePng = clipboard.readImage().toPNG();
        try { wc.copyImageAt(px, py); } catch {}
        const afterImg = clipboard.readImage();
        if (!afterImg.isEmpty() && !afterImg.toPNG().equals(beforePng)) return true;
        // Fallback 1: capture the rendered image rectangle. This also works
        // for CORS/blob images that cannot be fetched from the main process.
        try {
          const rect = await wc.executeJavaScript(`(() => {
            const el = document.elementFromPoint(${px}, ${py});
            const img = el && (el.tagName === "IMG" ? el : (el.closest ? el.closest("img") : null));
            if (!img) return null;
            const r = img.getBoundingClientRect();
            if (!r.width || !r.height) return null;
            return {
              x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y)),
              width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)),
            };
          })()`);
          if (rect) {
            const img = await wc.capturePage(rect);
            if (!img.isEmpty()) { clipboard.writeImage(img); return true; }
          }
        } catch {}
        // Fallback 2: fetch the image URL in the main process (no CORS) and
        // write the decoded bitmap to the clipboard.
        if (url) {
          try {
            let buf;
            if (String(url).startsWith("data:")) {
              const m = String(url).match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
              buf = m && m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m ? m[3] : ""));
            } else {
              const res = await electronNet.fetch(url);
              buf = Buffer.from(await res.arrayBuffer());
            }
            const img = nativeImage.createFromBuffer(buf);
            if (!img.isEmpty()) { clipboard.writeImage(img); return true; }
          } catch {}
        }
        return false;
      }
      default: return false;
    }
  } catch { return false; }
});

// ─── Browser tab context menu ─────────────────────────────────────────────────
ipcMain.handle("browser:tabContextMenu", (event) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const items = [
      { label: "Settings",           click: () => act("settings") },
      { label: "Refresh",            click: () => act("refresh") },
    ];
    const menu = Menu.buildFromTemplate(items);
    const win  = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

// ─── FlexLayout tab context menu ────────────────────────────────────────────
ipcMain.handle("tab:contextMenu", (event, { canClose = true, canDuplicate = false, isBrowser = false, canRefresh = false, canPopout = false, canFloat = false, inBorder = false, filePath = null, canCopyRelativePath = false, screens = [] } = {}) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const sep = { type: "separator" };
    const items = [];
    if (canClose) items.push({ label: "Close", click: () => act("close") });
    if (canClose) items.push({ label: "Close Others", click: () => act("closeOthers") });
    if (canClose) items.push({ label: "Close to the Right", click: () => act("closeRight") });
    if (canClose) items.push({ label: "Close All", click: () => act("closeAll") });
    if (canClose) items.push(sep);
    if (canDuplicate) items.push({ label: "Duplicate", click: () => act("duplicate") });
    items.push({ label: "Split Right", click: () => act("splitRight") });
    if (canPopout) items.push({ label: "Popout", click: () => act("popout") });
    if (canFloat) items.push({ label: "Float", click: () => act("float") });
    // Deterministic border docking (drag-to-edge needs pixel precision).
    if (inBorder) {
      items.push({ label: "Move to Center", click: () => act("moveCenter") });
    } else {
      items.push({ label: "Move to Border", submenu: [
        { label: "Left", click: () => act("moveBorder:left") },
        { label: "Right", click: () => act("moveBorder:right") },
        { label: "Bottom", click: () => act("moveBorder:bottom") },
      ]});
    }
    if (canRefresh || isBrowser) {
      items.push(sep);
      items.push({ label: "Refresh", click: () => act("refresh") });
      if (isBrowser) items.push({ label: "Settings", click: () => act("settings") });
    }
    // Move this panel to another screen (submenu lists the other screens).
    const otherScreens = (Array.isArray(screens) ? screens : []).filter((s) => s?.id);
    if (otherScreens.length > 1) {
      items.push(sep);
      items.push({
        label: "Move to Screen",
        submenu: otherScreens.map((s) => ({
          label: s.name || "Screen",
          click: () => act("moveScreen:" + s.id),
        })),
      });
    }
    if (filePath) {
      items.push(sep);
      items.push({ label: "Copy Path", click: () => act("copyPath") });
      if (canCopyRelativePath) items.push({ label: "Copy Relative Path", click: () => act("copyRelativePath") });
      items.push({ label: "Reveal in File Explorer", click: () => act("reveal") });
    }
    try {
      const extra = extHost && typeof extHost.getContextMenuItems === "function"
        ? extHost.getContextMenuItems("tab", { selectedPaths: filePath ? [filePath] : [], filePath, type: "tab" })
        : [];
      if (extra && extra.length) items.push(sep, ...extra);
    } catch (e) { console.warn("[main] ext tab menu failed:", e && e.message); }
    const menu = Menu.buildFromTemplate(items);
    const win = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

// ─── Context menu ─────────────────────────────────────────────────────────────
ipcMain.handle("contextMenu:show", (event, { type, selectedPaths = [], clipboardPaths = null }) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const has = (n) => selectedPaths.length >= n;
    const sep = { type: "separator" };

    // NOTE: single-chord accelerators only. Electron 43 / Chromium's
    // KeyboardUtil splits the whole string on "+", so a two-step chord like
    // "Ctrl+K Ctrl+Alt+C" parses "K Ctrl" as a modifier token, logs
    // "Invalid accelerator token" and silently drops the binding.

    let items = [];

    if (type === "breadcrumb") {
      items = [
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Name",                                             click: () => act("copyName") },
        sep,
        { label: "Open in Terminal",                                     click: () => act("openInTerminal") },
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal")   },
        sep,
        { label: "Refresh",                 accelerator: "F5",           click: () => act("refresh") },
      ];
    } else if (type === "none") {
      items = [
        { label: "New Folder",              accelerator: "Ctrl+Shift+N", click: () => act("newFolder") },
        { label: "New File",                accelerator: "Ctrl+N",       click: () => act("newFile")   },
        sep,
        { label: "Open in Terminal",                                     click: () => act("openInTerminal") },
        sep,
        { label: "Paste",                   accelerator: "Ctrl+V", enabled: !!(clipboardPaths?.length), click: () => act("paste") },
        sep,
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal")  },
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Relative Path",       accelerator: "Ctrl+Alt+C", click: () => act("copyRelativePath") },
        { label: "Refresh",                 accelerator: "F5",           click: () => act("refresh") },
      ];
    } else if (type === "multi") {
      items = [
        { label: `Delete (${selectedPaths.length} items)`, accelerator: "Delete", click: () => act("delete") },
        sep,
        { label: "Copy",                    accelerator: "Ctrl+C", click: () => act("copy") },
        { label: "Cut",                     accelerator: "Ctrl+X", click: () => act("cut")  },
        sep,
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Relative Path",       accelerator: "Ctrl+Alt+C", click: () => act("copyRelativePath") },
        sep,
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal") },
        { label: "Refresh",                 accelerator: "F5", click: () => act("refresh") },
      ];
    } else if (type === "pinned") {
      items = [
        { label: "New Folder",              accelerator: "Ctrl+Shift+N", click: () => act("newFolder") },
        { label: "New File",                accelerator: "Ctrl+N",       click: () => act("newFile")   },
        sep,
        { label: "Open in Terminal",                                     click: () => act("openInTerminal") },
        sep,
        { label: "Unpin",                                                click: () => act("pinToSidebar") },
        sep,
        { label: "Rename",                  accelerator: "F2",           click: () => act("rename")    },
        { label: "Delete",                  accelerator: "Delete",       click: () => act("delete")    },
        { label: "Duplicate",               accelerator: "Ctrl+D",       click: () => act("duplicate") },
        sep,
        { label: "Copy",                    accelerator: "Ctrl+C",       click: () => act("copy") },
        { label: "Cut",                     accelerator: "Ctrl+X",       click: () => act("cut")  },
        { label: "Paste",                   accelerator: "Ctrl+V", enabled: !!(clipboardPaths?.length), click: () => act("paste") },
        sep,
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal")   },
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Relative Path",       accelerator: "Ctrl+Alt+C", click: () => act("copyRelativePath") },
        { label: "Refresh",                 accelerator: "F5",           click: () => act("refresh")  },
      ];
    } else if (type === "folder") {
      items = [
        { label: "New Folder",              accelerator: "Ctrl+Shift+N", click: () => act("newFolder") },
        { label: "New File",                accelerator: "Ctrl+N",       click: () => act("newFile")   },
        sep,
        { label: "Open in Terminal",                                     click: () => act("openInTerminal") },
        sep,
        { label: "Pin to sidebar",                                       click: () => act("pinToSidebar") },
        sep,
        { label: "Rename",                  accelerator: "F2",           click: () => act("rename")    },
        { label: "Delete",                  accelerator: "Delete",       click: () => act("delete")    },
        { label: "Duplicate",               accelerator: "Ctrl+D",       click: () => act("duplicate") },
        sep,
        { label: "Copy",                    accelerator: "Ctrl+C",       click: () => act("copy") },
        { label: "Cut",                     accelerator: "Ctrl+X",       click: () => act("cut")  },
        { label: "Paste",                   accelerator: "Ctrl+V", enabled: !!(clipboardPaths?.length), click: () => act("paste") },
        sep,
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal")   },
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Relative Path",       accelerator: "Ctrl+Alt+C", click: () => act("copyRelativePath") },
        { label: "Refresh",                 accelerator: "F5",           click: () => act("refresh")  },
      ];
    } else if (type === "file") {
      const singlePath = selectedPaths.length === 1 ? selectedPaths[0] : "";
      const ext = singlePath ? path.extname(singlePath).toLowerCase() : "";
      const isHtml = [".html", ".htm", ".xhtml", ".shtml"].includes(ext);
      const openWithSubmenu = [
        { label: "System Default", accelerator: "Ctrl+Enter", click: () => act("openWithSystem") },
        { type: "separator" },
        { label: "Media Viewer",                          click: () => act("openInMediaViewer") },
      ];

      items = [
        { label: "Open",                    accelerator: "Enter",        click: () => act("open")     },
        { label: "Open in New Editor Tab",                               click: () => act("openInNewEditorTab") },
        { label: "Open with", submenu: openWithSubmenu },
        ...(isHtml ? [
          sep,
          { label: "Open in Browser",             accelerator: "Alt+B", click: () => act("openInBrowser") },
          { label: "Open in External Browser",                          click: () => act("openInExternalBrowser") },
          { label: "Open with Live Server",        accelerator: "Alt+L", click: () => act("openWithLiveServer") },
        ] : []),
        sep,
        { label: "New File",                accelerator: "Ctrl+N",       click: () => act("newFile") },
        { label: "New Folder",              accelerator: "Ctrl+Shift+N", click: () => act("newFolder") },
        sep,
        { label: "Open in Terminal",                                     click: () => act("openInTerminal") },
        sep,
        { label: "Rename",                  accelerator: "F2",           click: () => act("rename")    },
        { label: "Delete",                  accelerator: "Delete",       click: () => act("delete")    },
        { label: "Duplicate",               accelerator: "Ctrl+D",       click: () => act("duplicate") },
        sep,
        { label: "Copy",                    accelerator: "Ctrl+C",       click: () => act("copy") },
        { label: "Cut",                     accelerator: "Ctrl+X",       click: () => act("cut")  },
        { label: "Paste",                   accelerator: "Ctrl+V", enabled: !!(clipboardPaths?.length), click: () => act("paste") },
        sep,
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal")   },
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Copy Relative Path",       accelerator: "Ctrl+Alt+C", click: () => act("copyRelativePath") },
        sep,
        { label: "Refresh",                 accelerator: "F5",           click: () => act("refresh") },
      ];
    } else if (type === "editor") {
      // CodeMirror editor right-click — accelerators must match the editor's customKeys.
      items = [
        { label: "Cut",                     accelerator: "Ctrl+X",       click: () => act("cut") },
        { label: "Copy",                    accelerator: "Ctrl+C",       click: () => act("copy") },
        { label: "Paste",                   accelerator: "Ctrl+V",       click: () => act("paste") },
        { label: "Select All",              accelerator: "Ctrl+A",       click: () => act("selectAll") },
        sep,
        { label: "Find",                    accelerator: "Ctrl+F",       click: () => act("find") },
        { label: "Replace",                 accelerator: "Ctrl+H",       click: () => act("replace") },
        { label: "Go to Line…",             accelerator: "Ctrl+G",       click: () => act("gotoLine") },
        { label: "Go to Symbol…",           accelerator: "Ctrl+Shift+O", click: () => act("gotoSymbol") },
        sep,
        { label: "Format Document",                                     click: () => act("format") },
        { label: "Toggle Line Comment",     accelerator: "Ctrl+/",       click: () => act("commentLine") },
        { label: "Delete Line",             accelerator: "Ctrl+Shift+K", click: () => act("deleteLine") },
        { label: "Add Cursor Above",        accelerator: "Ctrl+Alt+Up",  click: () => act("addCursorAbove") },
        { label: "Add Cursor Below",        accelerator: "Ctrl+Alt+Down",click: () => act("addCursorBelow") },
        sep,
        { label: "Fold All",                                            click: () => act("foldAll") },
        { label: "Unfold All",                                          click: () => act("unfoldAll") },
        { label: "Compare with Saved",                                  click: () => act("compareWithSaved") },
        { label: "Toggle Zen Mode",                                     click: () => act("toggleZen") },
        sep,
        { label: "Copy Path",               accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Reveal in File Explorer", accelerator: "Ctrl+Shift+R", click: () => act("reveal") },
      ];
    } else if (type === "mediaViewer") {
      const filePath = selectedPaths?.[0] || "";
      const extName = path.extname(filePath).toLowerCase();
      const isImg = IMAGE_EXTS.includes(extName);
      items = [
        { label: "Zoom In (+25%)",           accelerator: "Ctrl+=",       click: () => act("zoomIn") },
        { label: "Zoom Out (-25%)",          accelerator: "Ctrl+-",       click: () => act("zoomOut") },
        { label: "Reset Zoom (100%)",        accelerator: "Ctrl+0",       click: () => act("resetZoom") },
        { label: "Fit to Screen",            accelerator: "F",            click: () => act("fitWindow") },
        sep,
        { label: "Rotate 90° Right",         accelerator: "R",            click: () => act("rotateRight") },
        { label: "Rotate 90° Left",          accelerator: "Shift+R",      click: () => act("rotateLeft") },
        { label: "Flip Horizontally",        accelerator: "H",            click: () => act("flipH") },
        { label: "Flip Vertically",          accelerator: "V",            click: () => act("flipV") },
        sep,
        { label: "Copy Image to Clipboard",  enabled: isImg,              click: () => act("copyImage") },
        { label: "Copy File Path",           accelerator: "Ctrl+Shift+C", click: () => act("copyPath") },
        { label: "Reveal in File Explorer",  accelerator: "Ctrl+Shift+R", click: () => act("reveal") },
        { label: "Open in System Default",   accelerator: "Enter",        click: () => act("openWithSystem") },
        sep,
        { label: "Close Media Viewer",       accelerator: "Esc",          click: () => act("close") },
      ];
    }

    try {
      const extra = extHost && typeof extHost.getContextMenuItems === "function"
        ? extHost.getContextMenuItems(type, { selectedPaths, clipboardPaths, type })
        : [];
      if (extra && extra.length) items.push({ type: "separator" }, ...extra);
    } catch (e) { console.warn("[main] ext context menu failed:", e && e.message); }

    const menu = Menu.buildFromTemplate(items);
    const win  = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

// ─── Terminal ─────────────────────────────────────────────────────────────────
const termProcesses = new Map();

// Rolling output buffer per terminal key, so the MCP `terminal read` tool can
// fetch what the panel printed without re-streaming it over IPC.
const termBuffers = new Map();
const TERM_BUFFER_MAX = 64 * 1024;

function termBufferAppend(key, data) {
  const entry = termBuffers.get(key) || { text: "" };
  entry.text += data;
  if (entry.text.length > TERM_BUFFER_MAX) entry.text = entry.text.slice(-TERM_BUFFER_MAX);
  termBuffers.set(key, entry);
}

function getTerminalBufferFor(tabId) {
  let key = `mcp:${tabId}`;
  try {
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    const main = wins.find((w) => {
      const u = w.webContents?.getURL?.() || "";
      return !u.includes("popout.html") && !u.includes("settings.html");
    });
    if (main && main.webContents && !main.webContents.isDestroyed()) key = `${main.webContents.id}:${tabId}`;
  } catch {}
  return (termBuffers.get(key) || { text: "" }).text;
}

function detectShell() {
  if (process.platform !== "win32") return process.env.SHELL || "/bin/bash";
  try { require("child_process").execSync("pwsh -c exit", { stdio: "ignore" }); return "pwsh.exe"; } catch {}
  try { require("child_process").execSync("powershell -c exit", { stdio: "ignore" }); return "powershell.exe"; } catch {}
  return process.env.COMSPEC || "cmd.exe";
}

let cachedShell = null;
function getShell() {
  if (!cachedShell) cachedShell = detectShell();
  return cachedShell;
}

// Probe for a shell binary that actually exists — minimal Linux containers
// may lack $SHELL or even /bin/bash, which would make pty.spawn throw ENOENT.
function pickShell() {
  if (process.platform === "win32") return getShell();
  const cands = [process.env.SHELL, "/bin/bash", "/bin/sh"].filter(Boolean);
  for (const c of cands) {
    try {
      if (c.includes("/")) fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch { /* try next */ }
  }
  return "/bin/sh";
}

function getShellArgs(shell) {
  if (shell === "pwsh.exe" || shell === "powershell.exe") return ["-NoLogo"];
  return [];
}

function termKey(sender, tabId) { return `${sender.id}:${tabId}`; }

ipcMain.handle("terminal:getProjectPath", () => lastProjectPath);

// Closing from the renderer (Ctrl+Shift+W / hub "back" button) must also clear
// the main-process project root. Otherwise the Hub mounts and re-reads the old
// path from terminal:getProjectPath, leaving a stale "Current Project" bar.
ipcMain.handle("project:clearCurrent", () => {
  lastProjectPath = null;
  return { ok: true };
});

ipcMain.handle("terminal:open", async (event, { tabId, cwd, forceRestart }) => {
  if (!pty) {
    console.error("[terminal:open] node-pty not available, cannot spawn terminal");
    try { event.sender.send("terminal:data", { tabId, data: "\r\n\x1b[31mnode-pty not available - run `npm install` and rebuild\x1b[0m\r\n" }); } catch {}
    return false;
  }
  const key = termKey(event.sender, tabId);

  if (termProcesses.has(key)) {
    if (!forceRestart) return true;
    termProcesses.get(key).kill();
    termProcesses.delete(key);
  }

  const shell = pickShell();
  const shellArgs = getShellArgs(shell);
  let p;
  try {
    p = pty.spawn(shell, shellArgs, {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: cwd || process.cwd(),
      env: { ...process.env },
    });
  } catch (err) {
    console.error("[terminal:open] failed to spawn shell:", shell, err?.message || err);
    try { event.sender.send("terminal:data", { tabId, data: `\r\n\x1b[31mcould not start shell (${shell})\x1b[0m\r\n` }); } catch {}
    return false;
  }

  termProcesses.set(key, p);

  const onSenderDestroyed = () => {
    const proc = termProcesses.get(key);
    if (proc) {
      try { proc.kill(); } catch {}
      termProcesses.delete(key);
    }
  };
  event.sender.once("destroyed", onSenderDestroyed);

  p.onData((data) => {
    try { event.sender.send("terminal:data", { tabId, data }); } catch {}
    try { termBufferAppend(key, data); } catch {}
    try { if (typeof sniffPortsFromTerminalOutput === "function") sniffPortsFromTerminalOutput(data); } catch {}
  });

  p.onExit(({ exitCode, signal }) => {
    try { event.sender.removeListener("destroyed", onSenderDestroyed); } catch {}
    if (termProcesses.get(key) === p) termProcesses.delete(key);
    try { event.sender.send("terminal:exit", { tabId, code: exitCode, signal }); } catch {}
  });

  return true;
});

ipcMain.handle("terminal:write", async (event, { tabId, data }) => {
  const p = termProcesses.get(termKey(event.sender, tabId));
  if (!p) return { ok: false, error: "no pty" };
  try {
    p.write(data);
    return { ok: true };
  } catch (err) {
    // EPIPE: pty already exited — clean up entry and surface friendly error
    if (err && (err.code === "EPIPE" || String(err.message || "").includes("EPIPE"))) {
      try { termProcesses.delete(termKey(event.sender, tabId)); } catch {}
      try { event.sender.send("terminal:data", { tabId, data: "\r\n\x1b[33m[terminal closed — write failed: EPIPE]\x1b[0m\r\n" }); } catch {}
      return { ok: false, error: "EPIPE" };
    }
    try { console.error("[terminal:write] failed:", err?.message || err); } catch {}
    return { ok: false, error: err?.message || String(err) };
  }
});

// Shell-aware chdir: cmd.exe needs `cd /d` to switch drives, pwsh/bash work with plain `cd`
ipcMain.handle("terminal:chdir", async (event, { tabId, cwd }) => {
  try {
    if (!tabId || !cwd) return { ok: false };
    const p = termProcesses.get(termKey(event.sender, tabId));
    if (!p) return { ok: false, error: "no pty" };
    const shell = getShell();
    const pathValue = String(cwd ?? "");
    const cr = String.fromCharCode(13);
    const lf = String.fromCharCode(10);
    if (pathValue.includes(cr) || pathValue.includes(lf)) return { ok: false, error: "Invalid terminal path." };
    const quote = String.fromCharCode(34);
    const single = String.fromCharCode(39);
    let quoted;
    if (/cmd\.exe$/i.test(shell || "")) {
      if (pathValue.includes(quote)) return { ok: false, error: "Invalid terminal path." };
      quoted = quote + pathValue + quote;
    } else if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(path.basename(shell || ""))) {
      quoted = single + pathValue.split(single).join(single + single) + single;
    } else {
      const bs = String.fromCharCode(92);
      const bashEscape = single + bs + single + single;
      quoted = single + pathValue.split(single).join(bashEscape) + single;
    }
    const cmd = /cmd\.exe$/i.test(shell || "") ? "cd /d " + quoted + String.fromCharCode(13) : "cd " + quoted + String.fromCharCode(13);
    p.write(cmd);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});
ipcMain.handle("terminal:resize", async (event, { tabId, cols, rows }) => {
  const p = termProcesses.get(termKey(event.sender, tabId));
  if (!p || cols <= 0 || rows <= 0) return { ok: false };
  try {
    p.resize(cols, rows);
    return { ok: true };
  } catch (err) {
    if (err && (err.code === "EPIPE" || String(err.message || "").includes("EPIPE"))) return { ok: false, error: "EPIPE" };
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("terminal:close", async (event, { tabId }) => {
  const key = termKey(event.sender, tabId);
  const p = termProcesses.get(key);
  if (p) {
    try { p.kill(); } catch (err) {
      if (!err || (err.code !== "EPIPE" && !String(err.message || "").includes("EPIPE"))) {
        try { console.error("[terminal:close] kill failed:", err); } catch {}
      }
    }
    termProcesses.delete(key);
  }
  termBuffers.delete(key);
  return { ok: true };
});

// ─── Run & Debug v1: Run engine (one-shot pty process per run) ─────────────
// Unlike terminal shells: each run knows its own pty + runId. Output goes to the
// renderer's Output panel "Run" channel. Debug adapters (DAP) are phase 2.
const runProcesses = new Map(); // runId -> { pty, sender, startedAt, label }
function runKey(sender, runId) { return `${sender.id}:${runId}`; }
function cleanRunCwd(cwd) {
  try {
    if (cwd && typeof cwd === "string" && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) return cwd;
  } catch {}
  return process.cwd();
}
// node-pty (conpty) on Windows does not resolve BARE binary names —
// "py"/"python"/"node" fail with "File not found" even though the same binary
// runs via execFile and the terminal (absolute/.exe path). Root cause:
// on this code path CreateProcess gets no PATH/PATHEXT
// lookup for an extension-less name. So resolve the binary to an ABSOLUTE path
// before spawning (like where.exe: PATH dirs × PATHEXT exts). Verified:
// bare "py"/"python"/"node"/"cmd" → fail; absolute → ok.
function resolveBinAbsolute(bin, cwd) {
  try {
    const b = String(bin || "").trim();
    if (!b) return null;
    const isWin = process.platform === "win32";
    const hasExt = /\.[A-Za-z0-9]+$/.test(b);
    const hasSlash = b.includes("/") || b.includes("\\");
    const pathext = () => String(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";").map((e) => e.trim()).filter(Boolean);
    const isFile = (p) => {
      try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
    };
    // Relative path (./gradlew, tools/run.bat) → join with the run cwd.
    if (hasSlash && !/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(b)) {
      try {
        const base = cleanRunCwd(cwd);
        if (isFile(path.resolve(base, b))) return path.resolve(base, b);
      } catch {}
      if (isWin && !hasExt) {
        for (const e of pathext()) {
          try {
            const c = path.resolve(cleanRunCwd(cwd), b + e);
            if (isFile(c)) return c;
          } catch {}
        }
      }
    }
    // Absolute path → use as-is (append PATHEXT when it has no ext).
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(b) || hasSlash) {
      if (isFile(b)) return b;
      if (isWin && !hasExt) {
        for (const e of pathext()) {
          try { if (isFile(b + e)) return b + e; } catch {}
        }
      }
      if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(b)) return null;
    }
    // Bare name → PATH search. Windows: PATHEXT variants first (npm → npm.cmd),
    // BARE name last — otherwise extension-less text files (nodejs/npm
    // shell scripts) match incorrectly. Linux: the bare form is the only form.
    const names = [];
    if (isWin && !hasExt) for (const e of pathext()) names.push(b + e);
    names.push(b);
    const dirs = String(process.env.PATH || "").split(";")
      .map((d) => String(d || "").trim().replace(/^"|"$/g, "")).filter(Boolean);
    for (const d of dirs) {
      for (const n of names) {
        try {
          const full = path.join(d, n);
          if (isFile(full)) return full;
        } catch {}
      }
    }
    return null;
  } catch { return null; }
}
ipcMain.handle("run:start", async (event, { runId, cmd, args, cwd, label }) => {
  if (!pty) return { ok: false, error: "node-pty not available — run `npm install`" };
  if (!runId || typeof cmd !== "string" || !cmd.trim()) return { ok: false, error: "Bad run request" };
  const argList = Array.isArray(args) ? args.filter((a) => typeof a === "string").slice(0, 50) : [];
  const key = runKey(event.sender, String(runId));
  try {
    const old = runProcesses.get(key);
    if (old) { try { old.pty.kill(); } catch {} runProcesses.delete(key); }
  } catch {}
  const bin = cmd.trim();
  const runCwd = cleanRunCwd(cwd);
  const spawnOpts = {
    name: "xterm-256color",
    cols: 120,
    rows: 30,
    cwd: runCwd,
    env: { ...process.env },
  };
  // Bare list: itself + python aliases (so old "py ..." saved configs still run).
  const bareList = [bin];
  if (/^(py|python|python3)$/i.test(bin)) {
    const alts = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
    for (const a of alts) {
      if (a.toLowerCase() !== bin.toLowerCase() && !bareList.some((x) => x.toLowerCase() === a.toLowerCase())) bareList.push(a);
    }
  }
  // ABSOLUTE resolved paths first (these are what run on node-pty/Win),
  // then legacy bare names (Linux execvp PATH lookup + old .cmd retry).
  const candidates = [];
  const seen = new Set();
  const push = (c) => {
    const k = String(c).toLowerCase();
    if (c && !seen.has(k)) { seen.add(k); candidates.push(c); }
  };
  for (const b of bareList) {
    try {
      const abs = resolveBinAbsolute(b, runCwd);
      if (abs) push(abs);
    } catch {}
  }
  for (const b of bareList) push(b);
  if (process.platform === "win32" && !/\.(exe|cmd|bat|com|ps1)$/i.test(bin)) push(`${bin}.cmd`);
  let p = null;
  let lastErr = null;
  for (const c of candidates) {
    try { p = pty.spawn(c, argList, spawnOpts); break; }
    catch (err) { lastErr = err; }
  }
  if (!p) {
    return { ok: false, error: `Could not start (${cmd}) — tried: ${candidates.join(", ")} — ${lastErr?.message || lastErr}` };
  }
  const startedAt = Date.now();
  runProcesses.set(key, { pty: p, sender: event.sender, startedAt, label: String(label || cmd) });
  try { logOutput("Run", `$ ${cmd} ${argList.join(" ")}`.trim() + `  [${runCwd}]`); } catch {}
  p.onData((data) => {
    try {
      const sender = runProcesses.get(key)?.sender || event.sender;
      if (!sender.isDestroyed()) sender.send("run:data", { runId: String(runId), data });
    } catch {}
  });
  p.onExit(({ exitCode, signal }) => {
    if (runProcesses.get(key)?.pty === p) runProcesses.delete(key);
    const ms = Date.now() - startedAt;
    try { logOutput("Run", `exit code ${exitCode}${signal ? ` (${signal})` : ""} in ${(ms / 1000).toFixed(1)}s — ${String(label || cmd)}`, exitCode === 0 ? "info" : "warn"); } catch {}
    try {
      if (!event.sender.isDestroyed()) event.sender.send("run:exit", { runId: String(runId), code: exitCode, signal, ms });
    } catch {}
  });
  return { ok: true, runId: String(runId) };
});
ipcMain.handle("run:write", async (event, { runId, data }) => {
  const e = runProcesses.get(runKey(event.sender, String(runId)));
  if (!e) return { ok: false, error: "no such run" };
  try { e.pty.write(String(data ?? "")); return { ok: true }; }
  catch (err) { return { ok: false, error: err?.message || String(err) }; }
});
ipcMain.handle("run:stop", async (event, { runId, signal }) => {
  const key = runKey(event.sender, String(runId));
  const e = runProcesses.get(key);
  if (!e) return { ok: true, alreadyExited: true };
  try { e.pty.kill(signal || undefined); } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  runProcesses.delete(key);
  try { logOutput("Run", `stopped — ${e.label}`, "warn"); } catch {}
  return { ok: true };
});
ipcMain.handle("run:list", async (event) => {
  // Active runs for THIS renderer. The titlebar Run/Stop button polls this so
  // it still shows the right state when the Run panel is closed/unmounted.
  const prefix = `${event.sender.id}:`;
  const list = [];
  try {
    for (const [key, e] of runProcesses) {
      if (!key.startsWith(prefix)) continue;
      list.push({ runId: key.slice(prefix.length), label: e.label, startedAt: e.startedAt });
    }
  } catch {}
  return list;
});
ipcMain.handle("run:probes", async () => {
  // Best-effort runtime detection — node/python/php/go + compiled & scripting langs.
  // Per key, candidates: the first one that reports a version wins (on Win, py->python->python3 fallback).
  const isWin = process.platform === "win32";
  const CANDIDATES = {
    node: [["node", ["--version"]]],
    npm: isWin ? [["npm.cmd", ["--version"]], ["npm", ["--version"]]] : [["npm", ["--version"]]],
    python: isWin
      ? [["py", ["--version"]], ["python", ["--version"]], ["python3", ["--version"]]]
      : [["python3", ["--version"]], ["python", ["--version"]]],
    php: [["php", ["--version"]]],
    go: [["go", ["version"]]],
    java: [["java", ["-version"]]],
    javac: [["javac", ["-version"]]],
    gcc: [["gcc", ["--version"]]],
    gpp: [["g++", ["--version"]]],
    clang: [["clang", ["--version"]]],
    rustc: [["rustc", ["--version"]]],
    cargo: [["cargo", ["--version"]]],
    ruby: [["ruby", ["--version"]]],
    dotnet: [["dotnet", ["--version"]]],
    tsx: [["tsx", ["--version"]]],
    tsnode: [["ts-node", ["--version"]]],
    deno: [["deno", ["--version"]]],
    bun: [["bun", ["--version"]]],
    dart: [["dart", ["--version"]]],
    swift: [["swift", ["--version"]]],
    kotlin: [["kotlin", ["-version"]]],
    kotlinc: [["kotlinc", ["-version"]]],
    lua: [["lua", ["-v"]], ["lua5.4", ["-v"]], ["luajit", ["-v"]]],
    perl: [["perl", ["--version"]]],
    rscript: [["Rscript", ["--version"]]],
    julia: [["julia", ["--version"]]],
    bash: [["bash", ["--version"]]],
  };
  const out = {};
  const { execFile: ef } = require("child_process");
  const tryCandidate = (c, a) => new Promise((resolve) => {
    try {
      ef(c, a, { timeout: 4000, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
        const s = String(stdout || stderr || "").trim().split("\n")[0] || "";
        resolve(err ? null : (s.slice(0, 60) || "ok"));
      });
    } catch { resolve(null); }
  });
  await Promise.all(Object.entries(CANDIDATES).map(([k, list]) => (async () => {
    out[k] = null;
    for (const [c, a] of list) {
      const v = await tryCandidate(c, a);
      if (v) { out[k] = v; break; }
    }
  })()));
  // Actual binary names for the renderer (separate from the version string).
  try {
    if (out.python) {
      if (isWin) {
        out.pythonCmd = (await tryCandidate("py", ["--version"])) ? "py"
          : (await tryCandidate("python", ["--version"])) ? "python"
          : (await tryCandidate("python3", ["--version"])) ? "python3" : null;
      } else {
        out.pythonCmd = (await tryCandidate("python3", ["--version"])) ? "python3"
          : (await tryCandidate("python", ["--version"])) ? "python" : null;
      }
    } else out.pythonCmd = null;
  } catch { out.pythonCmd = out.python ? (isWin ? "py" : "python3") : null; }
  try {
    if (out.npm) out.npmCmd = (isWin && await tryCandidate("npm.cmd", ["--version"])) ? "npm.cmd" : "npm";
    else out.npmCmd = null;
  } catch { out.npmCmd = out.npm ? (isWin ? "npm.cmd" : "npm") : null; }
  try {
    if (out.lua) {
      out.luaCmd = (await tryCandidate("lua", ["-v"])) ? "lua"
        : (await tryCandidate("lua5.4", ["-v"])) ? "lua5.4"
        : (await tryCandidate("luajit", ["-v"])) ? "luajit" : null;
    } else out.luaCmd = null;
  } catch { out.luaCmd = out.lua ? "lua" : null; }
  return out;
});

ipcMain.handle("terminal:contextMenu", (event, { hasSelection }) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const items = [
      { label: "Copy",                  accelerator: "Ctrl+Shift+C", enabled: hasSelection, click: () => act("copy") },
      { label: "Paste",                 accelerator: "Ctrl+Shift+V",                       click: () => act("paste") },
      { type: "separator" },
      { label: "New Terminal Panel",     accelerator: "Ctrl+Shift+T",                        click: () => act("addPanel") },
      { label: "Split Right",           accelerator: "Ctrl+Shift+\\",                       click: () => act("splitRight") },
      { label: "Split Down",            accelerator: "Ctrl+Shift+-",                        click: () => act("splitDown") },
      { type: "separator" },
      { label: "Clear Terminal",        accelerator: "Ctrl+K",                              click: () => act("clear") },
      { label: "Restart Shell",         accelerator: "Ctrl+Shift+R",                        click: () => act("restart") },
      { label: "Close Panel",           accelerator: "Ctrl+W",                              click: () => act("close") },
    ];
    const menu = Menu.buildFromTemplate(items);
    const win = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

ipcMain.handle("terminal:tabContextMenu", (event) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const items = [
      { label: "Kill Terminal",   click: () => act("kill") },
      { label: "Restart",         click: () => act("restart") },
      { type: "separator" },
      { label: "Rename Tab",      click: () => act("rename") },
      { type: "separator" },
      { label: "Close Tab",       click: () => act("close") },
    ];
    const menu = Menu.buildFromTemplate(items);
    const win = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

// ─── Notebook (Jupyter-like cell execution, no jupyter dependency) ──────────
// Persistent per-file Python process running a small runner loop on stdin.
// Protocol (utf-8, byte-counted):
//   main  -> kernel: "__IBX_RUN__ <id> <byteLen>\n" + <code bytes> + "\n"
//   kernel -> main : "__IBX_OUT__ <id> <jsonLen>\n" + <json bytes> + "\n__IBX_END__ <id>\n"
// JSON payload: { status, stdout, stderr, result, displays[], error }
// State (variables, imports, functions) persists across cells until restart.
const notebookSessions = new Map(); // normFilePath -> { proc, buf, pending, execCounter, cwd, python, version, starting }
let _notebookPythonCache = null;

const notebookNorm = (p) => { try { return String(p || "").replace(/\\/g, "/"); } catch { return String(p); } };

function notebookDetectPython() {
  return new Promise((resolve) => {
    if (_notebookPythonCache) return resolve(_notebookPythonCache);
    const candidates = process.platform === "win32"
      ? [["python", []], ["python3", []], ["py", ["-3"]]]
      : [["python3", []], ["python", []]];
    let i = 0;
    const tryNext = () => {
      if (i >= candidates.length) {
        _notebookPythonCache = { ok: false, error: "Python not found. Install Python 3 and ensure `python` / `python3` is on PATH." };
        return resolve(_notebookPythonCache);
      }
      const [cmd, extra] = candidates[i++];
      let child = null;
      try {
        child = spawn(cmd, [...extra, "--version"], { windowsHide: true, timeout: 8000 });
      } catch (e) { tryNext(); return; }
      let out = "";
      try {
        child.stdout?.on("data", (d) => { out += String(d); });
        child.stderr?.on("data", (d) => { out += String(d); });
      } catch {}
      const done = (ok) => {
        try { child.kill(); } catch {}
        if (ok) {
          const m = String(out).match(/Python\s+([\d.]+)/i);
          _notebookPythonCache = { ok: true, python: cmd, args: extra, version: m ? m[1] : String(out).trim().slice(0, 32) };
          return resolve(_notebookPythonCache);
        }
        tryNext();
      };
      child.on("error", () => done(false));
      child.on("exit", (code) => done(code === 0 || /python/i.test(out)));
      setTimeout(() => { try { child.kill(); } catch {} done(/python/i.test(out)); }, 8000);
    };
    tryNext();
  });
}

// Runner loop: stateful globals + stdout/stderr capture + last-expr display +
// display() collector + matplotlib inline figures. input() is stubbed — the
// kernel's stdin carries the run protocol, so interactive input can't work.
const NOTEBOOK_RUNNER_CODE = `
import sys, io, json, ast, traceback, base64, re as _re
user_ns = {"__name__": "__main__"}
exec_count = 0
_real_stdout = sys.__stdout__
_real_stderr = sys.__stderr__
_pending_displays = []

# ── Rich display() with MIME-type priority ──
def display(*objs, **kwargs):
    for o in objs:
        try:
            d = {}
            _b = base64
            # IPython-style repr methods (priority order)
            for mime, method in [
                ("image/png", "_repr_png_"),
                ("image/svg+xml", "_repr_svg_"),
                ("text/html", "_repr_html_"),
                ("text/latex", "_repr_latex_"),
                ("application/json", "_repr_json_"),
                ("image/jpeg", "_repr_jpeg_"),
            ]:
                if hasattr(o, method):
                    try:
                        v = getattr(o, method)()
                        if v:
                            if mime in ("image/png", "image/jpeg"):
                                d[mime] = _b.b64encode(v if isinstance(v, (bytes, bytearray)) else str(v).encode()).decode()
                            else:
                                d[mime] = str(v)
                    except Exception: pass
            # Pandas DataFrame: auto-generate styled HTML table
            if not d.get("text/html"):
                try:
                    import pandas as _pd
                    if isinstance(o, _pd.DataFrame) or isinstance(o, _pd.Series):
                        d["text/html"] = o.to_html(escape=False, max_rows=100, max_cols=20, show_dimensions=True, notebook=True)
                        d["text/plain"] = str(o)
                except Exception: pass
            # Numpy array: formatted text display
            if not d.get("text/html") and not d.get("image/png"):
                try:
                    import numpy as _np
                    if isinstance(o, _np.ndarray):
                        d["text/plain"] = _np.array2string(o, threshold=1000, edgeitems=3, precision=4, suppress_small=True)
                        if o.ndim == 2 and o.size < 5000:
                            try:
                                import pandas as _pd2
                                d["text/html"] = _pd2.DataFrame(o).to_html(escape=False, index=False, header=False)
                            except Exception: pass
                except Exception: pass
            if not d:
                try: d["text/plain"] = repr(o)
                except Exception: d["text/plain"] = str(o)
            _pending_displays.append(d)
        except Exception: pass
user_ns["display"] = display

# ── Auto-setup popular libraries for best display ──
def _auto_setup_libs():
    try:
        import pandas as pd
        pd.set_option("display.max_rows", 100)
        pd.set_option("display.max_columns", 20)
        pd.set_option("display.width", 200)
        pd.set_option("display.max_colwidth", 80)
    except Exception: pass
    try:
        import numpy as np
        np.set_printoptions(precision=4, suppress=True, threshold=1000, edgeitems=3)
    except Exception: pass
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        plt.rcParams.update({
            "figure.figsize": (10, 6),
            "figure.dpi": 120,
            "savefig.dpi": 120,
            "font.size": 11,
            "axes.grid": True,
            "axes.spines.top": False,
            "axes.spines.right": False,
        })
    except Exception: pass
_auto_setup_libs()

try:
    import builtins as _bi
    _orig_input = _bi.input
    def _no_input(*a, **k):
        raise EOFError("input() is not supported in Idiot Box notebooks — run interactive prompts in the Terminal instead.")
    _bi.input = _no_input
except Exception: pass

def _emit(exec_id, payload):
    try:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        _outbuf = _real_stdout.buffer
        _outbuf.write(("__IBX_OUT__ %s %d\\n" % (exec_id, len(data))).encode("utf-8"))
        _outbuf.write(data)
        _outbuf.write(b"\\n__IBX_END__ " + str(exec_id).encode() + b"\\n")
        _outbuf.flush()
    except Exception:
        try:
            _outbuf = _real_stdout.buffer
            _outbuf.write(("__IBX_OUT__ %s 0\\n\\n__IBX_END__ %s\\n" % (exec_id, exec_id)).encode("utf-8"))
            _outbuf.flush()
        except Exception: pass

def _capture_matplotlib():
    figs = []
    try:
        import matplotlib
        try: matplotlib.use("Agg")
        except Exception: pass
        import matplotlib.pyplot as plt
        try: nums = plt.get_fignums()
        except Exception: nums = []
        for n in nums:
            try:
                fig = plt.figure(n)
                # PNG at 120 DPI with tight layout
                buf_png = io.BytesIO()
                fig.savefig(buf_png, format="png", bbox_inches="tight", dpi=120, facecolor=fig.get_facecolor(), edgecolor="none")
                # SVG for vector quality
                buf_svg = io.BytesIO()
                fig.savefig(buf_svg, format="svg", bbox_inches="tight")
                out = {"image/png": base64.b64encode(buf_png.getvalue()).decode()}
                svg_data = buf_svg.getvalue().decode("utf-8", "replace")
                if len(svg_data) < 500000:
                    out["image/svg+xml"] = svg_data
                figs.append(out)
            except Exception: pass
        try: plt.close("all")
        except Exception: pass
    except Exception: pass
    return figs

def _auto_capture_last_val(last_val):
    """Auto-detect and convert common objects to rich display data."""
    displays = []
    if last_val is None:
        return displays
    d = {}
    try:
        import pandas as pd
        if isinstance(last_val, (pd.DataFrame, pd.Series)):
            d["text/html"] = last_val.to_html(escape=False, max_rows=100, max_cols=20, show_dimensions=True, notebook=True)
            d["text/plain"] = str(last_val)
    except Exception: pass
    try:
        import numpy as np
        if isinstance(last_val, np.ndarray) and not d.get("text/html"):
            d["text/plain"] = np.array2string(last_val, threshold=1000, edgeitems=3, precision=4, suppress_small=True)
            if last_val.ndim == 2 and last_val.size < 5000:
                try:
                    import pandas as _pd
                    d["text/html"] = _pd.DataFrame(last_val).to_html(escape=False, index=False, header=False)
                except Exception: pass
    except Exception: pass
    if d:
        displays.append(d)
    return displays

_stdin_buf = sys.stdin.buffer
def _readline():
    line = _stdin_buf.readline()
    if not line: return None
    return line.decode("utf-8", "replace")
_real_stdout.buffer.write(b"__IBX_READY__\\n"); _real_stdout.buffer.flush()
while True:
    try:
        header = _readline()
        if header is None: break
        header = header.strip()
        if not header: continue
        if header == "__IBX_EXIT__":
            break
        parts = header.split()
        if len(parts) != 3 or parts[0] != "__IBX_RUN__":
            continue
        _, exec_id, nstr = parts
        try: n = int(nstr)
        except Exception: continue
        raw = b""
        while len(raw) < n:
            chunk = _stdin_buf.read(n - len(raw))
            if not chunk: break
            raw += chunk
        try: _stdin_buf.readline()
        except Exception: pass
        try: code = raw.decode("utf-8", "replace")
        except Exception: code = ""
        exec_count += 1
        _pending_displays = []
        stdout_buf = io.StringIO(); stderr_buf = io.StringIO()
        _old_out, _old_err = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = stdout_buf, stderr_buf
        status = "ok"; result = None; err = None
        try:
            try: tree = ast.parse(code)
            except SyntaxError:
                raise
            last_val = None; has_expr = False
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                has_expr = True
                mod = ast.Module(body=tree.body[:-1], type_ignores=[])
                try: ast.fix_missing_locations(mod)
                except Exception: pass
                exec(compile(mod, "<cell>", "exec"), user_ns)
                try:
                    expr = ast.Expression(body=tree.body[-1].value)
                    try: ast.fix_missing_locations(expr)
                    except Exception: pass
                    last_val = eval(compile(expr, "<cell>", "eval"), user_ns)
                except Exception:
                    raise
                if last_val is not None:
                    try: result = repr(last_val)
                    except Exception:
                        try: result = str(last_val)
                        except Exception: result = None
            else:
                exec(compile(tree, "<cell>", "exec"), user_ns)
        except Exception as e:
            status = "error"
            try:
                tb = traceback.format_exception(type(e), e, e.__traceback__)
                tb = [ln for ln in tb if "<string>" not in ln]
                err = {"ename": type(e).__name__, "evalue": str(e), "traceback": tb}
            except Exception:
                err = {"ename": "Error", "evalue": str(e), "traceback": [str(e)]}
        finally:
            sys.stdout, sys.stderr = _old_out, _old_err
        figs = _capture_matplotlib()
        displays = list(_pending_displays) + list(figs)
        # Auto-detect rich display for last expression value
        if status == "ok" and last_val is not None:
            displays.extend(_auto_capture_last_val(last_val))
        _emit(exec_id, {"status": status, "stdout": stdout_buf.getvalue(), "stderr": stderr_buf.getvalue(), "result": result, "displays": displays, "error": err, "execution_count": exec_count})
    except Exception as e:
        try: _emit("unknown", {"status": "error", "stdout": "", "stderr": "", "result": None, "displays": [], "error": {"ename": "KernelError", "evalue": str(e), "traceback": []}, "execution_count": exec_count})
        except Exception: pass
`;

function notebookPump(session) {
  // Parse buffered kernel stdout into completed executions.
  try {
    let str = session.buf.toString("utf8");
    for (;;) {
      // Tolerate \r\n (Windows pipe translation from older kernels) as well
      // as pure \n framing.
      const hm = str.match(/__IBX_OUT__[ \t]+(\S+)[ \t]+(\d+)\r?\n/);
      if (!hm) break;
      const execId = hm[1];
      const jsonLen = parseInt(hm[2], 10);
      const headerStart = hm.index;
      if (!Number.isFinite(jsonLen) || jsonLen < 0 || jsonLen > 64 * 1024 * 1024) {
        // Poisoned header — skip past it to resync rather than wedge the kernel.
        const skip = Buffer.byteLength(str.slice(0, headerStart + hm[0].length), "utf8");
        session.buf = session.buf.slice(skip);
        str = session.buf.toString("utf8");
        continue;
      }
      // Headers are ASCII so char offset == byte offset up to headerStart.
      const headerByteStart = Buffer.byteLength(str.slice(0, headerStart), "utf8");
      const headerByteLen = Buffer.byteLength(hm[0], "utf8");
      const jsonByteStart = headerByteStart + headerByteLen;
      const marker = Buffer.from("__IBX_END__ " + execId, "utf8");
      const mIdx = session.buf.indexOf(marker, jsonByteStart + jsonLen);
      if (mIdx < 0 || mIdx > jsonByteStart + jsonLen + 4) break; // wait for more data
      let lineEnd = session.buf.indexOf(0x0a, mIdx); // '\n'
      if (lineEnd < 0) break; // wait for more data
      lineEnd += 1;
      let payload = null;
      try {
        const jsonBytes = session.buf.slice(jsonByteStart, jsonByteStart + jsonLen);
        payload = JSON.parse(jsonBytes.toString("utf8"));
      } catch (e) {
        payload = { status: "error", stdout: "", stderr: "", result: null, displays: [], error: { ename: "KernelError", evalue: "Bad kernel response: " + (e?.message || e), traceback: [] } };
      }
      // Consume through end of the marker line
      session.buf = session.buf.slice(lineEnd);
      str = session.buf.toString("utf8");
      const pend = session.pending.get(execId);
      if (pend) {
        session.pending.delete(execId);
        try { clearTimeout(pend.timer); } catch {}
        try { pend.resolve({ ok: true, python: session.python, ...payload }); } catch {}
      }
    }
  } catch (e) {
    try { console.error("[notebook] pump failed:", e?.message || e); } catch {}
  }
}

function notebookEnsureSession(filePath, cwd) {
  return new Promise(async (resolve) => {
    const key = notebookNorm(filePath || cwd || "global");
    const existing = notebookSessions.get(key);
    if (existing && existing.proc && !existing.proc.killed && existing.proc.exitCode === null) {
      return resolve({ ok: true, session: existing });
    }
    if (existing) { try { existing.proc?.kill(); } catch {} notebookSessions.delete(key); }
    const det = await notebookDetectPython();
    if (!det.ok) return resolve({ ok: false, error: det.error });
    const workDir = cwd || (() => { try { return path.dirname(String(filePath)); } catch { return process.cwd(); } })();
    let proc = null;
    try {
      const pyArgs = [...(det.args || []), "-u", "-c", NOTEBOOK_RUNNER_CODE];
      proc = spawn(det.python, pyArgs, { cwd: workDir, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8", MPLBACKEND: "Agg" } });
    } catch (e) {
      return resolve({ ok: false, error: "Could not start Python: " + (e?.message || e) });
    }
    const session = { proc, buf: Buffer.alloc(0), pending: new Map(), execCounter: 0, cwd: workDir, python: det.python, version: det.version, key, ready: false, readyWaiters: [] };
    notebookSessions.set(key, session);
    const onData = (d) => {
      try {
        // Swallow the ready banner — it is not part of any execution.
        let s = String(d);
        if (!session.ready && s.includes("__IBX_READY__")) {
          session.ready = true;
          s = s.replace("__IBX_READY__\n", "").replace("__IBX_READY__", "");
          try { session.readyWaiters.forEach((w) => w()); session.readyWaiters = []; } catch {}
          if (!s) return;
          d = Buffer.from(s, "utf8");
        }
        session.buf = Buffer.concat([session.buf, Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8")]);
        if (session.buf.length > 32 * 1024 * 1024) {
          // Safety: drop oldest bytes rather than ballooning forever.
          session.buf = session.buf.slice(session.buf.length - 32 * 1024 * 1024);
        }
        notebookPump(session);
      } catch (e) { try { console.error("[notebook] onData failed:", e?.message || e); } catch {} }
    };
    try {
      proc.stdout?.on("data", onData);
      proc.stderr?.on("data", (d) => {
        // Kernel-level stderr (outside cell capture) — surface only when no
        // pending execution can own it, to avoid confusing cell outputs.
        try {
          const msg = String(d);
          if (!msg.trim()) return;
          if (session.pending.size === 0) console.error("[notebook:kernel-stderr]", msg.slice(0, 2000));
        } catch {}
      });
    } catch {}
    const failAll = (msg) => {
      try {
        for (const [, pend] of session.pending) {
          try { clearTimeout(pend.timer); } catch {}
          try { pend.resolve({ ok: false, error: msg }); } catch {}
        }
        session.pending.clear();
      } catch {}
      try { session.readyWaiters.forEach((w) => w()); session.readyWaiters = []; } catch {}
    };
    proc.on("error", (e) => {
      try { console.error("[notebook] kernel spawn error:", e?.message || e); } catch {}
      notebookSessions.delete(key);
      failAll("Python kernel failed to start: " + (e?.message || e));
    });
    proc.on("exit", (code) => {
      if (notebookSessions.get(key) === session) notebookSessions.delete(key);
      failAll("Python kernel exited (code " + code + "). Restart the kernel and run again.");
    });
    // Wait for ready banner (max 15s), then resolve.
    const t0 = Date.now();
    const waitReady = () => {
      if (session.ready) return resolve({ ok: true, session });
      if (Date.now() - t0 > 15000) {
        try { proc.kill(); } catch {}
        notebookSessions.delete(key);
        return resolve({ ok: false, error: "Python kernel did not start in time (" + det.python + " " + (det.version || "") + ")." });
      }
      setTimeout(waitReady, 60);
    };
    waitReady();
  });
}

ipcMain.handle("notebook:checkPython", async () => {
  try { return await notebookDetectPython(); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
});

ipcMain.handle("notebook:execute", async (_e, { filePath, code, cwd, timeoutMs } = {}) => {
  const src = String(code ?? "");
  if (!src.trim()) return { ok: true, status: "ok", stdout: "", stderr: "", result: null, displays: [], error: null };
  if (src.length > 2 * 1024 * 1024) return { ok: false, error: "Cell too large (>2MB) — split it into smaller cells." };
  const ensured = await notebookEnsureSession(filePath, cwd);
  if (!ensured.ok) return ensured;
  const session = ensured.session;
  const execId = "e" + (++session.execCounter) + "_" + Date.now().toString(36);
  const timeout = Math.min(Math.max(Number(timeoutMs) || 60000, 5000), 600000);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { session.pending.delete(execId); } catch {}
      // A hung cell (infinite loop) would wedge the kernel for every later
      // cell — kill it so the next run starts fresh instead of hanging too.
      try { session.proc?.kill(); } catch {}
      try { notebookSessions.delete(session.key); } catch {}
      resolve({ ok: false, error: "Timed out after " + Math.round(timeout / 1000) + "s — kernel restarted. Check for infinite loops or blocking input()." });
    }, timeout);
    session.pending.set(execId, { resolve, timer });
    try {
      const bytes = Buffer.from(src, "utf8");
      session.proc.stdin.write("__IBX_RUN__ " + execId + " " + bytes.length + "\n", "utf8");
      session.proc.stdin.write(bytes);
      session.proc.stdin.write("\n", "utf8");
    } catch (e) {
      try { clearTimeout(timer); } catch {}
      try { session.pending.delete(execId); } catch {}
      resolve({ ok: false, error: "Kernel write failed: " + (e?.message || e) });
    }
  });
});

ipcMain.handle("notebook:restart", async (_e, { filePath, cwd } = {}) => {
  try {
    const key = notebookNorm(filePath || cwd || "global");
    const s = notebookSessions.get(key);
    if (s) {
      try { s.proc?.stdin?.write("__IBX_EXIT__\n"); } catch {}
      try { s.proc?.kill(); } catch {}
      try {
        for (const [, pend] of s.pending) {
          try { clearTimeout(pend.timer); } catch {}
          try { pend.resolve({ ok: false, error: "Kernel restarted." }); } catch {}
        }
      } catch {}
      notebookSessions.delete(key);
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
});

try {
  let qemuShutdownInProgress = false;
  let allowAppQuit = false;
  app.on("before-quit", (event) => {
    if (allowAppQuit) return;
    event.preventDefault();
    if (qemuShutdownInProgress) return;
    qemuShutdownInProgress = true;
    try {
      for (const [, s] of notebookSessions) { try { s.proc?.kill(); } catch {} }
      notebookSessions.clear();
      try { debuggerService.stopAll(); } catch {}
      try { devTunnels.stopAllSync(); } catch {}
    } catch {}
    Promise.resolve(qemuManager?.stopAllVms?.())
      .then((failures) => {
        for (const failure of failures || []) {
          console.warn(`[qemu] shutdown failed for ${failure.name}: ${failure.error}`);
        }
      })
      .catch((error) => console.warn("[qemu] shutdown failed:", error?.message || error))
      .finally(() => {
        allowAppQuit = true;
        app.quit();
      });
  });
} catch {}

ipcMain.handle("panel:addMenu", async (event) => {
  return new Promise((resolve) => {
    const act = (action) => resolve({ action });
    const items = [
      { label: "AI Agent", click: () => act("aiAgent") },
      { label: "Browser", click: () => act("browser") },
      { label: "Terminal", click: () => act("terminal") },
      { label: "Output Panel", click: () => act("output") },
      { label: "Run and Debug", click: () => act("runDebug") },
      { label: "Android Emulator", click: () => act("android") },
      { label: "Desktop Emulator", click: () => act("desktop") },
      { label: "Extensions", click: () => act("extensions") },
      { label: "Community", click: () => act("community") },
    ];
    const menu = Menu.buildFromTemplate(items);
    const win = BrowserWindow.fromWebContents(event.sender);
    menu.popup({ window: win, callback: () => resolve(null) });
  });
});

ipcMain.handle("open:url", async (_e, url) => {
  // Allowlist: strictly http, https, and mailto — block file://, javascript:, data:, vbscript:, etc.
  try {
    const u = String(url || "").trim();
    if (!u) return false;
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      return false;
    }
    if (!["http:", "https:", "mailto:"].includes(parsed.protocol)) {
      console.warn("[open:url] blocked disallowed protocol:", parsed.protocol, u);
      return false;
    }
    if (shell) {
      await shell.openExternal(u);
      return true;
    }
  } catch (err) {
    console.warn("[open:url] openExternal error:", err && err.message);
  }
  return false;
});

// ─── Live Server (static file server for HTML preview) ────────────────────────
const net = require("net");
const http = require("http");
const mime = {
  ".html": "text/html; charset=utf-8",
  ".htm":  "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".mjs":  "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif":  "image/gif",
  ".webp": "image/webp",
  ".svg":  "image/svg+xml; charset=utf-8",
  ".ico":  "image/x-icon",
  ".woff": "font/woff",
  ".woff2":"font/woff2",
  ".ttf":  "font/ttf",
  ".txt":  "text/plain; charset=utf-8",
};
const liveServers = new Map(); // rootPath -> { server, port, clients, watcher }

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

const LIVE_RELOAD_SCRIPT = `<script>(function(){try{var es=new EventSource('/__live_reload');es.onmessage=function(e){if(e.data==='reload')location.reload();};es.onerror=function(){};console.log('[LiveServer] auto-reload enabled');}catch(e){}})();</script>`;

function broadcastLiveReload(lsRoot) {
  const entry = liveServers.get(lsRoot);
  if (!entry || !entry.clients) return;
  for (const res of [...entry.clients]) {
    try { res.write('data: reload\n\n'); } catch { try { entry.clients.delete(res); } catch {} }
  }
}

ipcMain.handle("liveServer:start", async (_e, { rootPath: lsRoot, filePath: lsFile }) => {
  // Reuse an already-running server for this project root
  if (liveServers.has(lsRoot)) {
    const { port } = liveServers.get(lsRoot);
    const rel = path.relative(lsRoot, lsFile).replace(/\\/g, "/");
    try { logOutput("Live Server", `Reusing :${port} for ${String(lsRoot).split(/[\\/]/).pop()} → http://127.0.0.1:${port}/${rel}`); } catch {}
    return { url: `http://127.0.0.1:${port}/${rel}`, port };
  }

  const port = await getFreePort();
  const clients = new Set();
  let debounceTimer = null;
  const scheduleReload = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => broadcastLiveReload(lsRoot), 120);
  };

  // ── File watcher for live reload ───────────────────────────────
  let watcher = null;
  if (chokidar) {
    try {
      watcher = chokidar.watch(lsRoot, {
        ignored: /[\\\/](node_modules|\.git|dist|\.next|out|build|__pycache__)[\\\/]/,
        persistent: true,
        ignoreInitial: true,
        depth: 99,
      });
      watcher.on('all', (ev) => {
        if (['change', 'add', 'unlink'].includes(ev)) scheduleReload();
      });
      watcher.on('error', (err) => console.warn('[LiveServer] watcher error', err?.message));
    } catch (e) { console.warn('[LiveServer] watcher failed', e.message); }
  } else if (process.platform === "win32" || process.platform === "darwin") {
    // Fallback: fs.watch recursive (Windows/macOS only — unsupported on Linux)
    try {
      watcher = fs.watch(lsRoot, { recursive: true }, (ev) => {
        if (['change', 'rename'].includes(ev)) scheduleReload();
      });
    } catch {}
  } else {
    console.warn("[LiveServer] chokidar not available — live reload disabled on Linux (run `npm install`)");
  }

  const server = http.createServer((req, res) => {
    try {
      let urlPath = decodeURIComponent(req.url.split("?")[0]);

      // ── SSE endpoint for live reload ──────────────────────────
      if (urlPath === "/__live_reload") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "Access-Control-Allow-Origin": "*",
        });
        res.write("data: connected\n\n");
        clients.add(res);
        req.on("close", () => { try { clients.delete(res); } catch {} });
        return;
      }

      if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
      const filePath = path.join(lsRoot, urlPath);
      // Security: prevent directory traversal outside root
      const resolved = path.resolve(filePath);
      const rootResolved = path.resolve(lsRoot);
      const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
      if (resolved !== rootResolved && !resolved.startsWith(rootPrefix)) {
        res.writeHead(403); res.end("Forbidden"); return;
      }
      fs.readFile(resolved, (err, data) => {
        if (err) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end(`Not found: ${urlPath}`);
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const ct  = mime[ext] || "application/octet-stream";
        // Inject live-reload script into HTML files
        if (ext === ".html" || ext === ".htm") {
          try {
            let html = data.toString("utf8");
            if (!html.includes("__live_reload")) {
              if (html.includes("</body>")) html = html.replace("</body>", LIVE_RELOAD_SCRIPT + "</body>");
              else if (html.includes("</html>")) html = html.replace("</html>", LIVE_RELOAD_SCRIPT + "</html>");
              else html += LIVE_RELOAD_SCRIPT;
            }
            const buf = Buffer.from(html, "utf8");
            res.writeHead(200, {
              "Content-Type": ct,
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "no-cache, no-store, must-revalidate",
            });
            res.end(buf);
            return;
          } catch {}
        }
        res.writeHead(200, {
          "Content-Type": ct,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        });
        res.end(data);
      });
    } catch (e) {
      try { res.writeHead(500); res.end(String(e)); } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(port, "127.0.0.1", resolve);
    server.once("error", reject);
  });

  liveServers.set(lsRoot, { server, port, clients, watcher });

  // Clean up when the server closes
  server.on("close", () => {
    try { if (watcher) { watcher.close?.(); watcher.removeAllListeners?.(); } } catch {}
    try { for (const c of clients) { try { c.end(); } catch {} } clients.clear(); } catch {}
    liveServers.delete(lsRoot);
  });

  const rel = path.relative(lsRoot, lsFile).replace(/\\/g, "/");
  try { logOutput("Live Server", `Serving ${lsRoot} → http://127.0.0.1:${port}/${rel} (live reload on)`); } catch {}
  return { url: `http://127.0.0.1:${port}/${rel}`, port };
});

// ─── Auto Updater (electron-updater) — latest.yml + .blockmap flow ─────────
// Cycle: idle → checking → available → downloading (progress: percent, transferred, total, bytesPerSecond, ETA) → downloaded → installing → idle
//         ↘ not-available / error → idle
// PRIMARY: latest.yml feed (GitHub Releases, app-update.yml provider) — version
// decision + differential download (.exe.blockmap — only changed blocks).
// GitHub API is only for release notes/URL enrichment + fallback when the feed is unreachable.
// Manual check shows center modal; auto checks only banner when available. Periodic check every 6h + 2s launch.
// NOTE (Microsoft Store): in a Store build (process.windowsStore === true)
// self-update is BANNED (Store policy 10.1). The Store delivers updates itself.
// So every updater path early-returns on Store builds.
function isStoreBuild() {
  try { return !!process.windowsStore; } catch { return false; }
}
let _updaterWindow = null;
let _updaterState = "idle"; // idle | checking | available | downloading | downloaded | error
let _latestUpdateInfo = null;
let _downloadProgress = null;
let _isDownloading = false;

function isVersionNewer(latest, current) {
  const a = String(latest).replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const b = String(current).replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] || 0, bv = b[i] || 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false;
}

function broadcastUpdater(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) {
    try { if (!w.isDestroyed()) w.webContents.send(channel, data); } catch {}
  }
}
// ── Output panel log bus (main → renderer Output panel) ───────────────────
// channel: App | Git | Updater | Live Server. Level: info | warn | error.
function logOutput(channel, message, level = "info") {
  try {
    const payload = {
      channel: String(channel || "App"),
      message: String(message ?? ""),
      level: level === "warn" || level === "error" ? level : "info",
      ts: Date.now(),
    };
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send("output:log", payload); } catch {}
    }
  } catch {}
}
function setUpdaterState(s, data) {
  _updaterState = s;
  // also broadcast a generic state event if needed
  try { broadcastUpdater("updater:state", { state: s, info: _latestUpdateInfo, progress: _downloadProgress }); } catch {}
}

// ── GitHub release meta (fail-soft helper) ─────────────────────────────────
// Only for release notes + release URL. The version decision always comes from
// the latest.yml feed (electron-updater) when the app is packaged.
// null = network/API failure — the caller stays with the latest.yml result.
async function fetchGitHubReleaseMeta(timeoutMs = 10000) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs);
    let res;
    try {
      res = await fetch("https://api.github.com/repos/TheWonderlandStudio/Idiot_Box/releases/latest", {
        headers: { "User-Agent": "IdiotBox-Updater", "Accept": "application/vnd.github.v3+json" },
        signal: ctrl.signal,
      });
    } finally { clearTimeout(t); }
    if (!res || !res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data) return null;
    const version = String(data.tag_name || data.name || "").replace(/^v/, "").trim();
    if (!version) return null;
    return {
      version,
      releaseNotes: data.body || "",
      releaseUrl: data.html_url || "https://github.com/TheWonderlandStudio/Idiot_Box/releases/latest",
      tag: data.tag_name || `v${version}`,
      publishedAt: data.published_at || null,
    };
  } catch { return null; }
}

// electron-updater's releaseNotes can be a string | [{note}] | null — make it a plain string.
function normalizeReleaseNotes(n) {
  try {
    if (!n) return "";
    if (typeof n === "string") return n;
    if (Array.isArray(n)) return n.map((x) => (typeof x === "string" ? x : x?.note || "")).filter(Boolean).join("\n\n");
    if (typeof n === "object" && n.note) return String(n.note);
    return String(n);
  } catch { return ""; }
}

// Combine latest.yml UpdateInfo + GitHub notes into renderer-ready info.
// files/path/sha512 (for differential download) stay untouched.
function enrichUpdateInfo(updateInfo, meta) {
  const version = String(updateInfo?.version || "").replace(/^v/, "").trim();
  const notes = (meta?.releaseNotes) || normalizeReleaseNotes(updateInfo?.releaseNotes) || "";
  return {
    ...updateInfo,
    version,
    releaseNotes: notes,
    releaseUrl: meta?.releaseUrl || `https://github.com/TheWonderlandStudio/Idiot_Box/releases/tag/v${version}`,
    releaseNotesUrl: meta?.releaseUrl || `https://github.com/TheWonderlandStudio/Idiot_Box/releases/tag/v${version}`,
    tag: meta?.tag || `v${version}`,
    publishedAt: meta?.publishedAt || updateInfo?.releaseDate || null,
    via: "yml",
  };
}

// ─── Update check — PRIMARY: latest.yml feed, FALLBACK: GitHub API ──────────
// In a packaged app electron-updater reads latest.yml from GitHub Releases
// (via the app-update.yml provider config). That feed decides the version, and
// downloadUpdate() differentially downloads from the feed's .exe.blockmap
// (only changed blocks) — the full exe only when needed.
// The GitHub API serves only two purposes: (1) release notes/URL enrichment, (2) fallback
// when latest.yml is unreachable. In dev (unpackaged) only the GitHub API is used — there
// download means opening the releases page (manual).
async function checkForUpdatesProper(win) {
  // Microsoft Store build: self-update banned — Store handles updates.
  if (isStoreBuild()) {
    console.log("[updater] Store build — skipping GitHub check (managed by Microsoft Store)");
    try { setUpdaterState("idle"); } catch {}
    return null;
  }
  const targetWins = win && !win.isDestroyed() ? [win] : BrowserWindow.getAllWindows().filter(w=>!w.isDestroyed());
  const primaryWin = targetWins[0] || null;
  const current = app.getVersion();
  setUpdaterState("checking");
  _latestUpdateInfo = null;
  _downloadProgress = null;
  broadcastUpdater("updater:checking", { version: current });
  console.log(`[updater] cycle: checking current=${current}`);
  logOutput("Updater", `Checking for updates… (current v${current})`);

  const useYmlFeed = !!(app.isPackaged && autoUpdater);
  if (useYmlFeed) {
    // Fetch GitHub meta for notes in parallel — fail-soft, the check doesn't wait on it.
    const metaP = fetchGitHubReleaseMeta();
    let res = null, checkErr = null;
    try {
      res = await autoUpdater.checkForUpdates();
    } catch (e) { checkErr = e; }
    const feedInfo = res?.updateInfo || null;
    if (feedInfo && isVersionNewer(feedInfo.version, current)) {
      let meta = null;
      try { meta = await metaP; } catch {}
      const info = enrichUpdateInfo(feedInfo, meta);
      _latestUpdateInfo = info;
      setUpdaterState("available");
      console.log(`[updater] cycle: available v${info.version} (via latest.yml${meta ? "+notes" : ", feed notes"})`);
      logOutput("Updater", `Update available: v${info.version} (current v${current}) — differential via .blockmap`);
      broadcastUpdater("updater:available", info);
      return info;
    }
    if (!checkErr) {
      console.log("[updater] cycle: not-available (latest.yml feed)");
      setUpdaterState("idle");
      logOutput("Updater", `Up to date (v${current})`);
      broadcastUpdater("updater:not-available", { version: current });
      return null;
    }
    // latest.yml unreachable — GitHub API fallback (banner + manual link).
    console.warn("[updater] latest.yml check failed, trying GitHub API fallback:", checkErr?.message || checkErr);
    logOutput("Updater", `Feed check failed (${checkErr?.message || checkErr}) — trying GitHub…`, "warn");
    try {
      const meta = await metaP.then((m) => m || fetchGitHubReleaseMeta());
      if (meta && isVersionNewer(meta.version, current)) {
        _latestUpdateInfo = { ...meta, via: "github-api" };
        setUpdaterState("available");
        console.log("[updater] cycle: available", meta.version, "(via GitHub API fallback)");
        logOutput("Updater", `Update available: v${meta.version} (current v${current})`);
        broadcastUpdater("updater:available", _latestUpdateInfo);
        return _latestUpdateInfo;
      }
    } catch {}
    console.warn("[updater] fallback check also failed:", checkErr?.message || checkErr);
    logOutput("Updater", `Check failed: ${checkErr?.message || checkErr}`, "error");
    setUpdaterState("error");
    broadcastUpdater("updater:error", String(checkErr?.message || checkErr));
    return null;
  }

  // Dev / unpackaged — GitHub API only (download = releases page).
  try {
    const meta = await fetchGitHubReleaseMeta(15000);
    if (!meta) throw new Error("GitHub API unreachable");
    console.log(`[updater] GitHub check current=${current} latest=${meta.version}`);
    if (isVersionNewer(meta.version, current)) {
      _latestUpdateInfo = { ...meta, via: "github-api" };
      setUpdaterState("available");
      console.log("[updater] cycle: available", meta.version);
      logOutput("Updater", `Update available: v${meta.version} (current v${current})`);
      broadcastUpdater("updater:available", _latestUpdateInfo);
      return _latestUpdateInfo;
    }
    console.log("[updater] cycle: not-available");
    setUpdaterState("idle");
    logOutput("Updater", `Up to date (v${current})`);
    broadcastUpdater("updater:not-available", { version: current });
    return null;
  } catch (e) {
    console.warn("[updater] GitHub check failed:", e.message);
    logOutput("Updater", `Check failed: ${e.message}`, "error");
    setUpdaterState("error");
    broadcastUpdater("updater:error", String(e.message));
    if (primaryWin) void primaryWin;
    return null;
  }
}

// Old name — the menu handler still calls this.
async function checkForUpdatesViaGitHub(win) {
  return checkForUpdatesProper(win);
}

function setupAutoUpdater(win) {
  // Microsoft Store build: no GitHub polling, no autoDownload — Store updates only.
  if (isStoreBuild()) { console.log("[updater] Store build — auto-updater disabled"); return; }
  if (!autoUpdater) { console.warn("[updater] electron-updater not installed"); return; }
  _updaterWindow = win;
  try {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = false;
    try { if (autoUpdater.logger && autoUpdater.logger.transports && autoUpdater.logger.transports.file) autoUpdater.logger.transports.file.level = "info"; } catch {}

    // Always attach listeners so manual "Check for Updates" works even in dev
    autoUpdater.removeAllListeners("checking-for-update");
    autoUpdater.removeAllListeners("update-available");
    autoUpdater.removeAllListeners("update-not-available");
    autoUpdater.removeAllListeners("error");
    autoUpdater.removeAllListeners("download-progress");
    autoUpdater.removeAllListeners("update-downloaded");

    autoUpdater.on("checking-for-update", () => {
      console.log("[updater] cycle: checking-for-update (autoUpdater)");
      // The unified check may already have set available/downloading/downloaded —
      // don't clear it here, or the banner gets stuck on "Checking..." (event race).
      if (_updaterState === "available" || _updaterState === "downloading" || _updaterState === "downloaded") return;
      setUpdaterState("checking");
      broadcastUpdater("updater:checking", { version: app.getVersion() });
    });
    autoUpdater.on("update-available", (info) => {
      console.log("[updater] cycle: update-available (autoUpdater)", info?.version);
      // Keep the raw feed info — checkForUpdatesProper immediately enriches it with GitHub notes
      // and broadcasts it again. Don't clobber already-enriched info for
      // the same version.
      try {
        if (_latestUpdateInfo?.via === "yml" && _latestUpdateInfo?.version === String(info?.version || "").replace(/^v/, "")) return;
      } catch {}
      _latestUpdateInfo = info;
      setUpdaterState("available");
      broadcastUpdater("updater:available", info);
    });
    autoUpdater.on("update-not-available", (info) => {
      console.log("[updater] cycle: update-not-available (autoUpdater)", info?.version);
      // Don't override available/downloading/downloaded with idle race
      if (_updaterState === "available" || _updaterState === "downloading" || _updaterState === "downloaded") return;
      setUpdaterState("idle");
      broadcastUpdater("updater:not-available", info);
    });
    autoUpdater.on("error", (err) => {
      console.error("[updater] cycle: error", err?.message || err);
      // Don't let an error clobber available/download progress (background
      // feed events often race — checkForUpdatesProper owns the state).
      if (_updaterState === "available" || _updaterState === "downloading" || _updaterState === "downloaded") return;
      _isDownloading = false;
      _downloadProgress = null;
      setUpdaterState("error");
      broadcastUpdater("updater:error", String(err?.message || err));
    });
    autoUpdater.on("download-progress", (p) => {
      // p: { percent, transferred, total, bytesPerSecond, delta, total, ... }
      _isDownloading = true;
      _downloadProgress = p;
      setUpdaterState("downloading");
      // Ensure percent is 0-100
      const pct = Math.min(100, Math.max(0, Math.round(p.percent || 0)));
      console.log(`[updater] cycle: downloading ${pct}% ${((p.transferred||0)/1024/1024).toFixed(1)}MB / ${((p.total||0)/1024/1024).toFixed(1)}MB @ ${((p.bytesPerSecond||0)/1024/1024).toFixed(2)} MB/s`);
      broadcastUpdater("updater:progress", p);
    });
    autoUpdater.on("update-downloaded", (info) => {
      console.log("[updater] cycle: downloaded", info?.version);
      logOutput("Updater", `Downloaded v${info?.version || ""} — restart to install`);
      _isDownloading = false;
      _downloadProgress = null;
      // Preserve enriched fields (releaseNotes/releaseUrl) — raw feed info lacks them.
      try {
        const prev = _latestUpdateInfo || {};
        _latestUpdateInfo = {
          ...(info || prev),
          releaseNotes: prev.releaseNotes || normalizeReleaseNotes(info?.releaseNotes),
          releaseUrl: prev.releaseUrl || prev.releaseNotesUrl || `https://github.com/TheWonderlandStudio/Idiot_Box/releases/tag/v${String(info?.version || prev.version || "").replace(/^v/, "")}`,
          tag: prev.tag || `v${String(info?.version || prev.version || "").replace(/^v/, "")}`,
          publishedAt: prev.publishedAt || info?.releaseDate || null,
        };
      } catch { _latestUpdateInfo = info || _latestUpdateInfo; }
      setUpdaterState("downloaded");
      broadcastUpdater("updater:downloaded", _latestUpdateInfo);
    });

    // Run detection on launch — latest.yml feed when packaged, GitHub API in dev.
    // autoUpdater.checkForUpdates() runs inside checkForUpdatesProper,
    // so don't run a DOUBLE check here (avoids race/balloon events).
    const runUpdateCheck = () => { try { checkForUpdatesProper(win); } catch (e) { console.warn("[updater] check error", e.message); } };
    if (!app.isPackaged && !process.env.IBX_FORCE_UPDATE_CHECK) {
      console.log("[updater] Dev mode: running GitHub API check after 2.5s (autoUpdater periodic check skipped)");
      setTimeout(runUpdateCheck, 2500);
      setInterval(runUpdateCheck, 6 * 60 * 60 * 1000);
      return;
    }

    // Packaged: single unified check — latest.yml feed primary (blockmap diff),
    // GitHub API for notes/fallback only. Every 6h + 2s after launch.
    setTimeout(() => { try { console.log("[updater] initial check (latest.yml feed)..."); runUpdateCheck(); } catch {} }, 2000);
    setInterval(() => { try { console.log("[updater] periodic check..."); runUpdateCheck(); } catch {} }, 6 * 60 * 60 * 1000);
  } catch (e) { console.warn("[updater] setup failed", e.message); }
}

ipcMain.handle("updater:check", async (e) => {
  if (isStoreBuild()) return { ok: true, store: true, available: false, state: "idle", message: "Updates are managed by Microsoft Store" };
  const win = BrowserWindow.fromWebContents(e.sender) || _updaterWindow;
  try {
    // Reset state to checking for the proper cycle (checkForUpdatesProper does the same)
    setUpdaterState("checking");
    broadcastUpdater("updater:checking", { version: app.getVersion() });
    const info = await checkForUpdatesProper(win);
    if (info) return { ok: true, info, available: true, state: _updaterState };
    return { ok: true, info: null, available: false, state: _updaterState };
  } catch (err) {
    setUpdaterState("error");
    return { error: err?.message || String(err), state: _updaterState };
  }
});
ipcMain.handle("updater:download", async (e) => {
  if (isStoreBuild()) return { ok: false, store: true, error: "Updates are managed by Microsoft Store" };
  const win = BrowserWindow.fromWebContents(e.sender) || _updaterWindow;
  if (!app.isPackaged) {
    try { shell.openExternal("https://github.com/TheWonderlandStudio/Idiot_Box/releases/latest"); } catch {}
    return { ok: true, manual: true, message: "Opened releases page (not packaged — manual download)" };
  }
  if (!autoUpdater) return { error: "updater not available" };
  if (_isDownloading) return { ok: false, error: "Already downloading" };
  if (_updaterState === "downloaded" && _latestUpdateInfo) return { ok: true, alreadyDownloaded: true, info: _latestUpdateInfo };
  try {
    // The real latest.yml UpdateInfo is needed (files/sha512) — the GitHub-API
    // fallback shape lacks it, so resolve it from the feed again.
    const hasFeedInfo = !!(_latestUpdateInfo && (_latestUpdateInfo.files || _latestUpdateInfo.path));
    if (!hasFeedInfo) {
      console.log("[updater] no feed info cached — resolving via latest.yml...");
      logOutput("Updater", "Resolving update feed (latest.yml)…");
      let res = null;
      try { res = await autoUpdater.checkForUpdates(); }
      catch (feedErr) {
        throw new Error(`Update feed (latest.yml) not reachable: ${feedErr?.message || feedErr}`);
      }
      const feedInfo = res?.updateInfo || null;
      if (!feedInfo || !isVersionNewer(feedInfo.version, app.getVersion())) {
        const v = feedInfo?.version || app.getVersion();
        setUpdaterState("idle");
        broadcastUpdater("updater:not-available", { version: app.getVersion() });
        return { ok: false, error: `No update available (latest v${v})` };
      }
      let meta = null;
      try { meta = await fetchGitHubReleaseMeta(); } catch {}
      _latestUpdateInfo = enrichUpdateInfo(feedInfo, meta);
      setUpdaterState("available");
      broadcastUpdater("updater:available", _latestUpdateInfo);
    }
    _isDownloading = true;
    setUpdaterState("downloading");
    if (win && !win.isDestroyed()) win.webContents.send("updater:progress", { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 });
    else broadcastUpdater("updater:progress", { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 });
    console.log(`[updater] downloading v${_latestUpdateInfo?.version} via latest.yml + .blockmap (differential)…`);
    logOutput("Updater", `Downloading v${_latestUpdateInfo?.version || ""}… (differential via .blockmap)`);
    await autoUpdater.downloadUpdate();
    // progress will be emitted via download-progress, downloaded via update-downloaded
    return { ok: true };
  } catch (e) {
    _isDownloading = false;
    setUpdaterState("error");
    broadcastUpdater("updater:error", String(e?.message || e));
    return { error: e?.message || String(e) };
  }
});
ipcMain.handle("updater:install", async () => {
  if (isStoreBuild()) return { ok: false, store: true, error: "Updates are managed by Microsoft Store" };
  if (!autoUpdater) return { error: "updater not available" };
  try {
    setUpdaterState("installing");
    autoUpdater.quitAndInstall(false, true);
  } catch (e) { setUpdaterState("error"); return { error: e?.message || String(e) }; }
  return { ok: true };
});
ipcMain.handle("updater:getVersion", async () => {
  try { return { version: app.getVersion(), state: _updaterState, info: _latestUpdateInfo, store: isStoreBuild() }; } catch (e) { return { error: e.message }; }
});
ipcMain.handle("updater:isStore", async () => {
  try { return { store: isStoreBuild() }; } catch { return { store: false }; }
});
ipcMain.handle("updater:getState", async () => {
  const out = { state: _updaterState, info: _latestUpdateInfo, progress: _downloadProgress, version: app.getVersion() };
  // Missed-broadcast safety: the subscriber just attached — resend the terminal state
  // so the banner is never missed in a startup race.
  try {
    if (_updaterState === "available" && _latestUpdateInfo) broadcastUpdater("updater:available", _latestUpdateInfo);
    else if (_updaterState === "downloaded") broadcastUpdater("updater:downloaded", _latestUpdateInfo);
    else if (_updaterState === "downloading" && _downloadProgress) broadcastUpdater("updater:progress", _downloadProgress);
  } catch {}
  return out;
});

// ─── Port Manager — detect listening ports & manage forwarding ────────────────
const forwardedPorts = new Map(); // port(string) -> { label, createdAt }
const autoDetectedPorts = new Map(); // port -> { lastSeen, source }
let _portPidCache = { map: new Map(), ts: 0 };

function execOutAsync(cmd, args, timeout = 4000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || "");
    });
  });
}

async function getListeningWindows() {
  const out = await execOutAsync("netstat", ["-ano"], 4500);
  const lines = out.split("\n");
  const raw = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    // Example: TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       12345
    //          TCP    [::]:5173             [::]:0                 LISTENING       6789
    if (!/LISTENING/i.test(t)) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 4) continue;
    const proto = parts[0].toUpperCase();
    if (proto !== "TCP" && proto !== "TCPv6") continue;
    const local = parts[1];
    const pidStr = parts[parts.length - 1];
    const pid = parseInt(pidStr, 10);
    if (!pid || isNaN(pid)) continue;
    // extract port — last :port
    const pm = local.match(/:(\d+)\s*$/);
    if (!pm) continue;
    const port = parseInt(pm[1], 10);
    if (!port || port < 1 || port > 65535) continue;
    // extract address part before :port — keep brackets
    let address = local.slice(0, local.lastIndexOf(":"));
    if (!address) address = "0.0.0.0";
    // normalize
    if (address === "0.0.0.0" || address === "[::]" || address === "::") address = "0.0.0.0";
    raw.push({ port, pid, address, proto: "TCP", state: "LISTEN", source: "netstat" });
  }
  return raw;
}

async function enrichWindows(ports) {
  if (!ports.length) return ports;
  // cache tasklist for 3s
  if (Date.now() - _portPidCache.ts < 3000 && _portPidCache.map.size) {
    for (const p of ports) p.process = _portPidCache.map.get(String(p.pid)) || p.process || "";
    return ports;
  }
  try {
    const out = await execOutAsync("tasklist", ["/FO", "CSV", "/NH"], 4000);
    const map = new Map();
    for (const line of out.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      // CSV: "Image Name","PID","Session Name","Session#","Mem Usage"
      // naive split respecting quotes
      const cols = [];
      let cur = "", inQ = false;
      for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (ch === '"') { inQ = !inQ; continue; }
        if (ch === "," && !inQ) { cols.push(cur); cur = ""; continue; }
        cur += ch;
      }
      cols.push(cur);
      if (cols.length >= 2) {
        const name = (cols[0] || "").trim();
        const pid = (cols[1] || "").trim();
        if (pid && name) map.set(pid, name);
      }
    }
    _portPidCache = { map, ts: Date.now() };
    for (const p of ports) p.process = map.get(String(p.pid)) || p.process || "";
  } catch {}
  return ports;
}

async function getListeningUnixLsof() {
  // lsof -iTCP -sTCP:LISTEN -n -P
  const out = await execOutAsync("lsof", ["-iTCP", "-sTCP:LISTEN", "-n", "-P"], 4000);
  const lines = out.split("\n");
  const raw = [];
  // skip header
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
    // NAME field like *:3000 (LISTEN) or 127.0.0.1:5173 (LISTEN) or [::1]:3000
    const m = line.match(/(\S+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)/);
    if (!m) continue;
    const cmd = m[1];
    const pid = parseInt(m[2], 10);
    const nameField = m[3];
    // find :port pattern before space or (
    const pm = nameField.match(/:(\d+)(?:\s|\(|$)/);
    if (!pm) continue;
    const port = parseInt(pm[1], 10);
    if (!port || port < 1 || port > 65535) continue;
    let address = "*";
    const am = nameField.match(/^(\S+):\d+/);
    if (am) address = am[1];
    if (address === "*") address = "0.0.0.0";
    raw.push({ port, pid, address, proto: "TCP", state: "LISTEN", source: "lsof", process: cmd });
  }
  return raw;
}

async function getListeningUnixSs() {
  const trySs = async (cmd) => {
    const out = await execOutAsync(cmd, ["-tlnp"], 4000);
    const lines = out.split("\n");
    const raw = [];
    for (const line of lines) {
      if (!line.includes("LISTEN")) continue;
      // ss -tlnp: State Recv-Q Send-Q Local Address:Port Peer Address:Port Process
      // Local column is 4th field (index 3) for ss, but be flexible: find :port pattern
      const pm = line.match(/(?:\[?[\d\w\.\:\*\]]+):(\d+)\s/);
      if (!pm) continue;
      const port = parseInt(pm[1], 10);
      if (!port || port < 1 || port > 65535) continue;
      // address: extract local addr before port
      let address = "0.0.0.0";
      const addrMatch = line.match(/(\S+):\d+\s/);
      if (addrMatch) {
        // careful: line has multiple :port occurrences; take first (local)
        const first = line.match(/LISTEN\s+\d+\s+\d+\s+(\S+):\d+/);
        if (first) address = first[1];
        else address = addrMatch[1];
      }
      if (address === "*" || address === "0.0.0.0" || address === "::" || address === "[::]") address = "0.0.0.0";
      // process: users:(("node",pid=12345,fd=3))
      let proc = "";
      let pid = null;
      const pidMatch = line.match(/pid=(\d+)/);
      if (pidMatch) pid = parseInt(pidMatch[1], 10);
      const nameMatch = line.match(/users:\(\("([^"]+)"/);
      if (nameMatch) proc = nameMatch[1];
      raw.push({ port, pid, address, proto: "TCP", state: "LISTEN", source: cmd, process: proc });
    }
    return raw;
  };
  try { const lsof = await trySs("ss"); if (lsof.length) return lsof; } catch {}
  try { const nt = await trySs("netstat"); if (nt.length) return nt; } catch {}
  return [];
}

async function enrichUnix(ports) {
  if (!ports.length) return ports;
  // try to fill missing process names via ps
  const missing = ports.filter((p) => !p.process && p.pid);
  if (!missing.length) return ports;
  // batch ps
  try {
    const out = await execOutAsync("ps", ["-A", "-o", "pid=,comm="], 3500);
    const map = new Map();
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m) map.set(m[1], m[2].trim());
    }
    for (const p of ports) if (!p.process && p.pid) p.process = map.get(String(p.pid)) || p.process || "";
  } catch {}
  return ports;
}

async function enrichWithCommand(ports) {
  if (!ports.length) return ports;
  const withPid = ports.filter((p) => p.pid);
  if (!withPid.length) return ports;
  const fetchCmd = async (pid) => {
    if (process.platform === "win32") {
      try {
        const out = await execOutAsync("wmic", ["process", "where", `ProcessId=${pid}`, "get", "CommandLine", "/value"], 2500);
        const m = out.match(/CommandLine=(.*)/s);
        if (m) {
          const v = m[1].trim().split("\n")[0].trim();
          if (v) return v;
        }
      } catch {}
      try {
        const out2 = await execOutAsync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -ExpandProperty CommandLine`], 3000);
        const t = out2.trim().split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
        if (t) return t.slice(0, 600);
      } catch {}
      return "";
    } else {
      try {
        const out = await execOutAsync("ps", ["-p", String(pid), "-o", "args="], 2000);
        return out.trim().slice(0, 800);
      } catch { return ""; }
    }
  };
  // limit concurrency to avoid spawning too many at once
  const CONC = 6;
  for (let i = 0; i < withPid.length; i += CONC) {
    const chunk = withPid.slice(i, i + CONC);
    await Promise.all(chunk.map(async (p) => {
      try {
        const cmd = await fetchCmd(p.pid);
        if (cmd) p.command = cmd;
      } catch {}
    }));
  }
  return ports;
}

async function getListeningPorts() {
  let raw = [];
  if (process.platform === "win32") {
    try { raw = await getListeningWindows(); } catch { raw = []; }
    try { raw = await enrichWindows(raw); } catch {}
  } else {
    // unix: try lsof first, then ss/netstat
    try {
      raw = await getListeningUnixLsof();
      if (!raw.length) raw = await getListeningUnixSs();
      else raw = await enrichUnix(raw);
    } catch {
      try { raw = await getListeningUnixSs(); raw = await enrichUnix(raw); } catch { raw = []; }
    }
    try { raw = await enrichUnix(raw); } catch {}
  }
  // dedupe by port (multiple addresses bind same port)
  const byPort = new Map();
  for (const p of raw) {
    const key = String(p.port);
    if (!byPort.has(key)) byPort.set(key, p);
    else {
      const ex = byPort.get(key);
      // prefer entry with pid/process and non 0.0.0.0? keep most informative
      const score = (x) => (x.pid ? 1 : 0) + (x.process ? 1 : 0) + (x.address !== "0.0.0.0" ? 0.5 : 0);
      if (score(p) > score(ex)) byPort.set(key, p);
    }
  }
  let list = [...byPort.values()];

  // enrich with command line for better project filtering (best effort, non-blocking)
  try { await enrichWithCommand(list); } catch {}

  // merge live servers (IbX internal) — ensure visible even if OS scan missed (race)
  for (const [, { port }] of liveServers) {
    if (!byPort.has(String(port))) {
      list.push({ port, pid: process.pid, process: "Idiot Box — Live Server", address: "127.0.0.1", proto: "TCP", state: "LISTEN", source: "liveServer" });
    } else {
      const e = list.find((x) => x.port === port);
      if (e) { e.source = "liveServer"; e.process = e.process || "Idiot Box — Live Server"; }
    }
  }

  // merge auto-detected terminal ports (not yet listening but seen in terminal output) — show as detected
  for (const [portStr, info] of autoDetectedPorts) {
    const port = parseInt(portStr, 10);
    if (!list.find((x) => x.port === port)) {
      // only keep recent (last 5min)
      if (Date.now() - info.lastSeen < 5 * 60 * 1000) {
        list.push({ port, pid: null, process: info.label || "Terminal", address: "127.0.0.1", proto: "TCP", state: "DETECTED", source: "terminal" });
      }
    }
  }

  // merge forwarded/manual ports (user added) — show even if not listening as forwarded
  for (const [portStr, info] of forwardedPorts) {
    const port = parseInt(portStr, 10);
    if (!list.find((x) => x.port === port)) {
      list.push({ port, pid: null, process: info.label || "Forwarded", address: "localhost", proto: "TCP", state: "FORWARDED", source: "forwarded", forwarded: true });
    } else {
      const e = list.find((x) => x.port === port);
      if (e) e.forwarded = true;
    }
  }

  // ensure each has url and defaults
  for (const p of list) {
    if (!p.process) p.process = p.pid ? `PID ${p.pid}` : (p.source === "forwarded" ? "Forwarded" : "Unknown");
    if (!p.address) p.address = "localhost";
    p.url = `http://localhost:${p.port}`;
    p.localUrl = `http://localhost:${p.port}`;
    p.host = p.address === "0.0.0.0" ? "localhost" : p.address;
  }

  list.sort((a, b) => a.port - b.port);
  return list;
}

function portInUse(host, port, timeout = 1200) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port }, () => { s.end(); resolve(true); });
    s.on("error", () => resolve(false));
    s.setTimeout(timeout, () => { try { s.destroy(); } catch {}; resolve(false); });
  });
}

ipcMain.handle("ports:list", async () => {
  try { return await getListeningPorts(); } catch (e) { console.error("[ports:list] failed:", e); return []; }
});

ipcMain.handle("ports:check", async (_e, port) => {
  const p = parseInt(port, 10);
  if (!p || p < 1 || p > 65535) return { ok: false, error: "Invalid port" };
  const open = await portInUse("127.0.0.1", p).catch(() => false);
  return { ok: true, port: p, open };
});

ipcMain.handle("ports:forward", async (_e, port, label) => {
  const p = parseInt(port, 10);
  if (!p || p < 1 || p > 65535) return { ok: false, error: "Port must be 1–65535" };
  forwardedPorts.set(String(p), { label: String(label || "").slice(0, 80) || "Forwarded", createdAt: Date.now() });
  return { ok: true, port: p };
});

ipcMain.handle("ports:unforward", async (_e, port) => {
  const p = String(parseInt(port, 10));
  if (!forwardedPorts.has(p)) return { ok: false, error: "Not forwarded" };
  forwardedPorts.delete(p);
  // also remove from autoDetected if present
  autoDetectedPorts.delete(p);
  return { ok: true };
});

ipcMain.handle("ports:kill", async (_e, pid) => {
  const n = parseInt(pid, 10);
  if (!n || n <= 0) return { ok: false, error: "Invalid PID" };
  if (n === process.pid) return { ok: false, error: "Refusing to kill Idiot Box itself" };
  try {
    if (process.platform === "win32") {
      await execOutAsync("taskkill", ["/PID", String(n), "/F"], 5000);
    } else {
      process.kill(n, "SIGTERM");
      // give 1.2s then SIGKILL if still around
      await new Promise((r) => setTimeout(r, 1200));
      try { process.kill(n, 0); process.kill(n, "SIGKILL"); } catch {}
    }
    return { ok: true };
  } catch (err) {
    const msg = err?.stderr?.toString?.() || err?.message || String(err);
    // fallback: try taskkill without /F or kill -9 directly
    try {
      if (process.platform === "win32") await execOutAsync("taskkill", ["/PID", String(n)], 3000);
      else { try { process.kill(n, "SIGKILL"); } catch {}}
      return { ok: true };
    } catch (e2) {
      return { ok: false, error: msg.slice(0, 280) };
    }
  }
});

ipcMain.handle("ports:clearAutoDetected", async () => {
  autoDetectedPorts.clear();
  return { ok: true };
});

// Microsoft Dev Tunnels — forwarding driven by the official `devtunnel` CLI.
ipcMain.handle("devtunnels:status", () => devTunnels.status());
ipcMain.handle("devtunnels:check", () => devTunnels.checkCli());
ipcMain.handle("devtunnels:login", (_e, provider) => devTunnels.login(provider));
ipcMain.handle("devtunnels:logout", () => devTunnels.logout());
ipcMain.handle("devtunnels:start", (_e, port, opts) => devTunnels.start(port, opts || {}));
ipcMain.handle("devtunnels:stop", (_e, port) => devTunnels.stop(port));
ipcMain.handle("devtunnels:stopAll", () => devTunnels.stopAll());
ipcMain.handle("devtunnels:install", () => devTunnels.install());

// helper to register terminal port sniffing — called from terminal onData
function sniffPortsFromTerminalOutput(data) {
  if (!data || typeof data !== "string") return;
  const re = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::|\s*:\s*)(\d{2,5})/gi;
  let m;
  while ((m = re.exec(data)) !== null) {
    const port = parseInt(m[1], 10);
    if (!port || port < 1 || port > 65535) continue;
    // ignore common false positives like 0, 1? ignore well-known <1024 except 3000 etc? keep all 1024+
    // keep all but filter obviously not dev ports > 1024 or common 80/443 allowed
    // we store anyway, will be shown as detected if not already listening
    const key = String(port);
    if (!autoDetectedPorts.has(key) || Date.now() - (autoDetectedPorts.get(key)?.lastSeen || 0) > 5000) {
      autoDetectedPorts.set(key, { lastSeen: Date.now(), label: "Terminal" });
    }
  }
}

// ─── Native file drag ──────────────────────────────────────────────────────────
const dragIcon = nativeImage.createFromPath(
  path.join(__dirname, "../renderer/assets/idot_box.png")
).resize({ width: 32, height: 32 });

try {
  const s = dragIcon.isEmpty() ? "EMPTY!" : JSON.stringify(dragIcon.getSize());
  console.log("[drag] native icon:", s);
  console.log("[drag] native out-drag ready (expects { file, files, icon })");
} catch (err) {
  console.error("[drag] icon check failed:", err);
}

ipcMain.on("drag:startNative", (event, paths) => {
  try {
    const list = (Array.isArray(paths) ? paths : [paths])
      .filter((p) => typeof p === "string" && p);
    // startDrag throws / misbehaves for missing paths — keep only existing ones.
    const existing = list.filter((p) => { try { return fs.existsSync(toLongPath(p)); } catch { return false; } });
    if (!existing.length) {
      console.error("[drag:startNative] no existing files, ignoring:", list);
      return;
    }
    console.log("[drag:startNative] dragging out", existing.length, "item(s)");
    // NOTE: `file` (singular) is a REQUIRED field in the native Item struct —
    // passing only `files` makes startDrag throw/ignore. `files` overrides
    // `file` for multi-select, so pass both.
    event.sender.startDrag({ file: existing[0], files: existing, icon: dragIcon });
    // startDrag blocks on Windows until the drop finishes — reaching here
    // proves the native drag actually engaged.
    console.log("[drag:startNative] native drag finished");
  } catch (err) {
    console.error("startDrag failed:", err);
  }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
const sendToRenderer = (channel, payload) => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (win) win.webContents.send(channel, payload);
};

// ─── Session restore ───────────────────────────────────────────────────────────
const SESSION_FILE = path.join(app.getPath("userData"), "session.json");

ipcMain.handle("session:save", (_e, data) => {
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(data, null, 2)); return true; } catch { return false; }
});

ipcMain.handle("session:load", () => {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); } catch { return null; }
});

// ─── Chrome extensions ──────────────────────────────────────────────────────
// Native session.extensions API + electron-chrome-extensions for
// chrome.tabs/windows/action/storage/... support in the browser webviews.
const EXTENSIONS_FILE = path.join(app.getPath("userData"), "extensions.json");
let chromeExt = null;
const pendingCreateTabs = [];   // FIFO of { url, resolve } awaiting webview attach
let lastGuestWc = null;
let lastGuestWin = null;

// The package instance exposes the session via `.ctx.session`.
function chromeExtensionsApi() {
  if (!chromeExt) return null;
  const ses = chromeExt.ctx?.session || session.defaultSession;
  return ses.extensions || ses;
}

function loadChromeExtensions() {
  if (!chromeExt) return;
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(EXTENSIONS_FILE, "utf8")); } catch { entries = []; }
  for (const e of entries) {
    const p = typeof e === "string" ? e : e?.path;
    if (!p || e?.enabled === false) continue;
    try { chromeExtensionsApi().loadExtension(p); } catch (err) { console.error("loadExtension failed:", p, err); }
  }
}

function readChromeExtensionEntries() {
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(EXTENSIONS_FILE, "utf8")); } catch { entries = []; }
  return entries;
}

function saveChromeExtensionEntry(entry) {
  let entries = readChromeExtensionEntries();
  const i = entries.findIndex((e) => (typeof e === "string" ? e === entry.path : e.path === entry.path));
  if (i >= 0) entries[i] = entry;
  else entries.push(entry);
  try { fs.writeFileSync(EXTENSIONS_FILE, JSON.stringify(entries, null, 2)); } catch {}
}

ipcMain.handle("chrome:loadExtension", async () => {
  const r = await loadUnpackedChromeExtension();
  return r;
});

// ─── Shared extension ops (IPC handlers below + idiotbox:// page API) ──────
function listChromeExtensions() {
  const out = [];
  if (!chromeExt) return out;
  try {
    const all = chromeExtensionsApi().getAllExtensions() || [];
    const entries = readChromeExtensionEntries();
    for (const ext of all) {
      const entry = entries.find((e) => typeof e === "object" && e.id === ext.id);
      out.push({
        id: ext.id,
        name: ext.name,
        version: ext.version,
        description: ext.manifest?.description || "",
        path: entry?.path || ext.path || "",
        enabled: entry ? entry.enabled !== false : true,
      });
    }
  } catch {}
  return out;
}

async function setChromeExtensionEnabled(id, enabled) {
  if (!chromeExt) return { ok: false };
  const entries = readChromeExtensionEntries();
  const entry = entries.find((e) => typeof e === "object" && e.id === id);
  if (!entry) return { ok: false, error: "Not found" };
  try {
    if (enabled) {
      const ext = await chromeExtensionsApi().loadExtension(entry.path);
      entry.id = ext.id;
    } else {
      chromeExtensionsApi().removeExtension(id);
    }
    entry.enabled = !!enabled;
    saveChromeExtensionEntry(entry);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function removeChromeExtension(id) {
  if (!chromeExt) return { ok: false };
  try { chromeExtensionsApi().removeExtension(id); } catch {}
  const entries = readChromeExtensionEntries().filter((e) => typeof e !== "object" || e.id !== id);
  try { fs.writeFileSync(EXTENSIONS_FILE, JSON.stringify(entries, null, 2)); } catch {}
  return { ok: true };
}

async function loadUnpackedChromeExtension() {
  const r = await dialog.showOpenDialog({
    title: "Load unpacked Chrome extension", properties: ["openDirectory"],
  });
  if (r.canceled || !r.filePaths.length || !chromeExt) return { ok: false, error: "cancelled by user" };
  try {
    const ext = await chromeExtensionsApi().loadExtension(r.filePaths[0]);
    saveChromeExtensionEntry({ path: r.filePaths[0], id: ext.id, enabled: true });
    return { ok: true, id: ext.id, name: ext.name };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// Re-load enabled entries missing from the live session (Update button).
function reloadChromeExtensions() {
  if (!chromeExt) return { ok: false, error: "Extensions not available" };
  let reloaded = 0;
  try {
    const live = new Set((chromeExtensionsApi().getAllExtensions() || []).map((e) => e.id));
    for (const e of readChromeExtensionEntries()) {
      const p = typeof e === "string" ? e : e?.path;
      if (!p || e?.enabled === false) continue;
      const id = typeof e === "object" ? e.id : "";
      if (id && live.has(id)) continue;
      try { chromeExtensionsApi().loadExtension(p); reloaded++; } catch (err) { console.error("reloadExtension failed:", p, err); }
    }
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  return { ok: true, reloaded };
}

// ── CRX upload: .crx file → unzip to userData/extensions → load ─────────
// CRX3: Cr24 | ver(3) | header_len | header | zip. CRX2: Cr24 | ver(2) |
// pubkey_len | sig_len | pubkey | sig | zip. Extract the zip part.
function crxZipOffset(buf) {
  try {
    if (!buf || buf.length < 16) return -1;
    if (buf.toString("ascii", 0, 4) !== "Cr24") return -1;
    const ver = buf.readUInt32LE(4);
    if (ver === 3) {
      const headerLen = buf.readUInt32LE(8);
      const off = 12 + headerLen;
      if (headerLen < 0 || off > buf.length) return -1;
      return off;
    }
    if (ver === 2) {
      const pubLen = buf.readUInt32LE(8);
      const sigLen = buf.readUInt32LE(12);
      const off = 16 + pubLen + sigLen;
      if (pubLen < 0 || sigLen < 0 || off > buf.length) return -1;
      return off;
    }
    return -1;
  } catch { return -1; }
}

async function extractZipFile(zipPath, destDir) {
  const { execFile } = require("child_process");
  const run = (bin, args, timeoutMs) => new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: timeoutMs || 60000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, error: String(stderr || err.message || err).slice(0, 200) });
        else resolve({ ok: true, output: String(stdout || "") });
      });
    } catch (e) {
      resolve({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
    }
  });
  // bsdtar (Win10+ built-in, macOS/Linux) handles zip too
  let r = await run("tar", ["-xf", zipPath, "-C", destDir]);
  if (!r.ok && process.platform === "win32") {
    r = await run("powershell", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${destDir}" -Force`,
    ]);
  }
  return r;
}

ipcMain.handle("chrome:loadCrx", async () => {
  if (!chromeExt) return { ok: false, error: "Extensions not available" };
  const r = await dialog.showOpenDialog({
    title: "Install extension (.crx)",
    properties: ["openFile"],
    filters: [{ name: "Chrome extensions", extensions: ["crx"] }],
  });
  if (r.canceled || !r.filePaths.length) return { ok: false };
  try {
    const buf = fs.readFileSync(r.filePaths[0]);
    if (buf.length > 100 * 1024 * 1024) return { ok: false, error: "CRX too large (>100 MB)" };
    const off = crxZipOffset(buf);
    if (off < 0) return { ok: false, error: "Not a valid .crx file" };
    if (buf[off] !== 0x50 || buf[off + 1] !== 0x4b) return { ok: false, error: "CRX has no zip payload" };
    const base = path.basename(r.filePaths[0], ".crx").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "") || "extension";
    let extRoot = null;
    try { extRoot = path.join(app.getPath("userData"), "extensions"); } catch {}
    if (!extRoot) return { ok: false, error: "No user data folder" };
    let dest = path.join(extRoot, base);
    let i = 1;
    while (fs.existsSync(dest)) { i += 1; dest = path.join(extRoot, `${base}-${i}`); }
    const tmpZip = path.join(extRoot, `.crx-${Date.now()}.zip`);
    try {
      fs.mkdirSync(extRoot, { recursive: true });
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(tmpZip, buf.subarray(off));
      const ex = await extractZipFile(tmpZip, dest);
      if (!ex.ok) throw new Error(ex.error || "Extract failed");
      if (!fs.existsSync(path.join(dest, "manifest.json"))) {
        throw new Error("No manifest.json inside — not a valid extension");
      }
      const ext = await chromeExtensionsApi().loadExtension(dest);
      saveChromeExtensionEntry({ path: dest, id: ext.id, enabled: true });
      return { ok: true, id: ext.id, name: ext.name };
    } finally {
      try { fs.rmSync(tmpZip, { force: true }); } catch {}
    }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
});

ipcMain.handle("chrome:listExtensions", () => listChromeExtensions());

ipcMain.handle("chrome:setExtensionEnabled", async (_e, id, enabled) => setChromeExtensionEnabled(id, enabled));

ipcMain.handle("chrome:removeExtension", (_e, id) => removeChromeExtension(id));

// ─── Settings window ──────────────────────────────────────────────────────────
let settingsWin = null;
function openSettingsWindow(initialPage, initialFocus) {
  const page = typeof initialPage === "string" && initialPage ? initialPage : null;
  const focus = typeof initialFocus === "string" && initialFocus ? initialFocus : null;
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.focus();
    // Already open - navigate to requested page (e.g. extensions)
    if (page || focus) { try { settingsWin.webContents.send("settings:navigate", page, focus); } catch {} }
    return;
  }
  settingsWin = new BrowserWindow({
    width: 780, height: 520, minWidth: 600, minHeight: 400,
    title: "Settings", backgroundColor: "#1a1a1a",
    icon: getAppIcon(),
    parent: BrowserWindow.getAllWindows()[0], modal: false, show: false,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true, nodeIntegration: false,
      // CSP hardening — never relax these for app shell windows.
      webSecurity: true, allowRunningInsecureContent: false,
      experimentalFeatures: false, enableWebSQL: false,
    },
  });
  settingsWin.setMenuBarVisibility(false);
  // Apply persisted UI zoom to settings window as well
  try {
    const iz = getUiZoomFactor();
    if (iz !== 1) settingsWin.webContents.setZoomFactor(iz);
  } catch {}
  const query = {};
  if (page) query.page = page;
  if (focus) query.focus = focus;
  settingsWin.loadFile(path.join(__dirname, "../renderer/settings.html"), Object.keys(query).length ? { query } : undefined);
  settingsWin.once("ready-to-show", () => settingsWin.show());
  settingsWin.on("closed", () => { settingsWin = null; });
  // Ctrl+K / Ctrl+F menu accelerators focus global search in the settings window
  try {
    settingsWin.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.altKey) return;
      const k = String(input.key || "").toLowerCase();
      if ((input.control || input.meta) && (k === "f" || k === "k")) {
        event.preventDefault();
        try { event.sender.send("settings:focusSearch"); } catch {}
      }
    });
  } catch {}
}

ipcMain.handle("settings:openWindow", (_e, initialPage, initialFocus) => openSettingsWindow(initialPage, initialFocus));
ipcMain.handle("menu:popup", (event, menuId) => {
  const menu = Menu.getApplicationMenu();
  const item = menu?.getMenuItemById(String(menuId || ""));
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!item?.submenu || !window) return false;
  item.submenu.popup({ window });
  return true;
});

// ─── App menu ─────────────────────────────────────────────────────────────────
let autoSaveEnabled = false;
const RECENT_FILE = path.join(app.getPath("userData"), "recent-projects.json");
const RECENT_META_FILE = path.join(app.getPath("userData"), "recent-projects-meta.json");
let recentProjects = [];
const MAX_RECENT = 10;

function loadRecentProjects() {
  try {
    const arr = JSON.parse(fs.readFileSync(RECENT_FILE, "utf8"));
    if (Array.isArray(arr)) {
      // support both string and object format (migrate)
      const normalized = arr.map((e) => typeof e === "string" ? e : (e && e.path) || null).filter(Boolean);
      recentProjects = normalized.filter((p) => typeof p === "string").slice(0, MAX_RECENT);
    }
  } catch {}
}
function saveRecentProjects() {
  try { fs.writeFileSync(RECENT_FILE, JSON.stringify(recentProjects, null, 2)); } catch {}
}
function loadRecentMeta() {
  try {
    const m = JSON.parse(fs.readFileSync(RECENT_META_FILE, "utf8"));
    return m && typeof m === "object" ? m : {};
  } catch { return {}; }
}
function saveRecentMeta(meta) {
  try { fs.writeFileSync(RECENT_META_FILE, JSON.stringify(meta, null, 2)); } catch {}
}
function touchRecentMeta(projectPath) {
  try {
    const meta = loadRecentMeta();
    meta[projectPath] = Date.now();
    // prune old entries not in recentProjects
    for (const k of Object.keys(meta)) {
      if (!recentProjects.includes(k)) delete meta[k];
    }
    saveRecentMeta(meta);
  } catch {}
}
// load at startup
try { loadRecentProjects(); } catch {}

function broadcastRecentUpdated() {
  try {
    const pinConfigPath = path.join(app.getPath("userData"), "project-pins.json");
    let pinned = [];
    try {
      const data = JSON.parse(fs.readFileSync(pinConfigPath, "utf8"));
      if (Array.isArray(data)) pinned = data;
    } catch {}
    let enriched = [];
    try {
      const meta = loadRecentMeta();
      enriched = recentProjects.map((p) => ({ path: p, lastOpened: meta[p] || null }));
    } catch { enriched = [...recentProjects]; }
    for (const win of BrowserWindow.getAllWindows()) {
      try { win.webContents.send("project:recent-updated", { recent: enriched, pinned }); } catch {}
    }
  } catch {}
}
function addRecentProject(projectPath) {
  if (!projectPath) return;
  const idx = recentProjects.indexOf(projectPath);
  if (idx >= 0) recentProjects.splice(idx, 1);
  recentProjects.unshift(projectPath);
  if (recentProjects.length > MAX_RECENT) recentProjects.pop();
  saveRecentProjects();
  touchRecentMeta(projectPath);
  try { rebuildMenu(); } catch {}
  broadcastRecentUpdated();
}
function clearRecentProjects() {
  recentProjects = [];
  saveRecentProjects();
  try { rebuildMenu(); } catch {}
  broadcastRecentUpdated();
}

// ─── Windows taskbar jump list ────────────────────────────────────────────────
// Right-clicking the taskbar button shows these quick actions. Each task
// relaunches the app with a flag; the running instance handles it via
// `second-instance` (a cold start queues it until the renderer is ready).
const JUMP_LIST_ACTIONS = {
  "--ibx-new-window": "new-window",
  "--ibx-new-project": "new-project",
  "--ibx-open-project": "open-project",
  "--ibx-close-project": "close-project",
};

function findJumpListAction(argv) {
  try {
    const flag = (Array.isArray(argv) ? argv : []).find((a) => typeof a === "string" && JUMP_LIST_ACTIONS[a]);
    return flag ? JUMP_LIST_ACTIONS[flag] : null;
  } catch { return null; }
}

function dispatchJumpListAction(action) {
  if (!action) return;
  if (!osFilesRendererReady) { pendingJumpListAction = action; return; }
  runJumpListAction(action);
}

async function runJumpListAction(action) {
  try {
    if (action === "new-window") { createWindow(); return; }
    if (action === "close-project") {
      const win = focusMainWindow();
      if (win && !win.isDestroyed()) win.webContents.send("menu:closeProject", null);
      return;
    }
    if (action === "new-project" || action === "open-project") {
      const win = focusMainWindow();
      const options = action === "new-project"
        ? { title: "Select folder for new project", properties: ["openDirectory", "createDirectory"] }
        : { title: "Open Project", properties: ["openDirectory"] };
      const r = win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options);
      if (r.canceled || !r.filePaths.length) return;
      const folderPath = r.filePaths[0];
      lastProjectPath = folderPath;
      addRecentProject(folderPath);
      if (win && !win.isDestroyed()) {
        win.webContents.send(action === "new-project" ? "menu:newProject" : "menu:openProject", folderPath);
      }
    }
  } catch (e) { console.warn("[jump-list] action failed:", e && e.message); }
}

function jumpListTaskArgs(flag) {
  // Dev (`electron .`) needs the app path; a packaged build doesn't.
  const appArg = process.defaultApp && process.argv[1] ? `"${path.resolve(process.argv[1])}" ` : "";
  return `${appArg}${flag}`;
}

function setupJumpList() {
  if (process.platform !== "win32") return;
  try {
    const iconPath = getAppIcon();
    const task = (flag, title, description) => ({
      type: "task", program: process.execPath, args: jumpListTaskArgs(flag),
      iconPath, iconIndex: 0, title, description,
    });
    app.setJumpList([
      {
        type: "tasks",
        items: [
          task("--ibx-new-window", "New Window", "Open a new Idiot Box window"),
          task("--ibx-new-project", "New Project", "Create a project in a new folder"),
          task("--ibx-open-project", "Open Project", "Open an existing folder as a project"),
          task("--ibx-close-project", "Close Current Project", "Close the project open in the current window"),
        ],
      },
    ]);
  } catch (e) { console.warn("[jump-list] setup failed:", e && e.message); }
}

function buildMenu() {
  let acceleratorFor = (_s, _id, def) => def;
  try { ({ acceleratorFor } = require("./keybindings")); } catch {}
  const kb = (id, def) => {
    try { return acceleratorFor(readSettings(), id, def); } catch { return def; }
  };
  const template = [
    {
      id: "menu-file", label: "File", submenu: [
        { label: "Open Project…", accelerator: kb("openProject", "CmdOrCtrl+O"), click: async () => { const r = await dialog.showOpenDialog({ title: "Open Project", properties: ["openDirectory"] }); if (!r.canceled && r.filePaths.length) { lastProjectPath = r.filePaths[0]; addRecentProject(r.filePaths[0]); sendToRenderer("menu:openProject", r.filePaths[0]); } } },
        { label: "Open File…", accelerator: kb("openFile", "CmdOrCtrl+Shift+O"), click: async () => { const r = await dialog.showOpenDialog({ title: "Open File", properties: ["openFile"] }); if (!r.canceled && r.filePaths.length) { const fp = r.filePaths[0]; const lastWin = BrowserWindow.getAllWindows()[0]; if (lastWin) lastWin.webContents.send("editor:openFile", { filePath: fp }); } } },
        { label: "New Project…",  accelerator: kb("newProject", "CmdOrCtrl+N"), click: async () => { const r = await dialog.showOpenDialog({ title: "Select folder for new project", properties: ["openDirectory","createDirectory"] }); if (!r.canceled && r.filePaths.length) { lastProjectPath = r.filePaths[0]; addRecentProject(r.filePaths[0]); sendToRenderer("menu:newProject", r.filePaths[0]); } } },
        { type: "separator" },
        {
          label: "Open Recent", submenu: recentProjects.length
            ? [
                ...recentProjects.map((p, i) => ({ label: `${i + 1}. ${path.basename(p)}  —  ${p}`, click: () => { lastProjectPath = p; addRecentProject(p); sendToRenderer("menu:openProject", p); } })),
                { type: "separator" },
                { label: "Clear Recently Opened", click: () => clearRecentProjects() },
              ]
            : [{ label: "No recent projects", enabled: false }],
        },
        { type: "separator" },
        { label: "Save",            accelerator: kb("saveFile", "CmdOrCtrl+S"),          click: () => sendToRenderer("menu:saveFile", null) },
        { label: "Save As…",         accelerator: kb("saveFileAs", "CmdOrCtrl+Shift+S"),    click: () => sendToRenderer("menu:saveFileAs", null) },
        { label: "Save All",        accelerator: kb("saveAll", "CmdOrCtrl+Alt+S"),      click: () => sendToRenderer("menu:saveFile", null) },
        { label: "Auto Save", type: "checkbox", checked: autoSaveEnabled, click: (item) => { autoSaveEnabled = item.checked; sendToRenderer("menu:toggleAutoSave", item.checked); } },
        { type: "separator" },
        { label: "New Tab",         accelerator: kb("newTab", "CmdOrCtrl+T"), click: () => sendToRenderer("menu:newTab", null) },
        { label: "Close Tab",       accelerator: kb("closeEditor", "CmdOrCtrl+W"), click: () => sendToRenderer("menu:closeEditor", null) },
        { label: "Reopen Closed Editor", accelerator: kb("reopenClosedEditor", "CmdOrCtrl+Shift+T"), click: () => sendToRenderer("menu:reopenClosedEditor", null) },
        { label: "Close Project",   accelerator: kb("closeProject", "CmdOrCtrl+Shift+W"), click: () => { lastProjectPath = null; sendToRenderer("menu:closeProject", null); } },
        { type: "separator" },
        { label: "New Window", accelerator: kb("newWindow", "CmdOrCtrl+Shift+N"), click: () => createWindow() },
        { type: "separator" },
        { label: "Exit",        accelerator: process.platform === "win32" ? "Alt+F4" : "CmdOrCtrl+Q", role: "quit" },
      ],
    },
    {
      id: "menu-edit", label: "Edit", submenu: [
        { label: "Undo",  accelerator: kb("undo", "CmdOrCtrl+Z"), click: () => sendToRenderer("menu:undo", null) },
        { label: "Redo",  accelerator: kb("redo", "CmdOrCtrl+Y"), click: () => sendToRenderer("menu:redo", null) },
        { label: "Redo (Alt)",  accelerator: kb("redo", "CmdOrCtrl+Shift+Z"), click: () => sendToRenderer("menu:redo", null) },
        { type: "separator" },
        { label: "Cut",   accelerator: kb("cut", "CmdOrCtrl+X"), click: () => sendToRenderer("menu:cut", null) },
        { label: "Copy",  accelerator: kb("copy", "CmdOrCtrl+C"), click: () => sendToRenderer("menu:copy", null) },
        { label: "Paste", accelerator: kb("paste", "CmdOrCtrl+V"), click: () => sendToRenderer("menu:paste", null) },
        { type: "separator" },
        { label: "Select All", accelerator: kb("selectAll", "CmdOrCtrl+A"), click: () => sendToRenderer("menu:selectAll", null) },
        { type: "separator" },
        { label: "Find",      accelerator: kb("find", "CmdOrCtrl+F"), click: () => sendToRenderer("menu:find", null) },
        { label: "Find Next", accelerator: kb("findNext", "F3"), click: () => sendToRenderer("menu:findNext", null) },
        { label: "Find Previous", accelerator: kb("findPrevious", "Shift+F3"), click: () => sendToRenderer("menu:findPrevious", null) },
        { label: "Replace",   accelerator: kb("replace", "CmdOrCtrl+H"), click: () => sendToRenderer("menu:replace", null) },
        { type: "separator" },
        // NOTE: no accelerators here on purpose — these keys are already bound
        // inside Monaco (Ctrl+/, Shift+Alt+Down, Shift+Alt+F, Ctrl+G,
        // Ctrl+Shift+O). A native accelerator would fire AND Monaco would fire
        // (double toggle). Menu = discoverability + mouse access.
        { label: "Toggle Line Comment", click: () => sendToRenderer("menu:commentLine", null) },
        { label: "Duplicate Line Down", click: () => sendToRenderer("menu:copyLineDown", null) },
        { label: "Move Line Up", click: () => sendToRenderer("menu:moveLineUp", null) },
        { label: "Move Line Down", click: () => sendToRenderer("menu:moveLineDown", null) },
        { label: "Format Document", click: () => sendToRenderer("menu:formatDocument", null) },
        { type: "separator" },
        { label: "Go to Line…", click: () => sendToRenderer("menu:gotoLine", null) },
        { label: "Go to Symbol…", click: () => sendToRenderer("menu:gotoSymbol", null) },
      ],
    },
    {
      id: "menu-view", label: "View", submenu: [
        { label: "Command Palette…", accelerator: kb("commandPalette", "CmdOrCtrl+Shift+P"), click: () => sendToRenderer("menu:commandPalette", null) },
        // NOTE: menu:quickOpen, NOT menu:commandPalette — Quick Open has its own
        // Ctrl+P handler that also fires, so both open the same overlay
        // (this used to send commandPalette → the two stacked on top of each other).
        { label: "Quick Open…", accelerator: kb("quickOpen", "CmdOrCtrl+P"), click: () => sendToRenderer("menu:quickOpen", null) },
        { type: "separator" },
        { label: "Toggle Full Screen", accelerator: kb("toggleFullscreen", "F11"), click: () => sendToRenderer("menu:fullscreen", null) },
        { type: "separator" },
        // ── UI Size — requested Ctrl + + (Zoom In) / Ctrl + - (Zoom Out) ──
        { label: "Zoom In — Increase UI Size", accelerator: "CmdOrCtrl+Plus", click: () => zoomIn() },
        { label: "Zoom In — Increase UI Size (Ctrl+=)", accelerator: "CmdOrCtrl+=", click: () => zoomIn() },
        { label: "Zoom Out — Decrease UI Size", accelerator: "CmdOrCtrl+-", click: () => zoomOut() },
        { label: "Reset UI Size — Actual Size", accelerator: "CmdOrCtrl+0", click: () => zoomReset() },
        { label: "Zoom In (Numpad +)", accelerator: "CmdOrCtrl+numadd", visible: false, click: () => zoomIn() },
        { label: "Zoom Out (Numpad -)", accelerator: "CmdOrCtrl+numsub", visible: false, click: () => zoomOut() },
        { label: "Reset UI Size (Numpad 0)", accelerator: "CmdOrCtrl+num0", visible: false, click: () => zoomReset() },
        { label: `Zoom: ${Math.round(getUiZoomFactor() * 100)}%`, enabled: false },
        {
          label: "UI Size",
          submenu: [
            { label: "Increase UI Size (Zoom In)", accelerator: "CmdOrCtrl+Plus", click: () => zoomIn() },
            { label: "Increase UI Size (Zoom In) — Ctrl+=", accelerator: "CmdOrCtrl+=", click: () => zoomIn() },
            { label: "Decrease UI Size (Zoom Out)", accelerator: "CmdOrCtrl+-", click: () => zoomOut() },
            { label: "Reset UI Size (100%)", accelerator: "CmdOrCtrl+0", click: () => zoomReset() },
            { type: "separator" },
            { label: `Current Zoom: ${Math.round(getUiZoomFactor() * 100)}%`, enabled: false },
          ],
        },
        {
          label: "Appearance",
          submenu: [
            { label: "Zoom In — Increase UI Size", accelerator: "CmdOrCtrl+Plus", click: () => zoomIn() },
            { label: "Zoom Out — Decrease UI Size", accelerator: "CmdOrCtrl+-", click: () => zoomOut() },
            { label: "Reset UI Size", accelerator: "CmdOrCtrl+0", click: () => zoomReset() },
            { type: "separator" },
            { label: `Zoom: ${Math.round(getUiZoomFactor() * 100)}%`, enabled: false },
            { type: "separator" },
            { label: "Toggle Full Screen", accelerator: kb("toggleFullscreen", "F11"), click: () => sendToRenderer("menu:fullscreen", null) },
          ],
        },
        { type: "separator" },
        { label: "Reset Layout", accelerator: kb("resetLayout", "CmdOrCtrl+Alt+R"), click: () => sendToRenderer("menu:resetLayout", null) },
        { label: "Split Editor Right", accelerator: kb("splitEditorRight", "CmdOrCtrl+\\"), click: () => sendToRenderer("menu:splitEditorRight", null) },
        { type: "separator" },
        { label: "Ports", click: () => sendToRenderer("menu:openPorts", null) },
        { label: "Extensions", click: () => sendToRenderer("menu:openExtensions", null) },
        { label: "Android Emulator", click: () => sendToRenderer("menu:openAndroid", null) },
        { label: "Desktop Emulator", click: () => sendToRenderer("menu:openDesktop", null) },
        { type: "separator" },
        { label: "Local History", click: () => sendToRenderer("menu:localHistory", null) },
        { label: "Test Explorer", click: () => sendToRenderer("menu:testExplorer", null) },
        { label: "Debugger", click: () => sendToRenderer("menu:debugPanel", null) },
        { type: "separator" },
        { label: "Toggle Developer Tools", accelerator: kb("toggleDevTools", process.platform === "darwin" ? "Alt+Cmd+I" : "Ctrl+Shift+I"), click: () => { const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]; if (win) win.webContents.toggleDevTools(); } },
      ],
    },
    {
      id: "menu-git", label: "Git", submenu: [
        { label: "Refresh Status", accelerator: kb("gitRefresh", "CmdOrCtrl+Shift+G"), click: () => sendToRenderer("git:refresh", null) },
        { type: "separator" },
        { label: "Commit…", accelerator: kb("gitCommit", "CmdOrCtrl+Enter"), click: () => sendToRenderer("git:commit", null) },
        { label: "Commit All & Push", click: () => sendToRenderer("git:commit", null) },
        { type: "separator" },
        { label: "Pull", click: () => sendToRenderer("git:pull", null) },
        { label: "Push", click: () => sendToRenderer("git:push", null) },
        { label: "Fetch", click: () => sendToRenderer("git:fetch", null) },
        { type: "separator" },
        { label: "View Diff (All)", click: () => sendToRenderer("git:diffAll", null) },
        { label: "Show Log", click: () => sendToRenderer("git:log", null) },
      ],
    },
    {
      id: "menu-terminal", label: "Terminal", submenu: [
        { label: "New Terminal", accelerator: kb("newTerminal", "Ctrl+`"), click: () => sendToRenderer("menu:newTerminal", null) },
        { label: "Split Terminal Right", accelerator: kb("splitTerminalRight", "Ctrl+Shift+5"), click: () => sendToRenderer("menu:splitTerminalRight", null) },
        { label: "Split Terminal Down", accelerator: kb("splitTerminalDown", "Ctrl+Shift+\\"), click: () => sendToRenderer("menu:splitTerminalDown", null) },
        { type: "separator" },
        { label: "Clear Terminal", accelerator: kb("clearTerminal", "Ctrl+K"), click: () => sendToRenderer("menu:clearTerminal", null) },
        { label: "Kill Terminal", click: () => sendToRenderer("menu:killTerminal", null) },
      ],
    },
    {
      // No accelerators on purpose — F5 / Ctrl+F5 belong to Browser refresh.
      id: "menu-run", label: "Run", submenu: [
        { label: "Run Auto-Detected Command", click: () => sendToRenderer("menu:runAuto", null) },
        { label: "Stop", click: () => sendToRenderer("menu:runStop", null) },
        { type: "separator" },
        { label: "Open Run & Debug Panel", click: () => sendToRenderer("menu:openRunPanel", null) },
        { label: "Debug Current File", click: () => sendToRenderer("menu:debugCurrent", null) },
      ],
    },
    {
      id: "menu-storage", label: "Storage", submenu: [
        { label: "Open Main Storage Folder", click: async () => {
          // Open the storage ROOT — it lists all project folders
          const root = ensureStoreRoot();
          try { await shell.openPath(root); } catch (e) { dialog.showErrorBox("Error", String(e)); }
        }},
        { type: "separator" },
        { label: "Current Project Storage…", enabled: false },
        { label: "Reveal Project Storage Folder", click: async () => {
          const rp = lastProjectPath;
          if (!rp) { dialog.showMessageBox({ type: "info", message: "No project open", detail: "Open a project first to reveal its storage." }); return; }
          const info = getStorageInfo(rp);
          const target = info?.storeDir || getProjectStoreDir(rp);
          try { if (target && fs.existsSync(target)) await shell.openPath(target); else dialog.showMessageBox({ type: "info", message: "No storage yet", detail: `Storage will be created at:\n${target}` }); } catch (e) { dialog.showErrorBox("Error", String(e)); }
        }},
        { label: "Show Storage Info", click: async () => {
          const rp = lastProjectPath;
          if (!rp) { dialog.showMessageBox({ type: "info", message: "No project open" }); return; }
          const info = getStorageInfo(rp);
          if (!info) { dialog.showErrorBox("Error", "Cannot get storage info"); return; }
          const detail = `Project: ${rp}\nStore: ${info.storeDir}\n\nPin: ${info.pinExists ? "yes" : "no"}  Tabs: ${info.tabsExists ? "yes" : "no"}  Canvas: ${info.canvasExists ? "yes" : "no"}\nDeletes go to OS Recycle Bin.\n\n(App memory: userData/projects — not in project folder)`;
          dialog.showMessageBox({ type: "info", message: "Project Storage — App Memory", detail });
        }},
        { type: "separator" },
        { label: "Clear Pin Config", click: async () => {
          const rp = lastProjectPath;
          if (!rp) return;
          const { response } = await dialog.showMessageBox({ type: "question", buttons: ["Cancel", "Clear"], defaultId: 1, cancelId: 0, message: "Clear pinned folders for this project?" });
          if (response !== 1) return;
          memPinCache.delete(rp);
          try { fs.unlinkSync(path.join(getProjectStoreDir(rp), "pinconfig.json")); } catch {}
          try { fs.rmSync(path.join(rp, ".project_config", ".pinconfig"), { force: true }); } catch {}
          dialog.showMessageBox({ type: "info", message: "Pin config cleared (app memory)" });
          try { rebuildMenu(); } catch {}
        }},
        { label: "Clear Tabs (Open Editors)", click: async () => {
          const rp = lastProjectPath;
          if (!rp) return;
          const { response } = await dialog.showMessageBox({ type: "question", buttons: ["Cancel", "Clear"], defaultId: 1, cancelId: 0, message: "Clear saved tabs for this project?" });
          if (response !== 1) return;
          memTabsCache.delete(rp);
          try { fs.unlinkSync(path.join(getProjectStoreDir(rp), "tabs.json")); } catch {}
          try { fs.rmSync(path.join(rp, ".project_config", "tabs.json"), { force: true }); } catch {}
          dialog.showMessageBox({ type: "info", message: "Tabs cleared (app memory)" });
        }},
        { label: "Clear Canvas Layout", click: async () => {
          const rp = lastProjectPath;
          if (!rp) return;
          const { response } = await dialog.showMessageBox({ type: "question", buttons: ["Cancel", "Clear"], defaultId: 1, cancelId: 0, message: "Clear canvas layout for this project?" });
          if (response !== 1) return;
          memCanvasCache.delete(rp);
          try { fs.unlinkSync(path.join(getProjectStoreDir(rp), "canvas-layout.json")); } catch {}
          try { fs.rmSync(path.join(rp, ".canvas", "layout.json"), { force: true }); } catch {}
          dialog.showMessageBox({ type: "info", message: "Canvas layout cleared" });
        }},
        { type: "separator" },
        { label: "Clear All Project Data…", click: async () => {
          const rp = lastProjectPath;
          if (!rp) { dialog.showMessageBox({ type: "info", message: "No project open" }); return; }
          const { response } = await dialog.showMessageBox({ type: "warning", buttons: ["Cancel", "Clear All"], defaultId: 1, cancelId: 0, message: "Clear ALL data for this project?", detail: `Project: ${rp}\n\nThis deletes pin config, tabs and canvas layout from app memory (userData/projects). Project files are NOT deleted.\n\nLegacy .project_config / .canvas / .bin / .trash in project folder will also be removed.` });
          if (response !== 1) return;
          try {
            memPinCache.delete(rp); memTabsCache.delete(rp); memCanvasCache.delete(rp);
            const storeDir = getProjectStoreDir(rp);
            if (storeDir && fs.existsSync(storeDir)) fs.rmSync(storeDir, { recursive: true, force: true });
            try { fs.rmSync(path.join(rp, ".project_config"), { recursive: true, force: true }); } catch {}
            try { fs.rmSync(path.join(rp, ".canvas"), { recursive: true, force: true }); } catch {}
            try { fs.rmSync(path.join(rp, ".trash"), { recursive: true, force: true }); } catch {}
            try { fs.rmSync(path.join(rp, ".bin"), { recursive: true, force: true }); } catch {}
            dialog.showMessageBox({ type: "info", message: "All project data cleared" });
          } catch (e) { dialog.showErrorBox("Error", String(e)); }
        }},
        { type: "separator" },
        { label: "Global Storage…", enabled: false },
        { label: "Clear All Projects Data…", click: async () => {
          const { response } = await dialog.showMessageBox({ type: "warning", buttons: ["Cancel", "Clear Everything"], defaultId: 1, cancelId: 0, message: "Clear data for ALL projects?", detail: "This deletes every project's pin, tabs and canvas from app memory (userData/projects). Project files are NOT deleted. This cannot be undone." });
          if (response !== 1) return;
          try {
            const root = getProjectStoreRoot();
            if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
            memPinCache.clear(); memTabsCache.clear(); memCanvasCache.clear();
            dialog.showMessageBox({ type: "info", message: "All projects storage cleared" });
          } catch (e) { dialog.showErrorBox("Error", String(e)); }
        }},
      ],
    },
    { label: "Settings", accelerator: kb("settings", "CmdOrCtrl+,"), click: openSettingsWindow },
    {
      label: "Window", submenu: [
        { label: "Minimize", accelerator: "CmdOrCtrl+M", role: "minimize" },
        { label: "Zoom", role: "zoom" },
        { type: "separator" },
        { label: "Reset Window Layout", click: () => sendToRenderer("menu:resetLayout", null) },
        { type: "separator" },
        { label: "Close Window", role: "close" },
      ],
    },
    {
      label: "Help", submenu: [
        { label: "About Idiot Box", click: () => {
            const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
            if (win) dialog.showMessageBox(win, {
              type: "info",
              title: "About Idiot Box",
              message: `Idiot Box v${app.getVersion()}`,
              detail: "A fast, modern and lightweight code editor crafted for developers.\nDesigned to be simple, powerful and extensible.\n\n© 2026 TheWonderlandStudio\nhttps://github.com/TheWonderlandStudio/Idiot_Box\nhttps://discord.gg/Z9DynuSxRY",
              buttons: ["OK", "View on GitHub", "Join Discord"],
              defaultId: 0,
            }).then(({ response }) => { if (response === 1) shell.openExternal("https://github.com/TheWonderlandStudio/Idiot_Box"); if (response === 2) shell.openExternal("https://discord.gg/Z9DynuSxRY"); });
          } },
        { label: "Check for Updates…", click: async () => {
            const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
            if (!win) return;
            // Store build: updates come from the Microsoft Store — don't run a GitHub check.
            if (isStoreBuild()) {
              try { dialog.showMessageBox(win, { type: "info", title: "Updates", message: "Updates are managed by Microsoft Store", detail: "Open Microsoft Store → Library → Get updates to update Idiot Box.", buttons: ["OK"] }); } catch {}
              return;
            }
            try {
              // tell renderer this is a manual check so "You're up to date" shows in-app (not auto)
              try { win.webContents.send("updater:manualCheck"); } catch {}
              await checkForUpdatesViaGitHub(win);
              // in-app popup via updater:* events (UpdaterBanner + nav button), no system dialog
            } catch (e) {
              console.warn("[updater] manual check failed", e.message);
              try { win.webContents.send("updater:error", String(e.message || e)); } catch {}
            }
          }},
        { label: "View Releases", click: () => shell.openExternal("https://github.com/TheWonderlandStudio/Idiot_Box/releases") },
        { label: "Privacy Policy", click: () => shell.openExternal("https://thewonderlandstudio.github.io/Idiot_Box/privacy.html") },
        { type: "separator" },
        // Label and action now match — opens Settings ▸ Keybindings.
        // It used to open the Command Palette on "CmdOrCtrl+K CmdOrCtrl+S",
        // which (a) Electron 43 chords cannot parse (binding drop) and
        // (b) duplicated View ▸ Command Palette….
        { label: "Keyboard Shortcuts", click: () => openSettingsWindow("keybindings") },
        { label: "Toggle Developer Tools", click: () => { const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]; if (win) win.webContents.toggleDevTools(); } },
        { type: "separator" },
        { label: "Report Issue", click: () => shell.openExternal("https://github.com/TheWonderlandStudio/Idiot_Box/issues") },
        { label: "View on GitHub", click: () => shell.openExternal("https://github.com/TheWonderlandStudio/Idiot_Box") },
        { label: "Join Discord", click: () => shell.openExternal("https://discord.gg/Z9DynuSxRY") },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

// ─── Main window ──────────────────────────────────────────────────────────────
function createWindow() {
  // A new window → the renderer becomes ready again (pending OS files stay queued until then).
  osFilesRendererReady = false;
  let winState = { width: 1280, height: 720 };
  let wasMaximized = false;
  try {
    const s = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    if (s.window) {
      const w = parseInt(s.window.width, 10);
      const h = parseInt(s.window.height, 10);
      const x = s.window.x != null ? parseInt(s.window.x, 10) : undefined;
      const y = s.window.y != null ? parseInt(s.window.y, 10) : undefined;
      winState = {
        width: Number.isFinite(w) && w >= 640 ? Math.min(w, 3000) : 1280,
        height: Number.isFinite(h) && h >= 480 ? Math.min(h, 2000) : 720,
        ...(Number.isFinite(x) ? { x } : {}),
        ...(Number.isFinite(y) ? { y } : {}),
      };
      wasMaximized = !!s.window.maximized;
    }
  } catch {}

  const win = new BrowserWindow({
    ...winState,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: "#0d0d0d",
    titleBarStyle: "hidden",
    icon: getAppIcon(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload-bundle.cjs"),
      contextIsolation: true, nodeIntegration: false, webviewTag: true,
      plugins: true,
      // CSP hardening — never relax these for app shell windows.
      // (sandbox stays off: the preload bridge needs Node in main world;
      // isolation comes from contextIsolation + CSP + navigation guards.)
      webSecurity: true, allowRunningInsecureContent: false,
      experimentalFeatures: false, enableWebSQL: false,
    },
  });
  win.setMenuBarVisibility(false);
  setupTitlebarAndAttachToWindow(win).catch((error) => {
    console.warn("[main] custom titlebar setup failed:", error?.message || error);
  });

  // Ensure window is not off-screen after display config change
  try {
    const { screen } = require("electron");
    const bounds = win.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const inArea = bounds.x >= area.x - 100 && bounds.x <= area.x + area.width - 100 &&
                   bounds.y >= area.y - 100 && bounds.y <= area.y + area.height - 100;
    if (!inArea) win.center();
  } catch {}

  win.webContents.setBackgroundThrottling(false);

  // ── Navigation isolation guard: main window must never navigate away from IDE ──
  // All http/https/localhost/redirects/window.location/target="_blank" stay in their own view.
  const safeForward = (url) => {
    if (!url) return;
    try {
      const js = `window.dispatchEvent(new CustomEvent("add-browser-panel", {detail:{url: ${JSON.stringify(url)} }}))`;
      win.webContents.executeJavaScript(js).catch(()=>{});
    } catch {}
    try { win.webContents.send("add-browser-panel", { url }); } catch {}
  };
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) {
      event.preventDefault();
      if (/^(https?:|ibx-file:|idiotbox:|view-source:)/i.test(url) || url.startsWith("localhost") || /^\d+\.\d+\.\d+\.\d+/.test(url) || /^[^\s]+\.[^\s]+/.test(url)) {
        safeForward(url);
      } else {
        safeForward(url);
      }
    }
  });
  win.webContents.setWindowOpenHandler(({ url, features }) => {
    if (url && url.includes("popout.html")) {
      const preloadPath = path.join(__dirname, "../preload/preload-bundle.cjs");
      const opts = {
        title: "Idiot Box",
        autoHideMenuBar: true,
        backgroundColor: "#0d0d0d",
        resizable: true,
        minimizable: true,
        maximizable: true,
        fullscreenable: false,
        movable: true,
        webPreferences: {
          preload: preloadPath,
          webviewTag: true,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
          plugins: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
        },
      };
      try {
        const map = {};
        String(features || "").split(",").forEach((kv) => {
          const [k, v] = kv.split("=");
          if (k && v) map[k.trim()] = parseInt(v, 10);
        });
        if (Number.isFinite(map.width)) opts.width = Math.max(300, map.width);
        if (Number.isFinite(map.height)) opts.height = Math.max(200, map.height);
        if (Number.isFinite(map.left)) opts.x = map.left;
        if (Number.isFinite(map.top)) opts.y = map.top;
      } catch { /* default size */ }
      return { action: "allow", overrideBrowserWindowOptions: opts };
    }
    if (url && !url.startsWith("file://") && !url.startsWith("about:blank")) {
      safeForward(url);
    }
    return { action: "deny" };
  });

  // ── Apply persisted UI zoom (View → UI Size) ───────────────────────────
  try {
    const iz = getUiZoomFactor();
    if (iz !== 1) win.webContents.setZoomFactor(iz);
  } catch {}

  // ── Ctrl+Tab / Ctrl+Shift+Tab → cycle open editor file tabs ─────────────
  // Some focused surfaces claim this chord before it reaches the renderer's
  // keydown listeners, so capture it here and forward the direction to the UI.
  win.webContents.on("before-input-event", (event, input) => {
    try {
      if (!input || input.type !== "keyDown") return;
      if (!(input.control || input.meta) || input.alt) return;
      if (String(input.key || "") !== "Tab" && String(input.code || "") !== "Tab") return;
      event.preventDefault();
      win.webContents.send("menu:cycleEditorTab", { direction: input.shift ? -1 : 1 });
    } catch {}
  });

  // ── Browser guest shortcuts → forward to the owning tab ────────────────────
  // Guest page keys never reach the host, so webview shortcuts are
  // captured here and sent to the host window. The renderer (BrowserPanel)
  // matches wcId and runs it only in that tab (other tabs ignore it).
  // Zoom keys are NOT forwarded — View menu accelerators handle UI zoom while
  // the guest keeps its own content zoom.
  const handleGuestBrowserShortcuts = (guestWc, hostWin) => (event, input) => {
    try {
      if (!input || input.type !== "keyDown") return;
      const isCtrl = !!(input.control || input.meta);
      const key = String(input.key || "").toLowerCase();
      // Ctrl+Tab while a browser/webview panel is focused still cycles the
      // host window's editor tabs.
      if (isCtrl && !input.alt && key === "tab") {
        try { event.preventDefault(); } catch {}
        if (hostWin && !hostWin.isDestroyed()) {
          try { hostWin.webContents.send("menu:cycleEditorTab", { direction: input.shift ? -1 : 1 }); } catch {}
        }
        return;
      }
      let action = null;
      if (key === "f12" && !isCtrl && !input.shift && !input.alt) action = "devtools";
      else if (key === "f5" && !isCtrl && !input.shift && !input.alt) action = "reload";
      else if (isCtrl && !input.shift && !input.alt) {
        if (key === "r") action = "reload";
        else if (key === "f") action = "find";
        else if (key === "l") action = "focusUrl";
      } else if (!isCtrl && !input.shift && input.alt) {
        if (key === "arrowleft" || key === "left") action = "back";
        else if (key === "arrowright" || key === "right") action = "forward";
      }
      if (!action) return;
      try { event.preventDefault(); } catch {}
      if (!hostWin || hostWin.isDestroyed()) return;
      let wcId = null;
      try { wcId = guestWc.id; } catch {}
      try { hostWin.webContents.send("browser:shortcut", { action, wcId }); } catch {}
    } catch {}
  };

  // Register every browser webview as a chrome.tabs tab
  win.webContents.on("did-attach-webview", (_e, wc) => {
    lastGuestWc = wc; lastGuestWin = win;
    try { browserRegistry.add(wc, win); } catch {}
    try { chromeExt?.addTab(wc, win); } catch {}
    wc.on("did-navigate", () => { try { chromeExt?.selectTab(wc); } catch {} });
    wc.on("focus",       () => { try { chromeExt?.selectTab(wc); } catch {} });
    try { wc.on("before-input-event", handleGuestBrowserShortcuts(wc, win)); } catch {}
    const pending = pendingCreateTabs.shift();
    if (pending) pending.resolve([wc, win]);
  });

  // Lightweight console forwarding — only log warnings/errors to main console
  win.webContents.on("console-message", (...args) => {
    let level, message, line, sourceId;
    if (args.length === 2 && args[1] && typeof args[1] === "object") {
      ({ level, message, lineNumber: line, sourceId } = args[1]);
    } else {
      [, level, message, line, sourceId] = args;
    }
    if (level >= 2) {
      console.warn(`[renderer:${level}] ${message} (${sourceId}:${line})`);
    }
  });

  // Load first, show when ready — prevents white flash and ensures correct restore bounds
  win.loadFile(path.join(__dirname, "../renderer/index.html"));

  win.once("ready-to-show", () => {
    try {
      if (wasMaximized) win.maximize();
    } catch {}
    if (!win.isDestroyed()) win.show();
    // Workaround for Windows restore-down flicker — force a layout pass after show
    setTimeout(() => {
      try {
        if (!win.isDestroyed()) win.webContents.invalidate();
      } catch {}
    }, 100);
  });

  // Gracefully handle maximize / unmaximize / restore without crashing layout
  const safeInvalidate = () => {
    try {
      if (!win.isDestroyed()) win.webContents.invalidate();
      // Notify renderer to re-flow flexlayout after window state change
      win.webContents.send("window:stateChanged", { maximized: win.isMaximized() });
    } catch {}
  };
  win.on("maximize", safeInvalidate);
  win.on("unmaximize", safeInvalidate);
  win.on("restore", safeInvalidate);
  win.on("resize", () => {
    // Debounced invalidate to avoid flood during drag-resize
    clearTimeout(win._resizeTimer);
    win._resizeTimer = setTimeout(safeInvalidate, 120);
  });

  // Save session on close — use normal bounds when maximized so restore-down is correct size
  win.on("close", async () => {
    try {
      let bounds;
      let maximized = false;
      try { maximized = win.isMaximized(); } catch {}
      try {
        if (maximized && typeof win.getNormalBounds === "function") {
          bounds = win.getNormalBounds();
        } else {
          bounds = win.getBounds();
        }
      } catch {
        bounds = win.getBounds();
      }
      let layout = null;
      try { layout = await win.webContents.executeJavaScript("window.__getLayoutJSON()"); } catch {}
      // Sanitize bounds — never save 0 or fullscreen-sized normal bounds that would make restore-down cover screen
      const sane = {
        width: Math.max(640, Math.min(bounds.width || 1280, 3000)),
        height: Math.max(480, Math.min(bounds.height || 720, 2000)),
        x: bounds.x,
        y: bounds.y,
        maximized,
      };
      const data = { window: sane, layout };
      fs.writeFileSync(SESSION_FILE, JSON.stringify(data, null, 2));
    } catch {}
  });

  // ── Auto Updater ───────────────────────────────────────────────────────
  try { setupAutoUpdater(win); } catch (e) { console.warn("[updater] setup error", e.message); }
}

app.whenReady().then(async () => {
  // NOTE: there is no app.setIcon() call here — that API does not exist in Electron
  // (typeof === "undefined"). The dev taskbar icon comes from the stamped
  // electron.exe (tools/stamp-dev-icon.cjs); in packaged builds from the exe icon
  // + installer shortcut. The window `icon` option is for Alt-Tab/titlebar.
  
  // ─── Popout windows use Electron's native frame; keep their content active
  // while the main IDE window is in the background.
  try {
    app.on("browser-window-created", (_ev, bw) => {
      try {
        const wc = bw?.webContents;
        if (!wc) return;
        const keepPopoutActive = () => {
          try {
            const u = wc.getURL?.() || "";
            if (u && u.includes("popout.html")) {
              try { bw.webContents.setBackgroundThrottling(false); } catch {}
            }
          } catch {}
        };
        wc.once("did-finish-load", keepPopoutActive);
        keepPopoutActive();
      } catch {}
    });
  } catch {}
  // ─── Content-Security-Policy — header enforcement for file:// app shell ──
  // Must run BEFORE any BrowserWindow loads. Guest <webview> / ibx-file
  // content is intentionally excluded (see electron/main/csp.js).
  try { if (typeof setupCsp === "function") setupCsp(session.defaultSession); } catch (e) { console.warn("[csp] setup failed:", e?.message || e); }
  if (ElectronChromeExtensions) {
    try { ElectronChromeExtensions.handleCRXProtocol(session.defaultSession); } catch (e) { console.warn("[electron-chrome-extensions] handleCRXProtocol failed:", e.message); }
  }
  // NOTE: no extra fallback is registered for iconless extensions.
  // There used to be a webRequest.onBeforeRequest({ urls: ["crx://extension-icon/*"] })
  // here that failed on every launch —
  //   [main] ext icon fallback failed: Invalid url pattern crx://…: Wrong scheme type
  // because Electron's webRequest URL filters never match custom schemes
  // (only http/https/file/ftp/ws/wss/blob/data), so the binding never
  // registered. It is not needed either: on icon load failure electron-chrome-extensions
  // renders a styled letter tile via .action.no-icon + data-letter
  // (browser-action.js `img.onerror`), which distinguishes per extension
  // better than the app logo.
  // ── Extension popup anchor relay ───────────────────────────────────────
  // The renderer reports the clicked <browser-action> button rect (true CSS
  // px in its own window) before the library positions the popup. The
  // library's own math can't account for UI zoom / popout windows / DPI, so
  // the popup-created handler below places the window from this anchor.
  const pendingPopupAnchors = []; // { winId, rect, t }
  ipcMain.handle("ext:popupAnchor", (e, a) => {
    try {
      const w = BrowserWindow.fromWebContents(e.sender);
      pendingPopupAnchors.push({ winId: w ? w.id : null, rect: a || {}, t: Date.now() });
      while (pendingPopupAnchors.length > 8) pendingPopupAnchors.shift();
    } catch {}
    return true;
  });

  // Place an extension popup exactly under its toolbar button (Chrome style:
  // below the button, right-aligned), clamped inside the owning window's
  // content bounds. First call consumes a fresh relayed anchor and stores it
  // on the window; later calls (resize/settle) reuse the stored anchor.
  // Returns false when no anchor is available.
  function placePopupFromAnchor(pwin) {
    try {
      if (!pwin || pwin.isDestroyed()) return false;
      let anchor = pwin._ibxAnchor || null;
      if (!anchor) {
        const now = Date.now();
        for (let i = pendingPopupAnchors.length - 1; i >= 0; i--) {
          const p = pendingPopupAnchors[i];
          if (now - p.t > 3000) { pendingPopupAnchors.splice(i, 1); continue; }
          const w = p.winId ? BrowserWindow.fromId(p.winId) : null;
          if (w && !w.isDestroyed()) { pendingPopupAnchors.splice(i, 1); anchor = { win: w, rect: p.rect }; break; }
        }
        if (!anchor) return false;
        try { pwin._ibxAnchor = anchor; } catch {}
      } else if (!anchor.win || anchor.win.isDestroyed()) return false;
      const target = anchor.win;
      try { if (typeof pwin.getParentWindow === "function" && pwin.getParentWindow() !== target) pwin.setParentWindow(target); } catch {}
      let z = 1;
      try { if (target.webContents && typeof target.webContents.getZoomFactor === "function") z = target.webContents.getZoomFactor() || 1; } catch {}
      const cb = target.getContentBounds();
      const r = anchor.rect || {};
      const ax = cb.x + (Number(r.x) || 0) * z;
      const ay = cb.y + (Number(r.y) || 0) * z;
      const aw = (Number(r.width) || 0) * z;
      const ah = (Number(r.height) || 0) * z;
      const wb = pwin.getBounds();
      let x = Math.round(ax + aw - wb.width);
      let y = Math.round(ay + ah + 5);
      x = Math.max(Math.round(cb.x + 4), Math.min(x, Math.round(cb.x + cb.width - wb.width - 4)));
      if (y + wb.height > cb.y + cb.height - 4) y = Math.round(ay - wb.height - 5);
      y = Math.max(Math.round(cb.y + 4), y);
      // Only touch bounds when they actually change — otherwise our own
      // move/resize listeners would ping-pong with the library's.
      if (x !== wb.x || y !== wb.y) pwin.setBounds({ ...wb, x, y });
      return true;
    } catch { return false; }
  }

  if (ElectronChromeExtensions) {
  chromeExt = new ElectronChromeExtensions({
    license: "GPL-3.0",
    session: session.defaultSession,
    async createTab(details) {
      const url = details.url || "about:blank";
      const result = await new Promise((resolve) => {
        pendingCreateTabs.push({ url, resolve });
        sendToRenderer("chrome:createTab", url);
        setTimeout(() => resolve([lastGuestWc, lastGuestWin]), 4000);
      });
      return result;
    },
  });

  // Keep browser-action popup windows inside the app window so they don't
  // overlap the window's edges or the webview's right-side scrollbar, and
  // hold them hidden until the content size settles so they don't visibly
  // flicker/grow while loading.
  chromeExt.on("browser-action-popup-created", (popup) => {
    const pwin = popup?.browserWindow;
    const parent = popup?.parent;
    if (!pwin || !parent) return;

    let settleTimer = null;
    let settleShown = false;
    let suppressShow = true;
    let contentLoaded = false;

    const clamp = () => {
      try {
        if (pwin.isDestroyed() || parent.isDestroyed()) return;
        const pb = parent.getContentBounds();
        const wb = pwin.getBounds();
        const x = Math.max(pb.x, Math.min(wb.x, pb.x + pb.width - wb.width));
        const y = Math.max(pb.y, Math.min(wb.y, pb.y + pb.height - wb.height));
        if (x !== wb.x || y !== wb.y) pwin.setBounds({ ...wb, x, y });
      } catch {}
    };

    const showSettled = () => {
      if (settleShown || pwin.isDestroyed() || parent.isDestroyed()) return;
      settleShown = true;
      suppressShow = false;
      // Prefer exact anchor placement (renderer-reported button rect, zoom/DPI
      // aware); fall back to the bounds clamp when no anchor arrived.
      if (!placePopupFromAnchor(pwin)) clamp();
      pwin.show();
    };

    const kickSettle = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(showSettled, 120);
    };

    const onLayoutChange = () => { if (!placePopupFromAnchor(pwin)) clamp(); kickSettle(); };

    // Hide the initial premature show (library shows on first preferred-size-changed)
    pwin.on("show", () => {
      if (suppressShow) { try { pwin.hide(); } catch {} }
      if (!settleShown) kickSettle();
    });

    // Wait for content to fully load, then wait for size to stabilize
    pwin.webContents.on("did-finish-load", () => {
      contentLoaded = true;
      if (!settleShown) kickSettle();
    });

    // Also track resize/move for any post-load adjustments
    pwin.on("resize", onLayoutChange);
    pwin.on("move", onLayoutChange);
    if (typeof popup.on === "function") {
      popup.on("resized", onLayoutChange);
      popup.on("moved", onLayoutChange);
    }

    // Safety net: show anyway after 1s
    setTimeout(showSettled, 1000);
  });
  } // end if (ElectronChromeExtensions)

  loadChromeExtensions();
  const PP_FILE_MIME = {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".cjs": "text/javascript",
    ".json": "application/json",
    ".html": "text/html",
    ".css": "text/css",
    ".map": "application/json",
    ".wasm": "application/wasm",
    ".txt": "text/plain",
    ".md": "text/plain",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".gif": "image/gif",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
  };
  protocol.handle("ibx-file", async (request) => {
    try {
      const referrer = request.referrer || "";
      if (referrer.startsWith("http:") || referrer.startsWith("https:")) {
        // Block external untrusted website origins from accessing local filesystem
        const refUrl = new URL(referrer);
        if (refUrl.hostname !== "localhost" && refUrl.hostname !== "127.0.0.1") {
          return new Response("Access Denied", { status: 403 });
        }
      }
      const url = new URL(request.url);
      const filePath = decodeURIComponent(url.pathname.replace(/^\/([A-Za-z]):/, (_m, d) => d.toUpperCase() + ":"));
      const normPath = path.normalize(filePath);
      if (!fs.existsSync(normPath)) {
        return new Response("Not found", { status: 404 });
      }
      const res = await electronNet.fetch(pathToFileURL(normPath).toString());
      const headers = new Headers(res.headers);
      if (referrer.startsWith("file:") || referrer.startsWith("ibx-file:")) {
        headers.set("Access-Control-Allow-Origin", "*");
      } else {
        headers.set("Access-Control-Allow-Origin", "null");
      }
      headers.set("Content-Type", PP_FILE_MIME[path.extname(normPath).toLowerCase()] || "application/octet-stream");
      // MIME-confusion hardening. NOTE: no CSP header here on purpose —
      // ibx-file serves *user project content* for Browser <webview> previews
      // and srcDoc <base> assets; stamping the app-shell CSP would break
      // legitimate user pages (CDN scripts, inline handlers). Guest isolation
      // relies on <webview> process separation + preview iframe sandbox.
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(res.body, { status: res.status, headers });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
  // Internal app pages (idiotbox://extensions + same-origin JSON API).
  try {
    const { registerIbxPages } = require("./ibx-pages");
    registerIbxPages({
      protocol,
      api: {
        listExtensions: async () => ({ ok: true, extensions: listChromeExtensions() }),
        getDetails: async (id) => {
          const ext = listChromeExtensions().find((e) => e.id === id);
          return ext ? { ok: true, details: ext } : { ok: false, error: "Not found: " + id };
        },
        setEnabled: async (id, on) => setChromeExtensionEnabled(id, on),
        uninstall: async (id) => removeChromeExtension(id),
        loadUnpacked: async () => loadUnpackedChromeExtension(),
        reloadAll: async () => reloadChromeExtensions(),
      },
    });
  } catch (err) { console.warn("[ibx-pages] registration failed:", err && err.message); }
  getShell();
  rebuildMenu();
  try { setupJumpList(); } catch (e) { console.warn("[jump-list] cold-start setup failed:", e && e.message); }
  // Cold start via a taskbar task: queue it until the renderer is ready.
  try {
    const jumpAction = findJumpListAction(process.argv);
    if (jumpAction && jumpAction !== "new-window") pendingJumpListAction = jumpAction;
  } catch {}
  createWindow();
  if (ipcInvoke) {
    try {
      ipcInvoke.setSenderProvider(() => {
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
        const main = wins.find((w) => {
          const u = w.webContents?.getURL?.() || "";
          return !u.includes("popout.html") && !u.includes("settings.html");
        });
        return (main || wins[0]) ? (main || wins[0]).webContents : null;
      });
    } catch (e) { console.warn("[mcp] sender provider failed:", e.message); }
  }
  if (mcpServer && typeof mcpServer.startMcpServer === "function") {
    mcpServer.startMcpServer({
      invoke: ipcInvoke ? ipcInvoke.invoke : null,
      listChannels: ipcInvoke ? ipcInvoke.listChannels : null,
      getProjectPath: () => lastProjectPath,
      userDataPath: () => app.getPath("userData"),
      version: app.getVersion(),
      getTerminalBuffer: getTerminalBufferFor,
    }).catch((e) => console.warn("[mcp] start failed:", e && e.message));
  }
  // Cold start with files: `IdiotBox.exe file1.js file2.ts …` (Open With /
  // CLI) — the renderer pulls these pending files itself once ready.
  // A lock-loser instance skips this (it quits anyway).
  try { if (_ibxGotSingleLock) queueOsFiles(extractOsOpenFiles(process.argv)); } catch {}
  // Anonymous stats — install counter + 30s heartbeat (depends on the telemetry toggle)
  try { if (tracking && typeof tracking.start === "function") tracking.start({ app, readSettings }); }
  catch (e) { console.warn("[tracking] start failed:", e.message); }
  // Cold start via idiotbox://update (the app was closed, opened from the website button) —
  // run the protocol action after the window/updater settles.
  try {
    const startUrl = findProtocolUrlInArgs(process.argv);
    if (startUrl) setTimeout(() => { try { handleIbxProtocolUrl(startUrl); } catch {} }, 1500);
  } catch {}
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
app.on("will-quit", () => {
  if (mcpServer && typeof mcpServer.stopMcpServer === "function") {
    try { mcpServer.stopMcpServer(); } catch (e) { console.warn("[mcp] stop failed:", e && e.message); }
  }
});
