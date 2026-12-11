// src/renderer/app.js
// UI controller: screens (menu, consent, calibration, game), HUD, game loop.
// Contains no SmartSpectra SDK calls. Those are all in src/smartspectra.js.

'use strict';

const {
    createCameraSession, SDK_WARMUP_SECONDS, ProcessingStatus, LOW_FRAME_RATE_CODE,
} = require('../smartspectra');
const { createDemoSource } = require('./demo');
const { CalmTracker } = require('./calm');
const { Game } = require('./game');

const $ = (id) => document.getElementById(id);
const bridge = window.breathRunner || null; // set by src/app-preload.js

const els = {
    screens: {
        menu: $('screen-menu'),
        consent: $('screen-consent'),
        calibration: $('screen-calibration'),
        lowfps: $('screen-lowfps'),
        game: $('screen-game'),
    },
    lowfpsAttempt: $('lowfps-attempt'),
    btnLowfpsRetry: $('btn-lowfps-retry'),
    btnLowfpsDemo: $('btn-lowfps-demo'),
    btnLowfpsMenu: $('btn-lowfps-menu'),
    banner: $('banner'),
    camStatus: $('cam-status'),
    btnStop: $('btn-stop-camera'),
    btnPlayCamera: $('btn-play-camera'),
    btnPlayDemo: $('btn-play-demo'),
    keyWarning: $('key-warning'),
    chkConsent: $('chk-consent'),
    chkTelemetry: $('chk-telemetry'),
    btnAccept: $('btn-consent-accept'),
    btnBack: $('btn-consent-back'),
    btnCalibCancel: $('btn-calib-cancel'),
    calibTitle: $('calib-title'),
    calibSub: $('calib-sub'),
    calibSeconds: $('calib-seconds'),
    ringFg: $('ring-fg'),
    calibHint: $('calib-hint'),
    calibCode: $('calib-code'),
    previewPlaceholder: $('preview-placeholder'),
    chips: { lighting: $('chip-lighting'), motion: $('chip-motion'), face: $('chip-face') },
    previews: [$('preview-calib'), $('preview-game')],
    miniPreview: $('mini-preview-wrap'),
    canvas: $('game'),
    hudRate: $('hud-rate'),
    hudConf: $('hud-conf'),
    hudCamera: $('hud-camera'),
    hudMode: $('hud-mode'),
    hudScore: $('hud-score'),
    hudDist: $('hud-dist'),
    meterFill: $('meter-fill'),
    gameHint: $('game-hint'),
    demoControls: $('demo-controls'),
    chkFlip: $('chk-flip'),
    btnEndRun: $('btn-end-run'),
};

const RING_LEN = 326.7;
const RATE_FRESH_MS = 12000;
const MAX_LOW_FPS_ATTEMPTS = 3;   // error 14 this many times -> demo mode
const INIT_FRAME_INTERVAL_MS = 250; // loop rate while the camera is initializing

const calm = new CalmTracker();
const game = new Game(els.canvas);

let screen = 'menu';
let kind = null;              // 'camera' | 'demo' | null
let session = null;           // camera session (src/smartspectra.js)
let demo = null;              // demo source
let ending = null;            // in-flight endSession() promise
let calibStartMs = null;
let warmupS = SDK_WARMUP_SECONDS;
let camLabel = 'Idle';
let latest = { rate: null, confidence: 0, atMs: 0 };
let lastValidation = null;
let currentStream = null;     // camera preview stream, if any
let camOpts = null;           // { apiKey, enableTelemetry } for Retry (consent was already given)
let lowFpsCount = 0;          // consecutive error-14 failures
let lowFpsHandling = false;
let actualFps = 0;            // measured camera frame rate (see startFpsProbe)

