// Preload script entry point
const { contextBridge, ipcRenderer, webUtils } = require("electron");
if (!window.location.pathname.toLowerCase().endsWith("/popout.html")) {
  try {
    const { createTitlebarOnDOMContentLoaded, TitlebarColor } = require("custom-electron-titlebar");
    const _tbPromise = createTitlebarOnDOMContentLoaded({
      containerOverflow: "hidden",
      backgroundColor: TitlebarColor.fromHex("#171717"),
      menuBarBackgroundColor: TitlebarColor.fromHex("#171717"),
      itemBackgroundColor: TitlebarColor.fromHex("#2a2d2e"),
      shadow: true,
    });
    // After main calls Menu.setApplicationMenu() it sends cet:refreshMenu so
    // the renderer re-fetches the menu with fresh commandId values. Without
    // this, commandIds go stale and menu clicks silently do nothing.
    ipcRenderer.on("cet:refreshMenu", () => {
      if (_tbPromise && typeof _tbPromise.then === "function") {
        _tbPromise.then((tb) => { if (tb && typeof tb.refreshMenu === "function") tb.refreshMenu(); }).catch(() => {});
      }
    });
    if (_tbPromise) _tbPromise.catch(() => {});
  } catch (e) { /* optional dep — preload must not crash even without it */ }
}

