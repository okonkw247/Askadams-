// src/renderer/stats.js
// Per-run game statistics and a local high-score list.
//
// These are GAME scores only. They are kept in this app's localStorage on this
// computer (never sent anywhere) and are not health measurements.

'use strict';

const SCORES_KEY = 'br.scores';
const MAX_SCORES = 5;

class RunStats {
    constructor() { this.reset(); }

    reset() {
        this.time = 0;
        this.calmTime = 0;
        this.streak = 0;
        this.bestStreak = 0;
        this.rateWeighted = 0;
        this.rateTime = 0;
        this.series = [];      // calm meter sampled once a second (for the chart)
        this.sampleAcc = 0;
    }

    /** st = CalmTracker.update() result. */
    update(dt, st) {
        this.time += dt;
        if (st.mode === 'calm') {
            this.calmTime += dt;
            this.streak += dt;
            if (this.streak > this.bestStreak) this.bestStreak = this.streak;
            if (Number.isFinite(st.smoothRate)) {
                this.rateWeighted += st.smoothRate * dt;
                this.rateTime += dt;
            }
        } else {
            this.streak = 0;
        }
        this.sampleAcc += dt;
        while (this.sampleAcc >= 1) {
            this.series.push(st.meter);
            this.sampleAcc -= 1;
        }
    }

    summary(game) {
        const gatesTotal = game.gatesPassed + game.gatesHit;
        return {
            score: game.score,
            distance: Math.floor(game.distance),
            orbs: game.orbCount,
            falls: game.falls,
            gatesPassed: game.gatesPassed,
            gatesTotal,
            time: this.time,
            calmTime: this.calmTime,
            calmPct: this.time > 0 ? (100 * this.calmTime) / this.time : 0,
            bestStreak: this.bestStreak,
            avgCalmRate: this.rateTime > 0 ? this.rateWeighted / this.rateTime : null,
            series: this.series.slice(),
        };
    }
}

function formatTime(seconds) {
    const s = Math.max(0, Math.round(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function loadScores() {
    try {
        const list = JSON.parse(localStorage.getItem(SCORES_KEY) || '[]');
        return Array.isArray(list) ? list.filter((e) => Number.isFinite(e.score)) : [];
    } catch { return []; }
}

/** Records a score. Returns { scores, rank } where rank is 1-based or null if it did not make the list. */
function recordScore(score) {
    const list = loadScores();
    const entry = { score, date: new Date().toISOString().slice(0, 10) };
    list.push(entry);
    list.sort((a, b) => b.score - a.score);
    const top = list.slice(0, MAX_SCORES);
    const idx = top.indexOf(entry);
    try { localStorage.setItem(SCORES_KEY, JSON.stringify(top)); } catch { /* storage unavailable */ }
    return { scores: top, rank: idx >= 0 ? idx + 1 : null };
}

module.exports = { RunStats, formatTime, loadScores, recordScore };