// --- helpers ---------------------------------------------------------------
// Attach the preview stream only to the video element that is on screen, and
// only once the SDK reports Running. Decoding preview frames while the camera
// is still initializing competes with the SDK for CPU.
function syncPreviews() {
    const ready = Boolean(currentStream) && camLabel === 'Running';
    const target = screen === 'calibration' ? els.previews[0] : screen === 'game' ? els.previews[1] : null;
    for (const v of els.previews) {
        const s = ready && v === target ? currentStream : null;
        if (v.srcObject !== s) {
            v.srcObject = s;
            if (s) v.play().catch(() => {});
        }
    }
    els.previewPlaceholder.hidden = ready && screen === 'calibration';
}

function show(name) {
    screen = name;
    for (const [key, el] of Object.entries(els.screens)) el.hidden = key !== name;
    if (name === 'game') {
        game.resize(); // canvas has no size while hidden
        els.demoControls.hidden = kind !== 'demo';
        els.miniPreview.hidden = kind !== 'camera';
    }
    syncPreviews();
}

function setBanner(text, type) {
    els.banner.textContent = text;
    els.banner.className = 'banner' + (type === 'info' ? ' info' : '');
    els.banner.hidden = !text;
}

function clearBanner() { setBanner('', null); }

function cameraPillState() {
    if (kind === 'demo') return { text: 'Camera: off (demo)', cls: 'pill-demo', short: 'Off (demo)' };
    if (kind === 'camera') {
        if (ending) return { text: 'Camera: stopping', cls: 'pill-busy', short: 'Stopping' };
        switch (camLabel) {
            case 'Running': return {
                text: 'Camera: on', cls: 'pill-on',
                short: actualFps ? `On, ${Math.round(actualFps)} fps` : 'On',
            };
            case 'Starting': return { text: 'Camera: starting', cls: 'pill-busy', short: 'Starting' };
            case 'Stopping': return { text: 'Camera: stopping', cls: 'pill-busy', short: 'Stopping' };
            case 'Error': return { text: 'Camera: error', cls: 'pill-err', short: 'Error' };
            default: return { text: 'Camera: starting', cls: 'pill-busy', short: 'Starting' };
        }
    }
    return { text: 'Camera: off', cls: 'pill-off', short: 'Off' };
}

function updateCamPill() {
    const s = cameraPillState();
    els.camStatus.textContent = s.text;
    els.camStatus.className = `pill ${s.cls}`;
    els.hudCamera.textContent = s.short;
    els.btnStop.disabled = !(kind === 'camera' && !ending);
}

function resetRunState() {
    calm.reset();
    game.reset();
    latest = { rate: null, confidence: 0, atMs: 0 };
    calibStartMs = null;
    lastValidation = null;
    actualFps = 0;
    camLabel = 'Idle';
    for (const chip of Object.values(els.chips)) chip.classList.remove('warn');
    els.calibCode.textContent = 'SDK status: waiting...';
    els.calibHint.textContent = 'Waiting for the camera...';
    els.calibHint.className = 'hint hint-info';
    els.gameHint.textContent = 'Signal OK';
    els.gameHint.className = 'hint hint-info game-hint';
    els.previewPlaceholder.hidden = false;
    els.calibTitle.textContent = 'Sit still and breathe';
}