contextBridge.exposeInMainWorld("electronAPI", {
  // ── Native file drag (outgoing to OS/external apps) ────────────────────
  startNativeDrag: (paths) => ipcRenderer.send("drag:startNative", paths),

  // ── Clipboard ─────────────────────────────────────────────────────────────
  // Route through the main process: the preload may run in a sandboxed
  // renderer where the clipboard module is unavailable. sendSync keeps the
  // existing synchronous API contract used by the terminal/editor.
  clipboardRead:  ()  => ipcRenderer.sendSync("clipboard:readText"),
  clipboardWrite: (t) => ipcRenderer.sendSync("clipboard:writeText", String(t ?? "")),

  // ── Drag & drop (external files) ───────────────────────────────────────────
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // ── Icons ──────────────────────────────────────────────────────────────────
  getVscodeIcon:  (name, isDir, isOpen) => ipcRenderer.invoke("fs:getVscodeIcon", { name, isDir, isOpen: !!isOpen }),
  getIcon:        (filePath) => ipcRenderer.invoke("fs:getIcon", filePath),
  getFilePreview: (filePath) => ipcRenderer.invoke("fs:getFilePreview", filePath),
  readTextFile:   (filePath) => ipcRenderer.invoke("fs:readTextFile", filePath),
  // ── SQLite database manager ─────────────────────────────────────────────────
  dbList:        (filePath) => ipcRenderer.invoke("db:list", filePath),
  dbTable:       (payload) => ipcRenderer.invoke("db:table", payload),
  dbQuery:       (payload) => ipcRenderer.invoke("db:query", payload),
  dbUpdateCell:  (payload) => ipcRenderer.invoke("db:updateCell", payload),
  dbInsertRow:   (payload) => ipcRenderer.invoke("db:insertRow", payload),
  dbDeleteRows:  (payload) => ipcRenderer.invoke("db:deleteRows", payload),
  dbCreateTable: (payload) => ipcRenderer.invoke("db:createTable", payload),
  dbDropTable:   (payload) => ipcRenderer.invoke("db:dropTable", payload),
  dbExport:      (payload) => ipcRenderer.invoke("db:export", payload),
  writeFileText:  (filePath, text) => ipcRenderer.invoke("fs:writeFile", { filePath, text }),
  saveFileAs:     (filePath, text) => ipcRenderer.invoke("fs:saveFileAs", { filePath, text }),
   readFileAsDataUrl: (filePath) => ipcRenderer.invoke("fs:readFileAsDataUrl", filePath),
  bundleComponent: (source, filePath, projectRoot) => ipcRenderer.invoke("component:bundle", { source, filePath, projectRoot }),
  copyImageToClipboard: (filePath) => ipcRenderer.invoke("media:copyImage", filePath),
  saveImage: (filePath, dataUrl) => ipcRenderer.invoke("media:saveImage", { filePath, dataUrl }),
  saveImageAs: (filePath, dataUrl, defaultName) => ipcRenderer.invoke("media:saveImageAs", { filePath, dataUrl, defaultName }),
  onOpenFileInEditor: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("editor:openFile", handler);
    return () => ipcRenderer.removeListener("editor:openFile", handler);
  },
  // ── OS "Open With Idiot Box" (argv / second-instance / open-file) ─────────
  // Main only pings; the renderer pulls pending files itself —
  // so no file is dropped in a reload/delivery race.
  onOsFilesPending: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("editor:osFilesPending", handler);
    return () => ipcRenderer.removeListener("editor:osFilesPending", handler);
  },
  takePendingOsFiles: () => ipcRenderer.invoke("editor:takePendingFiles"),
  notifyEditorReady: () => ipcRenderer.invoke("editor:rendererReady"),

  // ── Directory access ───────────────────────────────────────────────────────
  openFolder:  ()      => ipcRenderer.invoke("dialog:openFolder"),
  browseFolder: (opts) => ipcRenderer.invoke("dialog:browseFolder", opts),
  openImage:   ()      => ipcRenderer.invoke("dialog:openImage"),
  openDirect:  (folderPath) => ipcRenderer.invoke("project:openDirect", folderPath),
  getDefaultLocation: () => ipcRenderer.invoke("dialog:getDefaultLocation"),
  showAppMenu: (id)    => ipcRenderer.invoke("menu:popup", id),
  readDir:     (dir)   => ipcRenderer.invoke("fs:readDir",    dir),
  readDirAll:  (dir, options) => ipcRenderer.invoke("fs:readDirAll", dir, options),
  stat:        (p)     => ipcRenderer.invoke("fs:stat",       p),
  findFiles:   (rootPath, query, limit) => ipcRenderer.invoke("fs:findFiles", rootPath, query, limit),
  searchText:  (rootPath, query, limit) => ipcRenderer.invoke("fs:searchText", rootPath, query, limit),

  // ── Project-wide search & replace ─────────────────────────────────────────
  projectSearch:      (payload) => ipcRenderer.invoke("search:project", payload),
  projectReplace:     (payload) => ipcRenderer.invoke("search:replace", payload),
  projectReplaceUndo: (payload) => ipcRenderer.invoke("search:undoReplace", payload),

  // ── Local history (per-file snapshots in userData) ────────────────────────
  localHistoryList:     (filePath)        => ipcRenderer.invoke("history:list", filePath),
  localHistoryRead:     (filePath, id)    => ipcRenderer.invoke("history:read", { filePath, id }),
  localHistorySnapshot: (filePath, reason) => ipcRenderer.invoke("history:snapshot", { filePath, reason }),
  localHistoryRestore:  (filePath, id)    => ipcRenderer.invoke("history:restore", { filePath, id }),
  localHistoryDelete:   (filePath, id)    => ipcRenderer.invoke("history:delete", { filePath, id }),
  localHistoryClear:    (filePath)        => ipcRenderer.invoke("history:clear", filePath),
  localHistoryStats:    ()                => ipcRenderer.invoke("history:stats"),

  // ── Test Explorer ─────────────────────────────────────────────────────────
  testDetect:       (rootPath) => ipcRenderer.invoke("test:detect", rootPath),
  testCollect:      (payload)  => ipcRenderer.invoke("test:collect", payload),
  testRun:          (payload)  => ipcRenderer.invoke("test:run", payload),
  testStop:         (runId)    => ipcRenderer.invoke("test:stop", { runId }),
  testCommand:      (payload)  => ipcRenderer.invoke("test:command", payload),
  testDebugCommand: (payload)  => ipcRenderer.invoke("test:debugCommand", payload),
  onTestEvent: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("test:event", handler);
    return () => ipcRenderer.removeListener("test:event", handler);
  },

  // ── Debugger ──────────────────────────────────────────────────────────────
  debugStart:        (payload)  => ipcRenderer.invoke("debug:start", payload),
  debugControl:      (sessionId, action) => ipcRenderer.invoke("debug:control", { sessionId, action }),
  debugStop:         (sessionId) => ipcRenderer.invoke("debug:stop", { sessionId }),
  debugStack:        (sessionId) => ipcRenderer.invoke("debug:stack", { sessionId }),
  debugScopes:       (sessionId, frameId) => ipcRenderer.invoke("debug:scopes", { sessionId, frameId }),
  debugVariables:    (sessionId, variablesReference) => ipcRenderer.invoke("debug:variables", { sessionId, variablesReference }),
  debugEvaluate:     (sessionId, expression, frameId) => ipcRenderer.invoke("debug:evaluate", { sessionId, expression, frameId }),
  debugSetBreakpoints: (sessionId, file, breakpoints) => ipcRenderer.invoke("debug:setBreakpoints", { sessionId, file, breakpoints }),
  debugThreads:      (sessionId) => ipcRenderer.invoke("debug:threads", { sessionId }),
  debugInstallDebugpy: () => ipcRenderer.invoke("debug:installDebugpy"),
  debugAvailability: (opts) => ipcRenderer.invoke("debug:availability", opts),
  debugSessions:     () => ipcRenderer.invoke("debug:sessions"),
  onDebugEvent: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("debug:event", handler);
    return () => ipcRenderer.removeListener("debug:event", handler);
  },

  // ── File operations ────────────────────────────────────────────────────────
  newFolder:        (parentPath, name)          => ipcRenderer.invoke("fs:newFolder",  { parentPath, name }),
  newFile:          (parentPath, name)          => ipcRenderer.invoke("fs:newFile",    { parentPath, name }),
  rename:           (oldPath, newName)          => ipcRenderer.invoke("fs:rename",     { oldPath, newName }),
  deleteItem:       (itemPath)                  => ipcRenderer.invoke("fs:delete",     { itemPath }),
  duplicate:        (itemPath)                  => ipcRenderer.invoke("fs:duplicate",  { itemPath }),
  copyItem:         (srcPath, destDir)          => ipcRenderer.invoke("fs:copyItem",   { srcPath, destDir }),
  moveItem:         (srcPath, destDir)          => ipcRenderer.invoke("fs:moveItem",   { srcPath, destDir }),
  revealInExplorer: (itemPath)                  => ipcRenderer.invoke("fs:revealInExplorer", { itemPath }),
  openFile:         (filePath, editorId)        => ipcRenderer.invoke("fs:openFile",   { filePath, editorId }),
  tabsList:         ()                          => ipcRenderer.invoke("tabs:list"),
  tabsOpen:         (opts)                      => ipcRenderer.invoke("tabs:open", opts),
  tabsClose:        (opts)                      => ipcRenderer.invoke("tabs:close", opts),
  tabsSelect:       (opts)                      => ipcRenderer.invoke("tabs:select", opts),
  trashItem:        (itemPath, rootPath)        => ipcRenderer.invoke("fs:trashItem",        { itemPath, rootPath }),
  restoreTrashItem: (trashId, rootPath)         => ipcRenderer.invoke("fs:restoreTrashItem", { trashId, rootPath }),

  // ── Confirm dialog (native OS message box) ────────────────────────────────
  confirmDialog: (message) => ipcRenderer.invoke("dialog:confirm", message),
  // 3-way save guard: resolves to "save" | "dontSave" | "cancel"
  confirmSaveDialog: (fileName) => ipcRenderer.invoke("dialog:confirmSave", fileName),
  showAlert:     (message) => ipcRenderer.invoke("dialog:alert",   message),

  // ── Context menu ──────────────────────────────────────────────────────────
  // type: "none" | "file" | "folder" | "multi" | "pinned" | "breadcrumb"
  showContextMenu: (type, selectedPaths, clipboardPaths) =>
    ipcRenderer.invoke("contextMenu:show", { type, selectedPaths, clipboardPaths }),

  // ── Pin config ──────────────────────────────────────────────────────────────
  readPinConfig:  (rootPath) => ipcRenderer.invoke("fs:readPinConfig", rootPath),
  writePinConfig: (rootPath, data) => ipcRenderer.invoke("fs:writePinConfig", rootPath, data),

  // ── Visual editor design tokens (Browser edit sidebar) ──────────────────────
  readVisualTokens:  (rootPath) => ipcRenderer.invoke("fs:readVisualTokens", rootPath),
  writeVisualTokens: (rootPath, tokens) => ipcRenderer.invoke("fs:writeVisualTokens", rootPath, tokens),

  // ── Settings ───────────────────────────────────────────────────────────────
  readSettings:  ()     => ipcRenderer.invoke("settings:read"),
  writeSettings: (data) => ipcRenderer.invoke("settings:write", data),
  listEditors:   ()     => ipcRenderer.invoke("editors:list"),
  openSettingsWindow: (page, focus) => ipcRenderer.invoke("settings:openWindow", page, focus),
  onSettingsNavigate: (cb) => { const h=(_e,page,focus)=>cb(page, focus); ipcRenderer.on("settings:navigate", h); return ()=>ipcRenderer.removeListener("settings:navigate", h); },
  onSettingsFocusSearch: (cb) => { const h=()=>cb(); ipcRenderer.on("settings:focusSearch", h); return ()=>ipcRenderer.removeListener("settings:focusSearch", h); },
  onSettingsUpdated: (cb) => { const h=(_e,data)=>cb(data); ipcRenderer.on("settings:updated", h); return ()=>ipcRenderer.removeListener("settings:updated", h); },

  // ── Browser context menus ──────────────────────────────────────────────────
  showBrowserTabContextMenu: ()            => ipcRenderer.invoke("browser:tabContextMenu"),
  showBrowserWebviewContextMenu: (params) => ipcRenderer.invoke("browser:webviewContextMenu", params),
  browserGuestEdit: (params)              => ipcRenderer.invoke("browser:guestEdit", params),
  browserPickComponent: (webContentsId)   => ipcRenderer.invoke("browser:pickComponent", webContentsId),
  registerBrowserGuest: (webContentsId)   => ipcRenderer.invoke("browser:registerGuest", webContentsId),
  onBrowserComponentPicked: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("browser:componentPicked", handler);
    return () => ipcRenderer.removeListener("browser:componentPicked", handler);
  },
  showTabContextMenu: (details)          => ipcRenderer.invoke("tab:contextMenu", details),
  openExternal: (url)                    => ipcRenderer.invoke("open:url", url),
  // ── Browser guest shortcuts (main forwards webview keys here) ─────────
  // payload: { action, wcId }. The panel matches wcId and runs it in its own tab.
  onBrowserShortcut: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("browser:shortcut", handler);
    return () => ipcRenderer.removeListener("browser:shortcut", handler);
  },

  // ── Run & Debug v1: Run engine ─────────────────────────────────────────
  runStart: (payload) => ipcRenderer.invoke("run:start", payload),
  runWrite: (runId, data) => ipcRenderer.invoke("run:write", { runId, data }),
  runStop:  (runId) => ipcRenderer.invoke("run:stop", { runId }),
  runList:  () => ipcRenderer.invoke("run:list"),
  runProbes: () => ipcRenderer.invoke("run:probes"),
  onRunData: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("run:data", handler);
    return () => ipcRenderer.removeListener("run:data", handler);
  },
  onRunExit: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("run:exit", handler);
    return () => ipcRenderer.removeListener("run:exit", handler);
  },
  // ── Output panel log bus (main → renderer) ─────────────────────────────
  // payload: { channel, message, level }. Renderer buffers + renders.
  onOutputLog: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("output:log", handler);
    return () => ipcRenderer.removeListener("output:log", handler);
  },

  // ── Filesystem watcher ─────────────────────────────────────────────────────
  watchDir:   (rootPath) => ipcRenderer.invoke("fs:watch",   rootPath),
  unwatchDir: (rootPath) => ipcRenderer.invoke("fs:unwatch", rootPath),
  // Returns unsubscribe function
  onFsChange: (callback) => {
    const handler = (_e, affectedDir, changedPath) => callback(affectedDir, changedPath);
    ipcRenderer.on("fs:change", handler);
    return () => ipcRenderer.removeListener("fs:change", handler);
  },

  // ── Menu events ────────────────────────────────────────────────────────────
  onMenuEvent: (channel, callback) => {
    const valid = [
      "menu:openProject","menu:newProject","menu:saveProject","menu:closeProject",
      "menu:resetLayout","menu:saveFile","menu:saveFileAs","menu:toggleAutoSave",
      "menu:newTab","menu:closeEditor","menu:reopenClosedEditor","menu:cycleEditorTab",
      "menu:commandPalette","menu:quickOpen","menu:loadExtension",
      "menu:undo","menu:redo","menu:cut","menu:copy","menu:paste","menu:selectAll",
      "menu:find","menu:findNext","menu:findPrevious","menu:replace",
      "menu:formatDocument","menu:commentLine","menu:copyLineDown",
      "menu:moveLineUp","menu:moveLineDown","menu:gotoLine","menu:gotoSymbol",
      "menu:splitEditorRight",
      "menu:fullscreen",
      "menu:newTerminal","menu:splitTerminalRight","menu:splitTerminalDown",
      "menu:clearTerminal","menu:killTerminal",
      "menu:openPorts","menu:openGit","menu:openAndroid","menu:openDesktop","menu:openExtensions",
      "menu:localHistory","menu:testExplorer","menu:debugPanel","menu:debugCurrent",
      "menu:runAuto","menu:runStop","menu:openRunPanel"
    ];
    if (!valid.includes(channel)) return () => {};
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },

  // ── App extensions (host) ──────────────────────────────────────────────────
  extInstallFolder: () => ipcRenderer.invoke("ext:installFolder"),
  extCreate: (opts) => ipcRenderer.invoke("ext:create", opts),
  extOpenDir: (id) => ipcRenderer.invoke("ext:openDir", id),
  extReload: () => ipcRenderer.invoke("ext:reload"),
  extCommunityList: (repo) => ipcRenderer.invoke("ext:communityList", repo),
  extCommunityInstall: (repo, extFolder) => ipcRenderer.invoke("ext:communityInstall", repo, extFolder),
  extCommunityReadme: (repo, extFolder) => ipcRenderer.invoke("ext:communityReadme", repo, extFolder),
  extDetails: (id) => ipcRenderer.invoke("ext:details", id),
  extUninstall: (id) => ipcRenderer.invoke("ext:uninstall", id),
  extSetEnabled: (id, on) => ipcRenderer.invoke("ext:setEnabled", id, on),
  extList: () => ipcRenderer.invoke("ext:list"),
  extCommands: () => ipcRenderer.invoke("ext:commands"),
  extInvoke: (id, ...args) => ipcRenderer.invoke("ext:invoke", id, ...args),
  extFormat: (filePath, text, languageId, options) =>
    ipcRenderer.invoke("ext:format", { filePath, text, languageId, options }),
  extViews: () => ipcRenderer.invoke("ext:views"),
  extViewHtml: (extId, viewType) => ipcRenderer.invoke("ext:viewHtml", extId, viewType),
  extViewMessage: (extId, viewType, msg) => ipcRenderer.invoke("ext:viewMessage", extId, viewType, msg),
  extLog: (extId, message, level, opts) => ipcRenderer.invoke("ext:log", extId, message, level, opts),
  extStatusItems: () => ipcRenderer.invoke("ext:statusItems"),
  // Last clicked browser-action button rect (CSS px, viewport-relative) so the
  // main process can anchor the extension popup under the button. Fire-and-forget.
  extPopupAnchor: (a) => { try { ipcRenderer.invoke("ext:popupAnchor", a).catch(() => {}); } catch {} return true; },
  onExtChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("ext:changed", handler);
    return () => ipcRenderer.removeListener("ext:changed", handler);
  },
  onExtNotify: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("ext:notify", handler);
    return () => ipcRenderer.removeListener("ext:notify", handler);
  },
  onExtViewPush: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("ext:viewPush", handler);
    return () => ipcRenderer.removeListener("ext:viewPush", handler);
  },
  onExtViewHtmlChanged: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("ext:viewHtmlChanged", handler);
    return () => ipcRenderer.removeListener("ext:viewHtmlChanged", handler);
  },
  onExtViewFocus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("ext:viewFocus", handler);
    return () => ipcRenderer.removeListener("ext:viewFocus", handler);
  },

  // ── Chrome extensions ───────────────────────────────────────────────────────
  loadChromeExtension: () => ipcRenderer.invoke("chrome:loadExtension"),
  loadChromeCrx: () => ipcRenderer.invoke("chrome:loadCrx"),
  listChromeExtensions: () => ipcRenderer.invoke("chrome:listExtensions"),
  setChromeExtensionEnabled: (id, enabled) => ipcRenderer.invoke("chrome:setExtensionEnabled", id, enabled),
  removeChromeExtension: (id) => ipcRenderer.invoke("chrome:removeExtension", id),
  // Absolute path of the chrome.* API preload to attach to <webview> tags
  getWebviewPreload: () => (typeof __WEBVIEW_PRELOAD__ !== "undefined" ? __WEBVIEW_PRELOAD__ : undefined),
  onChromeCreateTab: (callback) => {
    const handler = (_e, url) => callback(url);
    ipcRenderer.on("chrome:createTab", handler);
    return () => ipcRenderer.removeListener("chrome:createTab", handler);
  },
  // ── Navigation isolation bridge: main -> renderer as window event ────────
  _initNavIsolation: (() => {
    try {
      ipcRenderer.on("add-browser-panel", (_e, data) => {
        const url = data?.url || data;
        if (url) window.dispatchEvent(new CustomEvent("add-browser-panel", { detail: { url, config: { type: "browser", title: "Browser", url } } }));
      });
    } catch {}
    return () => {};
  })(),

  // ── Terminal ──────────────────────────────────────────────────────────────
  getProjectPath:  ()                          => ipcRenderer.invoke("terminal:getProjectPath"),
  clearProjectPath: ()                         => ipcRenderer.invoke("project:clearCurrent"),
  openTerminal:    (tabId, cwd, forceRestart)  => ipcRenderer.invoke("terminal:open",  { tabId, cwd, forceRestart: !!forceRestart }),
  writeToTerminal: (tabId, data)   => ipcRenderer.invoke("terminal:write", { tabId, data }),
  cdTerminal: (tabId, cwd) => ipcRenderer.invoke("terminal:chdir", { tabId, cwd }),
  resizeTerminal:  (tabId, cols, rows) => ipcRenderer.invoke("terminal:resize", { tabId, cols, rows }),
  closeTerminal:   (tabId)         => ipcRenderer.invoke("terminal:close", { tabId }),
  onTerminalData:  (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("terminal:data", handler);
    return () => ipcRenderer.removeListener("terminal:data", handler);
  },
  onTerminalExit:  (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("terminal:exit", handler);
    return () => ipcRenderer.removeListener("terminal:exit", handler);
  },
  showTerminalContextMenu: (hasSelection) => ipcRenderer.invoke("terminal:contextMenu", { hasSelection }),
  showTerminalTabContextMenu: () => ipcRenderer.invoke("terminal:tabContextMenu"),

  // ── Panel Add Menu ──────────────────────────────────────────────────────────
  showPanelAddMenu: () => ipcRenderer.invoke("panel:addMenu"),

  // ── Live Server ─────────────────────────────────────────────────────────────
  startLiveServer: (rootPath, filePath) => ipcRenderer.invoke("liveServer:start", { rootPath, filePath }),

  // ── Auto Updater — Proper Cycle with Progress Bar ───────────────────────
  updaterCheck: () => ipcRenderer.invoke("updater:check"),
  updaterDownload: () => ipcRenderer.invoke("updater:download"),
  updaterInstall: () => ipcRenderer.invoke("updater:install"),
  updaterGetVersion: () => ipcRenderer.invoke("updater:getVersion"),
  updaterGetState: () => ipcRenderer.invoke("updater:getState"),
  updaterIsStore: () => ipcRenderer.invoke("updater:isStore"),
  onUpdaterChecking: (cb) => { const h=(_e)=>cb(); ipcRenderer.on("updater:checking", h); return ()=>ipcRenderer.removeListener("updater:checking", h); },
  onUpdaterAvailable: (cb) => { const h=(_e,info)=>cb(info); ipcRenderer.on("updater:available", h); return ()=>ipcRenderer.removeListener("updater:available", h); },
  onUpdaterNotAvailable: (cb) => { const h=(_e,info)=>cb(info); ipcRenderer.on("updater:not-available", h); return ()=>ipcRenderer.removeListener("updater:not-available", h); },
  onUpdaterError: (cb) => { const h=(_e,err)=>cb(err); ipcRenderer.on("updater:error", h); return ()=>ipcRenderer.removeListener("updater:error", h); },
  onUpdaterProgress: (cb) => { const h=(_e,p)=>cb(p); ipcRenderer.on("updater:progress", h); return ()=>ipcRenderer.removeListener("updater:progress", h); },
  onUpdaterDownloaded: (cb) => { const h=(_e,info)=>cb(info); ipcRenderer.on("updater:downloaded", h); return ()=>ipcRenderer.removeListener("updater:downloaded", h); },
  onUpdaterManualCheck: (cb) => { const h=(_e)=>cb(); ipcRenderer.on("updater:manualCheck", h); return ()=>ipcRenderer.removeListener("updater:manualCheck", h); },
  onUpdaterState: (cb) => { const h=(_e,s)=>cb(s); ipcRenderer.on("updater:state", h); return ()=>ipcRenderer.removeListener("updater:state", h); },

  // ── Port Manager ────────────────────────────────────────────────────────────
  getPorts:        () => ipcRenderer.invoke("ports:list"),
  checkPort:      (port) => ipcRenderer.invoke("ports:check", port),
  forwardPort:    (port, label) => ipcRenderer.invoke("ports:forward", port, label),
  unforwardPort:  (port) => ipcRenderer.invoke("ports:unforward", port),
  killPort:       (pid) => ipcRenderer.invoke("ports:kill", pid),
  clearAutoDetectedPorts: () => ipcRenderer.invoke("ports:clearAutoDetected"),

  // ── Microsoft Dev Tunnels (auth handled by the `devtunnel` CLI) ───────────
  devTunnelsStatus: () => ipcRenderer.invoke("devtunnels:status"),
  devTunnelsCheck:  () => ipcRenderer.invoke("devtunnels:check"),
  devTunnelsLogin:  (provider) => ipcRenderer.invoke("devtunnels:login", provider),
  devTunnelsLogout: () => ipcRenderer.invoke("devtunnels:logout"),
  devTunnelsStart:  (port, opts) => ipcRenderer.invoke("devtunnels:start", port, opts),
  devTunnelsStop:   (port) => ipcRenderer.invoke("devtunnels:stop", port),
  devTunnelsStopAll: () => ipcRenderer.invoke("devtunnels:stopAll"),
  devTunnelsInstall: () => ipcRenderer.invoke("devtunnels:install"),
  onDevTunnelsEvent: (cb) => {
    const h = (_e, evt) => cb(evt);
    ipcRenderer.on("devtunnels:event", h);
    return () => ipcRenderer.removeListener("devtunnels:event", h);
  },

  // ── Open URL in browser ───────────────────────────────────────────────────
  openUrl: (url) => ipcRenderer.invoke("open:url", url),

  // ── Project config (per-project tab state) ────────────────────────────────
  readProjectTabs:  (rootPath)        => ipcRenderer.invoke("projectConfig:readTabs",  rootPath),
  writeProjectTabs: (rootPath, data)  => ipcRenderer.invoke("projectConfig:writeTabs", rootPath, data),

  // ── Panel layout presets (titlebar Layouts dropdown) ──────────────────────
  layoutList:   ()                  => ipcRenderer.invoke("layoutPresets:list"),
  layoutSave:   (name, panels, layout) => ipcRenderer.invoke("layoutPresets:save", { name, panels, layout }),
  layoutDelete: (id)                => ipcRenderer.invoke("layoutPresets:delete", id),
  layoutExport: (name, panels, layout) => ipcRenderer.invoke("layoutPresets:export", { name, panels, layout }),
  layoutImport: ()                  => ipcRenderer.invoke("layoutPresets:import"),

  // ── Hub chat → Pollinations free AI (no key) ──────────────────────────────
  aiChat: (messages) => ipcRenderer.invoke("ai:chat", { messages }),
  // Mic voice input — WAV (base64) → text via the Windows speech engine
  aiTranscribe: (wav) => ipcRenderer.invoke("ai:transcribe", { wav }),
  // Streaming mode — chunks arrive live (cb: "chunk"|"done"|"error", payload)
  aiChatStart: (id, messages) => ipcRenderer.send("ai:chat:start", { id, messages }),
  onAiChatEvent: (cb) => {
    const h1 = (_e, p) => cb("chunk", p);
    const h2 = (_e, p) => cb("done", p);
    const h3 = (_e, p) => cb("error", p);
    ipcRenderer.on("ai:chat:chunk", h1);
    ipcRenderer.on("ai:chat:done", h2);
    ipcRenderer.on("ai:chat:error", h3);
    return () => {
      ipcRenderer.removeListener("ai:chat:chunk", h1);
      ipcRenderer.removeListener("ai:chat:done", h2);
      ipcRenderer.removeListener("ai:chat:error", h3);
    };
  },
  openCodePanelStart: (rootPath) => ipcRenderer.invoke("opencode-panel:start", rootPath),
  openCodePanelStop: (leaseId) => ipcRenderer.invoke("opencode-panel:stop", leaseId),

  // ── Project Hub — recent / pinned projects ────────────────────────────────
  projectLoadRecent:   ()            => ipcRenderer.invoke("project:load-recent"),
  projectAddRecent:    (folderPath)  => ipcRenderer.invoke("project:add-recent",   folderPath),
  projectRemoveRecent: (folderPath)  => ipcRenderer.invoke("project:remove-recent",folderPath),
  projectTogglePin:    (folderPath)  => ipcRenderer.invoke("project:toggle-pin",   folderPath),
  projectRefreshRecent:()            => ipcRenderer.invoke("project:refresh-recent"),
  onProjectRecentUpdated: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on("project:recent-updated", h);
    return () => ipcRenderer.removeListener("project:recent-updated", h);
  },
  onProjectPinUpdated: (cb) => {
    const h = (_e, folderPath) => cb(folderPath);
    ipcRenderer.on("project:pin-updated", h);
    return () => ipcRenderer.removeListener("project:pin-updated", h);
  },
  menuOpenProject: (folderPath) => ipcRenderer.invoke("menu:openProject", folderPath),
  menuNewProject:  (folderPath) => ipcRenderer.invoke("menu:newProject",  folderPath),

  // ── Git ─────────────────────────────────────────────────────────────────────
  gitStatus:  (rootPath)             => ipcRenderer.invoke("git:status", rootPath),
  gitDiff:    (rootPath, filePath)   => ipcRenderer.invoke("git:diff", rootPath, filePath),
  gitDiffUnstaged: (rootPath, filePath) => ipcRenderer.invoke("git:diffUnstaged", rootPath, filePath),
  gitDiffStaged: (rootPath, filePath)=> ipcRenderer.invoke("git:diffStaged", rootPath, filePath),
  gitDiffAll: (rootPath)             => ipcRenderer.invoke("git:diffAll", rootPath),
  gitApplyHunk: (rootPath, rel, patch, mode) => ipcRenderer.invoke("git:applyHunk", rootPath, rel, patch, mode),
  gitOperationState: (rootPath)      => ipcRenderer.invoke("git:operationState", rootPath),
  gitOperationAction: (rootPath, op, action) => ipcRenderer.invoke("git:operationAction", rootPath, op, action),
  gitBlame:   (rootPath, relPath)    => ipcRenderer.invoke("git:blame", rootPath, relPath),
  gitBranch:  (rootPath)             => ipcRenderer.invoke("git:branch", rootPath),
  gitBranches: (rootPath)            => ipcRenderer.invoke("git:branches", rootPath),
  gitCreateBranch: (rootPath, name)  => ipcRenderer.invoke("git:createBranch", rootPath, name),
  gitSwitchBranch: (rootPath, name)  => ipcRenderer.invoke("git:switchBranch", rootPath, name),
  gitCheckoutRemote: (rootPath, remoteRef) => ipcRenderer.invoke("git:checkoutRemote", rootPath, remoteRef),
  gitDeleteBranch: (rootPath, name, force) => ipcRenderer.invoke("git:deleteBranch", rootPath, name, force),
  gitRenameBranch: (rootPath, oldN, newN) => ipcRenderer.invoke("git:renameBranch", rootPath, oldN, newN),
  gitInit:    (rootPath)             => ipcRenderer.invoke("git:init", rootPath),
  gitConflicts: (rootPath)           => ipcRenderer.invoke("git:conflicts", rootPath),
  gitMarkResolved: (rootPath, rel)   => ipcRenderer.invoke("git:markResolved", rootPath, rel),
  gitCommitShow: (rootPath, hash)    => ipcRenderer.invoke("git:commitShow", rootPath, hash),
  gitCommitDiff: (rootPath, hash)    => ipcRenderer.invoke("git:commitDiff", rootPath, hash),
  gitLog:     (rootPath, n, skip)    => ipcRenderer.invoke("git:log", rootPath, n, skip),
  gitStage:   (rootPath, rel)        => ipcRenderer.invoke("git:stage", rootPath, rel),
  gitUnstage: (rootPath, rel)        => ipcRenderer.invoke("git:unstage", rootPath, rel),
  gitStageAll: (rootPath)            => ipcRenderer.invoke("git:stageAll", rootPath),
  gitUnstageAll: (rootPath)          => ipcRenderer.invoke("git:unstageAll", rootPath),
  gitDiscard: (rootPath, rel)        => ipcRenderer.invoke("git:discard", rootPath, rel),
  gitCommit:  (rootPath, msg, opts)  => ipcRenderer.invoke("git:commit", rootPath, msg, opts),
  gitCommitAmend: (rootPath, msg)    => ipcRenderer.invoke("git:commitAmend", rootPath, msg),
  gitPush:    (rootPath)             => ipcRenderer.invoke("git:push", rootPath),
  gitPull:    (rootPath, opts)       => ipcRenderer.invoke("git:pull", rootPath, opts),
  gitFetch:   (rootPath)             => ipcRenderer.invoke("git:fetch", rootPath),
  gitClone:   (url, destPath)        => ipcRenderer.invoke("git:clone", url, destPath),
  gitMenuAction: (rootPath, action, value, opts) => ipcRenderer.invoke("git:menuAction", rootPath, action, value, opts),
  onCloneLog: (cb) => { const h=(_e,d)=>cb(d); ipcRenderer.on("git:clone:log", h); return ()=>ipcRenderer.removeListener("git:clone:log", h); },
  onCloneDone: (cb) => { const h=(_e,d)=>cb(d); ipcRenderer.on("git:clone:done", h); return ()=>ipcRenderer.removeListener("git:clone:done", h); },

  // ── Canvas (Excalidraw drawing surface) ────────────────────────────────────
  scanCanvas:        (rootPath) => ipcRenderer.invoke("canvas:scan",        rootPath),
  saveCanvasLayout:  (rootPath, data) => ipcRenderer.invoke("canvas:saveLayout", rootPath, data),
  loadCanvasLayout:  (rootPath) => ipcRenderer.invoke("canvas:loadLayout",  rootPath),
  // JSON / .excalidraw drawings — per-project scratch file in app storage.
  // File-backed drawings (*.excalidraw in the project) use readTextFile/writeFileText.
  saveDrawing: (rootPath, data) => ipcRenderer.invoke("canvas:saveDrawing", rootPath, data),
  loadDrawing: (rootPath) => ipcRenderer.invoke("canvas:loadDrawing", rootPath),

  // ── Project storage (app memory — not in project folder) ──────────────────
  getProjectStorageInfo: (rootPath) => ipcRenderer.invoke("projectStorage:getInfo", rootPath),
  getProjectTrashList:   (rootPath) => ipcRenderer.invoke("projectStorage:getTrashList", rootPath),
  revealProjectStorage:  (rootPath) => ipcRenderer.invoke("projectStorage:reveal", rootPath),
  revealProjectTrash:    (rootPath) => ipcRenderer.invoke("projectStorage:revealTrash", rootPath),
  clearProjectPin:       (rootPath) => ipcRenderer.invoke("projectStorage:clearPin", rootPath),
  clearProjectTabs:      (rootPath) => ipcRenderer.invoke("projectStorage:clearTabs", rootPath),
  clearProjectCanvas:    (rootPath) => ipcRenderer.invoke("projectStorage:clearCanvas", rootPath),
  clearProjectTrash:     (rootPath) => ipcRenderer.invoke("projectStorage:clearTrash", rootPath),
  clearProjectAll:       (rootPath) => ipcRenderer.invoke("projectStorage:clearAll", rootPath),
  listAllProjectStorages:() => ipcRenderer.invoke("projectStorage:listAll"),
  revealAllStorages:     () => ipcRenderer.invoke("projectStorage:revealAll"),
  clearAllProjectsStorage:() => ipcRenderer.invoke("projectStorage:clearAllProjects"),

  // ── UI Zoom (View → UI Size — Ctrl + + / Ctrl + -) ───────────────────────
  zoomIn: () => ipcRenderer.invoke("zoom:in"),
  zoomOut: () => ipcRenderer.invoke("zoom:out"),
  zoomReset: () => ipcRenderer.invoke("zoom:reset"),
  getZoom: () => ipcRenderer.invoke("zoom:get"),
  setZoom: (factor) => ipcRenderer.invoke("zoom:set", factor),
  onZoomChanged: (cb) => { const h=(_e,f)=>cb(f); ipcRenderer.on("zoom:changed", h); return ()=>ipcRenderer.removeListener("zoom:changed", h); },

  // ── Window state ────────────────────────────────────────────────────────────
  onWindowStateChanged: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("window:stateChanged", handler);
    return () => ipcRenderer.removeListener("window:stateChanged", handler);
  },

  // ── Live Edit (Browser edit-mode) — text-only, auto detection html/js/jsx/ts/tsx ─
  liveEditApply: (payload) => ipcRenderer.invoke("liveEdit:applyTextChange", payload),
  liveEditLocate: (payload) => ipcRenderer.invoke("liveEdit:locate", payload),
  liveEditApplyHtml: (payload) => ipcRenderer.invoke("liveEdit:applyHtmlChange", payload),
  liveEditRevert: (payload) => ipcRenderer.invoke("liveEdit:revert", payload),
  onLiveEditFileChanged: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("liveEdit:fileChanged", handler);
    return () => ipcRenderer.removeListener("liveEdit:fileChanged", handler);
  },

  // ── Android Emulator (SDK rooted at <userData>/.appdata/android) ─────────
  androidGetState:      () => ipcRenderer.invoke("android:getState"),
  androidSetupSdk:      () => ipcRenderer.invoke("android:setupSdk"),
  androidListAvds:      () => ipcRenderer.invoke("android:listAvds"),
  androidCreateAvd:     (payload) => ipcRenderer.invoke("android:createAvd", payload),
  androidGetAvdConfig:  (name) => ipcRenderer.invoke("android:getAvdConfig", { name }),
  androidUpdateAvdConfig:(name, config) => ipcRenderer.invoke("android:updateAvdConfig", { name, config }),
  androidDeleteAvd:     (name) => ipcRenderer.invoke("android:deleteAvd", { name }),
  androidStartAvd:      (name, opts) => ipcRenderer.invoke("android:startAvd", { name, ...(opts || {}) }),
  androidStopAvd:       (name) => ipcRenderer.invoke("android:stopAvd", { name }),
  androidInstallPackage:(packageId) => ipcRenderer.invoke("android:installPackage", { packageId }),
  androidRevealFolder:  () => ipcRenderer.invoke("android:revealFolder"),
  // Embedded screen: headless emulator streamed into the panel
  androidWaitSerial:  (name, timeoutMs) => ipcRenderer.invoke("android:waitSerial", { name, timeoutMs }),
  androidBootState:   (serial) => ipcRenderer.invoke("android:bootState", { serial }),
  androidDiagKeyboard:(serial, name) => ipcRenderer.invoke("android:diagKeyboard", { serial, name }),
  androidScreencap:   (serial) => ipcRenderer.invoke("android:screencap", { serial }),
  androidFrame:       (serial) => ipcRenderer.invoke("android:frame", { serial }),
  androidFrameAttach: (serial) => ipcRenderer.invoke("android:frameAttach", { serial }),
  androidFrameDetach: () => ipcRenderer.invoke("android:frameDetach"),
  androidFrameStop:   (serial) => ipcRenderer.invoke("android:frameStop", { serial }),
  androidFrameAck:    () => ipcRenderer.send("android:frameAck"),
  onAndroidFrame: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("android:frameData", handler);
    return () => ipcRenderer.removeListener("android:frameData", handler);
  },
  androidInput:       (serial, action) => ipcRenderer.invoke("android:input", { serial, action }),
  androidDisplay:     (serial, mode) => ipcRenderer.invoke("android:display", { serial, mode }),
  androidScreenshot:  (serial, name) => ipcRenderer.invoke("android:screenshot", { serial, name }),
  onAndroidProgress: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("android:progress", handler);
    return () => ipcRenderer.removeListener("android:progress", handler);
  },

  // ── Desktop Emulator (QEMU VMs rooted at <userData>/.appdata/qemu) ───────
  qemuGetState:         () => ipcRenderer.invoke("qemu:getState"),
  qemuCreateVm:         (payload) => ipcRenderer.invoke("qemu:createVm", payload),
  qemuDeleteVm:         (name) => ipcRenderer.invoke("qemu:deleteVm", { name }),
  qemuStartVm:          (name) => ipcRenderer.invoke("qemu:startVm", { name }),
  qemuStopVm:           (name) => ipcRenderer.invoke("qemu:stopVm", { name }),
  qemuGetLog:           (name) => ipcRenderer.invoke("qemu:getLog", { name }),
  qemuInput:            (name, action) => ipcRenderer.invoke("qemu:input", { name, action }),
  qemuPickIso:          () => ipcRenderer.invoke("qemu:pickIso"),
  qemuSelectVmStorageDir: () => ipcRenderer.invoke("qemu:selectVmStorageDir"),
  qemuSetCustomBinDir:  () => ipcRenderer.invoke("qemu:setCustomBinDir"),
  qemuRevealFolder:     () => ipcRenderer.invoke("qemu:revealFolder"),
  onQemuProgress: (callback) => {
    const handler = (_e, payload) => callback(payload);
    ipcRenderer.on("qemu:progress", handler);
    return () => ipcRenderer.removeListener("qemu:progress", handler);
  },

  // ── Notebook (Jupyter-like .ipynb cells, stateful Python kernel in main) ─
  notebookCheckPython: () => ipcRenderer.invoke("notebook:checkPython"),
  notebookExecute: (payload) => ipcRenderer.invoke("notebook:execute", payload),
  notebookRestart: (payload) => ipcRenderer.invoke("notebook:restart", payload),

  // ── Session ─────────────────────────────────────────────────────────────────
  saveSession:   (data) => ipcRenderer.invoke("session:save", data),
  loadSession:   ()     => ipcRenderer.invoke("session:load"),

  // ── mise — on-demand runtimes for the Run button (https://mise.jdx.dev) ──
  // miseEnsure -> { ok, bin?, version?, source?, error? } (downloads if needed)
  // miseTrust(dir) -> { ok } (best-effort project trust for mise.toml/.env)
  miseEnsure: () => ipcRenderer.invoke("mise:ensure"),
  miseTrust: (dir) => ipcRenderer.invoke("mise:trust", dir),

  // ── Free local language servers (LSP) for the editor ─────────────────────
  lspRequest: (server, rootPath) => ipcRenderer.invoke("lsp:request", { server, rootPath }),
  lspSend: (id, message) => ipcRenderer.send("lsp:send", { id, message }),
  lspStop: (id) => ipcRenderer.send("lsp:stop", { id }),
  onLspEvent: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on("lsp:event", h);
    return () => ipcRenderer.removeListener("lsp:event", h);
  },
});
