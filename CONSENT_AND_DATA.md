# Consent and Data

Breath Runner is a game for fun and general wellness. It is not a medical device. It does not diagnose, treat, monitor or give advice about any health condition.

## What the camera is used for

In camera mode the Presage SmartSpectra SDK analyses your webcam video on this computer to estimate breathing movement (chest and abdomen waveform) and breathing rate. The app requests only the breathing metrics (`breathingMetrics`). Pulse, face and other metrics are not requested.

The game uses those values to move the runner and fill the calm meter. Nothing else is done with them.

## What is stored

Nothing. The app does not record, save or upload video, images, or breathing values. Frames are processed in memory and discarded. The only things saved on disk are UI preferences (flip waveform, sound, pace guide) and the top-5 game scores (score and date), all in this app's `localStorage` on this computer. Breathing values are never saved. Your API key is read from `.env` and is not written anywhere by the app.

## What leaves the device

| Item | Sent? | Notes |
| --- | --- | --- |
| Video frames or images | No | Per the SDK docs, metric computation runs on-device. |
| Breathing values | No | Used only locally by the game. |
| API key authentication and subscription check | Yes | The SDK contacts Presage servers for this. It is how the SDK works and cannot be turned off. |
| SDK telemetry (session summaries) | Only if you tick the box | Off by default in this app (`enableTelemetry: false`). |

If you opt in to telemetry, Presage documents that session summaries include SDK version, platform, OS version, device model, CPU architecture, session outcome, frame-rate and throughput statistics, and counts of lighting or motion warnings. Presage states that telemetry does not include raw frames or measured physiological values, but that requests are authenticated and can be associated with the account, so it must not be described as anonymous.

Source: [SDK Telemetry & Privacy](https://smartspectra.presagetech.com/docs/telemetry-and-privacy) and Presage's [Privacy Policy](https://api.physiology.presagetech.com/privacypolicy).

## How to stop

- Click **Stop camera** (top right, visible on every screen). It calls `sdk.stop()` then `sdk.destroy()` and releases the camera.
- Closing the window does the same before it exits (`src/main.js` asks the page to stop first; a 4 second failsafe then closes anyway, and `bindSmartSpectraIpc` also tears the SDK down when the window closes).
- Your camera's indicator light should turn off. If it does not, close the app.

## Permissions

- Camera permission is granted only to video-only requests from the bundled `file://` page. Microphone requests and any other page are denied.
- Navigation and pop-ups are blocked so remote content cannot inherit the camera grant.
- The renderer is sandboxed (`contextIsolation`, `sandbox`, no `nodeIntegration`).

## Demo mode

Demo mode uses simulated breathing. It does not touch the camera, does not load the SmartSpectra SDK, and sends nothing.

## Known limits

- SDK breathing confidence stays at 0 for about 30 seconds after start, so camera mode begins with a 30 second warm-up.
- The SDK docs do not state which direction the chest waveform moves on inhale. A "Flip waveform" option is provided.
- The 6 to 12 breaths per minute range is a game target, not a health recommendation.