// --- breath-source handlers (shared by camera + demo) -----------------------
const handlers = {
    onBreathing({ trace, rate }) {
        const nowMs = performance.now();
        const nowS = Date.now() / 1000;
        if (trace && trace.length) {
            game.pushTrace(trace, nowMs);
            calm.pushTrace(trace, nowS);
        }
        if (rate) {
            latest = { rate: rate.value, confidence: rate.confidence, atMs: nowMs };
            calm.pushRate(rate.value, rate.confidence, nowS);
        }
    },

    onValidation(v) {
        lastValidation = v;
        // Always show the exact SDK code and its own hint so a wrong-looking
        // message can be traced to what the SDK actually reported.
        console.log(`[breath-runner] validationStatus ${v.name} (${v.code}) hint="${v.hint}"`);
        els.calibCode.textContent = `SDK status: ${v.name} (code ${v.code})${v.hint ? ` - "${v.hint}"` : ''}`;
        const text = v.hint && v.hint !== v.text ? `${v.text} (${v.hint})` : v.text;
        const cls = v.severity === 'ok' ? 'hint-ok' : v.severity === 'warn' ? 'hint-warn' : 'hint-info';
        els.calibHint.textContent = text;
        els.calibHint.className = `hint ${cls}`;
        els.gameHint.textContent = v.severity === 'ok' ? text : `${v.name}: ${text}`;
        els.gameHint.className = `hint ${cls} game-hint`;
        for (const [name, chip] of Object.entries(els.chips)) {
            chip.classList.toggle('warn', v.severity === 'warn' && v.kind === name);
        }
    },

    onStatus({ status, label }) {
        if (kind === 'camera') {
            camLabel = label;
            if (status === ProcessingStatus.kRunning && calibStartMs == null) {
                calibStartMs = performance.now();
            }
            if (status === ProcessingStatus.kError && !ending) {
                // An 'error' event (e.g. code 14) may arrive just before or after
                // this status. Give it a moment so the friendly handler wins.
                setTimeout(() => {
                    if (kind !== 'camera' || ending || lowFpsHandling) return;
                    if (els.banner.hidden) setBanner('The camera session hit an error and was stopped. You can try again.');
                    endSession().then(goMenu);
                }, 400);
            }
        }
        updateCamPill();
        syncPreviews();
    },

    onStream(stream) {
        currentStream = stream || null;
        syncPreviews();
    },

    onFps(fps) {
        actualFps = fps;
        updateCamPill();
    },

    onError({ code, message, retryable, lowFrameRate }) {
        console.error('[breath-runner] SDK error', code, message, retryable);
        if (lowFrameRate) {
            // Error 14: show friendly guidance + Retry, never the raw message.
            handleLowFrameRate();
            return;
        }
        setBanner(`SmartSpectra error ${code}: ${message}${retryable ? ' (retryable)' : ''}`);
        if (!retryable && kind === 'camera' && !ending) endSession().then(goMenu);
    },
};

// Error 14 (sustained low frame rate). Stops the camera, then either offers a
// Retry or, after MAX_LOW_FPS_ATTEMPTS failures in a row, switches to demo mode.
async function handleLowFrameRate() {
    if (lowFpsHandling || kind !== 'camera') return;
    lowFpsHandling = true;
    lowFpsCount += 1;
    console.warn(`[breath-runner] low frame rate (error 14), occurrence ${lowFpsCount} of ${MAX_LOW_FPS_ATTEMPTS}`);
    try {
        await endSession(); // sdk.stop() + sdk.destroy() + release the camera
    } finally {
        lowFpsHandling = false;
    }
    if (lowFpsCount >= MAX_LOW_FPS_ATTEMPTS) {
        lowFpsCount = 0;
        startDemo();
        setBanner('Your camera could not reach a steady frame rate after 3 tries, so we switched to demo mode. '
            + 'Try again later with brighter light.', 'info');
        return;
    }
    clearBanner();
    els.lowfpsAttempt.textContent = `Attempt ${lowFpsCount} of ${MAX_LOW_FPS_ATTEMPTS}. `
        + `After ${MAX_LOW_FPS_ATTEMPTS} tries the game switches to demo mode.`;
    show('lowfps');
    updateCamPill();
}

// --- session lifecycle -------------------------------------------------------
function goMenu() {
    lowFpsCount = 0;
    show('menu');
    updateCamPill();
}

// Stops the camera (sdk.stop() + sdk.destroy() inside src/smartspectra.js) or demo.
function endSession() {
    if (ending) return ending;
    const s = session;
    const d = demo;
    if (!s && !d) { kind = null; updateCamPill(); return Promise.resolve(); }
    ending = (async () => {
        if (d) d.stop();
        updateCamPill();
        if (s) await s.stop();
        session = null;
        demo = null;
        handlers.onStream(null);
        kind = null;
    })().finally(() => { ending = null; updateCamPill(); });
    updateCamPill();
    return ending;
}

