// src/app-preload.js
// Minimal bridge for app-level needs. Runs in the sandboxed preload world, so
// it may only require 'electron'. The SmartSpectra bridge is a separate
// preload (@smartspectra/node-sdk/preload) set in src/main.js.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('breathRunner', {
    // { hasApiKey: boolean } - never returns the key itself.
    getStatus: () => ipcRenderer.invoke('br:get-status'),
    // Called only after the user accepts the consent screen.
    getApiKey: () => ipcRenderer.invoke('br:get-api-key'),
    // Main asks the renderer to stop + destroy the SDK before the window closes.
    onShutdownRequest: (callback) => {
        ipcRenderer.on('br:shutdown-request', () => callback());
    },
    shutdownComplete: () => ipcRenderer.send('br:shutdown-complete'),
});
