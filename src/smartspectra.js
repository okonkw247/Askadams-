// src/smartspectra.js
// ============================================================================
// ALL SmartSpectra SDK USAGE IN THE RENDERER LIVES IN THIS FILE.
// (The only other SDK touchpoints are three lines in src/main.js:
//  the SDK preload, bindSmartSpectraIpc(win), and the packaged-DLL path.)
//
// Everything below uses documented API only:
//   - SmartSpectraSDK from '@smartspectra/node-sdk/renderer'
//       new SmartSpectraSDK({ apiKey, requestedMetrics, enableTelemetry })
//       sdk.on('processingStatus' | 'validationStatus' | 'metrics' | 'error'
//              | 'streamAvailable', cb)
//       await sdk.start() / await sdk.stop() / sdk.destroy()
//   - breathingMetrics, ProcessingStatus, ValidationCode (same entry point)
//   - decodeMetrics from '@smartspectra/node-sdk/messages' (renderer-safe)
//
// Payload fields read (docs: /docs/nodejs/metrics and /docs/data-types):
//   metrics.breathing.rate[]        { value, stable, confidence (0-100), timestamp }
//   metrics.breathing.upperTrace[]  { value, stable, timestamp }  chest waveform
//   metrics.breathing.lowerTrace[]  { value, stable, timestamp }  abdomen waveform
//
// The rest of the app sees only the small, SDK-free "breath source" interface
// produced here (and by src/renderer/demo.js for demo mode):
//   handlers.onBreathing({ trace: [{ t, v }], rate: { value, confidence, stable } | null })
//   handlers.onValidation({ code, name, severity, text, hint })
//   handlers.onStatus({ status, label })
//   handlers.onStream(MediaStream | null)
//   handlers.onError({ code, message, retryable })
// ============================================================================

'use strict';

const {
    SmartSpectraSDK,
    ProcessingStatus,
    ValidationCode,
    SmartSpectraErrorCode,
    breathingMetrics,
} = require('@smartspectra/node-sdk/renderer');

// Error 14: "sustained low frame rate" (retryable). Usually dim light, because
// the camera lengthens exposure and drops its frame rate.
const LOW_FRAME_RATE_CODE = SmartSpectraErrorCode.kSustainedLowFrameRate;

// The SDK's default camera request is 1280x720. Lower resolution is cheaper to
// process and keeps frame rate up on modest laptops, so we open the camera
// ourselves and give the stream to the SDK with useMediaStream().
// "ideal" (not "min"/"exact") so cameras that cannot do 640x480@30 still open.
const CAMERA_REQUEST = { width: 640, height: 480, frameRate: 30 };
const FPS_LOG_INTERVAL_MS = 5000;
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');

// Seconds before breathing confidence rises above 0 (docs: "30 seconds for
// breathing rate and the breathing waveforms").
const SDK_WARMUP_SECONDS = 30;

// Reverse lookups: integer code -> readable name ("kTooDark" -> "TooDark").
const STATUS_NAMES = Object.fromEntries(
    Object.entries(ProcessingStatus).map(([k, v]) => [v, k.replace(/^k/, '')]),
);
const VALIDATION_NAMES = Object.fromEntries(
    Object.entries(ValidationCode).map(([k, v]) => [v, k.replace(/^k/, '')]),
);

