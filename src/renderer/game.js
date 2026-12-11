// src/renderer/game.js
// Canvas renderer for the runner. No SDK, no DOM besides the canvas.
//
//   Inhale (waveform rising)  -> runner rises
//   Exhale (waveform falling) -> runner glides down
//   Calm meter high           -> faster, glowing, golden trail
//   Erratic breathing         -> stumble: tilt, shake, red tint, slow down

'use strict';

const W = 960;           // logical size; the canvas is scaled to fit
const H = 540;
const GROUND_Y = 440;
const RUNNER_X = 250;
const MAX_RISE = 250;
const BASE_SPEED = 260;  // px/s at speedMul 1
const PX_PER_METER = 40;

// Breath gates: a wall with a gap either HIGH (breathe in to rise through it) or
// LOW (breathe out to glide through it). Gaps alternate. The gap is generous
// because the waveform is auto-scaled, and gates are free when there is no signal.
const GATE_SPACING_PX = 1100;
const GATE_HALF = 0.24;       // gap half-height as a fraction of the rise range
const GATE_HIGH = 0.85;
const GATE_LOW = 0.15;
const GATE_BONUS = 25;

// Rolling auto-gain: maps raw waveform values to 0..1 using the last few seconds.
class WaveformNormalizer {
    constructor(windowS = 8) {
        this.windowS = windowS;
        this.samples = []; // { at, v }
        this.value = 0.5;
        this.history = []; // { at, n } for the on-screen strip
    }

    reset() { this.samples.length = 0; this.history.length = 0; this.value = 0.5; }

    push(v, nowMs) {
        this.samples.push({ at: nowMs, v });
        const cut = nowMs - this.windowS * 1000;
        while (this.samples.length && this.samples[0].at < cut) this.samples.shift();
    }

    /** Latest raw value -> 0..1 (optionally flipped). */
    current(flip) {
        const n = this.samples.length;
        if (n === 0) return this.value;
        let min = Infinity;
        let max = -Infinity;
        for (const s of this.samples) { if (s.v < min) min = s.v; if (s.v > max) max = s.v; }
        const range = max - min;
        if (!(range > 1e-9)) return 0.5;
        let x = (this.samples[n - 1].v - min) / range;
        if (flip) x = 1 - x;
        return x;
    }
}

