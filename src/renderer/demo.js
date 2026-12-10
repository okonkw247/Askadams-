// src/renderer/demo.js
// Demo mode: simulated breathing, no camera and no SmartSpectra SDK involved.
// Produces the same "breath source" events as src/smartspectra.js so the game
// cannot tell the difference.
//
// Modes (switch live with buttons or keys 1/2/3):
//   calm    ~9 breaths/min, gentle drift         -> fast and glowing
//   fast    ~20 breaths/min, regular             -> neutral
//   erratic random pace and depth every 1-3 s    -> stumbling
//
// Like the real SDK, confidence is 0 during warm-up and only then rises.

'use strict';

const DEMO_WARMUP_SECONDS = 6; // the camera path uses the SDK's 30 s

function createDemoSource({ handlers, warmupSeconds = DEMO_WARMUP_SECONDS }) {
    let timer = null;
    let startedAt = 0;
    let lastTick = 0;
    let lastRateEmit = 0;
    let phase = 0;
    let instRate = 9;          // breaths/min driving the waveform
    let rateEst = 9;           // lagging estimate, like a windowed SDK readout
    let amp = 1;
    let target = 9;
    let nextRetarget = 0;
    let mode = 'calm';
    let t = 0;                 // seconds since start

    function pickTarget() {
        if (mode === 'calm') {
            target = 9 + 0.8 * Math.sin(t / 7);
        } else if (mode === 'fast') {
            target = 20;
        } else {
            target = 4 + Math.random() * 22;
            amp = 0.4 + Math.random() * 1.1;
            nextRetarget = t + 1 + Math.random() * 2;
            return;
        }
        amp += (1 - amp) * 0.5;
        nextRetarget = t + 1;
    }

    function tick() {
        const now = performance.now();
        const dt = Math.min(0.1, (now - lastTick) / 1000);
        lastTick = now;
        t = (now - startedAt) / 1000;

        if (t >= nextRetarget) pickTarget();
        const tau = mode === 'erratic' ? 0.35 : 1.2;
        instRate += (target - instRate) * Math.min(1, dt / tau);
        phase += 2 * Math.PI * (instRate / 60) * dt;

        const noise = (Math.random() - 0.5) * (mode === 'erratic' ? 0.18 : 0.04);
        const v = Math.sin(phase) * amp + noise;
        const epochS = Date.now() / 1000;

        const rateTau = mode === 'erratic' ? 2 : 4;
        rateEst += (instRate - rateEst) * Math.min(1, dt / rateTau);

        let rate = null;
        if (now - lastRateEmit >= 1000) {
            lastRateEmit = now;
            const warmed = t >= warmupSeconds;
            const confidence = warmed ? Math.min(92, 40 + (t - warmupSeconds) * 10) + (Math.random() * 4 - 2) : 0;
            rate = { value: rateEst, confidence, stable: confidence >= 45 };
        }
        handlers.onBreathing({ trace: [{ t: epochS, v }], rate });
    }

    return {
        start() {
            if (timer) return;
            startedAt = performance.now();
            lastTick = startedAt;
            lastRateEmit = 0;
            phase = 0; instRate = 9; rateEst = 9; amp = 1; t = 0; nextRetarget = 0;
            mode = 'calm';
            handlers.onStatus({ status: 3, label: 'Demo' });
            handlers.onValidation({
                code: 0, name: 'Ok', kind: 'ok', severity: 'ok',
                text: 'Demo mode: simulated breathing, no camera in use.', hint: '',
            });
            handlers.onStream(null);
            timer = setInterval(tick, 33);
        },
        stop() {
            if (timer) { clearInterval(timer); timer = null; }
            handlers.onStatus({ status: 1, label: 'Idle' });
        },
        setMode(next) {
            if (!['calm', 'fast', 'erratic'].includes(next)) return;
            mode = next;
            nextRetarget = 0;
        },
        getMode: () => mode,
        isActive: () => timer !== null,
        warmupSeconds,
    };
}

module.exports = { createDemoSource, DEMO_WARMUP_SECONDS };