function startDemo() {
    clearBanner();
    lowFpsCount = 0;
    kind = 'demo';
    resetRunState();
    demo = createDemoSource({ handlers });
    warmupS = demo.warmupSeconds;
    els.calibSub.textContent = `Demo mode: simulated breathing, ${warmupS}-second warm-up (the camera path uses ${SDK_WARMUP_SECONDS}).`;
    els.previewPlaceholder.textContent = 'Demo mode: no camera';
    demo.start();
    calibStartMs = performance.now();
    show('calibration');
    updateCamPill();
}

function openConsent() {
    clearBanner();
    els.chkConsent.checked = false;
    els.chkTelemetry.checked = false; // telemetry is opt-in
    els.btnAccept.disabled = true;
    show('consent');
}

async function acceptConsent() {
    els.btnAccept.disabled = true;
    clearBanner();
    lowFpsCount = 0;
    camOpts = { enableTelemetry: els.chkTelemetry.checked }; // consent choices, reused by Retry
    await beginCamera();
}

// Starts a camera session using the consent choices already given.
// The key is fetched from the main process each time and not kept here.
async function beginCamera() {
    clearBanner();
    const apiKey = bridge ? await bridge.getApiKey() : null;
    if (!apiKey) {
        setBanner('No API key found. Copy .env.example to .env, set SMARTSPECTRA_API_KEY, and restart.');
        goMenu();
        return;
    }

    kind = 'camera';
    resetRunState();
    warmupS = SDK_WARMUP_SECONDS;
    els.calibSub.textContent = 'Breathe naturally. The sensor needs about 30 seconds to warm up.';
    els.previewPlaceholder.textContent = 'Starting camera...';

    const mine = createCameraSession({
        apiKey,
        enableTelemetry: camOpts.enableTelemetry,
        handlers,
    });
    session = mine;
    show('calibration');
    updateCamPill();

    try {
        await mine.start();
        if (session === mine && calibStartMs == null) calibStartMs = performance.now();
    } catch (err) {
        if (session !== mine) return; // user cancelled meanwhile
        if (err && err.code === LOW_FRAME_RATE_CODE) {
            await handleLowFrameRate();
            return;
        }
        setBanner(`Could not start the camera: ${err.message || err} (code ${err.code ?? 'n/a'})`);
        await endSession();
        goMenu();
    }
}

function retryCamera() {
    if (!camOpts || kind) return; // need prior consent and no live session
    beginCamera();
}

function enterGame() {
    game.reset();
    calm.meter = 0;
    show('game');
}

// --- per-frame updates -------------------------------------------------------
function updateCalibration(nowMs) {
    const elapsed = calibStartMs == null ? 0 : (nowMs - calibStartMs) / 1000;
    const frac = Math.min(1, elapsed / warmupS);
    els.ringFg.style.strokeDashoffset = String(RING_LEN * (1 - frac));

    if (elapsed < warmupS) {
        els.calibSeconds.textContent = String(Math.ceil(warmupS - elapsed));
        return;
    }
    const fresh = nowMs - latest.atMs < 5000;
    if (fresh && latest.confidence > 0) {
        enterGame();
    } else {
        els.calibSeconds.textContent = '...';
        els.calibTitle.textContent = 'Almost there';
        els.calibSub.textContent = 'Waiting for a confident reading. Check the hints, sit still and keep breathing naturally.';
    }
}

const MODE_TEXT = {
    calm: '(steady)',
    'steady-off': '(steady, outside 6 to 12)',
    erratic: '(erratic)',
    'no-signal': '(waiting for signal)',
};
let lastHudMs = 0;
function updateHud(nowMs, st) {
    if (nowMs - lastHudMs < 100) return;
    lastHudMs = nowMs;
    const fresh = nowMs - latest.atMs < RATE_FRESH_MS && latest.confidence > 0;
    els.hudRate.textContent = fresh && Number.isFinite(latest.rate) ? latest.rate.toFixed(1) : '--';
    els.hudConf.textContent = fresh ? String(Math.round(latest.confidence)) : '--';
    els.meterFill.style.width = `${st.meter.toFixed(1)}%`;
    els.hudMode.textContent = MODE_TEXT[st.mode] || '';
    els.hudScore.textContent = String(game.score);
    els.hudDist.textContent = String(Math.floor(game.distance));
}

