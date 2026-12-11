// src/renderer/art.js
// Pre-rendered art for the 2.5D look. Every texture is drawn ONCE into an
// offscreen canvas; per frame the game only blits these images. That keeps the
// rich look cheap, which matters because the camera pipeline shares this thread.
//
// Depth cues used (no WebGL, no real 3D engine):
//   - layered mountains and a perspective floor that scroll at different speeds
//   - shaded, bevelled stone pillars with a lit left edge and a top face
//   - soft contact shadows, atmospheric mist, vignette
//   - a dark foreground layer that moves faster than the action

'use strict';

// Seeded random so the art is identical on every launch.
function rng(seed) {
    let a = seed | 0;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
}

// ---------------------------------------------------------------------------
// Sky: cool (night) and warm (dawn). The game cross-fades by the glow level.
// ---------------------------------------------------------------------------
function buildSky(W, H, horizon, warm) {
    const c = makeCanvas(W, H);
    const x = c.getContext('2d');
    const rand = rng(warm ? 11 : 7);

    const g = x.createLinearGradient(0, 0, 0, horizon + 30);
    if (!warm) {
        g.addColorStop(0, '#04061a');
        g.addColorStop(0.45, '#0f1a4d');
        g.addColorStop(0.8, '#21478a');
        g.addColorStop(1, '#3d86b0');
    } else {
        g.addColorStop(0, '#1b1046');
        g.addColorStop(0.4, '#5d2c77');
        g.addColorStop(0.75, '#d96a5c');
        g.addColorStop(1, '#ffc772');
    }
    x.fillStyle = g;
    x.fillRect(0, 0, W, H);

    // Nebula clouds
    const blobs = warm
        ? [[200, 120, 220, '255,150,120'], [640, 90, 260, '200,100,200'], [880, 200, 180, '255,190,120']]
        : [[180, 110, 230, '90,70,220'], [620, 80, 270, '40,120,220'], [900, 190, 190, '150,70,200']];
    for (const [bx, by, br, rgb] of blobs) {
        const r = x.createRadialGradient(bx, by, 0, bx, by, br);
        r.addColorStop(0, `rgba(${rgb},0.30)`);
        r.addColorStop(1, `rgba(${rgb},0)`);
        x.fillStyle = r;
        x.fillRect(bx - br, by - br, br * 2, br * 2);
    }

    // Stars (fewer and fainter at dawn)
    const count = warm ? 50 : 170;
    for (let i = 0; i < count; i++) {
        const sx = rand() * W;
        const sy = rand() * (horizon - 70);
        const size = 0.5 + rand() * 1.4;
        x.fillStyle = `rgba(255,255,255,${(warm ? 0.25 : 0.4) + rand() * 0.5})`;
        x.beginPath(); x.arc(sx, sy, size, 0, Math.PI * 2); x.fill();
        if (!warm && size > 1.5) { // a few glints
            x.strokeStyle = 'rgba(200,220,255,0.5)';
            x.lineWidth = 0.7;
            x.beginPath(); x.moveTo(sx - 4, sy); x.lineTo(sx + 4, sy); x.moveTo(sx, sy - 4); x.lineTo(sx, sy + 4); x.stroke();
        }
    }

    if (warm) {
        // Dawn: a wide soft glow on the horizon instead of a hard sun disc, so the
        // cross-fade from night never shows a half-transparent disc.
        const gx = 740;
        const gy = horizon - 10;
        const glow = x.createRadialGradient(gx, gy, 10, gx, gy, 420);
        glow.addColorStop(0, 'rgba(255,225,150,0.75)');
        glow.addColorStop(0.35, 'rgba(255,170,100,0.35)');
        glow.addColorStop(1, 'rgba(255,140,90,0)');
        x.fillStyle = glow;
        x.fillRect(0, 0, W, H);
        return c;
    }

    // Moon (night)
    const mx = 760;
    const my = 112;
    const mr = 34;
    const halo = x.createRadialGradient(mx, my, mr * 0.6, mx, my, mr * 4.2);
    halo.addColorStop(0, warm ? 'rgba(255,220,150,0.65)' : 'rgba(190,215,255,0.40)');
    halo.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = halo;
    x.fillRect(mx - mr * 4.2, my - mr * 4.2, mr * 8.4, mr * 8.4);
    const disc = x.createRadialGradient(mx - mr * 0.3, my - mr * 0.3, mr * 0.1, mx, my, mr);
    disc.addColorStop(0, warm ? '#fff6d0' : '#ffffff');
    disc.addColorStop(1, warm ? '#ffb85c' : '#b9c9ee');
    x.fillStyle = disc;
    x.beginPath(); x.arc(mx, my, mr, 0, Math.PI * 2); x.fill();
    if (!warm) { // craters
        x.fillStyle = 'rgba(120,140,190,0.35)';
        for (const [dx, dy, dr] of [[-10, -6, 7], [9, 8, 9], [4, -14, 4], [-14, 10, 5]]) {
            x.beginPath(); x.arc(mx + dx, my + dy, dr, 0, Math.PI * 2); x.fill();
        }
    }
    return c;
}

