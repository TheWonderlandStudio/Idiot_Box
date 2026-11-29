"use strict";

const { ipcRenderer } = require("electron");

window.recorderBridge = {
  sendChunk(data) {
    try {
      ipcRenderer.send("recorder:chunk", Buffer.from(data));
    } catch (err) {
      console.error("[recorder-preload] sendChunk failed:", err);
    }
  },

  sendError(message) {
    try {
      ipcRenderer.send("recorder:error", String(message));
    } catch (err) {
      console.error("[recorder-preload] sendError failed:", err);
    }
  },

  sendStopped(info) {
    try {
      ipcRenderer.send("recorder:stopped", info);
    } catch (err) {
      console.error("[recorder-preload] sendStopped failed:", err);
    }
  },

  onFrame(callback) {
    try {
      ipcRenderer.on("recorder:frame", (event, dataUrl) => {
        callback(dataUrl);
      });
    } catch (err) {
      console.error("[recorder-preload] onFrame failed:", err);
    }
  },
};