class Game {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.norm = new WaveformNormalizer();
        this.flip = false;
        this.resize = this.resize.bind(this);
        window.addEventListener('resize', this.resize);
        this.resize();
        this.reset();
    }

    reset() {
        this.norm.reset();
        this.height = 0.5;       // smoothed 0..1
        this.prevHeight = 0.5;
        this.vy = 0;             // rising (+) / gliding (-)
        this.distance = 0;       // meters
        this.orbCount = 0;
        this.score = 0;
        this.orbs = [];
        this.gates = [];
        this.gateDist = GATE_SPACING_PX * 0.6; // first gate arrives a little sooner
        this.gateHigh = true;
        this.gatesPassed = 0;
        this.gatesHit = 0;
        this.hitT = 0;
        this.events = [];        // drained by the app: 'gate-pass' | 'gate-hit' | 'orb'
        this.particles = [];
        this.nextOrbIn = 1;
        this.runPhase = 0;
        this.scroll = 0;
        this.stumbleT = 0;
        this.clock = 0;
        this.calm = { mode: 'no-signal', meter: 0, speedMul: 0.8, glow: 0, stumbling: false };
        this.history = [];
    }

    resize() {
        const dpr = window.devicePixelRatio || 1;
        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(320, Math.floor(rect.width));
        const h = Math.max(180, Math.floor(rect.height || (rect.width * H) / W));
        this.canvas.width = Math.floor(w * dpr);
        this.canvas.height = Math.floor(h * dpr);
        this.scale = Math.min(this.canvas.width / W, this.canvas.height / H);
        this.offX = (this.canvas.width - W * this.scale) / 2;
        this.offY = (this.canvas.height - H * this.scale) / 2;
    }

    pushTrace(samples, nowMs) {
        for (const s of samples) this.norm.push(s.v, nowMs);
    }

    get speed() { return BASE_SPEED * this.calm.speedMul * (this.hitT > 0 ? 0.65 : 1); }

    /** Returns and clears pending game events (for sound). */
    drainEvents() { const e = this.events; this.events = []; return e; }

    update(dt, calmState, nowMs) {
        this.calm = calmState;
        this.clock += dt;

        // Smooth the waveform into a runner height (fast enough to feel live).
        const target = this.norm.current(this.flip);
        const prev = this.height;
        this.height += (target - this.height) * Math.min(1, dt * 14);
        this.vy = dt > 0 ? (this.height - prev) / dt : 0;

        this.history.push({ at: nowMs, n: this.height });
        while (this.history.length && nowMs - this.history[0].at > 20000) this.history.shift();

        const sp = this.speed;
        this.scroll += sp * dt;
        this.distance += (sp * dt) / PX_PER_METER;
        this.runPhase += sp * dt * 0.035;

        this.stumbleT = this.calm.stumbling ? this.stumbleT + dt : Math.max(0, this.stumbleT - dt * 2);
        this.hitT = Math.max(0, this.hitT - dt);

        // Gates
        this.gateDist -= sp * dt;
        if (this.gateDist <= 0) {
            this.gates.push({ x: W + 40, f: this.gateHigh ? GATE_HIGH : GATE_LOW, done: false, result: null });
            this.gateHigh = !this.gateHigh;
            this.gateDist = GATE_SPACING_PX;
        }
        const signalOk = this.calm.mode !== 'no-signal';
        for (const g of this.gates) {
            g.x -= sp * dt;
            if (!g.done && g.x <= RUNNER_X) {
                g.done = true;
                if (!signalOk) {
                    g.result = 'free'; // no reading right now: never penalise
                } else if (Math.abs(this.height - g.f) <= GATE_HALF) {
                    g.result = 'pass';
                    this.gatesPassed += 1;
                    this.events.push('gate-pass');
                    this.burst(RUNNER_X, this.runnerY(), 14, 150);
                } else {
                    g.result = 'hit';
                    this.gatesHit += 1;
                    this.hitT = 0.8;
                    this.events.push('gate-hit');
                }
            }
        }
        this.gates = this.gates.filter((g) => g.x > -60);

        // Orbs (not spawned right next to a gate)
        this.nextOrbIn -= dt;
        if (this.nextOrbIn <= 0) {
            const nearGate = this.gates.some((g) => Math.abs(g.x - (W + 40)) < 220);
            if (!nearGate) {
                this.orbs.push({ x: W + 40, f: 0.1 + Math.random() * 0.8, taken: false, born: this.clock });
            }
            this.nextOrbIn = 0.9 + Math.random() * 0.9;
        }
        const ry = this.runnerY();
        for (const o of this.orbs) {
            o.x -= sp * dt;
            if (!o.taken && !this.calm.stumbling) {
                const oy = this.orbY(o);
                if (Math.hypot(o.x - RUNNER_X, oy - ry) < 38) {
                    o.taken = true;
                    this.orbCount += 1;
                    this.events.push('orb');
                    this.burst(o.x, oy, 8, 45);
                }
            }
        }
        this.orbs = this.orbs.filter((o) => o.x > -40 && !o.taken);

        // Trail particles
        if (this.calm.glow > 0.25 && Math.random() < 0.7) {
            this.particles.push({
                x: RUNNER_X - 14, y: ry + (Math.random() - 0.5) * 24,
                vx: -sp * 0.4 - Math.random() * 40, vy: (Math.random() - 0.5) * 30,
                life: 0.7, max: 0.7, hue: 50,
            });
        }
        for (const p of this.particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt; }
        this.particles = this.particles.filter((p) => p.life > 0);

        this.score = Math.floor(this.distance) + this.orbCount * 10 + this.gatesPassed * GATE_BONUS;
    }

    runnerY() { return GROUND_Y - 34 - this.height * MAX_RISE; }
    orbY(o) { return GROUND_Y - 34 - o.f * MAX_RISE + Math.sin(this.clock * 3 + o.born) * 4; }

    burst(x, y, n, hue) {
        for (let i = 0; i < n; i++) {
            const a = Math.random() * Math.PI * 2;
            const s = 60 + Math.random() * 120;
            this.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 0.5, max: 0.5, hue });
        }
    }

    // ---- drawing ----------------------------------------------------------
    draw(nowMs) {
        const c = this.ctx;
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, this.canvas.width, this.canvas.height);
        c.fillStyle = '#070b17';
        c.fillRect(0, 0, this.canvas.width, this.canvas.height);
        c.setTransform(this.scale, 0, 0, this.scale, this.offX, this.offY);
        c.save();
        c.beginPath(); c.rect(0, 0, W, H); c.clip();

        const stumble = Math.max(Math.min(1, this.stumbleT / 0.4), Math.min(1, this.hitT / 0.4));
        if (stumble > 0) c.translate((Math.random() - 0.5) * 5 * stumble, (Math.random() - 0.5) * 5 * stumble);

        this.drawBackground(c);
        this.drawGates(c);
        this.drawOrbs(c);
        this.drawParticles(c);
        this.drawRunner(c, stumble);
        this.drawWaveform(c, nowMs);

        if (stumble > 0) {
            const g = c.createRadialGradient(W / 2, H / 2, H * 0.3, W / 2, H / 2, H * 0.85);
            g.addColorStop(0, 'rgba(255,60,60,0)');
            g.addColorStop(1, `rgba(255,60,60,${0.35 * stumble})`);
            c.fillStyle = g;
            c.fillRect(-10, -10, W + 20, H + 20);
        }
        c.restore();
    }

    drawBackground(c) {
        const glow = this.calm.glow;
        const sky = c.createLinearGradient(0, 0, 0, GROUND_Y);
        sky.addColorStop(0, `hsl(${230 - glow * 20}, 55%, ${9 + glow * 5}%)`);
        sky.addColorStop(1, `hsl(${215 - glow * 150}, 60%, ${18 + glow * 14}%)`);
        c.fillStyle = sky;
        c.fillRect(0, 0, W, GROUND_Y);

        // Stars
        c.fillStyle = 'rgba(255,255,255,0.6)';
        for (let i = 0; i < 40; i++) {
            const x = ((i * 197 - this.scroll * 0.03) % W + W) % W;
            const y = (i * 71) % 220;
            c.fillRect(x, y, 2, 2);
        }
        // Two parallax ridges
        this.ridge(c, 0.12, 330, 70, 'rgba(30,45,90,0.9)', 0.012);
        this.ridge(c, 0.3, 390, 55, 'rgba(20,32,66,1)', 0.02);

        // Ground
        c.fillStyle = '#0d1630';
        c.fillRect(0, GROUND_Y, W, H - GROUND_Y);
        c.strokeStyle = `hsl(${190 - glow * 140}, 80%, ${40 + glow * 20}%)`;
        c.lineWidth = 3;
        c.beginPath(); c.moveTo(0, GROUND_Y); c.lineTo(W, GROUND_Y); c.stroke();
        c.strokeStyle = 'rgba(120,160,255,0.18)';
        c.lineWidth = 1;
        for (let i = 0; i < 16; i++) {
            const x = ((i * 90 - this.scroll) % (W + 90) + (W + 90)) % (W + 90) - 45;
            c.beginPath(); c.moveTo(x, GROUND_Y); c.lineTo(x - 60, H); c.stroke();
        }
    }

    ridge(c, parallax, baseY, amp, color, freq) {
        c.fillStyle = color;
        c.beginPath();
        c.moveTo(0, GROUND_Y);
        for (let x = 0; x <= W; x += 12) {
            const wx = x + this.scroll * parallax;
            const y = baseY - amp * (0.5 + 0.5 * Math.sin(wx * freq) * Math.cos(wx * freq * 0.37 + 1.3));
            c.lineTo(x, y);
        }
        c.lineTo(W, GROUND_Y);
        c.closePath();
        c.fill();
    }

    drawGates(c) {
        const half = GATE_HALF * MAX_RISE;
        for (const g of this.gates) {
            const cy = GROUND_Y - 34 - g.f * MAX_RISE;
            const top = Math.max(0, cy - half);
            const bottom = Math.min(GROUND_Y, cy + half);
            const color = g.result === 'pass' ? '90,230,150' : g.result === 'hit' ? '255,110,110' : '94,225,255';
            c.fillStyle = `rgba(${color},0.22)`;
            c.strokeStyle = `rgba(${color},0.9)`;
            c.lineWidth = 2;
            c.fillRect(g.x - 13, 0, 26, top);
            c.strokeRect(g.x - 13, -2, 26, top + 2);
            c.fillRect(g.x - 13, bottom, 26, GROUND_Y - bottom);
            c.strokeRect(g.x - 13, bottom, 26, GROUND_Y - bottom + 2);
            if (!g.done) {
                c.fillStyle = `rgba(${color},0.95)`;
                c.font = '600 13px system-ui, sans-serif';
                c.textAlign = 'center';
                c.fillText(g.f > 0.5 ? 'breathe in' : 'breathe out', g.x, cy + 4);
            }
        }
    }

    drawOrbs(c) {
        for (const o of this.orbs) {
            const y = this.orbY(o);
            c.save();
            c.shadowColor = 'rgba(255,215,90,0.9)';
            c.shadowBlur = 18;
            c.fillStyle = '#ffd95a';
            c.beginPath(); c.arc(o.x, y, 11, 0, Math.PI * 2); c.fill();
            c.restore();
        }
    }

    drawParticles(c) {
        for (const p of this.particles) {
            const a = Math.max(0, p.life / p.max);
            c.fillStyle = `hsla(${p.hue}, 95%, 65%, ${a * 0.8})`;
            c.beginPath(); c.arc(p.x, p.y, 2 + 3 * a, 0, Math.PI * 2); c.fill();
        }
    }

    drawRunner(c, stumble) {
        const y = this.runnerY();
        const glow = this.calm.glow;
        const hue = 190 - glow * 145; // cyan -> gold
        const color = stumble > 0.1 ? '#ff8d8d' : `hsl(${hue}, 90%, ${62 + glow * 8}%)`;
        const airborne = this.height > 0.08;

        // Ground shadow shrinks as the runner rises.
        c.fillStyle = `rgba(0,0,0,${0.35 * (1 - this.height * 0.8)})`;
        c.beginPath();
        c.ellipse(RUNNER_X, GROUND_Y + 6, 26 * (1 - this.height * 0.5), 6, 0, 0, Math.PI * 2);
        c.fill();

        c.save();
        c.translate(RUNNER_X, y);
        const lean = Math.max(-0.35, Math.min(0.35, -this.vy * 0.12)); // nose up when rising
        const wobble = stumble > 0 ? Math.sin(this.clock * 22) * 0.35 * stumble : 0;
        c.rotate(lean + wobble);

        c.shadowColor = `hsla(${hue}, 100%, 60%, ${0.25 + glow * 0.75})`;
        c.shadowBlur = 8 + glow * 42;
        c.strokeStyle = color;
        c.fillStyle = color;
        c.lineWidth = 7;
        c.lineCap = 'round';

        // Torso and head
        c.beginPath(); c.moveTo(-4, 14); c.lineTo(6, -14); c.stroke();
        c.beginPath(); c.arc(10, -26, 10, 0, Math.PI * 2); c.fill();

        // Legs and arms: running cycle, tucked when airborne
        const tuck = airborne ? 0.55 : 1;
        for (let i = 0; i < 2; i++) {
            const ph = this.runPhase + i * Math.PI;
            const sw = Math.sin(ph) * 0.9 * tuck;
            c.beginPath();
            c.moveTo(-4, 14);
            const kx = -4 + Math.sin(sw) * 16;
            const ky = 14 + Math.cos(sw) * 16 - (airborne ? 4 : 0);
            c.lineTo(kx, ky);
            c.lineTo(kx + Math.sin(sw - 0.7 * tuck) * 15, ky + Math.cos(sw - 0.7 * tuck) * 15);
            c.stroke();

            c.lineWidth = 5;
            c.beginPath();
            c.moveTo(5, -10);
            c.lineTo(5 + Math.sin(-sw) * 16, -10 + Math.cos(-sw) * 12);
            c.stroke();
            c.lineWidth = 7;
        }
        c.restore();

        // Halo ring when glowing
        if (glow > 0.2) {
            c.save();
            c.strokeStyle = `hsla(${hue}, 100%, 70%, ${glow * 0.5})`;
            c.lineWidth = 2;
            c.beginPath();
            c.arc(RUNNER_X, y - 4, 44 + Math.sin(this.clock * 4) * 3, 0, Math.PI * 2);
            c.stroke();
            c.restore();
        }

        if (stumble > 0.1) {
            c.fillStyle = '#ffb3b3';
            c.font = '700 20px system-ui, sans-serif';
            c.textAlign = 'center';
            c.fillText('Stumble! Ease into a steady rhythm', RUNNER_X + 90, y - 54);
        }
    }

    // Live waveform strip: the last 20 s of the runner's breathing height.
    drawWaveform(c, nowMs) {
        const x0 = 20, y0 = H - 64, w = 300, h = 48;
        c.fillStyle = 'rgba(8,12,28,0.7)';
        c.fillRect(x0, y0, w, h);
        c.strokeStyle = 'rgba(140,170,255,0.25)';
        c.strokeRect(x0 + 0.5, y0 + 0.5, w, h);
        c.strokeStyle = '#7cf0ff';
        c.lineWidth = 2;
        c.beginPath();
        let started = false;
        for (const p of this.history) {
            const x = x0 + w - ((nowMs - p.at) / 20000) * w;
            const y = y0 + h - 4 - p.n * (h - 8);
            if (!started) { c.moveTo(x, y); started = true; } else c.lineTo(x, y);
        }
        c.stroke();
        c.fillStyle = 'rgba(200,215,255,0.8)';
        c.font = '11px system-ui, sans-serif';
        c.textAlign = 'left';
        c.fillText('Your breathing (last 20 s)', x0 + 6, y0 + 12);
    }
}

module.exports = { Game, WaveformNormalizer };