// Short plain-language coaching shown next to the SDK's own hint string.
// "kind" groups codes so the UI can show lighting / motion / face icons.
const VALIDATION_HELP = {
    Ok:                  { kind: 'ok',       severity: 'ok',   text: 'Signal looks good.' },
    NoFaceFound:         { kind: 'face',     severity: 'warn', text: 'Face not visible. Sit in front of the camera.' },
    MultipleFacesFound:  { kind: 'face',     severity: 'warn', text: 'More than one face in view. Only one person, please.' },
    FaceNotCentered:     { kind: 'face',     severity: 'warn', text: 'Center your face in the frame.' },
    FaceSizeOutOfRange:  { kind: 'face',     severity: 'warn', text: 'Adjust your distance from the camera.' },
    TooDark:             { kind: 'lighting', severity: 'warn', text: 'Too dark. Add some soft light on your face.' },
    TooBright:           { kind: 'lighting', severity: 'warn', text: 'Too bright. Avoid a window or lamp behind you.' },
    ChestNotVisible:     { kind: 'face',     severity: 'warn', text: 'Upper chest not visible. Sit back so your head, shoulders and upper chest are all in frame.' },
    CameraTuning:        { kind: 'info',     severity: 'info', text: 'Camera is adjusting. One moment.' },
    FrameRateTooLow:     { kind: 'lighting', severity: 'warn', text: 'Camera frame rate is low. Better light usually helps.' },
    ExcessiveMotion:     { kind: 'motion',   severity: 'warn', text: 'Too much movement. Sit still and breathe naturally.' },
    FaceTooClose:        { kind: 'face',     severity: 'warn', text: 'Too close. Move back from the camera.' },
    FaceTooFar:          { kind: 'face',     severity: 'warn', text: 'Too far. Move closer to the camera.' },
    FaceTooHigh:         { kind: 'face',     severity: 'warn', text: 'Move down, or tilt the camera up.' },
    FaceTooLow:          { kind: 'face',     severity: 'warn', text: 'Move up, or tilt the camera down.' },
    FaceNotForward:      { kind: 'face',     severity: 'warn', text: 'Face the camera.' },
};

function describeValidation(code, hint) {
    const name = VALIDATION_NAMES[code] || `Code${code}`;
    const help = VALIDATION_HELP[name] || { kind: 'info', severity: 'info', text: 'Checking the signal...' };
    return { code, name, kind: help.kind, severity: help.severity, text: help.text, hint: hint || '' };
}

// Metrics.timestamp is int64 microseconds. protobufjs may hand back a number,
// a bigint, or a Long-like object depending on how it was generated.
function tsToSeconds(ts) {
    if (ts == null) return 0;
    let n;
    if (typeof ts === 'number') n = ts;
    else if (typeof ts === 'bigint') n = Number(ts);
    else if (typeof ts.toNumber === 'function') n = ts.toNumber();
    else n = Number(ts);
    return n / 1e6;
}

// Pure helper (no SDK needed): turn one decoded Metrics message into the
// app's breath-source shape. Exported so it can be checked without a camera.
// Each 'metrics' event is a WINDOWED slice, so we take the newest rate sample
// and all trace samples from the slice.
function extractBreathing(decoded) {
    const b = decoded && decoded.breathing;
    if (!b) return { trace: [], rate: null };

    const rates = b.rate || [];
    const last = rates.length ? rates[rates.length - 1] : null;
    const rate = last
        ? { value: last.value, confidence: last.confidence || 0, stable: Boolean(last.stable) }
        : null;

    // Prefer the chest waveform; fall back to the abdomen waveform.
    const src = (b.upperTrace && b.upperTrace.length) ? b.upperTrace : (b.lowerTrace || []);
    const trace = src.map((p) => ({ t: tsToSeconds(p.timestamp), v: p.value }));
    return { trace, rate };
}

// Opens the camera (video only, no microphone) at CAMERA_REQUEST and logs what
// the camera actually granted.
async function acquireCameraStream() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        throw new Error('This environment has no camera API (getUserMedia).');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
            width: { ideal: CAMERA_REQUEST.width },
            height: { ideal: CAMERA_REQUEST.height },
            frameRate: { ideal: CAMERA_REQUEST.frameRate },
            facingMode: { ideal: 'user' },
        },
    });
    const track = stream.getVideoTracks()[0];
    const s = track ? track.getSettings() : {};
    console.log(
        `[smartspectra] requested ${CAMERA_REQUEST.width}x${CAMERA_REQUEST.height}@${CAMERA_REQUEST.frameRate}fps, ` +
        `camera granted ${s.width}x${s.height}@${s.frameRate}fps (${track ? track.label : 'no track'})`);
    return stream;
}

// Measures the real delivered frame rate (what the camera actually produces,
// not what was requested) with a detached <video> and logs it periodically.
// Returns a function that stops the probe.
function startFpsProbe(stream, onFps) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    video.play().catch(() => {});
    if (typeof video.requestVideoFrameCallback !== 'function') {
        console.warn('[smartspectra] requestVideoFrameCallback unavailable; actual fps will not be logged');
        return () => { video.srcObject = null; };
    }

    let frames = 0;
    let windowStart = performance.now();
    let stopped = false;
    const onFrame = (now) => {
        if (stopped) return;
        frames += 1;
        const elapsed = now - windowStart;
        if (elapsed >= FPS_LOG_INTERVAL_MS) {
            const fps = (frames * 1000) / elapsed;
            console.log(`[smartspectra] actual camera frame rate: ${fps.toFixed(1)} fps`
                + (fps < 25 ? ' (below the ~25 fps the SDK needs)' : ''));
            if (onFps) onFps(fps);
            frames = 0;
            windowStart = now;
        }
        video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
    return () => { stopped = true; video.srcObject = null; };
}

