// src/renderer/calm.js
// Pure game logic (no DOM, no SDK). Turns breathing data into the "calm meter"
// and runner speed/glow/stumble state.
//
// Inputs
//   pushRate(value, confidence, nowS)  breathing rate in breaths/min + confidence 0-100
//   pushTrace(samples, nowS)           live waveform samples [{ t, v }]
//
// Rules (tuning constants below, all in one place):
//   - Calm:     smoothed rate inside 6-12 breaths/min and breathing is regular
//   - Erratic:  rate jumping around, uneven breath-to-breath timing, or rate
//               far outside a plausible range -> the runner stumbles
//   - Steady but outside 6-12: neutral, meter drifts down slowly
//   - Weak/missing signal: meter HOLDS. Bad lighting is never punished.
//
// This is a game mechanic, not a measurement. No health conclusions are drawn.

'use strict';

const TUNING = {
    CALM_MIN_BPM: 6,
    CALM_MAX_BPM: 12,
    HARD_MIN_BPM: 4,          // below/above these the run counts as erratic
    HARD_MAX_BPM: 24,
    RATE_WINDOW_S: 15,        // history used for rate steadiness
    SIGNAL_TIMEOUT_S: 10,     // no usable rate sample for this long = no signal
    MIN_CONFIDENCE: 30,       // SDK confidence (0-100) needed to score; 'stable' is >= 45
    ERRATIC_RATE_SD: 2.5,     // breaths/min standard deviation across the window
    ERRATIC_RATE_SPREAD: 7,   // max - min across the window
    ERRATIC_CYCLE_CV: 0.35,   // breath-to-breath interval variation (sd / mean)
    METER_GAIN_CALM: 8,       // meter points per second
    METER_LOSS_STEADY_OFF: 3,
    METER_LOSS_ERRATIC: 18,
};

// ---------------------------------------------------------------------------
// CycleDetector: finds inhale peaks in the live waveform and measures how
// even the spacing between breaths is. Scale-free (works on any waveform units).
// ---------------------------------------------------------------------------
class CycleDetector {
    constructor() { this.reset(); }

    reset() {
        this.buf = [];
        this.smooth = null;
        this.dir = 1;          // 1 = looking for a peak, -1 = looking for a trough
        this.extV = null;
        this.extT = 0;
        this.peaks = [];       // peak times (s), newest last
    }

    push(t, v) {
        if (!Number.isFinite(v) || !Number.isFinite(t)) return;
        this.smooth = this.smooth == null ? v : this.smooth + 0.25 * (v - this.smooth);
        const s = this.smooth;

        this.buf.push({ t, s });
        while (this.buf.length && t - this.buf[0].t > 10) this.buf.shift();

        let min = Infinity;
        let max = -Infinity;
        for (const p of this.buf) {
            if (p.s < min) min = p.s;
            if (p.s > max) max = p.s;
        }
        const range = max - min;
        if (this.extV == null) { this.extV = s; this.extT = t; }
        if (!(range > 0)) return;
        const thr = 0.3 * range;

        if (this.dir > 0) {
            if (s > this.extV) { this.extV = s; this.extT = t; }
            else if (this.extV - s > thr) {
                this._addPeak(this.extT);
                this.dir = -1; this.extV = s; this.extT = t;
            }
        } else if (s < this.extV) {
            this.extV = s; this.extT = t;
        } else if (s - this.extV > thr) {
            this.dir = 1; this.extV = s; this.extT = t;
        }
    }

    _addPeak(t) {
        const last = this.peaks[this.peaks.length - 1];
        if (last != null && t - last < 0.8) return;      // too close: noise
        if (last != null && t - last > 15) this.peaks = []; // long gap: start over
        this.peaks.push(t);
        if (this.peaks.length > 8) this.peaks.shift();
    }

    /** { n, mean, cv } over the most recent breath intervals (seconds). */
    stats() {
        const iv = [];
        for (let i = 1; i < this.peaks.length; i++) iv.push(this.peaks[i] - this.peaks[i - 1]);
        if (iv.length < 2) return { n: iv.length, mean: 0, cv: 0 };
        const mean = iv.reduce((a, b) => a + b, 0) / iv.length;
        const variance = iv.reduce((a, b) => a + (b - mean) * (b - mean), 0) / iv.length;
        return { n: iv.length, mean, cv: mean > 0 ? Math.sqrt(variance) / mean : 0 };
    }

