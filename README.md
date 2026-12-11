# Breath Runner

A breathing-controlled runner for the Presage SmartSpectra SDK Challenge. Inhale and the runner rises, exhale and it glides. A steady rhythm fills the calm meter, so the runner goes fast and glows. Erratic breathing makes it stumble.

For fun and general wellness only. Not a medical device. See [CONSENT_AND_DATA.md](CONSENT_AND_DATA.md).

## Where is the SmartSpectra integration?

**`src/smartspectra.js`** holds every SDK call the renderer makes (constructor, events, `start`/`stop`/`destroy`, `decodeMetrics`). Three more SDK lines are in `src/main.js`: the SDK preload, `bindSmartSpectraIpc(win)`, and the packaged native path. Everything else is SDK-free.

Only documented API is used: `@smartspectra/node-sdk/main`, `/preload`, `/renderer`, `/messages`.

## Setup (Windows x64)

Requires Node 20+ and a webcam.

```bash
npm install
copy .env.example .env      # then set SMARTSPECTRA_API_KEY (key from https://physiology.presagetech.com/)
npm start
```

`npm start` bundles the renderer with esbuild and launches Electron. `.env` is git-ignored. Demo mode works without a key.

## How to play

1. **Demo mode** (no camera): simulated breathing. Keys `1` calm, `2` too fast, `3` erratic.
2. **Play with camera**: read the consent screen, agree, then sit still for the 30 second warm-up. Hints for lighting, motion and face not visible appear on screen. The game starts once confidence is above 0.
3. HUD shows breathing rate, confidence and camera status. **Stop camera** is always visible.

Extras:
- **Breath pillars:** walls with a gap that alternates high ("breathe in") and low ("breathe out"). Clear them for bonus points. Touching a pillar makes the runner fall, and the run restarts from zero after a short pause (the camera keeps running, no new warm-up). Gap spacing follows your breathing pace. Pillars turn ghostly and harmless when there is no signal, so poor lighting never makes you fall.
- **Sound:** a soft tone follows your breathing, plus short effects for orbs, gates and the calm meter. Toggle with the Sound checkbox. Generated with Web Audio, no audio files.
- **Pace guide:** a ring that grows for 4.5 s and shrinks for 4.5 s, as an optional game aid.
- **Run summary:** score, gates, time calm, best calm streak and a meter chart after each run, plus a top-5 list kept in `localStorage` on this computer only. Game stats, not health measurements.

Game rules (tunable in `src/renderer/calm.js`): steady 6 to 12 breaths/min fills the meter; uneven rate or breath timing drains it and causes a stumble; a weak signal pauses the meter and never penalises you.

## Layout

```
src/main.js            Electron main: window, permissions, SDK binding, graceful exit
src/app-preload.js     tiny bridge: API key (after consent) and shutdown handshake
src/smartspectra.js    ALL renderer-side SmartSpectra SDK usage
src/renderer/app.js    screens, HUD, game loop
src/renderer/calm.js   calm meter and stumble logic
src/renderer/game.js   canvas game
src/renderer/demo.js   simulated breathing
```

## Notes and caveats

- Requests breathing metrics only. Telemetry is opt-in on the consent screen (`enableTelemetry` defaults to true in the SDK; this app sets it false unless ticked).
- The renderer SDK needs the API key in the renderer process. Fine for a challenge demo; for a public release, use a backend or OAuth-style flow.
- Packaging: `npm run dist:win` (electron-builder). Place `.env` next to the exe.
- Not yet tested on a real webcam or in a live Electron window. Logic, protobuf decoding and the bundle build were checked. See below.

## Troubleshooting: SmartSpectra error 14 (low frame rate)

The app opens the camera itself at 640x480 / 30 fps (`src/smartspectra.js`) and gives the stream to the SDK with `useMediaStream()`. It logs what the camera actually granted and the measured frame rate every 5 seconds, and shows the fps in the HUD.

If the SDK reports error 14, the camera is stopped and a "improve your lighting" screen with a **Retry** button appears. After 3 failures in a row the game switches to demo mode. Dim rooms are the usual cause because the camera lengthens exposure and drops its frame rate.

To see the console log: `set BREATH_DEVTOOLS=1` then `npm start` (PowerShell: `$env:BREATH_DEVTOOLS=1; npm start`).

### Frame rate: what the app can and cannot do

The SDK itself needs roughly 25 fps or more and reports error 14 below that. This threshold is inside the SDK's native code, so the app cannot lower it. What the app does to help: it requests 640x480 at 30 fps, draws the game at about 30 Hz at normal resolution with cheap glow effects (no canvas `shadowBlur`), keeps UI work light while the camera starts, and shows the measured fps in the HUD. If the camera itself only delivers around 20 fps (dim room, slow webcam), the fix is more light, another camera, or demo mode.

### Visual design

The game uses a 2.5D look instead of a 3D engine, so it costs almost nothing while the camera pipeline is running: parallax mountain layers, a perspective floor whose bands scroll at different speeds, shaded stone pillars with bevelled caps and contact shadows, a lit runner with a scarf, dust motes, a foreground layer and a vignette. Every texture is drawn once at start-up (about 70 ms, while you are on the menu) into cached images in `src/renderer/art.js`, and each frame only draws those images.
