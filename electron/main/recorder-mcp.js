"use strict";

// Screen/tab recording tools for Idiot Box's MCP server.
//
// Two capture paths share one hidden recorder window:
//
//   screen / window / app  -> desktopCapturer source id + getUserMedia in the
//                             recorder window, encoded by MediaRecorder.
//   tab / browser          -> Chrome DevTools Protocol Page.startScreencast on
//                             the real browser panel; frames are drawn onto a
//                             canvas in the recorder window and encoded by the
//                             same MediaRecorder.
//
// No ffmpeg dependency is needed: Chromium encodes WebM (VP8/VP9) directly and
// chunks are appended to the output file as they arrive.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { BrowserWindow, desktopCapturer, ipcMain } = require("electron");
const browserRegistry = require("./browser-registry");

const MAX_DURATION_MS = 30 * 60 * 1000;

let active = null;
let lastRecording = null;
let recorderWindow = null;
let ipcBound = false;

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data && data.type === "Buffer" && Array.isArray(data.data)) return Buffer.from(data.data);
  return null;
}

function uniquePath(filePath) {
  if (!fs.existsSync(filePath)) return filePath;
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

function resolveOutputPath(requested, helpers) {
  let filePath;
  if (requested) {
    filePath = String(requested);
    if (!path.isAbsolute(filePath)) {
      const root = helpers && typeof helpers.getProjectPath === "function"
        ? helpers.getProjectPath()
        : null;
      filePath = path.resolve(root || process.cwd(), filePath);
    }
  } else {
    filePath = path.join(os.tmpdir(), `idiotbox-recording-${timestamp()}.webm`);
  }
  if (!/\.(webm|mkv|mp4)$/i.test(filePath)) filePath += ".webm";
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return uniquePath(filePath);
}

function normalizeTarget(options) {
  const raw = String(options.target || "").toLowerCase();
  if (raw === "app") return "window";
  if (raw === "browser" || raw === "tab" || raw === "screen" || raw === "window") return raw;
  if (options.tab != null) return "tab";
  if (options.sourceId) return String(options.sourceId).startsWith("screen:") ? "screen" : "window";
  return "screen";
}

// --- Hidden recorder window ---------------------------------------------

async function createRecorderWindow() {
  if (recorderWindow && !recorderWindow.isDestroyed()) return recorderWindow;

  const win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, "recorder-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      offscreen: false,
    },
  });

  try {
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
  } catch {}

  win.on("closed", () => {
    if (recorderWindow === win) recorderWindow = null;
  });

  await win.loadFile(path.join(__dirname, "recorder.html"));
  recorderWindow = win;
  return win;
}

function destroyRecorderWindow(rec) {
  const win = rec && rec.recorderWin;
  if (rec) rec.recorderWin = null;
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch {}
  }
  if (recorderWindow === win) recorderWindow = null;
}

function execInRecorder(win, method, args) {
  if (!win || win.isDestroyed()) throw new Error("The recorder window is not available.");
  const callArgs = (args || []).map((arg) => JSON.stringify(arg)).join(",");
  return win.webContents.executeJavaScript(`window.__recorder.${method}(${callArgs})`, true);
}

function bindIpc() {
  if (ipcBound) return;
  ipcBound = true;

  ipcMain.on("recorder:chunk", (event, data) => {
    try {
      const rec = active;
      if (!rec || !rec.recorderWin || rec.recorderWin.isDestroyed()) return;
      if (event.sender !== rec.recorderWin.webContents) return;
      const buffer = toBuffer(data);
      if (!buffer || !buffer.length) return;
      rec.bytes += buffer.length;
      try { rec.stream.write(buffer); } catch (err) { rec.error = err; }
    } catch {}
  });

  ipcMain.on("recorder:error", (event, message) => {
    try {
      const rec = active;
      if (!rec || !rec.recorderWin || rec.recorderWin.isDestroyed()) return;
      if (event.sender !== rec.recorderWin.webContents) return;
      rec.error = new Error(String(message || "Recorder error"));
    } catch {}
  });

  ipcMain.on("recorder:stopped", (event, info) => {
    try {
      const rec = active;
      if (!rec || !rec.recorderWin || rec.recorderWin.isDestroyed()) return;
      if (event.sender !== rec.recorderWin.webContents) return;
      if (typeof rec.resolveStopped === "function") rec.resolveStopped(info || {});
    } catch {}
  });
}

// --- Capture sources ----------------------------------------------------