// ---------------------------------------------------------------------------
// Mountain layer: a seamless 1920 px tile. Ridged noise from integer harmonics
// so the left and right edges meet exactly. Slopes facing the light are lit.
// ---------------------------------------------------------------------------
function buildMountains(H, { seed, base, amp, top, bottom, haze, snow }) {
    const P = 1920;
    const c = makeCanvas(P, H);
    const x = c.getContext('2d');
    const rand = rng(seed);

    const harmonics = [];
    for (const [k, a] of [[2, 0.5], [3, 0.3], [5, 0.2], [8, 0.12], [13, 0.07]]) {
        harmonics.push({ k, a, ph: rand() * Math.PI * 2 });
    }
    const norm = harmonics.reduce((s, h) => s + h.a, 0);
    const ridge = (px) => {
        let v = 0;
        for (const h of harmonics) v += h.a * (1 - Math.abs(Math.sin((Math.PI * h.k * px) / P + h.ph)));
        return base - amp * (v / norm);
    };

    const g = x.createLinearGradient(0, base - amp, 0, H);
    g.addColorStop(0, top);
    g.addColorStop(1, bottom);
    x.fillStyle = g;
    x.beginPath();
    x.moveTo(0, H);
    for (let px = 0; px <= P; px += 3) x.lineTo(px, ridge(px));
    x.lineTo(P, H);
    x.closePath();
    x.fill();

    // Facets: slopes facing left (rising to the right) catch the moonlight.
    const peakLine = base - amp * 0.7;
    // Shading strength follows the slope (steeper = stronger) and fades out with
    // depth below the crest, so facets blend instead of forming hard blocks.
    const fade = Math.max(60, amp * 0.9);
    for (let px = 0; px < P; px += 3) {
        const y0 = ridge(px);
        const slope = ridge(px + 3) - y0;      // negative = rising to the right = faces the light
        const lit = slope < 0;
        const a = Math.min(lit ? 0.22 : 0.34, Math.abs(slope) * 0.07);
        if (a > 0.01) {
            const sg = x.createLinearGradient(0, y0, 0, y0 + fade);
            const rgb = lit ? '200,220,255' : '0,0,28';
            sg.addColorStop(0, `rgba(${rgb},${a})`);
            sg.addColorStop(1, `rgba(${rgb},0)`);
            x.fillStyle = sg;
            x.fillRect(px, y0, 3, fade);
        }
        if (snow && y0 < peakLine) {
            x.fillStyle = lit ? 'rgba(235,245,255,0.85)' : 'rgba(150,170,215,0.7)';
            x.fillRect(px, y0, 3, Math.min(9, (peakLine - y0) * 0.5 + 2));
        }
    }
    // Rim light along the crest
    x.strokeStyle = 'rgba(170,200,255,0.30)';
    x.lineWidth = 1.2;
    x.beginPath();
    for (let px = 0; px <= P; px += 3) { const y = ridge(px); if (px === 0) x.moveTo(px, y); else x.lineTo(px, y); }
    x.stroke();

    // Atmospheric haze toward the bottom of the layer
    const fog = x.createLinearGradient(0, base - amp * 0.3, 0, H);
    fog.addColorStop(0, 'rgba(0,0,0,0)');
    fog.addColorStop(1, haze);
    x.fillStyle = fog;
    x.fillRect(0, base - amp * 0.3, P, H - (base - amp * 0.3));
    return { canvas: c, period: P };
}

