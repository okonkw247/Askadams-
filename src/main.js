// src/main.js
// Electron main process for Breath Runner.
//
// SmartSpectra wiring in this file is limited to three things (everything
// else lives in src/smartspectra.js):
//   1. the packaged-build native runtime path (SMARTSPECTRA_CAPI_PATH)
//   2. webPreferences.preload = the SDK's own preload bridge
//   3. bindSmartSpectraIpc(win)
//
// Security posture:
//   - contextIsolation + sandbox on, nodeIntegration off
//   - camera permission is granted only to video-only requests from file:// pages
//   - navigation and popups are blocked, so remote content can never inherit
//     the camera grant
//   - the API key stays in the main process and is handed to the renderer
//     only when the renderer asks for it (after the consent screen)

'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, session } = require('electron');

// --- Load .env (never committed; see .env.example) --------------------------
// Dev: <repo>/.env. Packaged: a .env placed next to the executable.
const dotenv = require('dotenv');
for (const p of [
    path.join(__dirname, '..', '.env'),
    path.join(path.dirname(process.execPath), '.env'),
]) {
    if (fs.existsSync(p)) { dotenv.config({ path: p, quiet: true }); break; }
}

// --- (1) SmartSpectra native runtime for packaged builds ---------------------
// A .dll cannot be loaded from inside app.asar, so electron-builder copies the
// platform package to resources/smartspectra/ (see package.json build.win).
// Must be set BEFORE requiring the SDK.
if (app.isPackaged && !process.env.SMARTSPECTRA_CAPI_PATH) {
    const LIB = {
        win32: 'smartspectra_capi.dll',
        darwin: 'libsmartspectra_capi.dylib',
        linux: 'libsmartspectra_capi.so',
    }[process.platform];
    if (LIB) {
        process.env.SMARTSPECTRA_CAPI_PATH = path.join(process.resourcesPath, 'smartspectra', LIB);
    }
}

const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

const INDEX_HTML = path.join(__dirname, '..', 'index.html');
const APP_PRELOAD = path.join(__dirname, 'app-preload.js');

let win = null;
let shutdownDone = false;

function isOurPage(event) {
    const url = (event.senderFrame && event.senderFrame.url) || '';
    return win && event.sender === win.webContents && url.startsWith('file://');
}

function createWindow() {
    win = new BrowserWindow({
        width: 1180,
        height: 760,
        minWidth: 900,
        minHeight: 620,
        backgroundColor: '#0b1020',
        title: 'Breath Runner',
        webPreferences: {
            // (2) The SDK's own preload bridge (exposes window.__smartspectraBridge).
            preload: require.resolve('@smartspectra/node-sdk/preload'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
        },
    });
    win.removeMenu();

    // (3) One SmartSpectraSDK per renderer connection lives behind this call.
    bindSmartSpectraIpc(win);

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());

    // Graceful exit: ask the renderer to call sdk.stop() + sdk.destroy() first,
    // then close. A 4 s failsafe closes anyway if the renderer is unresponsive
    // (bindSmartSpectraIpc also tears the SDK down when the window closes).
    win.on('close', (event) => {
        if (shutdownDone) return;
        event.preventDefault();
        if (win.webContents.isDestroyed() || win.webContents.isCrashed()) {
            shutdownDone = true;
            win.close();
            return;
        }
        win.webContents.send('br:shutdown-request');
        setTimeout(() => finishShutdown(), 4000);
    });
    win.on('closed', () => { win = null; });

    win.loadFile(INDEX_HTML);

    // Opt-in: BREATH_DEVTOOLS=1 npm start  shows the console (camera fps log, SDK errors).
    if (process.env.BREATH_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
}

function finishShutdown() {
    if (shutdownDone) return;
    shutdownDone = true;
    if (win && !win.isDestroyed()) win.close();
}

// --- IPC for the tiny app bridge (src/app-preload.js) ------------------------
ipcMain.handle('br:get-status', (event) => {
    if (!isOurPage(event)) return null;
    return { hasApiKey: Boolean((process.env.SMARTSPECTRA_API_KEY || '').trim()) };
});

ipcMain.handle('br:get-api-key', (event) => {
    if (!isOurPage(event)) return null;
    const key = (process.env.SMARTSPECTRA_API_KEY || '').trim();
    return key || null;
});

ipcMain.on('br:shutdown-complete', (event) => {
    if (isOurPage(event)) finishShutdown();
});

app.whenReady().then(() => {
    const ses = session.defaultSession;

    // Second preload (config + shutdown bridge). registerPreloadScript is
    // Electron 35+; setPreloads covers older versions.
    if (typeof ses.registerPreloadScript === 'function') {
        ses.registerPreloadScript({ type: 'frame', filePath: APP_PRELOAD });
    } else {
        ses.setPreloads([APP_PRELOAD]);
    }

    // Camera only (no microphone), and only for the bundled file:// page.
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
        const mediaTypes = (details && details.mediaTypes) || [];
        const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
        callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
    });

    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) { shutdownDone = false; createWindow(); }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