async function listDesktopSources() {
  try {
    const sources = await desktopCapturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false,
    });
    return sources.map((source) => ({
      id: source.id,
      name: String(source.name || "").slice(0, 140),
      type: source.id.startsWith("screen:") ? "screen" : "window",
      display: source.display_id || undefined,
    }));
  } catch (err) {
    throw new Error(
      `Could not list capture sources: ${err.message}. ` +
      "On macOS allow Screen Recording for Idiot Box, then try again."
    );
  }
}

async function pickSource(options) {
  const sources = await listDesktopSources();
  const target = normalizeTarget(options);

  if (options.sourceId) {
    const hit = sources.find((source) => source.id === String(options.sourceId));
    if (!hit) throw new Error(`Unknown source id "${options.sourceId}". Call record sources.`);
    return hit;
  }

  const pool = sources.filter((source) => source.type === target);
  if (!pool.length) {
    throw new Error(
      `No ${target} sources are available. On macOS allow Screen Recording for Idiot Box.`
    );
  }

  if (options.display != null) {
    const wanted = String(options.display);
    const byDisplay = pool.find((source) => String(source.display) === wanted);
    if (byDisplay) return byDisplay;
    throw new Error(`No ${target} with display ${options.display}. Call record sources.`);
  }

  const matchText = options.name || options.app;
  if (matchText) {
    const needle = String(matchText).toLowerCase();
    const matches = pool.filter((source) => source.name.toLowerCase().includes(needle));
    if (matches.length === 1) return matches[0];
    if (!matches.length) {
      throw new Error(`No ${target} matches "${matchText}". Call record sources.`);
    }
    const names = matches.slice(0, 8).map((source) => source.name).join(" | ");
    throw new Error(
      `"${matchText}" matches ${matches.length} ${target}s: ${names}. Pass sourceId.`
    );
  }

  // Primary screen first when the caller did not choose one.
  if (target === "screen") {
    const primary = pool.find((source) => source.display === "0") || pool[0];
    return primary;
  }
  return pool[0];
}

function tabOutputSize(page, options) {
  const dpr = clamp(page && page.dpr ? page.dpr : 1, 1, 2);
  const rawWidth = Math.max(2, Number(page && page.w) || 1280) * dpr;
  const rawHeight = Math.max(2, Number(page && page.h) || 720) * dpr;
  const maxWidth = clamp(options.width || 1920, 320, 3840);
  const maxHeight = clamp(options.height || 1080, 240, 2160);
  const scale = Math.min(1, maxWidth / rawWidth, maxHeight / rawHeight);
  return {
    width: Math.max(2, Math.round(rawWidth * scale)),
    height: Math.max(2, Math.round(rawHeight * scale)),
  };
}

// --- Tab capture (CDP screencast) ---------------------------------------

async function startTabCapture(rec, options) {
  const wc = browserRegistry.pick(options.tab);
  if (!wc) {
    throw new Error(
      options.tab != null
        ? `No browser panel with webContents id ${options.tab}. Call record sources for open tabs.`
        : "No browser panel is open. Call browser open first, or record a screen/window."
    );
  }

  const dbg = wc.debugger;
  if (!dbg) throw new Error("Electron's webContents debugger API is unavailable.");

  if (!dbg.isAttached()) {
    try {
      dbg.attach("1.3");
      rec.attachedByUs = true;
    } catch (err) {
      throw new Error(
        `Could not attach to browser tab ${wc.id}: ${err.message}. ` +
        "Close DevTools for that panel and try again."
      );
    }
  }

  try {
    await dbg.sendCommand("Page.enable");
  } catch (err) {
    throw new Error(`Could not initialize the browser tab: ${err.message}`);
  }

  let page = { w: 1280, h: 720, dpr: 1 };
  try {
    const { result } = await dbg.sendCommand("Runtime.evaluate", {
      expression: "({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })",
      returnByValue: true,
    });
    if (result && result.value) page = { ...page, ...result.value };
  } catch {}

  const size = tabOutputSize(page, options);
  const started = await execInRecorder(rec.recorderWin, "startCanvas", [{
    width: size.width,
    height: size.height,
    fps: clamp(Number(options.fps) || 15, 1, 60),
    bitrate: clamp(Number(options.bitrate) || 4000000, 250000, 50000000),
  }]);

  rec.mimeType = (started && started.mimeType) || "";
  rec.width = (started && started.width) || size.width;
  rec.height = (started && started.height) || size.height;
  rec.wc = wc;
  rec.tabId = wc.id;
  rec.dbg = dbg;
  rec.frames = 0;

  rec.screencastHandler = (_event, method, params) => {
    if (method !== "Page.screencastFrame") return;
    rec.frames += 1;
    if (params && params.data && rec.recorderWin && !rec.recorderWin.isDestroyed()) {
      try {
        rec.recorderWin.webContents.send(
          "recorder:frame",
          `data:image/jpeg;base64,${params.data}`
        );
      } catch {}
    }
    if (params && params.sessionId != null) {
      dbg.sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    }
  };

  dbg.on("message", rec.screencastHandler);

  try {
    await dbg.sendCommand("Page.startScreencast", {
      format: "jpeg",
      quality: clamp(Number(options.quality) || 80, 10, 100),
      maxWidth: rec.width,
      maxHeight: rec.height,
      everyNthFrame: 1,
    });
    rec.screencasting = true;
  } catch (err) {
    try { dbg.removeListener("message", rec.screencastHandler); } catch {}
    rec.screencastHandler = null;
    throw new Error(`Could not start tab recording: ${err.message}`);
  }
}