// ---------------------------------------------------------------------------
// Floor: horizontal bands. Far bands are short, dark and slow; near bands are
// tall, bright and fast. Each band is a seamless slab tile whose slab width
// grows with depth, which is what makes the floor read as receding.
// ---------------------------------------------------------------------------
function buildFloor(W, H, horizon, bands) {
    const rand = rng(23);
    const total = H - horizon;
    const out = [];
    for (let k = 0; k < bands; k++) {
        const t0 = Math.pow(k / bands, 1.55);
        const t1 = Math.pow((k + 1) / bands, 1.55);
        const y0 = Math.round(horizon + total * t0);
        const y1 = Math.round(horizon + total * t1);
        const h = Math.max(2, y1 - y0);
        const depth = (k + 1) / bands;          // 0 far .. 1 near
        const slabW = Math.round(34 + depth * 150);
        const slabs = 10;
        const P = slabW * slabs;
        const c = makeCanvas(P, h);
        const x = c.getContext('2d');

        const g = x.createLinearGradient(0, 0, 0, h);
        const lo = Math.round(20 + depth * 20);
        g.addColorStop(0, `rgb(${lo + 6},${lo + 16},${lo + 52})`);
        g.addColorStop(1, `rgb(${lo},${lo + 8},${lo + 38})`);
        x.fillStyle = g;
        x.fillRect(0, 0, P, h);

        for (let i = 0; i < slabs; i++) {
            const sx = i * slabW;
            if (i % 2) { x.fillStyle = 'rgba(120,150,255,0.045)'; x.fillRect(sx, 0, slabW, h); }
            // seam: dark line with a light bevel next to it
            x.fillStyle = 'rgba(0,0,15,0.55)';
            x.fillRect(sx, 0, Math.max(1, depth * 3), h);
            x.fillStyle = 'rgba(160,190,255,0.14)';
            x.fillRect(sx + Math.max(1, depth * 3), 0, 1, h);
        }
        // grain
        const specks = Math.round((P * h) / 90);
        for (let i = 0; i < specks; i++) {
            x.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,20,0.14)';
            x.fillRect(rand() * P, rand() * h, 1 + depth, 1);
        }
        // rim light on the far edge of the band
        x.fillStyle = `rgba(120,190,255,${0.10 + depth * 0.14})`;
        x.fillRect(0, 0, P, 1);
        out.push({ canvas: c, y: y0, h, period: P, speed: 0.25 + depth * 0.95 });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Foreground: dark crystal spikes along the bottom edge. Moves faster than
// everything else, which sells the depth.
// ---------------------------------------------------------------------------
function buildForeground() {
    const P = 1920;
    const hgt = 64; // short enough to never cover the runner's feet (rail is at y=440)
    const c = makeCanvas(P, hgt);
    const x = c.getContext('2d');
    const rand = rng(41);
    for (let layer = 0; layer < 2; layer++) {
        const color = layer === 0 ? '#070b22' : '#03050f';
        let px = -30;
        while (px < P + 30) {
            const w = 14 + rand() * 34;
            const h = (layer === 0 ? 18 : 10) + rand() * (layer === 0 ? 40 : 26);
            const lean = (rand() - 0.5) * 12;
            for (const ox of [0, -P, P]) { // wrap so the tile is seamless
                x.fillStyle = color;
                x.beginPath();
                x.moveTo(px + ox, hgt);
                x.lineTo(px + w * 0.5 + lean + ox, hgt - h);
                x.lineTo(px + w + ox, hgt);
                x.closePath();
                x.fill();
                if (layer === 0) { // thin rim light on the left face
                    x.strokeStyle = 'rgba(110,160,255,0.18)';
                    x.lineWidth = 1;
                    x.beginPath(); x.moveTo(px + ox, hgt); x.lineTo(px + w * 0.5 + lean + ox, hgt - h); x.stroke();
                }
            }
            px += w * (0.55 + rand() * 0.5);
        }
    }
    return { canvas: c, period: P, height: hgt };
}

// Soft warm wash for the peaks at dawn: fades in smoothly (no hard top edge).
function buildWarmTint(W, horizon) {
    const c = makeCanvas(W, horizon + 40);
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 180, 0, horizon + 40);
    g.addColorStop(0, 'rgba(255,165,95,0)');
    g.addColorStop(1, 'rgba(255,165,95,1)');
    x.fillStyle = g;
    x.fillRect(0, 0, W, horizon + 40);
    return c;
}

