"use strict";
const { app, ipcMain, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");
const { spawn, exec } = require("child_process");
const { promisify } = require("util");

const execAsync = promisify(exec);

const OMNIROUTE_DEFAULT_BASE_URL = "http://localhost:20128";
const CONFIG_FILE = path.join(app.getPath("userData"), "omniroute-config.json");

let config = {
  enabled: true,
  baseUrl: OMNIROUTE_DEFAULT_BASE_URL,
  fallbackOnCreditExhausted: true,
  autoInstall: true,
  autoStart: true
};

try {
  const stored = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  config = { ...config, ...stored };
} catch (e) {
  saveConfig();
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch (e) {
    console.warn("[omniroute] failed to save config:", e.message);
  }
}

// ── Notification helper ──
function notify(type, title, message) {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        win.webContents.send("ext:notify", { type, title, message: String(message || "") });
      } catch {}
    }
  } catch {}
}

// ── Check if OmniRoute CLI is installed ──
async function checkOmnirouteInstalled() {
  try {
    const { stdout } = await execAsync("omniroute --version", { timeout: 5000 });
    return { installed: true, version: stdout.trim() };
  } catch (e) {
    return { installed: false, error: e.message };
  }
}

// ── Install OmniRoute CLI ──
async function installOmniroute() {
  try {
    notify("info", "OmniRoute Installing", "Installing OmniRoute CLI globally... Please wait.");
    const { stdout, stderr } = await execAsync("npm install -g omniroute", { timeout: 120000 });
    notify("info", "OmniRoute Installed", "OmniRoute CLI installed successfully!");
    return { ok: true, message: "OmniRoute installed successfully" };
  } catch (error) {
    notify("error", "OmniRoute Install Failed", "Failed to install: " + error.message);
    return { ok: false, error: error.message };
  }
}

// ── Check if OmniRoute gateway is running ──
async function checkOmnirouteRunning() {
  try {
    const response = await fetch(config.baseUrl + "/v1/health", { timeout: 3000 });
    return { running: true, status: response.status };
  } catch (e) {
    return { running: false, error: e.message };
  }
}

// ── Start OmniRoute gateway ──
async function startOmniroute() {
  try {
    const status = await checkOmnirouteRunning();
    if (status.running) {
      return { ok: true, message: "OmniRoute already running", url: config.baseUrl };
    }

    const installed = await checkOmnirouteInstalled();
    if (!installed.installed) {
      if (config.autoInstall) {
        const installResult = await installOmniroute();
        if (!installResult.ok) return installResult;
      } else {
        notify("error", "OmniRoute Not Found", "OmniRoute CLI not installed. Enable auto-install or install manually: npm install -g omniroute");
        return { ok: false, error: "OmniRoute CLI not installed" };
      }
    }

    notify("info", "OmniRoute Starting", "Starting OmniRoute gateway on " + config.baseUrl + "...");

    omnirouteProcess = spawn("omniroute", [], {
      detached: false,
      stdio: ["pipe", "pipe", "pipe"]
    });

    omnirouteProcess.stdout.on("data", (data) => {
      console.log("[omniroute] " + data.toString().trim());
    });

    omnirouteProcess.stderr.on("data", (data) => {
      console.warn("[omniroute] " + data.toString().trim());
    });

    omnirouteProcess.on("close", (code) => {
      console.log("[omniroute] Process exited with code:", code);
      omnirouteProcess = null;
      notify("warn", "OmniRoute Stopped", "OmniRoute gateway has stopped.");
    });

    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const running = await checkOmnirouteRunning();
      if (running.running) {
        notify("info", "OmniRoute Ready", "OmniRoute gateway is running at " + config.baseUrl + ". You can now use AI models!");
        return { ok: true, message: "OmniRoute started successfully", url: config.baseUrl };
      }
    }

    return { ok: false, error: "OmniRoute failed to start within 30 seconds" };
  } catch (error) {
    notify("error", "OmniRoute Start Failed", error.message);
    return { ok: false, error: error.message };
  }
}

// ── Stop OmniRoute gateway ──
async function stopOmniroute() {
  try {
    if (omnirouteProcess) {
      omnirouteProcess.kill();
      omnirouteProcess = null;
      notify("info", "OmniRoute Stopped", "OmniRoute gateway stopped.");
      return { ok: true, message: "OmniRoute stopped" };
    }
    return { ok: true, message: "OmniRoute was not running" };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// ── Credit exhaustion fallback check ──
async function checkCreditExhausted(creditInfo) {
  if (!config.fallbackOnCreditExhausted) return { shouldFallback: false };

  const creditsExhausted = creditInfo && (
    creditInfo.remaining <= 0 ||
    creditInfo.exhausted === true ||
    creditInfo.limitReached === true
  );

  if (creditsExhausted) {
    if (config.autoStart) {
      const startResult = await startOmniroute();
      if (startResult.ok) {
        notify("info", "Credit Exhausted - Switching to OmniRoute",
          "Your opencode credits are exhausted. OmniRoute is now active at " + config.baseUrl +
          ". AI will use OmniRoute models automatically.");
        return { shouldFallback: true, omnirouteReady: true, url: config.baseUrl };
      }
    }

    notify("warn", "Credit Exhausted", "Opencode credits exhausted. Please start OmniRoute manually or enable auto-start.");
    return { shouldFallback: true, omnirouteReady: false, url: config.baseUrl };
  }

  return { shouldFallback: false };
}

// Track OmniRoute process
let omnirouteProcess = null;

ipcMain.handle("omniroute:list-models", async (event) => {
  try {
    const response = await fetch(`${config.baseUrl}/v1/models`);
    if (!response.ok) throw new Error(`OmniRoute API error: ${response.status}`);
    const data = await response.json();
    return { ok: true, models: data.models || data };
  } catch (error) {
    console.error("[omniroute] list-models error:", error.message);
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("omniroute:chat", async (event, { messages, model }) => {
  try {
    const response = await fetch(`${config.baseUrl}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages, model: model || "auto" }),
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `OmniRoute API error: ${response.status}`);
    }
    const data = await response.json();
    return { ok: true, response: data };
  } catch (error) {
    console.error("[omniroute] chat error:", error.message);
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("omniroute:get-config", async () => {
  return { ok: true, config };
});

ipcMain.handle("omniroute:update-config", async (event, newConfig) => {
  try {
    config = { ...config, ...newConfig };
    saveConfig();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle("omniroute:check-status", async () => {
  try {
    const response = await fetch(config.baseUrl + "/v1/health", { timeout: 3000 });
    return { ok: true, reachable: response.ok, status: response.status };
  } catch (error) {
    return { ok: false, reachable: false, error: error.message };
  }
});

ipcMain.handle("omniroute:install", async () => {
  return await installOmniroute();
});

ipcMain.handle("omniroute:start", async () => {
  return await startOmniroute();
});

ipcMain.handle("omniroute:stop", async () => {
  return await stopOmniroute();
});

ipcMain.handle("omniroute:check-installed", async () => {
  return await checkOmnirouteInstalled();
});

ipcMain.handle("omniroute:credit-fallback", async (event, creditInfo) => {
  return await checkCreditExhausted(creditInfo);
});

// ── Auto-start on activation if configured ──
setTimeout(async () => {
  if (config.autoStart && config.enabled) {
    const running = await checkOmnirouteRunning();
    if (!running.running) {
      console.log("[omniroute] Auto-starting OmniRoute gateway...");
      await startOmniroute();
    }
  }
}, 5000);

console.log("[omniroute] Extension loaded - OmniRoute integration ready with auto-install & auto-start");