async function stopTabCapture(rec) {
  if (rec.screencasting && rec.dbg) {
    try { await rec.dbg.sendCommand("Page.stopScreencast"); } catch {}
    rec.screencasting = false;
  }
  if (rec.screencastHandler && rec.dbg) {
    try { rec.dbg.removeListener("message", rec.screencastHandler); } catch {}
    rec.screencastHandler = null;
  }
  if (rec.attachedByUs && rec.dbg) {
    try { rec.dbg.detach(); } catch {}
    rec.attachedByUs = false;
  }
}

// --- Desktop capture (screen / window / app) ----------------------------

async function startDesktopCapture(rec, options) {
  const source = await pickSource(options);
  const started = await execInRecorder(rec.recorderWin, "startDesktop", [{
    sourceId: source.id,
    fps: clamp(Number(options.fps) || 30, 1, 60),
    bitrate: clamp(Number(options.bitrate) || 4000000, 250000, 50000000),
    audio: Boolean(options.audio),
    width: options.width ? clamp(Number(options.width), 2, 3840) : undefined,
    height: options.height ? clamp(Number(options.height), 2, 2160) : undefined,
  }]);

  rec.mimeType = (started && started.mimeType) || "";
  rec.width = (started && started.width) || 0;
  rec.height = (started && started.height) || 0;
  rec.audio = Boolean(started && started.audio);
  rec.warning = (started && started.warning) || null;
  rec.sourceId = source.id;
  rec.sourceName = source.name;
}

// --- Lifecycle ----------------------------------------------------------

function endStream(stream) {
  return new Promise((resolve) => {
    if (!stream) return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try { stream.end(done); } catch { done(); }
    setTimeout(done, 4000);
  });
}

async function cleanupFailedStart(rec) {
  try { await stopTabCapture(rec); } catch {}
  try {
    await Promise.race([execInRecorder(rec.recorderWin, "stop", []), delay(5000)]);
  } catch {}
  await endStream(rec.stream);
  try { fs.unlinkSync(rec.filePath); } catch {}
  destroyRecorderWindow(rec);
  if (active === rec) active = null;
}

async function startRecording(options, helpers) {
  if (active) {
    throw new Error("A recording is already running. Call record stop or record cancel first.");
  }

  const target = normalizeTarget(options);

  // Reserve the slot synchronously so two concurrent MCP start calls cannot
  // race while the recorder window and capture source are being prepared.
  const rec = {
    target,
    filePath: "",
    stream: null,
    recorderWin: null,
    startedAt: Date.now(),
    bytes: 0,
    frames: 0,
    mimeType: "",
    width: 0,
    height: 0,
    audio: false,
    warning: null,
    error: null,
    mode: target === "tab" || target === "browser" ? "canvas" : "desktop",
  };
  active = rec;
  lastRecording = null;

  try {
    bindIpc();
    rec.recorderWin = await createRecorderWindow();
    rec.filePath = resolveOutputPath(options.output, helpers);
    rec.stream = fs.createWriteStream(rec.filePath);

    if (rec.mode === "canvas") {
      await startTabCapture(rec, options);
    } else {
      await startDesktopCapture(rec, options);
    }

    const duration = clamp(Number(options.durationMs) || 0, 0, MAX_DURATION_MS);
    if (duration > 0) {
      rec.timer = setTimeout(() => { stopRecording().catch(() => {}); }, duration);
    }

    return {
      recording: true,
      target: rec.target,
      mode: rec.mode,
      file: rec.filePath,
      mimeType: rec.mimeType,
      width: rec.width,
      height: rec.height,
      audio: rec.audio,
      source: rec.sourceName || undefined,
      tab: rec.tabId,
      warning: rec.warning || undefined,
      startedAt: new Date(rec.startedAt).toISOString(),
    };
  } catch (err) {
    await cleanupFailedStart(rec);
    throw err;
  }
}