function buildVignette(W, H) {
    const c = makeCanvas(W, H);
    const x = c.getContext('2d');
    const g = x.createRadialGradient(W / 2, H / 2, H * 0.42, W / 2, H / 2, H * 0.95);
    g.addColorStop(0, 'rgba(0,0,8,0)');
    g.addColorStop(1, 'rgba(0,0,8,0.62)');
    x.fillStyle = g;
    x.fillRect(0, 0, W, H);
    return c;
}

function buildMist(W, horizon) {
    const h = 90;
    const c = makeCanvas(W, h);
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, 'rgba(120,170,235,0)');
    g.addColorStop(0.65, 'rgba(120,170,235,0.28)');
    g.addColorStop(1, 'rgba(120,170,235,0)');
    x.fillStyle = g;
    x.fillRect(0, 0, W, h);
    return { canvas: c, y: horizon - h * 0.65 };
}

// ---------------------------------------------------------------------------
// Pillar parts (drawn neutral; the game tints them for pass / hit / free)
// ---------------------------------------------------------------------------
function buildPillar(bodyW) {
    const rand = rng(5);
    const tileH = 128;
    const body = makeCanvas(bodyW, tileH);
    const x = body.getContext('2d');
    const g = x.createLinearGradient(0, 0, bodyW, 0);
    g.addColorStop(0, '#6f7ab8');   // lit edge (light from the left)
    g.addColorStop(0.18, '#4a5490');
    g.addColorStop(0.7, '#2c3463');
    g.addColorStop(1, '#161a38');   // shaded edge
    x.fillStyle = g;
    x.fillRect(0, 0, bodyW, tileH);
    for (let i = 0; i < 160; i++) {
        x.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,20,0.18)';
        x.fillRect(rand() * bodyW, rand() * tileH, 1 + rand() * 2, 1 + rand() * 2);
    }
    for (const sy of [0, 42, 85]) { // course lines (stacked stone blocks)
        x.fillStyle = 'rgba(0,0,18,0.55)'; x.fillRect(0, sy, bodyW, 2);
        x.fillStyle = 'rgba(170,190,255,0.20)'; x.fillRect(0, sy + 2, bodyW, 1);
    }
    // a hairline crack
    x.strokeStyle = 'rgba(0,0,15,0.5)';
    x.lineWidth = 1;
    x.beginPath(); x.moveTo(bodyW * 0.6, 8); x.lineTo(bodyW * 0.45, 30); x.lineTo(bodyW * 0.58, 52); x.stroke();

    // Cap block (wider than the body, bevelled)
    const capW = bodyW + 12;
    const capH = 16;
    const cap = makeCanvas(capW, capH);
    const y = cap.getContext('2d');
    const cg = y.createLinearGradient(0, 0, 0, capH);
    cg.addColorStop(0, '#8a96d6');
    cg.addColorStop(0.5, '#4b5594');
    cg.addColorStop(1, '#20264d');
    y.fillStyle = cg;
    y.fillRect(0, 0, capW, capH);
    y.fillStyle = 'rgba(255,255,255,0.35)'; y.fillRect(0, 0, capW, 1.5);          // top bevel
    y.fillStyle = 'rgba(0,0,15,0.55)'; y.fillRect(0, capH - 2, capW, 2);           // bottom shade
    y.fillStyle = 'rgba(255,255,255,0.18)'; y.fillRect(0, 0, 2, capH);             // left bevel
    y.fillStyle = 'rgba(0,0,15,0.35)'; y.fillRect(capW - 3, 0, 3, capH);          // right shade

    // Soft contact shadow
    const sh = makeCanvas(80, 20);
    const s = sh.getContext('2d');
    const sg = s.createRadialGradient(40, 10, 1, 40, 10, 38);
    sg.addColorStop(0, 'rgba(0,0,10,0.65)');
    sg.addColorStop(1, 'rgba(0,0,10,0)');
    s.save(); s.scale(1, 0.26); s.fillStyle = sg; s.fillRect(0, 0, 80, 80); s.restore();

    return { body, tileH, cap, capW, capH, shadow: sh };
}

