// src/renderer/audio.js
// Sound for the game, generated with the Web Audio API (no audio files, no
// network). A soft tone follows the runner's height, so it rises on your inhale
// and falls on your exhale. Short effects mark orbs, gates and the calm meter.
//
// Browsers only allow audio after a user gesture, so call resume() from a click.

'use strict';

function createAudio() {
    let ctx = null;
    let master = null;
    let breathGain = null;
    let breathOsc = null;
    let muted = false;

    function ensure() {
        if (ctx) return ctx;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = muted ? 0 : 1;
        master.connect(ctx.destination);

        breathGain = ctx.createGain();
        breathGain.gain.value = 0;
        breathGain.connect(master);
        breathOsc = ctx.createOscillator();
        breathOsc.type = 'sine';
        breathOsc.frequency.value = 220;
        breathOsc.connect(breathGain);
        breathOsc.start();
        return ctx;
    }

    function tone(freq, dur, { type = 'sine', vol = 0.12, slideTo = null, delay = 0 } = {}) {
        if (!ctx || muted) return;
        const t0 = ctx.currentTime + delay;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, t0);
        if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        osc.connect(g);
        g.connect(master);
        osc.start(t0);
        osc.stop(t0 + dur + 0.05);
    }

    return {
        /** Call from a click/keypress handler. Safe to call repeatedly. */
        resume() {
            const c = ensure();
            if (c && c.state === 'suspended') c.resume().catch(() => {});
        },

        /** height 0..1 (the runner's height). active=false fades the tone out. */
        setBreath(height, active) {
            if (!ctx) return;
            const now = ctx.currentTime;
            if (!active || muted) {
                breathGain.gain.setTargetAtTime(0, now, 0.1);
                return;
            }
            breathOsc.frequency.setTargetAtTime(170 + 260 * height, now, 0.05);
            breathGain.gain.setTargetAtTime(0.04, now, 0.25);
        },

        orb() { tone(880, 0.12, { vol: 0.08 }); },
        gatePass() { tone(660, 0.12, { vol: 0.1 }); tone(990, 0.18, { vol: 0.1, delay: 0.09 }); },
        gateHit() { tone(160, 0.25, { type: 'triangle', vol: 0.16, slideTo: 70 }); },
        stumble() { tone(120, 0.35, { type: 'sawtooth', vol: 0.07, slideTo: 60 }); },
        chime() {
            tone(523, 0.5, { vol: 0.09 });
            tone(659, 0.5, { vol: 0.09, delay: 0.12 });
            tone(784, 0.7, { vol: 0.09, delay: 0.24 });
        },

        setMuted(value) {
            muted = Boolean(value);
            if (master) master.gain.value = muted ? 0 : 1;
            if (muted && breathGain && ctx) breathGain.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
        },
    };
}

module.exports = { createAudio };