async function stopRecording() {
  const rec = active;
  if (!rec) return { recording: false };
  if (rec.stopping) return rec.stopping;

  rec.stopping = (async () => {
    if (rec.timer) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }

    const stopped = new Promise((resolve) => { rec.resolveStopped = resolve; });

    try { await stopTabCapture(rec); } catch {}
    try {
      await Promise.race([execInRecorder(rec.recorderWin, "stop", []), delay(5000)]);
    } catch {}
    // The recorder page sends its final chunk before "recorder:stopped".
    await Promise.race([stopped, delay(3000)]);

    await endStream(rec.stream);
    // MediaRecorder usually picks WebM; keep the extension honest if a build
    // only offers MP4.
    if (rec.mimeType && /mp4/i.test(rec.mimeType) && /\.webm$/i.test(rec.filePath)) {
      const renamed = rec.filePath.replace(/\.webm$/i, ".mp4");
      try { fs.renameSync(rec.filePath, renamed); rec.filePath = renamed; } catch {}
    }
    destroyRecorderWindow(rec);
    if (active === rec) active = null;

    const result = {
      recording: false,
      stopped: true,
      file: rec.filePath,
      target: rec.target,
      mode: rec.mode,
      ms: Math.max(0, Date.now() - rec.startedAt),
      bytes: rec.bytes,
      frames: rec.frames,
      width: rec.width,
      height: rec.height,
      mimeType: rec.mimeType,
      audio: rec.audio,
      source: rec.sourceName || undefined,
      tab: rec.tabId,
      warning: rec.warning || undefined,
    };
    if (rec.error) result.error = String(rec.error.message || rec.error);
    lastRecording = result;
    return result;
  })();

  try {
    return await rec.stopping;
  } finally {
    rec.stopping = null;
  }
}

async function cancelRecording() {
  const rec = active;
  if (!rec) return { recording: false, cancelled: false };
  let result = null;
  try { result = await stopRecording(); } catch {}
  try { fs.unlinkSync(rec.filePath); } catch {}
  lastRecording = null;
  return {
    recording: false,
    cancelled: true,
    file: rec.filePath,
    ms: (result && result.ms) || Math.max(0, Date.now() - rec.startedAt),
  };
}

function recordingStatus() {
  if (!active) return { recording: false, last: lastRecording || undefined };
  return {
    recording: true,
    target: active.target,
    mode: active.mode,
    file: active.filePath,
    ms: Math.max(0, Date.now() - active.startedAt),
    bytes: active.bytes,
    frames: active.frames,
    width: active.width,
    height: active.height,
    mimeType: active.mimeType,
    audio: active.audio,
    source: active.sourceName || undefined,
    tab: active.tabId,
    warning: active.warning || undefined,
    error: active.error ? String(active.error.message || active.error) : undefined,
  };
}

async function listSources() {
  const desktop = await listDesktopSources();
  let tabs = [];
  try { tabs = browserRegistry.list(); } catch {}
  return {
    screens: desktop.filter((source) => source.type === "screen"),
    windows: desktop.filter((source) => source.type === "window").slice(0, 120),
    tabs: tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      url: tab.url,
      focused: tab.focused || undefined,
    })),
  };
}

function registerRecorderTools(server, helpers) {
  const { z, tool } = helpers;
  if (!server || !z || !tool) throw new Error("recorder tool helpers are incomplete");

  tool(server, "record", {
    description: "Screen recording: action sources|start|stop|status|cancel. target=tab|browser (browser panel), screen, window, or app (app=window). sources lists screens/windows/browser tabs. start: tab=<webContents id, omit for focused panel>; screen/window/app: sourceId from sources or name/app substring (display=screen index). Saves WebM (default temp dir; output=path). fps/bitrate/quality/audio/width/height/durationMs optional.",
    inputSchema: {
      action: z.enum(["sources", "start", "stop", "status", "cancel"]),
      target: z.enum(["tab", "browser", "screen", "window", "app"]).optional(),
      tab: z.number().optional(),
      sourceId: z.string().optional(),
      name: z.string().optional(),
      app: z.string().optional(),
      display: z.number().optional(),
      output: z.string().optional(),
      fps: z.number().optional(),
      bitrate: z.number().optional(),
      quality: z.number().optional(),
      audio: z.boolean().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      durationMs: z.number().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async (args) => {
    const options = args || {};
    switch (options.action) {
      case "sources":
        return listSources();
      case "start":
        return startRecording(options, helpers);
      case "stop":
        return stopRecording();
      case "status":
        return recordingStatus();
      case "cancel":
        return cancelRecording();
      default:
        throw new Error(`Unknown record action: ${options.action}`);
    }
  });
}

module.exports = { registerRecorderTools };