function buildOrb() {
    const S = 72;
    const c = makeCanvas(S, S);
    const x = c.getContext('2d');
    const m = S / 2;
    const glow = x.createRadialGradient(m, m, 6, m, m, m);
    glow.addColorStop(0, 'rgba(255,220,110,0.55)');
    glow.addColorStop(1, 'rgba(255,200,60,0)');
    x.fillStyle = glow; x.fillRect(0, 0, S, S);
    const sphere = x.createRadialGradient(m - 5, m - 6, 1, m, m, 15);
    sphere.addColorStop(0, '#ffffff');
    sphere.addColorStop(0.25, '#ffe98a');
    sphere.addColorStop(0.7, '#e8a41a');
    sphere.addColorStop(1, '#8f5a00');
    x.fillStyle = sphere;
    x.beginPath(); x.arc(m, m, 14, 0, Math.PI * 2); x.fill();
    x.strokeStyle = 'rgba(255,240,170,0.65)'; x.lineWidth = 1.2;
    x.beginPath(); x.arc(m, m, 14, 0, Math.PI * 2); x.stroke();
    x.fillStyle = 'rgba(255,255,255,0.9)';
    x.beginPath(); x.ellipse(m - 5, m - 6, 3.4, 2.2, -0.6, 0, Math.PI * 2); x.fill();
    return c;
}

function buildGroundShadow() {
    const c = makeCanvas(90, 24);
    const x = c.getContext('2d');
    const g = x.createRadialGradient(45, 12, 1, 45, 12, 44);
    g.addColorStop(0, 'rgba(0,0,12,0.7)');
    g.addColorStop(1, 'rgba(0,0,12,0)');
    x.save(); x.scale(1, 0.27); x.fillStyle = g; x.fillRect(0, 0, 90, 90); x.restore();
    return c;
}

/** Builds every texture. Takes ~50-150 ms, so the app calls it while on the menu. */
function createArt({ W, H, horizon }) {
    return {
        skyCool: buildSky(W, H, horizon, false),
        skyWarm: buildSky(W, H, horizon, true),
        mountains: [
            { ...buildMountains(H, { seed: 3, base: 372, amp: 135, top: '#34508f', bottom: '#162552', haze: 'rgba(70,110,175,0.85)', snow: true }), speed: 0.05 },
            { ...buildMountains(H, { seed: 9, base: 410, amp: 95, top: '#22356b', bottom: '#0f1a3d', haze: 'rgba(40,70,130,0.8)', snow: false }), speed: 0.11 },
            { ...buildMountains(H, { seed: 17, base: 436, amp: 62, top: '#16224a', bottom: '#0a1128', haze: 'rgba(20,35,80,0.75)', snow: false }), speed: 0.22 },
        ],
        mist: buildMist(W, horizon),
        warmTint: buildWarmTint(W, horizon),
        floor: buildFloor(W, H, horizon, 9),
        foreground: buildForeground(),
        vignette: buildVignette(W, H),
        pillar: buildPillar(26),
        orb: buildOrb(),
        groundShadow: buildGroundShadow(),
    };
}

module.exports = { createArt };
