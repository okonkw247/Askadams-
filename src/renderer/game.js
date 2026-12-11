// src/renderer/game.js
// Canvas renderer for the runner. No SDK, no DOM besides the canvas.
//
//   Inhale (waveform rising)  -> runner rises
//   Exhale (waveform falling) -> runner glides down
//   Calm meter high           -> faster, glowing, golden trail
//   Erratic breathing         -> stumble: tilt, shake, red tint, slow down

'use strict';

const { createArt } = require('./art');

const W = 960;           // logical size; the canvas is scaled to fit
const HORIZON = 400;     // where the floor meets the mountains
const H = 540;
const GROUND_Y = 440;
const RUNNER_X = 250;
const MAX_RISE = 250;
const BASE_SPEED = 260;  // px/s at speedMul 1
const PX_PER_METER = 40;

// Breath gates: a wall with a gap either HIGH (breathe in to rise through it) or
// LOW (breathe out to glide through it). Gaps alternate. The gap is generous
// because the waveform is auto-scaled, and gates are free when there is no signal.
// Touching a pillar makes the runner FALL; after a short pause the run restarts
// from zero. Collision uses the runner's body size, not a single point.
const GATE_SPACING_PX = 1100;   // used until a breathing rate is known
const GATE_HALF = 0.3;          // gap half-height as a fraction of the rise range
const GATE_HIGH = 0.85;
const GATE_LOW = 0.15;
const GATE_BONUS = 25;
const GATE_W = 26;              // pillar width in px
const RUNNER_HALF_W = 12;
const RUNNER_HALF_H = 26;
const FALL_RESTART_S = 1.8;     // pause on the ground before starting again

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
        this.falls = 0;           // survives reset(); the app zeroes it when a new game starts
        this.art = null;          // pre-rendered textures, built by prepareArt()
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
        this.gateDist = GATE_SPACING_PX * 1.3; // ~8 s of lead time before the first pillar
        this.gateHigh = true;
        this.gatesPassed = 0;
        this.gatesHit = 0;
        this.fallen = false;
        this.fallT = 0;
        this.fallStartY = 0;
        this.events = [];        // drained by the app: 'gate-pass' | 'fall' | 'orb'
        this.particles = [];
        // Ambient dust: z = depth (bigger = nearer, brighter, faster).
        this.motes = Array.from({ length: 28 }, () => ({
            x: Math.random() * W, y: 40 + Math.random() * (GROUND_Y - 70),
            z: Math.random(), ph: Math.random() * 6.28,
        }));
        this.nextOrbIn = 1;
        this.runPhase = 0;
        this.scroll = 0;
        this.stumbleT = 0;
        this.clock = 0;
        this.calm = { mode: 'no-signal', meter: 0, speedMul: 0.8, glow: 0, stumbling: false };
        this.history = [];
    }

    resize() {
        // Draw at CSS resolution (no extra pixels on high-DPI screens): fewer pixels
        // to fill leaves more CPU for the camera pipeline.
        const dpr = 1;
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

    get speed() { return BASE_SPEED * this.calm.speedMul; }

    gateCenterY(g) { return GROUND_Y - 34 - g.f * MAX_RISE; }

    // Time between gates follows the breathing pace (half a breath), so a steady
    // rhythm lines up with the alternating high/low gaps.
    nextGateSpacing(sp) {
        const rate = this.calm.smoothRate;
        if (this.calm.mode !== 'no-signal' && Number.isFinite(rate) && rate > 0) {
            return sp * Math.min(6, Math.max(3, 30 / rate));
        }
        return GATE_SPACING_PX;
    }

    fall(g, ry) {
        this.fallen = true;
        this.fallT = 0;
        this.fallStartY = ry;
        g.result = 'hit';
        this.gatesHit += 1;
        this.falls += 1;
        this.events.push('fall');
        this.burst(RUNNER_X, ry, 22, 0);
    }

    /** Builds the textures once (about 50-150 ms). The app calls this while on the menu. */
    prepareArt() {
        if (!this.art) this.art = createArt({ W, H, horizon: HORIZON });
    }

    /** Returns and clears pending game events (for sound). */
    drainEvents() { const e = this.events; this.events = []; return e; }

    update(dt, calmState, nowMs) {
        this.calm = calmState;
        this.clock += dt;

        // Fallen: the world freezes while the runner lies on the ground. The app
        // restarts the run once fallT reaches FALL_RESTART_S.
        if (this.fallen) {
            this.fallT += dt;
            for (const p of this.particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt; }
            this.particles = this.particles.filter((p) => p.life > 0);
            return;
        }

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

        // Gates
        this.gateDist -= sp * dt;
        if (this.gateDist <= 0) {
            this.gates.push({ x: W + 40, f: this.gateHigh ? GATE_HIGH : GATE_LOW, done: false, result: null, free: false });
            this.gateHigh = !this.gateHigh;
            this.gateDist = this.nextGateSpacing(sp);
        }
        const signalOk = this.calm.mode !== 'no-signal';
        const gapHalf = GATE_HALF * MAX_RISE;
        const ryNow = this.runnerY();
        for (const g of this.gates) {
            g.x -= sp * dt;
            // No reading right now: visible gates become harmless (never punish a bad signal).
            if (!signalOk) g.free = true;

            const overlapX = Math.abs(g.x - RUNNER_X) < GATE_W / 2 + RUNNER_HALF_W;
            if (overlapX && !g.free && Math.abs(ryNow - this.gateCenterY(g)) > gapHalf - RUNNER_HALF_H) {
                this.fall(g, ryNow); // touched a pillar
                break;
            }
            if (!g.done && g.x < RUNNER_X - GATE_W / 2 - RUNNER_HALF_W) { // fully behind the runner
                g.done = true;
                if (g.free) {
                    g.result = 'free';
                } else {
                    g.result = 'pass';
                    this.gatesPassed += 1;
                    this.events.push('gate-pass');
                    this.burst(RUNNER_X, ryNow, 14, 150);
                }
            }
        }
        if (this.fallen) {
            this.score = Math.floor(this.distance) + this.orbCount * 10 + this.gatesPassed * GATE_BONUS;
            return;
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

        for (const m of this.motes) {
            m.x -= sp * dt * (0.15 + m.z * 0.6);
            if (m.x < -4) { m.x = W + 4; m.y = 40 + Math.random() * (GROUND_Y - 70); }
        }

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

        // Shake briefly at the moment of the fall, then settle.
        const fallShake = this.fallen ? Math.max(0, 1 - this.fallT / 0.35) : 0;
        const stumble = Math.max(Math.min(1, this.stumbleT / 0.4), fallShake);
        if (stumble > 0) c.translate((Math.random() - 0.5) * 5 * stumble, (Math.random() - 0.5) * 5 * stumble);

        this.prepareArt(); // normally done on the menu; builds now if it was not
        this.drawBackground(c);
        this.drawGates(c);
        this.drawOrbs(c);
        this.drawParticles(c);
        this.drawMotes(c);
        this.drawRunner(c, stumble);
        this.drawForeground(c);
        c.drawImage(this.art.vignette, 0, 0);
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
        const art = this.art;
        const glow = this.calm.glow;

        // Sky: night, cross-faded to dawn as the calm meter fills.
        c.drawImage(art.skyCool, 0, 0);
        if (glow > 0.02) {
            c.globalAlpha = Math.min(1, glow * glow); // squared: the dawn sun only appears as the meter fills
            c.drawImage(art.skyWarm, 0, 0);
            c.globalAlpha = 1;
        }

        // Mountains: three layers, slower the farther away.
        for (const m of art.mountains) {
            const off = (this.scroll * m.speed) % m.period;
            c.drawImage(m.canvas, Math.round(-off), 0);
            c.drawImage(m.canvas, Math.round(m.period - off), 0);
        }
        if (glow > 0.05) { // warm light on the peaks
            c.globalAlpha = 0.2 * glow;
            c.drawImage(art.warmTint, 0, 0);
            c.globalAlpha = 1;
        }
        c.drawImage(art.mist.canvas, 0, art.mist.y);

        // Floor: bands scroll faster toward the viewer, which reads as depth.
        for (const b of art.floor) {
            const off = (this.scroll * b.speed) % b.period;
            for (let x = -off; x < W; x += b.period) c.drawImage(b.canvas, Math.round(x), b.y);
        }
        if (glow > 0.05) { // warm wash on the floor too
            c.fillStyle = `rgba(255,170,100,${0.07 * glow})`;
            c.fillRect(0, HORIZON, W, H - HORIZON);
        }

        // Neon track rail with a cheap bloom (stacked translucent bands).
        const hue = 190 - glow * 140;
        c.fillStyle = `hsla(${hue}, 95%, 60%, 0.10)`; c.fillRect(0, GROUND_Y - 7, W, 14);
        c.fillStyle = `hsla(${hue}, 95%, 65%, 0.22)`; c.fillRect(0, GROUND_Y - 3, W, 6);
        c.fillStyle = `hsla(${hue}, 100%, 78%, 0.95)`; c.fillRect(0, GROUND_Y - 1, W, 2);
    }

    drawMotes(c) {
        for (const m of this.motes) {
            const tw = 0.55 + 0.45 * Math.sin(this.clock * 2 + m.ph);
            c.fillStyle = `rgba(190,225,255,${(0.18 + 0.4 * m.z) * tw})`;
            const s = 1 + m.z * 2.2;
            c.fillRect(Math.round(m.x), Math.round(m.y), s, s);
        }
    }

    drawForeground(c) {
        const f = this.art.foreground;
        const off = (this.scroll * 1.7) % f.period;
        c.drawImage(f.canvas, Math.round(-off), H - f.height);
        c.drawImage(f.canvas, Math.round(f.period - off), H - f.height);
    }

    // Pillars: stacked stone blocks with a lit left edge, a dark depth face on the
    // right, bevelled caps, a contact shadow, and a neon state colour on the gap edge.
    drawGates(c) {
        const P = this.art.pillar;
        const half = GATE_HALF * MAX_RISE;
        const depth = 7; // px of visible side face
        for (const g of this.gates) {
            const cy = this.gateCenterY(g);
            const top = Math.max(0, cy - half);       // lower end of the upper pillar
            const bottom = Math.min(GROUND_Y, cy + half); // upper end of the lower pillar
            const rgb = g.result === 'pass' ? '90,230,150' : g.result === 'hit' ? '255,110,110' : '255,170,90';
            const bx = g.x - GATE_W / 2;
            c.globalAlpha = g.free ? 0.35 : 1; // ghosted while there is no signal

            // contact shadow where the lower pillar meets the floor
            c.drawImage(this.art.groundShadow, g.x - 40, GROUND_Y - 6, 80, 20);

            const bodyTop = top - P.capH;
            const bodyBottom = bottom + P.capH;
            // bodies (tiled stone)
            this.tileBody(c, P, bx, 0, bodyTop);
            this.tileBody(c, P, bx, bodyBottom, GROUND_Y);
            // right-hand depth faces
            c.fillStyle = 'rgba(4,6,26,0.75)';
            if (bodyTop > 0) {
                c.beginPath();
                c.moveTo(bx + GATE_W, 0); c.lineTo(bx + GATE_W + depth, -depth);
                c.lineTo(bx + GATE_W + depth, bodyTop - depth); c.lineTo(bx + GATE_W, bodyTop);
                c.closePath(); c.fill();
            }
            if (GROUND_Y > bodyBottom) {
                c.beginPath();
                c.moveTo(bx + GATE_W, bodyBottom); c.lineTo(bx + GATE_W + depth, bodyBottom - depth);
                c.lineTo(bx + GATE_W + depth, GROUND_Y - depth); c.lineTo(bx + GATE_W, GROUND_Y);
                c.closePath(); c.fill();
            }
            // caps
            c.drawImage(P.cap, g.x - P.capW / 2, bodyTop);       // upper pillar cap (faces down)
            c.drawImage(P.cap, g.x - P.capW / 2, bottom);        // lower pillar cap
            // top face of the lower cap, catching light
            c.fillStyle = 'rgba(200,215,255,0.55)';
            c.beginPath();
            c.moveTo(g.x - P.capW / 2, bottom); c.lineTo(g.x + P.capW / 2, bottom);
            c.lineTo(g.x + P.capW / 2 + depth, bottom - depth); c.lineTo(g.x - P.capW / 2 + depth, bottom - depth);
            c.closePath(); c.fill();

            // state colour: tint plus a neon edge on the gap side with a soft bloom
            c.fillStyle = `rgba(${rgb},0.15)`;
            c.fillRect(bx, 0, GATE_W, bodyTop);
            c.fillRect(bx, bodyBottom, GATE_W, GROUND_Y - bodyBottom);
            for (const [ey, dir] of [[top, 1], [bottom, -1]]) {
                c.fillStyle = `rgba(${rgb},0.16)`; c.fillRect(g.x - P.capW / 2, ey - (dir > 0 ? 0 : 10), P.capW, 10);
                c.fillStyle = `rgba(${rgb},0.95)`; c.fillRect(g.x - P.capW / 2, ey - (dir > 0 ? 0 : 3), P.capW, 3);
            }
            c.globalAlpha = 1;

            if (!g.done && !g.free) {
                const text = g.f > 0.5 ? 'breathe in' : 'breathe out';
                c.font = '700 13px system-ui, sans-serif';
                c.textAlign = 'center';
                c.fillStyle = 'rgba(0,0,12,0.75)'; c.fillText(text, g.x + 1, cy + 5);
                c.fillStyle = `rgba(${rgb},1)`; c.fillText(text, g.x, cy + 4);
            }
        }
    }

    tileBody(c, P, x, y0, y1) {
        if (y1 <= y0) return;
        c.save();
        c.beginPath(); c.rect(x, y0, GATE_W, y1 - y0); c.clip();
        for (let y = y0; y < y1; y += P.tileH) c.drawImage(P.body, x, y);
        c.restore();
    }

    drawOrbs(c) {
        const sprite = this.art.orb;
        for (const o of this.orbs) {
            const y = this.orbY(o);
            const s = 46 + Math.sin(this.clock * 4 + o.born) * 3;
            c.drawImage(sprite, o.x - s / 2, y - s / 2, s, s);
        }
    }

    drawParticles(c) {
        for (const p of this.particles) {
            const a = Math.max(0, p.life / p.max);
            c.fillStyle = `hsla(${p.hue}, 95%, 65%, ${a * 0.8})`;
            c.beginPath(); c.arc(p.x, p.y, 2 + 3 * a, 0, Math.PI * 2); c.fill();
        }
    }

    // Three-pass stroke (outline, body, highlight) gives limbs a rounded, lit look.
    limb(c, pts, w, col) {
        const path = (offX, offY) => {
            c.beginPath();
            c.moveTo(pts[0][0] + offX, pts[0][1] + offY);
            for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0] + offX, pts[i][1] + offY);
        };
        c.lineCap = 'round'; c.lineJoin = 'round';
        c.strokeStyle = col.dark; c.lineWidth = w + 3; path(0, 0); c.stroke();
        c.strokeStyle = col.mid; c.lineWidth = w; path(0, 0); c.stroke();
        c.strokeStyle = col.light; c.lineWidth = Math.max(1.5, w * 0.28); path(-w * 0.18, -w * 0.18); c.stroke();
    }

    drawRunner(c, stumble) {
        let y = this.runnerY();
        let fallRot = 0;
        if (this.fallen) {
            // Tumble down to the ground and lie there.
            const k = Math.min(1, this.fallT / 0.5);
            const ease = 1 - (1 - k) * (1 - k);
            y = this.fallStartY + (GROUND_Y - 14 - this.fallStartY) * ease;
            fallRot = (Math.PI / 2) * Math.min(1, this.fallT / 0.4);
        }
        const glow = this.calm.glow;
        const hue = stumble > 0.1 ? 355 : 190 - glow * 145; // cyan -> gold, red when hurt
        const col = {
            dark: `hsl(${hue}, 70%, 24%)`,
            mid: `hsl(${hue}, 88%, ${50 + glow * 8}%)`,
            light: `hsl(${hue}, 100%, 82%)`,
        };
        const farCol = { dark: `hsl(${hue}, 60%, 16%)`, mid: `hsl(${hue}, 65%, 33%)`, light: `hsl(${hue}, 70%, 48%)` };
        const airborne = this.height > 0.08;

        // Soft contact shadow on the floor: smaller and fainter as the runner rises.
        const sk = 1 - this.height * 0.65;
        c.globalAlpha = 0.9 * sk;
        c.drawImage(this.art.groundShadow, RUNNER_X - 45 * sk, GROUND_Y + 1 - 12 * sk, 90 * sk, 24 * sk);
        c.globalAlpha = 1;

        // Glow halo: one radial gradient per frame, wider as the meter fills.
        const haloR = 28 + glow * 48;
        const halo = c.createRadialGradient(RUNNER_X, y, 4, RUNNER_X, y, haloR);
        halo.addColorStop(0, `hsla(${hue}, 100%, 62%, ${0.2 + glow * 0.5})`);
        halo.addColorStop(1, `hsla(${hue}, 100%, 62%, 0)`);
        c.fillStyle = halo;
        c.beginPath(); c.arc(RUNNER_X, y, haloR, 0, Math.PI * 2); c.fill();

        // Speed streaks behind the runner when moving fast
        if (!this.fallen && this.calm.speedMul > 1.05) {
            const a = Math.min(0.3, (this.calm.speedMul - 1.05) * 1.2);
            c.strokeStyle = `rgba(210,235,255,${a})`;
            c.lineWidth = 1.5;
            for (const [oy, len, ph] of [[-30, 70, 0], [-12, 100, 1.7], [10, 84, 3.1], [30, 60, 4.4]]) {
                const sx = RUNNER_X - 34 - ((this.clock * 260 + ph * 40) % 40);
                c.beginPath(); c.moveTo(sx, y + oy); c.lineTo(sx - len, y + oy); c.stroke();
            }
        }

        c.save();
        c.translate(RUNNER_X, y);
        const lean = Math.max(-0.35, Math.min(0.35, -this.vy * 0.12)); // nose up when rising
        const wobble = stumble > 0 && !this.fallen ? Math.sin(this.clock * 22) * 0.35 * stumble : 0;
        c.rotate(this.fallen ? fallRot : lean + wobble);

        // Scarf: a ribbon streaming back from the neck, longer when faster.
        const segs = 6;
        const stretch = 6 + this.calm.speedMul * 3.5;
        const tp = [];
        for (let i = 0; i <= segs; i++) {
            tp.push([4 - i * stretch, -15 + Math.sin(this.clock * 9 - i * 0.85) * (1 + i * 1.3) + i * 1.1]);
        }
        c.fillStyle = `hsla(${hue}, 90%, 62%, 0.9)`;
        c.beginPath();
        c.moveTo(tp[0][0], tp[0][1] - 3);
        for (let i = 1; i <= segs; i++) c.lineTo(tp[i][0], tp[i][1] - 3 * (1 - i / segs) - 0.5);
        for (let i = segs; i >= 0; i--) c.lineTo(tp[i][0], tp[i][1] + 3 * (1 - i / segs) + 0.5);
        c.closePath(); c.fill();

        // Limbs: far side first (darker), then torso, then near side.
        const tuck = airborne ? 0.55 : 1;
        const pose = (i) => {
            const sw = Math.sin(this.runPhase + i * Math.PI) * 0.9 * tuck;
            const kx = -4 + Math.sin(sw) * 16;
            const ky = 14 + Math.cos(sw) * 16 - (airborne ? 4 : 0);
            const leg = [[-4, 14], [kx, ky], [kx + Math.sin(sw - 0.7 * tuck) * 15, ky + Math.cos(sw - 0.7 * tuck) * 15]];
            const arm = [[5, -10], [5 + Math.sin(-sw) * 9, -10 + Math.cos(-sw) * 8], [5 + Math.sin(-sw) * 17, -10 + Math.cos(-sw) * 13]];
            return { leg, arm };
        };
        const far = pose(1);
        const near = pose(0);
        this.limb(c, far.leg, 6, farCol);
        this.limb(c, far.arm, 5, farCol);
        this.limb(c, [[-4, 14], [6, -14]], 10, col); // torso
        // chest light
        c.fillStyle = `hsla(${hue}, 100%, 85%, ${0.55 + 0.35 * Math.sin(this.clock * 5)})`;
        c.beginPath(); c.arc(2, -1, 2.8, 0, Math.PI * 2); c.fill();
        this.limb(c, near.leg, 6.5, col);

        // Head: shaded sphere with a visor
        const head = c.createRadialGradient(6, -30, 1, 10, -26, 12);
        head.addColorStop(0, col.light);
        head.addColorStop(0.55, col.mid);
        head.addColorStop(1, col.dark);
        c.fillStyle = head;
        c.beginPath(); c.arc(10, -26, 10.5, 0, Math.PI * 2); c.fill();
        c.fillStyle = 'rgba(4,8,28,0.9)';
        c.beginPath(); c.ellipse(15, -26.5, 5.5, 3.6, 0.1, 0, Math.PI * 2); c.fill();
        c.strokeStyle = 'rgba(160,240,255,0.9)'; c.lineWidth = 1.2;
        c.beginPath(); c.moveTo(11.5, -27.6); c.lineTo(18, -27.4); c.stroke();

        this.limb(c, near.arm, 5.5, col);
        c.restore();

        // Halo ring when glowing
        if (glow > 0.2) {
            c.save();
            c.strokeStyle = `hsla(${hue}, 100%, 70%, ${glow * 0.45})`;
            c.lineWidth = 2;
            c.beginPath();
            c.arc(RUNNER_X, y - 4, 46 + Math.sin(this.clock * 4) * 3, 0, Math.PI * 2);
            c.stroke();
            c.restore();
        }

        if (this.fallen) {
            const left = Math.max(0, FALL_RESTART_S - this.fallT);
            c.fillStyle = 'rgba(8,12,28,0.7)';
            c.fillRect(W / 2 - 230, 150, 460, 110);
            c.strokeStyle = 'rgba(255,120,120,0.6)'; c.lineWidth = 1;
            c.strokeRect(W / 2 - 230 + 0.5, 150.5, 459, 109);
            c.textAlign = 'center';
            c.fillStyle = '#ff9a9a';
            c.font = '800 34px system-ui, sans-serif';
            c.fillText('You fell!', W / 2, 197);
            c.fillStyle = '#e8edff';
            c.font = '600 18px system-ui, sans-serif';
            c.fillText(`Score ${this.score}. Starting again in ${Math.ceil(left)}...`, W / 2, 232);
            c.font = '13px system-ui, sans-serif';
            c.fillStyle = '#93a0c9';
            c.fillText(`Falls this game: ${this.falls}`, W / 2, 252);
        } else if (stumble > 0.1) {
            c.fillStyle = 'rgba(0,0,12,0.7)';
            c.font = '700 20px system-ui, sans-serif';
            c.textAlign = 'center';
            c.fillText('Stumble! Ease into a steady rhythm', RUNNER_X + 91, y - 53);
            c.fillStyle = '#ffb3b3';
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
