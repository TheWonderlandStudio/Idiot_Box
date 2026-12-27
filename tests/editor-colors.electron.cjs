const { app, BrowserWindow, ipcMain, Menu } = require("electron");
const { setupTitlebarAndAttachToWindow } = require("custom-electron-titlebar/main");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "idiot-box-editor-colors-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const fixture = path.join(profile, "project");
fs.mkdirSync(fixture, { recursive: true });
const cssPath = path.join(fixture, "style.css");
fs.writeFileSync(cssPath, [
  ".a {",
  "  color: #ff0000;",
  "  background: rgb(10, 20, 30);",
  "  border-color: hsl(120, 100%, 50%);",
  "  outline-color: rebeccapurple;",
  "  box-shadow: 0 0 4px #00000080;",
  "}",
  "#abc { color: #fff; }",
  "/* #123456 in a comment */",
  "",
].join("\n"));
const panels = {
  global: { tabEnableClose: true, tabSetEnableDeleteWhenEmpty: false },
  layout: { type: "row", children: [
    { type: "tabset", id: "project", weight: 25, children: [{ type: "tab", name: "Project", component: "projectPanel" }] },
    { type: "tabset", id: "editors", weight: 75, active: true, children: [
      { type: "tab", id: "style", name: "style.css", component: "editor", config: { filePath: cssPath } },
    ] },
  ] },
};
const stat = (file) => { try { return { exists: true, isDir: fs.statSync(file).isDirectory() }; } catch { return { exists: false, isDir: false }; } };
const handlers = {
  "settings:read": () => ({ githubOnboardingDismissed: true, editorMinimap: false }),
  "session:load": () => null,
  "terminal:getProjectPath": () => fixture,
  "project:clearCurrent": () => ({ ok: true }),
  "projectConfig:readTabs": () => ({ tabs: [], panels }),
  "fs:readTextFile": (_e, file) => fs.readFileSync(file, "utf8"),
  "fs:readDir": () => [],
  "fs:stat": (_e, file) => stat(file),
  "dialog:confirmSave": () => "cancel",
};
const source = fs.readFileSync(path.join(root, "electron/preload/index.js"), "utf8");
for (const channel of new Set([...source.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]))) ipcMain.handle(channel, handlers[channel] || (() => []));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: "File", submenu: [{ label: "Open" }] }]));
  const win = new BrowserWindow({ width: 1100, height: 750, show: false, titleBarStyle: "hidden",
    webPreferences: { offscreen: true, sandbox: false, preload: path.join(root, "electron/preload/preload-bundle.cjs"), contextIsolation: true, nodeIntegration: false, webviewTag: true } });
  await setupTitlebarAndAttachToWindow(win);
  const errors = [];
  win.webContents.on("console-message", (event) => { if (event.level === "error") errors.push(event.message); });
  const run = (code) => win.webContents.executeJavaScript(code);
  const waitFor = async (code) => { for (let i = 0; i < 120; i++) { if (await run(code)) return; await delay(50); } console.error(errors); throw new Error(`Timed out: ${code}`); };
  try {
    await win.loadFile(path.join(root, "electron/renderer/index.html"));
    await waitFor("!!window.__flexModel?.current");
    win.webContents.send("menu:openProject", fixture);
    await waitFor("!!document.querySelector('.cm-content')");
    await delay(400);
    // Swatches: 6 colour values, none for the #abc selector or the comment.
    await waitFor("document.querySelectorAll('.ibx-color-swatch').length === 6");
    const titles = await run("[...document.querySelectorAll('.ibx-color-swatch')].map(el => el.title)");
    assert.deepEqual(titles, [
      "Pick colour: #ff0000", "Pick colour: rgb(10, 20, 30)", "Pick colour: hsl(120, 100%, 50%)",
      "Pick colour: rebeccapurple", "Pick colour: #00000080", "Pick colour: #fff",
    ]);
    const clickSwatch = (i) => run(`document.querySelectorAll('.ibx-color-swatch')[${i}].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
    const choose = (hex) => run(`(() => { const input = document.querySelector('.ibx-color-native'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${hex}'); input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    // Click the first swatch → native color input opens with the current colour.
    await clickSwatch(0);
    await waitFor("!!document.querySelector('.ibx-color-native')");
    assert.equal(await run("document.querySelector('.ibx-color-native').type"), "color");
    assert.equal(await run("document.querySelector('.ibx-color-native').value"), "#ff0000");
    assert.equal(await run("!!document.querySelector('.ibx-color-pop')"), false);
    // Choose a new colour → the document changes in the same format and the input closes.
    await choose("#00ff00");
    await waitFor("!document.querySelector('.ibx-color-native')");
    await waitFor("document.querySelector('.cm-content').textContent.includes('color: #00ff00;')");
    // The #00000080 token keeps hex-8 format and its alpha.
    await clickSwatch(4);
    await waitFor("!!document.querySelector('.ibx-color-native')");
    assert.equal(await run("document.querySelector('.ibx-color-native').value"), "#000000");
    await choose("#112233");
    await waitFor("document.querySelector('.cm-content').textContent.includes('#11223380')");
    // The rgb() token stays rgb().
    await clickSwatch(1);
    await waitFor("!!document.querySelector('.ibx-color-native')");
    assert.equal(await run("document.querySelector('.ibx-color-native').value"), "#0a141e");
    await choose("#010203");
    await waitFor("document.querySelector('.cm-content').textContent.includes('rgb(1, 2, 3)')");
    // Clicking outside closes the open picker without a change.
    await clickSwatch(0);
    await waitFor("!!document.querySelector('.ibx-color-native')");
    await run("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
    await waitFor("!document.querySelector('.ibx-color-native')");
    assert.equal(await run("document.querySelector('.cm-content').textContent.includes('color: #00ff00;')"), true);
    assert.deepEqual(errors, [], "No renderer errors");
    console.log("PASS: colour swatches (hex/rgb/hsl/named), native color input open, format-preserving change, alpha kept, and outside-click close");
  } finally { win.destroy(); app.quit(); }
}).catch((error) => { console.error(error); app.exit(1); });