/**
 * Create a camera-backed breath source.
 *
 * @param {object}   opts
 * @param {string}   opts.apiKey
 * @param {boolean}  opts.enableTelemetry  SDK telemetry; the user chooses on the consent screen.
 * @param {object}   opts.handlers         See header comment.
 * @returns {{ start(): Promise<void>, stop(): Promise<void>, isActive(): boolean }}
 */
function createCameraSession({ apiKey, enableTelemetry, handlers }) {
    let sdk = null;
    let stopping = null;
    let lastValidationCode = null;
    let stream = null;       // camera stream we own (the SDK never stops host streams)
    let stopProbe = null;

    function releaseCamera() {
        if (stopProbe) { try { stopProbe(); } catch { /* ignore */ } stopProbe = null; }
        if (stream) {
            for (const track of stream.getTracks()) { try { track.stop(); } catch { /* already stopped */ } }
            stream = null;
        }
    }

    function build() {
        const instance = new SmartSpectraSDK({
            apiKey,
            // Breathing only. Pulse (cardioMetrics) is not needed for this game.
            requestedMetrics: [...breathingMetrics],
            enableTelemetry: enableTelemetry === true,
        });

        instance.on('processingStatus', (status) => {
            handlers.onStatus({ status, label: STATUS_NAMES[status] || `Status${status}` });
        });

        // Docs tip: only update the UI when the code actually changes.
        instance.on('validationStatus', (code, _timestampUs, hint) => {
            if (code === lastValidationCode) return;
            lastValidationCode = code;
            handlers.onValidation(describeValidation(code, hint));
        });

        instance.on('metrics', (buf) => {
            let decoded;
            try { decoded = decodeMetrics(buf); } catch (err) {
                console.error('[smartspectra] decodeMetrics failed', err);
                return;
            }
            const out = extractBreathing(decoded);
            if (out.trace.length || out.rate) handlers.onBreathing(out);
        });

        instance.on('error', (code, message, retryable) => {
            handlers.onError({
                code, message, retryable,
                lowFrameRate: code === LOW_FRAME_RATE_CODE,
            });
        });

        return instance;
    }

    async function start() {
        if (sdk) return;
        lastValidationCode = null;
        // Open the camera first so a camera failure never leaves a half-built SDK.
        stream = await acquireCameraStream();
        sdk = build();
        try {
            // Must be called before start(). The host owns this stream, so the
            // SDK will not emit 'streamAvailable'; we hand the preview up ourselves.
            sdk.useMediaStream(stream);
            stopProbe = startFpsProbe(stream, handlers.onFps);
            handlers.onStream(stream);
            await sdk.start();
        } catch (err) {
            await stop();
            throw err;
        }
    }

    // sdk.stop() then sdk.destroy(). Safe to call repeatedly and while a
    // previous stop is in flight.
    function stop() {
        if (stopping) return stopping;
        if (!sdk) { releaseCamera(); return Promise.resolve(); }
        const instance = sdk;
        stopping = (async () => {
            try { await instance.stop(); } catch (err) {
                console.error('[smartspectra] stop() failed', err);
            }
            try { instance.destroy(); } catch (err) {
                console.error('[smartspectra] destroy() failed', err);
            }
            sdk = null;
            releaseCamera(); // we own the stream, so the camera light only goes off if we stop it
            handlers.onStream(null);
            handlers.onStatus({ status: ProcessingStatus.kIdle, label: 'Idle' });
        })().finally(() => { stopping = null; });
        return stopping;
    }

    return { start, stop, isActive: () => sdk !== null };
}

module.exports = {
    createCameraSession,
    extractBreathing,
    describeValidation,
    SDK_WARMUP_SECONDS,
    LOW_FRAME_RATE_CODE,
    ProcessingStatus,
};