    lastPeakT() { return this.peaks.length ? this.peaks[this.peaks.length - 1] : null; }
}

// ---------------------------------------------------------------------------
// CalmTracker
// ---------------------------------------------------------------------------
class CalmTracker {
    constructor(tuning = TUNING) {
        this.k = tuning;
        this.cycles = new CycleDetector();
        this.reset();
    }

    reset() {
        this.rates = [];           // { t, v }
        this.latest = null;        // { t, conf }
        this.cycles.reset();
        this.meter = 0;            // 0-100
        this.speedMul = 0.8;       // eased toward a target
        this.glow = 0;             // 0-1, eased
        this.mode = 'no-signal';
    }

    pushRate(value, confidence, nowS) {
        if (!Number.isFinite(value)) return;
        this.latest = { t: nowS, conf: confidence || 0 };
        if ((confidence || 0) >= this.k.MIN_CONFIDENCE) this.rates.push({ t: nowS, v: value });
    }

    pushTrace(samples, nowS) {
        for (const s of samples) this.cycles.push(Number.isFinite(s.t) && s.t > 0 ? s.t : nowS, s.v);
    }

    update(dt, nowS) {
        const k = this.k;
        while (this.rates.length && nowS - this.rates[0].t > k.RATE_WINDOW_S) this.rates.shift();

        const signalOk = Boolean(this.latest)
            && this.latest.conf >= k.MIN_CONFIDENCE
            && nowS - this.latest.t <= k.SIGNAL_TIMEOUT_S
            && this.rates.length > 0;

        let mode = 'no-signal';
        let smoothRate = null;
        let sd = 0;

        if (signalOk) {
            const vals = this.rates.map((r) => r.v);
            const recent = vals.slice(-3);
            smoothRate = recent.reduce((a, b) => a + b, 0) / recent.length;

            let erratic = smoothRate < k.HARD_MIN_BPM || smoothRate > k.HARD_MAX_BPM;
            if (vals.length >= 3) {
                const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
                sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / vals.length);
                const spread = Math.max(...vals) - Math.min(...vals);
                if (sd > k.ERRATIC_RATE_SD || spread > k.ERRATIC_RATE_SPREAD) erratic = true;
            }
            const cs = this.cycles.stats();
            const lastPeak = this.cycles.lastPeakT();
            const cyclesFresh = lastPeak != null && Math.abs(nowS - lastPeak) < 20;
            if (cs.n >= 4 && cyclesFresh && cs.cv > k.ERRATIC_CYCLE_CV) erratic = true;

            if (erratic) mode = 'erratic';
            else if (smoothRate >= k.CALM_MIN_BPM && smoothRate <= k.CALM_MAX_BPM) mode = 'calm';
            else mode = 'steady-off';
        }
        this.mode = mode;

        // Meter
        if (mode === 'calm') this.meter += k.METER_GAIN_CALM * dt;
        else if (mode === 'steady-off') this.meter -= k.METER_LOSS_STEADY_OFF * dt;
        else if (mode === 'erratic') this.meter -= k.METER_LOSS_ERRATIC * dt;
        this.meter = Math.max(0, Math.min(100, this.meter));

        // Speed and glow ease toward targets so changes feel physical.
        let targetSpeed;
        if (mode === 'calm') targetSpeed = 0.6 + 0.7 * (this.meter / 100);
        else if (mode === 'steady-off') targetSpeed = 0.55;
        else if (mode === 'erratic') targetSpeed = 0.3;
        else targetSpeed = this.speedMul; // no signal: hold
        this.speedMul += (targetSpeed - this.speedMul) * Math.min(1, dt * 1.5);

        const targetGlow = mode === 'calm' ? this.meter / 100 : 0;
        this.glow += (targetGlow - this.glow) * Math.min(1, dt * 1.5);

        return {
            mode,
            meter: this.meter,
            speedMul: this.speedMul,
            glow: this.glow,
            stumbling: mode === 'erratic',
            smoothRate,
            rateSd: sd,
        };
    }
}

module.exports = { CalmTracker, CycleDetector, TUNING };