let lastFrameMs = performance.now();
let lastInitTickMs = 0;
function frame(nowMs) {
    const dt = Math.min(0.1, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    if (screen === 'calibration') {
        // While the camera is still initializing (not Running yet) keep the UI
        // loop light: ~4 updates/s so the main thread stays free for the SDK.
        const initializing = kind === 'camera' && camLabel !== 'Running';
        if (!initializing || nowMs - lastInitTickMs >= INIT_FRAME_INTERVAL_MS) {
            lastInitTickMs = nowMs;
            updateCalibration(nowMs);
        }
    } else if (screen === 'game') {
        const st = calm.update(dt, Date.now() / 1000);
        game.update(dt, st, nowMs);
        game.draw(nowMs);
        updateHud(nowMs, st);
    }
    requestAnimationFrame(frame);
}

// --- wiring ------------------------------------------------------------------
els.btnPlayCamera.addEventListener('click', openConsent);
els.btnPlayDemo.addEventListener('click', startDemo);
els.btnBack.addEventListener('click', goMenu);
els.chkConsent.addEventListener('change', () => { els.btnAccept.disabled = !els.chkConsent.checked; });
els.btnAccept.addEventListener('click', acceptConsent);

els.btnStop.addEventListener('click', async () => {
    await endSession();
    setBanner('Camera stopped.', 'info');
    goMenu();
});
els.btnCalibCancel.addEventListener('click', async () => { await endSession(); goMenu(); });
els.btnLowfpsRetry.addEventListener('click', retryCamera);
els.btnLowfpsDemo.addEventListener('click', startDemo);
els.btnLowfpsMenu.addEventListener('click', goMenu);
els.btnEndRun.addEventListener('click', async () => { await endSession(); goMenu(); });

function setDemoMode(mode) {
    if (!demo) return;
    demo.setMode(mode);
    for (const b of els.demoControls.querySelectorAll('[data-demo]')) {
        b.classList.toggle('btn-primary', b.dataset.demo === mode);
    }
}
for (const b of els.demoControls.querySelectorAll('[data-demo]')) {
    b.addEventListener('click', () => setDemoMode(b.dataset.demo));
}
window.addEventListener('keydown', (e) => {
    if (kind !== 'demo' || e.repeat) return;
    if (e.key === '1') setDemoMode('calm');
    else if (e.key === '2') setDemoMode('fast');
    else if (e.key === '3') setDemoMode('erratic');
});

// The SDK does not document which direction the chest waveform moves on
// inhale, so the user can flip it.
els.chkFlip.checked = localStorage.getItem('br.flipWaveform') === '1';
game.flip = els.chkFlip.checked;
els.chkFlip.addEventListener('change', () => {
    game.flip = els.chkFlip.checked;
    localStorage.setItem('br.flipWaveform', game.flip ? '1' : '0');
});

// Exit: main asks us to stop and destroy the SDK before the window closes.
if (bridge) {
    bridge.onShutdownRequest(async () => {
        try { await endSession(); } finally { bridge.shutdownComplete(); }
    });
}
// Backstop if the page unloads some other way.
window.addEventListener('beforeunload', () => { if (session) void session.stop(); });

(async function init() {
    const status = bridge ? await bridge.getStatus() : null;
    const hasKey = Boolean(status && status.hasApiKey);
    els.keyWarning.hidden = hasKey;
    els.btnPlayCamera.disabled = !hasKey;
    show('menu');
    updateCamPill();
    requestAnimationFrame(frame);
})();
