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
const { createAudio } = require('./audio');
const { RunStats, formatTime, recordScore } = require('./stats');

const $ = (id) => document.getElementById(id);
const bridge = window.breathRunner || null; // set by src/app-preload.js

const els = {
    screens: {
        menu: $('screen-menu'),
        consent: $('screen-consent'),
        calibration: $('screen-calibration'),
        lowfps: $('screen-lowfps'),
        summary: $('screen-summary'),
        game: $('screen-game'),
    },
    pacer: $('pacer'),
    chkSound: $('chk-sound'),
    chkPacer: $('chk-pacer'),
    sum: {
        badge: $('sum-badge'), score: $('sum-score'), dist: $('sum-dist'), gates: $('sum-gates'),
        orbs: $('sum-orbs'), falls: $('sum-falls'), calm: $('sum-calm'), streak: $('sum-streak'), rate: $('sum-rate'),
        time: $('sum-time'), chart: $('sum-chart'), scores: $('sum-scores'),
        btnMenu: $('btn-sum-menu'), btnAgain: $('btn-sum-again'),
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
const GAME_FRAME_MS = 1000 / 30;   // game loop rate while playing (see frame())

const calm = new CalmTracker();
const game = new Game(els.canvas);
const audio = createAudio();
const runStats = new RunStats();
const MIN_RECORDED_RUN_S = 5;  // shorter runs are not added to the high-score list
const FALL_RESTART_S = 1.8;    // keep in step with game.js
let lastKind = null;           // 'camera' | 'demo' of the run that just ended (for Play again)
let prevMeter = 0;
let prevStumbling = false;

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
        els.pacer.hidden = !els.chkPacer.checked;
    } else {
        audio.setBreath(0, false); // fade the breath tone out whenever the game screen is left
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

// Touching a pillar ends the attempt. The attempt's score goes on the local
// top-5 list, then the run starts again from zero (the camera keeps running,
// so there is no new warm-up).
function restartAfterFall() {
    const s = runStats.summary(game);
    if (s.time >= MIN_RECORDED_RUN_S) recordScore(s.score);
    const falls = game.falls;
    game.reset();
    game.falls = falls;
    runStats.reset();
    calm.meter = 0;
    prevMeter = 0;
    prevStumbling = false;
}

function enterGame() {
    lastGameTickMs = 0;
    game.reset();
    game.falls = 0;
    runStats.reset();
    calm.meter = 0;
    prevMeter = 0;
    prevStumbling = false;
    show('game');
}

// --- run summary -------------------------------------------------------------
function drawSummaryChart(series) {
    const c = els.sum.chart.getContext('2d');
    const w = els.sum.chart.width;
    const h = els.sum.chart.height;
    c.clearRect(0, 0, w, h);
    c.strokeStyle = 'rgba(140,170,255,0.2)';
    c.lineWidth = 1;
    for (const f of [0.25, 0.5, 0.75]) { c.beginPath(); c.moveTo(0, h * f); c.lineTo(w, h * f); c.stroke(); }
    if (series.length < 2) return;
    c.strokeStyle = '#5ee1ff';
    c.fillStyle = 'rgba(94,225,255,0.15)';
    c.lineWidth = 2;
    c.beginPath();
    series.forEach((v, i) => {
        const x = (i / (series.length - 1)) * (w - 4) + 2;
        const y = h - 4 - (v / 100) * (h - 8);
        if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    });
    c.stroke();
    c.lineTo(w - 2, h - 2); c.lineTo(2, h - 2); c.closePath(); c.fill();
}

function showSummary(s) {
    const recorded = s.time >= MIN_RECORDED_RUN_S;
    const result = recorded ? recordScore(s.score) : { scores: [], rank: null };
    els.sum.score.textContent = String(s.score);
    els.sum.dist.textContent = `${s.distance} m`;
    els.sum.gates.textContent = `${s.gatesPassed} / ${s.gatesTotal}`;
    els.sum.orbs.textContent = String(s.orbs);
    els.sum.falls.textContent = String(s.falls);
    els.sum.calm.textContent = `${formatTime(s.calmTime)} (${Math.round(s.calmPct)}%)`;
    els.sum.streak.textContent = formatTime(s.bestStreak);
    els.sum.rate.textContent = s.avgCalmRate == null ? '--' : `${s.avgCalmRate.toFixed(1)}/min`;
    els.sum.time.textContent = formatTime(s.time);
    els.sum.badge.textContent = !recorded ? 'Short run, not added to the high scores.'
        : result.rank === 1 ? 'New high score!'
        : result.rank ? `You made the top ${result.scores.length}. Rank ${result.rank}.`
        : 'Good run. Try again to beat your best.';
    els.sum.scores.textContent = '';
    result.scores.forEach((e, i) => {
        const line = document.createElement('div');
        line.textContent = `${i + 1}. ${e.score} (${e.date})`;
        if (result.rank === i + 1) line.className = 'me';
        els.sum.scores.appendChild(line);
    });
    drawSummaryChart(s.series);
    show('summary');
}

// Ends the run: builds the summary from the live game state, stops the camera /
// demo (sdk.stop() + sdk.destroy()), then shows the summary. Outside the game
// screen there is nothing to summarise, so go straight to the menu.
async function finishRun(bannerText) {
    const summary = screen === 'game' ? runStats.summary(game) : null;
    lastKind = kind;
    await endSession();
    if (bannerText) setBanner(bannerText, 'info');
    if (summary) showSummary(summary); else goMenu();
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
let lastGameTickMs = 0;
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
        // Run the game at ~30 Hz instead of the display's rate (often 60+). The
        // camera pipeline shares this thread, so halving our work helps it keep
        // its frame rate up. Skipped frames are folded into the next dt.
        if (nowMs - lastGameTickMs < GAME_FRAME_MS - 2) { requestAnimationFrame(frame); return; }
        const gdt = Math.min(0.1, (nowMs - (lastGameTickMs || nowMs - GAME_FRAME_MS)) / 1000);
        lastGameTickMs = nowMs;
        const st = calm.update(gdt, Date.now() / 1000);
        runStats.update(gdt, st);
        game.update(gdt, st, nowMs);
        game.draw(nowMs);
        updateHud(nowMs, st);

        // Sound: tone follows the runner's height; short effects for events.
        audio.setBreath(game.height, true);
        for (const ev of game.drainEvents()) {
            if (ev === 'orb') audio.orb();
            else if (ev === 'gate-pass') audio.gatePass();
            else if (ev === 'fall') { audio.gateHit(); audio.stumble(); }
        }
        if (game.fallen && game.fallT >= FALL_RESTART_S) restartAfterFall();
        if (st.stumbling && !prevStumbling) audio.stumble();
        if ((prevMeter < 50 && st.meter >= 50) || (prevMeter < 99.5 && st.meter >= 99.5)) audio.chime();
        prevMeter = st.meter;
        prevStumbling = st.stumbling;
    }
    requestAnimationFrame(frame);
}

// --- wiring ------------------------------------------------------------------
els.btnPlayCamera.addEventListener('click', openConsent);
els.btnPlayDemo.addEventListener('click', startDemo);
els.btnBack.addEventListener('click', goMenu);
els.chkConsent.addEventListener('change', () => { els.btnAccept.disabled = !els.chkConsent.checked; });
els.btnAccept.addEventListener('click', acceptConsent);

// Browsers only start audio after a user gesture.
document.addEventListener('pointerdown', () => audio.resume());
document.addEventListener('keydown', () => audio.resume());

els.btnStop.addEventListener('click', () => finishRun('Camera stopped.'));
els.sum.btnMenu.addEventListener('click', goMenu);
els.sum.btnAgain.addEventListener('click', () => {
    if (lastKind === 'demo') startDemo();
    else if (lastKind === 'camera' && camOpts) retryCamera();
    else goMenu();
});

els.chkSound.checked = localStorage.getItem('br.sound') !== '0';
audio.setMuted(!els.chkSound.checked);
els.chkSound.addEventListener('change', () => {
    audio.setMuted(!els.chkSound.checked);
    localStorage.setItem('br.sound', els.chkSound.checked ? '1' : '0');
});
els.chkPacer.checked = localStorage.getItem('br.pacer') !== '0';
els.chkPacer.addEventListener('change', () => {
    els.pacer.hidden = !els.chkPacer.checked;
    localStorage.setItem('br.pacer', els.chkPacer.checked ? '1' : '0');
});
els.btnCalibCancel.addEventListener('click', async () => { await endSession(); goMenu(); });
els.btnLowfpsRetry.addEventListener('click', retryCamera);
els.btnLowfpsDemo.addEventListener('click', startDemo);
els.btnLowfpsMenu.addEventListener('click', goMenu);
els.btnEndRun.addEventListener('click', () => finishRun());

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
    // Build the game textures while the user is still on the menu (the camera is
    // not running yet, so this one-off ~70 ms cost cannot starve it).
    setTimeout(() => game.prepareArt(), 200);
})();
