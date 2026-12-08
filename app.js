// Roland S-1 Multi-Graph Audio Visualizer Lab
let audioCtx = null;
let sourceNode = null;
let inputGainNode = null;
let splitterNode = null;
let analyserLeft = null;
let analyserRight = null;
let analyserFine = null;
let monitorGainNode = null;
let lowpassFilter1 = null; // 14.5 kHz steep hardware cutoff
let lowpassFilter2 = null; // 14.5 kHz 2nd pole
let notchFilter1 = null;   // 15.6 kHz / carrier needle notch
let notchFilter2 = null;   // 1.5 kHz sub-harmonic beat notch
let notchFilter3 = null;   // 6.47 kHz switching whistle notch
let notchFilter4 = null;   // 12.8 kHz 2nd harmonic notch
let stream = null;
let animationId = null;
let isFrozen = false;

// DOM Elements
const toggleAudioBtn = document.getElementById('toggleAudioBtn');
const freezeBtn = document.getElementById('freezeBtn');
const deviceSelect = document.getElementById('deviceSelect');
const monitorToggle = document.getElementById('monitorToggle');
const monitorState = document.getElementById('monitorState');
let monitorOn = localStorage.getItem('waveform_monitor_speaker') === 'true';
if (monitorToggle) monitorToggle.checked = monitorOn;
if (monitorState) monitorState.textContent = monitorOn ? 'On' : 'Off';

const filterWhineToggle = document.getElementById('filterWhineToggle');
const filterWhineState = document.getElementById('filterWhineState');
let filterWhineOn = localStorage.getItem('waveform_filter_whine') === 'true';
if (filterWhineToggle) filterWhineToggle.checked = filterWhineOn;
if (filterWhineState) filterWhineState.textContent = filterWhineOn ? 'On' : 'Off';

const inputGain = document.getElementById('inputGain');
const gainVal = document.getElementById('gainVal');

const pitchReadout = document.getElementById('pitchReadout');
const freqReadout = document.getElementById('freqReadout');
const vcfReadout = document.getElementById('vcfReadout');
const rmsReadout = document.getElementById('rmsReadout');
const meterLevel = document.getElementById('meterLevel');
const clipIndicator = document.getElementById('clipIndicator');
let clipHoldFrames = 0;

// Canvases
const oscCanvas = document.getElementById('oscCanvas');
const fftCanvas = document.getElementById('fftCanvas');
const waterfallCanvas = document.getElementById('waterfallCanvas');
const harmonicsCanvas = document.getElementById('harmonicsCanvas');
const spectrogramCanvas = document.getElementById('spectrogramCanvas');
const chromaCanvas = document.getElementById('chromaCanvas');
const phaseCanvas = document.getElementById('phaseCanvas');

const oscCtx = oscCanvas.getContext('2d');
const fftCtx = fftCanvas.getContext('2d');
const waterfallCtx = waterfallCanvas.getContext('2d');
const harmonicsCtx = harmonicsCanvas.getContext('2d');
const specCtx = spectrogramCanvas.getContext('2d');
const chromaCtx = chromaCanvas.getContext('2d');
const phaseCtx = phaseCanvas.getContext('2d');

// UI Controls
const triggerSync = document.getElementById('triggerSync');
const tiltFix = document.getElementById('tiltFix');
const autoScaleOsc = document.getElementById('autoScaleOsc');
const oscZoom = document.getElementById('oscZoom');
const vGain = document.getElementById('vGain');
let oscPeakSmooth = 0;

// V-Gain only applies when Auto Gain is off
function syncVGainState() {
  if (!vGain || !autoScaleOsc) return;
  vGain.disabled = autoScaleOsc.checked;
  vGain.title = autoScaleOsc.checked ? 'Disable Auto Gain to use V-Gain' : 'Vertical Scale';
}
if (autoScaleOsc) autoScaleOsc.addEventListener('change', syncVGainState);
syncVGainState();
const logScale = document.getElementById('logScale');
const showHarmonics = document.getElementById('showHarmonics');
const waterfallLog = document.getElementById('waterfallLog');
const specScale = document.getElementById('specScale');

// Mel scale conversion formulas (O'Shaughnessy / HTK)
function hzToMel(hz) {
  return 2595 * Math.log10(1 + hz / 700);
}
function melToHz(mel) {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

// 3D Waterfall Camera State (Default set to Isometric perspective)
const camera3D = {
  yaw: 0.52,      // isometric yaw angle
  pitch: 0.62,    // isometric elevation
  zoom: 1.05,     // viewport zoom
  panX: -25,      // centered composition
  panY: 8,        // baseline offset
  isDragging: false,
  lastMouseX: 0,
  lastMouseY: 0
};

// Pre-allocated circular ring buffer for 3D waterfall: 180 persistent background slices
const WATERFALL_SLICES = 180;
const WATERFALL_BINS = 64;
let waterfallFrameCount = 0;
const waterfallRing = Array.from({ length: WATERFALL_SLICES }, () => new Float32Array(WATERFALL_BINS));
let waterfallHead = 0;
let waterfallCount = 0;

const NOTE_STRINGS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function noteFromPitch(frequency) {
  const noteNum = 12 * (Math.log(frequency / 440) / Math.log(2));
  return Math.round(noteNum) + 69;
}

// Pitch detection: normalized autocorrelation with downsampling & buffer reuse.
// Returns -1 when the signal is too quiet or not clearly periodic (e.g. noise).
const PITCH_WINDOW = 4096;     // samples analysed (enough for ~30 Hz periods)
const PITCH_MIN_RMS = 0.003;   // ~ -50 dBFS
const PITCH_MIN_CLARITY = 0.78; // 0..1, periodicity confidence (adapted for rich synth harmonics)
const PITCH_MIN_HZ = 30;
const PITCH_MAX_HZ = 4000;
let acDownBuf = new Float32Array(1024);
let acNsdfBuf = new Float32Array(512);

function autoCorrelate(fullBuf, sampleRate) {
  const rawBuf = fullBuf.length > PITCH_WINDOW ? fullBuf.subarray(fullBuf.length - PITCH_WINDOW) : fullBuf;
  const rawLen = rawBuf.length;

  // Boxcar downsample 4x (>=44.1 kHz) or 2x to reduce O(N^2) cost by ~15x while acting as anti-alias filter
  const decimate = sampleRate >= 44100 ? 4 : 2;
  const SIZE = Math.floor(rawLen / decimate);
  if (SIZE < 32) return -1;
  if (acDownBuf.length < SIZE) acDownBuf = new Float32Array(SIZE);

  const invDec = 1 / decimate;
  let energy = 0;
  for (let i = 0; i < SIZE; i++) {
    let sum = 0;
    const base = i * decimate;
    for (let k = 0; k < decimate; k++) sum += rawBuf[base + k];
    const s = sum * invDec;
    acDownBuf[i] = s;
    energy += s * s;
  }
  if (Math.sqrt(energy / SIZE) < PITCH_MIN_RMS) return -1;

  const effRate = sampleRate / decimate;
  const minLag = Math.max(2, Math.floor(effRate / PITCH_MAX_HZ));
  const maxLag = Math.min(SIZE - 2, Math.ceil(effRate / PITCH_MIN_HZ));
  if (acNsdfBuf.length < maxLag + 2) acNsdfBuf = new Float32Array(maxLag + 2);
  const nsdf = acNsdfBuf;

  // Normalized square difference function (McLeod): 1 = perfectly periodic
  for (let lag = minLag; lag <= maxLag + 1; lag++) {
    let acf = 0, m = 0;
    const limit = SIZE - lag;
    for (let j = 0; j < limit; j++) {
      const a = acDownBuf[j], b = acDownBuf[j + lag];
      acf += a * b;
      m += a * a + b * b;
    }
    nsdf[lag] = m > 0 ? (2 * acf) / m : 0;
  }

  // Find local peaks in NSDF and pick the highest clarity peak
  let maxPeakVal = 0;
  let bestLag = -1;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (nsdf[lag] > nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1] && nsdf[lag] > 0) {
      if (nsdf[lag] > maxPeakVal) {
        maxPeakVal = nsdf[lag];
        bestLag = lag;
      }
    }
  }
  if (maxPeakVal < PITCH_MIN_CLARITY || bestLag <= 0) return -1;
  const T0 = bestLag;

  // Parabolic interpolation for sub-sample accuracy
  const x1 = nsdf[T0 - 1], x2 = nsdf[T0], x3 = nsdf[T0 + 1];
  const a = (x1 + x3 - 2 * x2) / 2;
  const b = (x3 - x1) / 2;
  let period = T0;
  if (a) period = T0 - b / (2 * a);

  return effRate / period;
}

const STORAGE_DEVICE_KEY = 'roland_s1_selected_device';

async function populateDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices.filter(d => d.kind === 'audioinput');
    
    const savedDeviceId = localStorage.getItem(STORAGE_DEVICE_KEY);
    const previousSelected = deviceSelect.value || savedDeviceId || '';

    deviceSelect.innerHTML = '<option value="">Default Input (Laptop Mic / System)</option>';

    let targetIndex = 0;

    audioInputs.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      let rawLabel = (d.label || '').trim();
      let lbl = rawLabel || `Input ${i + 1}`;
      lbl = lbl.replace(/^default\s*-\s*/i, '').trim();

      // Clear readable labelling
      opt.textContent = lbl;
      opt.title = rawLabel || `Input ${i + 1}`;

      deviceSelect.appendChild(opt);

      if (d.deviceId && d.deviceId === previousSelected) {
        targetIndex = deviceSelect.options.length - 1;
      }
    });

    // If user previously selected an input, restore it; otherwise remain on Default Input
    if (targetIndex > 0) {
      deviceSelect.selectedIndex = targetIndex;
    }
  } catch (err) {
    console.warn("Could not list audio devices:", err);
  }
}

// Re-populate devices when hardware is plugged or unplugged
if (navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    await populateDevices();
  });
}

function resizeCanvases() {
  [oscCanvas, fftCanvas, waterfallCanvas, harmonicsCanvas, spectrogramCanvas, chromaCanvas, phaseCanvas].forEach(cvs => {
    const rect = cvs.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(rect.width * dpr);
    const targetH = Math.floor(rect.height * dpr);
    if (cvs.width !== targetW || cvs.height !== targetH) {
      cvs.width = targetW || 300;
      cvs.height = targetH || 200;
    }
  });
}
window.addEventListener('resize', resizeCanvases);

// Persistent static buffers for render loop (avoids 60 FPS GC thrashing)
let bufTimeL = null;
let bufTimeR = null;
let bufFreqL = null;
let bufFineTime = null;
let bufFineFreq = null;
let chromaBinPitchClass = null;
let renderFrameCount = 0;
let lastDetectedFreq = 0;
let pitchHoldFrames = 0;

function clearCanvas(cvs, ctx) {
  if (!cvs || !ctx) return;
  ctx.fillStyle = '#080a0f';
  ctx.fillRect(0, 0, cvs.width, cvs.height);
}

// Check for insecure context (e.g. plain HTTP on LAN IP) where browsers block getUserMedia
function checkSecureContext() {
  const isHttpIp = window.location.protocol === 'http:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1';
  if (isHttpIp && (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
    const banner = document.getElementById('insecureBanner');
    const switchBtn = document.getElementById('httpsSwitchBtn');
    const dismissBtn = document.getElementById('insecureDismissBtn');
    if (banner) banner.style.display = 'block';
    if (switchBtn) {
      switchBtn.href = `https://${window.location.hostname}:8443${window.location.pathname}`;
    }
    if (dismissBtn) {
      dismissBtn.addEventListener('click', () => {
        banner.style.display = 'none';
      });
    }
  }
}
checkSecureContext();

// Audio Engine Init
async function startAudio() {
  // If browser blocks getUserMedia due to plain HTTP on LAN IP, guide user to HTTPS port 8443
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const isHttpIp = window.location.protocol === 'http:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1';
    if (isHttpIp) {
      const httpsUrl = `https://${window.location.hostname}:8443${window.location.pathname}`;
      const switchNow = confirm(
        "Microphone capture is blocked by your browser on plain HTTP LAN IPs (Secure Context required).\n\n" +
        "Would you like to open the secure HTTPS version on port 8443 now?"
      );
      if (switchNow) {
        window.location.href = httpsUrl;
      }
    } else {
      alert("Audio input is not supported or permitted on this connection (Secure Context required).");
    }
    return;
  }

  // If already running, clean up existing audio context and tracks first
  if (audioCtx) {
    stopAudio();
  }

  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const constraints = {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        // Chromium & Android voice pipeline bypass flags (disables OS highpass filter)
        googEchoCancellation: false,
        googAutoGainControl: false,
        googNoiseSuppression: false,
        googHighpassFilter: false,
        googTypingNoiseDetection: false,
        googAudioMirroring: false,
        deviceId: deviceSelect.value ? { exact: deviceSelect.value } : undefined
      }
    };
    stream = await navigator.mediaDevices.getUserMedia(constraints);

    sourceNode = audioCtx.createMediaStreamSource(stream);

    // Input digital gain amplifier (boost low mic signals from synth jack)
    inputGainNode = audioCtx.createGain();
    inputGainNode.gain.value = parseFloat(inputGain.value);
    sourceNode.connect(inputGainNode);

    // Stereo split & analysers (will be fed post-filter by updateWhineFilterRouting)
    splitterNode = audioCtx.createChannelSplitter(2);
    analyserLeft = audioCtx.createAnalyser();
    analyserRight = audioCtx.createAnalyser();

    // Fast analysers (2048 ≈ 43 ms at 48 kHz): scope, FFT, waterfall, spectrogram, goniometer
    analyserLeft.fftSize = 2048;
    analyserLeft.smoothingTimeConstant = 0.5;
    analyserRight.fftSize = 2048;
    analyserRight.smoothingTimeConstant = 0.5;

    // Ultra-Fine analyser (32768 ≈ 1.46 Hz/bin at 48 kHz - maximum Web Audio API resolution)
    // Powers surgical FFT spectrum, high-density Spectrogram, pitch, harmonics & chromagram
    analyserFine = audioCtx.createAnalyser();
    analyserFine.fftSize = 32768;
    analyserFine.smoothingTimeConstant = 0.5;

    splitterNode.connect(analyserLeft, 0);
    splitterNode.connect(analyserRight, 1);
    splitterNode.connect(analyserFine, 0);

    // Pre-allocate persistent typed arrays to avoid garbage collection thrashing in renderLoop
    bufTimeL = new Float32Array(analyserLeft.fftSize);
    bufTimeR = new Float32Array(analyserRight.fftSize);
    bufFreqL = new Float32Array(analyserLeft.frequencyBinCount);
    bufFineTime = new Float32Array(analyserFine.fftSize);
    bufFineFreq = new Float32Array(analyserFine.frequencyBinCount);

    // Precalculate Pitch Classes for Chromagram bins once per session
    const fineBinCount = analyserFine.frequencyBinCount;
    const nyquist = audioCtx.sampleRate / 2;
    chromaBinPitchClass = new Int8Array(fineBinCount);
    for (let i = 0; i < fineBinCount; i++) {
      const f = (i * nyquist) / fineBinCount;
      if (f >= 50 && f <= 4500) {
        const midi = noteFromPitch(f);
        chromaBinPitchClass[i] = ((midi % 12) + 12) % 12;
      } else {
        chromaBinPitchClass[i] = -1;
      }
    }

    // Monitoring pass-through to speakers/headphones
    monitorGainNode = audioCtx.createGain();
    monitorGainNode.gain.value = monitorOn ? 1.0 : 0;
    monitorGainNode.connect(audioCtx.destination);

    // Cascaded Audio Filter Bank to completely silence Pi ground loop and USB whine
    // 1. Dual 2nd-order lowpass (24 dB/oct) at 14.2 kHz (well above synth audio, kills 15.6k, 16k, 19k needles)
    lowpassFilter1 = audioCtx.createBiquadFilter();
    lowpassFilter1.type = 'lowpass';
    lowpassFilter1.frequency.value = 14200;
    lowpassFilter1.Q.value = 0.707;

    lowpassFilter2 = audioCtx.createBiquadFilter();
    lowpassFilter2.type = 'lowpass';
    lowpassFilter2.frequency.value = 14200;
    lowpassFilter2.Q.value = 0.707;

    // 2. High-Q Notch at ~15.6 kHz (packet clock)
    notchFilter1 = audioCtx.createBiquadFilter();
    notchFilter1.type = 'notch';
    notchFilter1.frequency.value = 15625;
    notchFilter1.Q.value = 20.0;

    // 3. High-Q Notch at ~1.5 kHz (sub-harmonic packet beat)
    notchFilter2 = audioCtx.createBiquadFilter();
    notchFilter2.type = 'notch';
    notchFilter2.frequency.value = 1500;
    notchFilter2.Q.value = 20.0;

    // 4. High-Q Notch at ~6.47 kHz (switching whistle)
    notchFilter3 = audioCtx.createBiquadFilter();
    notchFilter3.type = 'notch';
    notchFilter3.frequency.value = 6470;
    notchFilter3.Q.value = 18.0;

    // 5. High-Q Notch at ~12.94 kHz (switching whistle 2nd harmonic)
    notchFilter4 = audioCtx.createBiquadFilter();
    notchFilter4.type = 'notch';
    notchFilter4.frequency.value = 12940;
    notchFilter4.Q.value = 18.0;

    // Apply or bypass whine filter (all destination nodes are now ready)
    updateWhineFilterRouting();

    toggleAudioBtn.textContent = 'Stop Audio';
    toggleAudioBtn.classList.add('active-stop');
    freezeBtn.disabled = false;
    isFrozen = false;
    freezeBtn.textContent = 'Freeze View';
    freezeBtn.classList.remove('active');

    resizeCanvases();
    renderLoop();

    // After permission is granted, populate devices to get full hardware labels
    populateDevices();
  } catch (err) {
    if (stream) {
      stream.getTracks().forEach(track => track.stop());
      stream = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch (_) {}
      audioCtx = null;
    }
    console.error("Audio initialization failed:", err);
    alert(`Could not start audio: ${err.message}`);
  }
}

function stopAudio() {
  if (animationId) cancelAnimationFrame(animationId);
  animationId = null;
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }
  if (audioCtx) {
    audioCtx.close();
    audioCtx = null;
  }

  isFrozen = false;
  if (freezeBtn) {
    freezeBtn.textContent = 'Freeze View';
    freezeBtn.classList.remove('active');
    freezeBtn.classList.remove('frozen');
    freezeBtn.disabled = true;
  }

  toggleAudioBtn.textContent = 'Start Audio';
  toggleAudioBtn.classList.remove('active-stop');

  pitchReadout.textContent = '--';
  freqReadout.textContent = '0.0 Hz';
  vcfReadout.textContent = '-- Hz';
  rmsReadout.innerHTML = '-&infin; / -&infin; dB';
  meterLevel.style.width = '0%';
  if (clipIndicator) clipIndicator.classList.remove('active');
  clipHoldFrames = 0;

  // Clear canvases with baseline visuals
  clearCanvas(oscCanvas, oscCtx);
  drawGrid(oscCtx, oscCanvas.width, oscCanvas.height);

  clearCanvas(fftCanvas, fftCtx);
  drawGrid(fftCtx, fftCanvas.width, fftCanvas.height);

  clearCanvas(waterfallCanvas, waterfallCtx);
  waterfallHead = 0;
  waterfallCount = 0;
  waterfallFrameCount = 0;

  clearCanvas(harmonicsCanvas, harmonicsCtx);
  drawGrid(harmonicsCtx, harmonicsCanvas.width, harmonicsCanvas.height, 16, 4);

  clearCanvas(spectrogramCanvas, specCtx);
  clearCanvas(chromaCanvas, chromaCtx);
  clearCanvas(phaseCanvas, phaseCtx);
}

// Frequency axis helpers
const AXIS_FREQS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
function formatHz(hz) {
  return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}
function drawAxisLabel(ctx, text, x, y, align = 'center') {
  ctx.fillStyle = 'rgba(139, 155, 180, 0.85)';
  ctx.font = '10px JetBrains Mono';
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, x, y);
}

// Drawing routines
function drawGrid(ctx, w, h, xDivs = 8, yDivs = 6) {
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < xDivs; i++) {
    const x = (w / xDivs) * i;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let j = 1; j < yDivs; j++) {
    const y = (h / yDivs) * j;
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();
}

// 1. Oscilloscope with Auto-Gain and Peak-Anchored Edge Sync
function renderOscilloscope(dataTimeL, w, h, fundFreq = 0, sampleRate = 48000) {
  oscCtx.fillStyle = '#080a0f';
  oscCtx.fillRect(0, 0, w, h);
  drawGrid(oscCtx, w, h);

  const zoom = parseInt(oscZoom.value, 10);
  const sampleCount = Math.floor(dataTimeL.length / zoom);

  // Compute peak amplitude in buffer to determine vertical scale
  let maxAmp = 0.001;
  for (let i = 0; i < dataTimeL.length; i++) {
    const absVal = Math.abs(dataTimeL[i]);
    if (absVal > maxAmp) maxAmp = absVal;
  }

  // Calculate vertical scaling multiplier
  let vertScale = 1.0;

  if (autoScaleOsc && autoScaleOsc.checked) {
    // Smoothed peak: fast attack, slow release; fill 88% of viewport
    oscPeakSmooth = maxAmp > oscPeakSmooth
      ? maxAmp
      : oscPeakSmooth * 0.97 + maxAmp * 0.03;
    // Floor (~-22 dBFS peak) so quiet baseline noise is rendered as a clean thin trace instead of blown up to full screen
    const OSC_AUTO_FLOOR = 0.08;
    vertScale = Math.min(25.0, 0.88 / Math.max(OSC_AUTO_FLOOR, oscPeakSmooth));
  } else if (vGain) {
    vertScale = parseFloat(vGain.value);
  }

  // Robust Hardware-Grade Schmitt Trigger:
  // Arms below -hysteresis, fires upon crossing 0 with positive slope.
  // Perfectly stabilizes PWM (pulse-width modulation), square waves, sawtooths, and sub-mixes.
  let startIdx = 0;
  if (triggerSync.checked && maxAmp > 0.005) {
    const searchLimit = Math.max(0, dataTimeL.length - sampleCount - 1);
    const hysteresis = maxAmp * 0.12;
    let armed = false;
    let found = false;

    // Pass 1: Standard rising-edge Schmitt trigger
    for (let i = 0; i < searchLimit; i++) {
      if (!armed) {
        if (dataTimeL[i] < -hysteresis) armed = true;
      } else if (dataTimeL[i] >= 0) {
        startIdx = i;
        found = true;
        break;
      }
    }

    // Pass 2: Fallback for falling-edge (e.g. sharp downward sawtooth) if no rising edge found
    if (!found) {
      armed = false;
      for (let i = 0; i < searchLimit; i++) {
        if (!armed) {
          if (dataTimeL[i] > hysteresis) armed = true;
        } else if (dataTimeL[i] <= 0) {
          startIdx = i;
          found = true;
          break;
        }
      }
    }
  }

  oscCtx.lineWidth = 2.5;
  oscCtx.strokeStyle = '#00ff88';
  oscCtx.shadowColor = '#00ff88';
  oscCtx.shadowBlur = 8;
  oscCtx.beginPath();

  const isTiltFix = tiltFix && tiltFix.checked;
  // Leaky integrator reconstruction for AC-coupling / high-pass tilt
  // alpha corresponds to ~25 Hz hardware high-pass compensation
  const leakAlpha = Math.exp(-2 * Math.PI * 25 / (sampleRate || 48000));
  let integState = 0;

  const sliceWidth = w / sampleCount;
  let x = 0;
  for (let i = 0; i < sampleCount; i++) {
    let rawVal = dataTimeL[startIdx + i] || 0;
    if (isTiltFix) {
      // Reconstruct missing low-frequency / DC plateaus
      integState = integState * leakAlpha + rawVal * (1 - leakAlpha) * 1.85;
      rawVal = rawVal + integState;
    }
    const v = Math.max(-1.1, Math.min(1.1, rawVal * vertScale));
    const y = ((1 - v) / 2) * h;
    if (i === 0) oscCtx.moveTo(x, y);
    else oscCtx.lineTo(x, y);
    x += sliceWidth;
  }
  oscCtx.stroke();
  oscCtx.shadowBlur = 0;
}

// 2. FFT Spectrum & Resonance Tracker
function renderFFT(dataFreqL, w, h, sampleRate) {
  fftCtx.fillStyle = '#080a0f';
  fftCtx.fillRect(0, 0, w, h);
  drawGrid(fftCtx, w, h);

  const isLog = logScale.checked;
  const binCount = dataFreqL.length;
  const nyquist = sampleRate / 2;

  fftCtx.beginPath();
  fftCtx.strokeStyle = '#00f0ff';
  fftCtx.lineWidth = 2;
  fftCtx.shadowColor = '#00f0ff';
  fftCtx.shadowBlur = 6;

  const pxWidth = Math.min(Math.floor(w), 1200);
  if (binCount > pxWidth * 2) {
    // Ultra-high-resolution peak-hold bin decimation across display pixels
    const minLog = Math.log10(20);
    const maxLog = Math.log10(nyquist);
    const logSpan = maxLog - minLog;

    for (let px = 0; px < pxWidth; px++) {
      let b0 = 0;
      let b1 = 0;
      if (isLog) {
        const f0 = Math.pow(10, minLog + (px / pxWidth) * logSpan);
        const f1 = Math.pow(10, minLog + ((px + 1) / pxWidth) * logSpan);
        b0 = Math.max(0, Math.floor((f0 / nyquist) * binCount));
        b1 = Math.min(binCount - 1, Math.ceil((f1 / nyquist) * binCount));
      } else {
        b0 = Math.floor((px / pxWidth) * binCount);
        b1 = Math.min(binCount - 1, Math.floor(((px + 1) / pxWidth) * binCount));
      }
      if (b1 < b0) b1 = b0;

      let peakDb = -120;
      for (let b = b0; b <= b1; b++) {
        const db = dataFreqL[b];
        if (db > peakDb) peakDb = db;
      }

      const y = Math.max(0, Math.min(h, h - ((peakDb + 100) / 100) * h));
      const x = (px / pxWidth) * w;
      if (px === 0) fftCtx.moveTo(x, y);
      else fftCtx.lineTo(x, y);
    }
  } else {
    for (let i = 0; i < binCount; i++) {
      const db = dataFreqL[i];

      const y = Math.max(0, Math.min(h, h - ((db + 100) / 100) * h));
      let x = 0;
      if (isLog) {
        const minLog = Math.log10(20);
        const maxLog = Math.log10(nyquist);
        const currentLog = Math.log10(Math.max(20, (i * nyquist) / binCount));
        x = ((currentLog - minLog) / (maxLog - minLog)) * w;
      } else {
        x = (i / binCount) * w;
      }

      if (i === 0) fftCtx.moveTo(x, y);
      else fftCtx.lineTo(x, y);
    }
  }
  fftCtx.stroke();
  fftCtx.shadowBlur = 0;

  // Frequency axis (Hz)
  const fftLabels = isLog ? AXIS_FREQS : [2000, 5000, 10000, 15000, 20000].filter(f => f < nyquist);
  fftCtx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  fftCtx.lineWidth = 1;
  for (const f of fftLabels) {
    if (f >= nyquist) continue;
    if (isLog && f === 50) continue; // prevent 50 and 100 collision
    const fx = isLog
      ? ((Math.log10(f) - Math.log10(20)) / (Math.log10(nyquist) - Math.log10(20))) * w
      : (f / nyquist) * w;
    fftCtx.beginPath();
    fftCtx.moveTo(fx, 0);
    fftCtx.lineTo(fx, h - 14);
    fftCtx.stroke();

    if (fx <= 2) {
      drawAxisLabel(fftCtx, formatHz(f), 6, h - 3, 'left');
    } else {
      drawAxisLabel(fftCtx, formatHz(f), fx, h - 3, 'center');
    }
  }

  // Estimate VCF Cutoff / Resonant peak & spectral rolloff
  let totalEnergy = 0;
  let maxVcfDb = -120;
  let fundBinIndex = 0;
  const minVcfBin = Math.max(2, Math.round((60 / nyquist) * binCount));
  const maxVcfBin = Math.min(binCount - 1, Math.round((14000 / nyquist) * binCount));

  for (let i = minVcfBin; i <= maxVcfBin; i++) {
    const db = dataFreqL[i];
    if (db > maxVcfDb) {
      maxVcfDb = db;
      fundBinIndex = i;
    }
    if (db > -90) {
      totalEnergy += Math.pow(10, db / 10);
    }
  }

  // Look for a secondary resonant peak above the fundamental (filter resonance)
  let resonantBin = 0;
  let resonantVal = -120;
  const searchStart = Math.min(maxVcfBin - 2, fundBinIndex + Math.max(3, Math.round((120 / nyquist) * binCount)));
  for (let i = searchStart; i < maxVcfBin - 2; i++) {
    const cur = dataFreqL[i];
    if (cur > -68 && cur > dataFreqL[i - 1] && cur > dataFreqL[i + 1] &&
        cur > dataFreqL[i - 2] && cur > dataFreqL[i + 2]) {
      if (cur > resonantVal) {
        resonantVal = cur;
        resonantBin = i;
      }
    }
  }

  let cutoffFreq = 0;
  let cutoffBin = 0;
  let cutoffDb = -100;

  if (resonantBin > 0 && resonantVal > maxVcfDb - 18) {
    // Distinct resonant filter peak detected
    cutoffBin = resonantBin;
    cutoffDb = resonantVal;
    cutoffFreq = (cutoffBin * nyquist) / binCount;
  } else if (maxVcfDb > -60 && totalEnergy > 0) {
    // Spectral rolloff: frequency below which 85% of total spectral power lies
    let cumEnergy = 0;
    const targetEnergy = totalEnergy * 0.85;
    for (let i = minVcfBin; i <= maxVcfBin; i++) {
      if (dataFreqL[i] > -90) {
        cumEnergy += Math.pow(10, dataFreqL[i] / 10);
      }
      if (cumEnergy >= targetEnergy) {
        cutoffBin = i;
        cutoffDb = dataFreqL[i];
        cutoffFreq = (cutoffBin * nyquist) / binCount;
        break;
      }
    }
  }

  // Only display cutoff if peak is legitimately prominent and above noise threshold (-60 dB)
  if (cutoffFreq > 60 && maxVcfDb > -60 && cutoffBin >= minVcfBin) {
    const peakFreq = cutoffFreq;
    const peakVal = cutoffDb;
    const peakBin = cutoffBin;
    vcfReadout.textContent = `${Math.round(peakFreq)} Hz`;

    let peakX = 0;
    if (isLog) {
      const minLog = Math.log10(20);
      const maxLog = Math.log10(nyquist);
      peakX = ((Math.log10(peakFreq) - minLog) / (maxLog - minLog)) * w;
    } else {
      peakX = (peakBin / binCount) * w;
    }
    const peakY = Math.max(0, Math.min(h, h - ((peakVal + 100) / 100) * h));

    if (showHarmonics.checked) {
      fftCtx.fillStyle = '#ffaa00';
      fftCtx.font = '11px JetBrains Mono';
      fftCtx.fillText(`${Math.round(peakFreq)} Hz (${Math.round(peakVal)} dB)`, Math.min(w - 110, peakX + 6), Math.max(16, peakY - 8));
      fftCtx.beginPath();
      fftCtx.arc(peakX, peakY, 4, 0, Math.PI * 2);
      fftCtx.fill();
    }
  } else {
    vcfReadout.textContent = '-- Hz';
  }
}

// Dynamic AGC Auto-scaling for Spectrograms
let dynamicPeakDb = -45.0;
let dynamicFloorDb = -85.0;

function updateDynamicRange(dataFreqL, nyquist) {
  let localPeak = -120;
  let localFloor = 0;
  const maxIdx = Math.floor(dataFreqL.length * (12000 / nyquist));

  for (let i = 2; i < maxIdx; i++) {
    const val = dataFreqL[i];
    if (val > localPeak) localPeak = val;
    if (val < localFloor) localFloor = val;
  }

  // Smooth attack / decay tracking
  if (localPeak > dynamicPeakDb) {
    dynamicPeakDb = dynamicPeakDb * 0.7 + localPeak * 0.3; // fast attack
  } else {
    dynamicPeakDb = dynamicPeakDb * 0.98 + localPeak * 0.02; // slow release
  }

  // Keep sensible bounds (upper floor -40 dB keeps silence flat instead of amplifying noise)
  dynamicPeakDb = Math.max(-40.0, Math.min(-5.0, dynamicPeakDb));
  // Noise floor is placed ~50 dB below peak
  dynamicFloorDb = dynamicPeakDb - 48.0;
}

// 3. 3D Waterfall Spectrum (Interactive POV perspective with Mel Frequency Warping & Auto-Scaling)
function render3DWaterfall(dataFreqL, w, h, sampleRate) {
  waterfallCtx.fillStyle = '#080a0f';
  waterfallCtx.fillRect(0, 0, w, h);

  const reducedBins = WATERFALL_BINS;
  const nyquist = (sampleRate || 48000) / 2;
  const binCount = dataFreqL.length;
  const isLog = !waterfallLog || waterfallLog.checked;

  const minHz = 20;
  const maxHz = Math.min(nyquist, 12000);
  const minLog = Math.log10(minHz);
  const maxLog = Math.log10(maxHz);
  const minMel = hzToMel(30);
  const maxMel = hzToMel(maxHz);

  // Push new slice every 2 animation frames into pre-allocated ring buffer (O(1), zero GC)
  waterfallFrameCount++;
  if (waterfallFrameCount % 2 === 0) {
    if (waterfallCount === 0) {
      waterfallHead = 0;
      waterfallCount = 1;
    } else {
      waterfallHead = (waterfallHead + 1) % WATERFALL_SLICES;
      if (waterfallCount < WATERFALL_SLICES) waterfallCount++;
    }
    const slice = waterfallRing[waterfallHead];
    for (let i = 0; i < reducedBins; i++) {
      const frac = i / (reducedBins - 1);
      let hz = 0;
      if (isLog) {
        hz = Math.pow(10, minLog + frac * (maxLog - minLog));
      } else {
        hz = melToHz(minMel + frac * (maxMel - minMel));
      }
      const bin = Math.min(binCount - 1, Math.max(0, Math.round((hz / nyquist) * binCount)));
      slice[i] = dataFreqL[bin];
    }
  }

  const totalSlices = waterfallCount;
  const zoom = camera3D.zoom;

  // Render from back (oldest) to front (newest)
  for (let s = totalSlices - 1; s >= 0; s--) {
    const ringIdx = (waterfallHead - s + WATERFALL_SLICES) % WATERFALL_SLICES;
    const data = waterfallRing[ringIdx];
    const progress = s / WATERFALL_SLICES; // 0 (front/now) to 1 (back/old)

    // Camera perspective transformations
    const depthX = progress * (w * camera3D.yaw) * zoom;
    const depthY = progress * (h * camera3D.pitch) * zoom;

    const sliceW = (w * 0.76) * zoom * (1 - progress * 0.08);
    const sliceH = (h * 0.44) * zoom * (1 - progress * 0.12);

    const startX = (w * 0.08) + depthX + camera3D.panX;
    const baseY = (h * 0.85) - depthY + camera3D.panY;

    // Smooth spectral color progression: electric cyan -> vibrant cobalt -> deep violet
    const colorProgress = Math.pow(progress, 0.7);
    const hue = 175 + colorProgress * 100;

    // High persistence across all 180 background lines (minimum 42% opacity)
    const alpha = Math.max(0.42, 1 - progress * 0.45);

    waterfallCtx.strokeStyle = `hsla(${hue}, 100%, 55%, ${alpha})`;
    waterfallCtx.lineWidth = s === 0 ? 2.4 : 1.3;
    waterfallCtx.beginPath();

    const dx = sliceW / reducedBins;
    for (let i = 0; i < reducedBins; i++) {
      const db = data[i];
      // Auto-scale 0 to 1 based on tracked dynamic peak & floor
      const norm = Math.max(0, Math.min(1, (db - dynamicFloorDb) / (dynamicPeakDb - dynamicFloorDb)));
      const px = startX + i * dx;
      const py = baseY - norm * sliceH;

      if (i === 0) waterfallCtx.moveTo(px, py);
      else waterfallCtx.lineTo(px, py);
    }
    waterfallCtx.stroke();
  }

  // Frequency labels under the front (newest) slice (skip 50 Hz on log scale to prevent 50/100 overlap)
  const frontStartX = (w * 0.08) + camera3D.panX;
  const frontBaseY = (h * 0.85) + camera3D.panY;
  const frontW = (w * 0.76) * zoom;
  let lastLabelX = -999;
  for (const f of AXIS_FREQS) {
    if (f < minHz || f > maxHz) continue;
    if (isLog && f === 50) continue; // prevent 50 and 100 collision
    let frac = 0;
    if (isLog) {
      frac = (Math.log10(f) - minLog) / (maxLog - minLog);
    } else {
      frac = (hzToMel(f) - minMel) / (maxMel - minMel);
    }
    const lx = frontStartX + frac * frontW;
    if (lx < 0 || lx > w - 10) continue;
    if (Math.abs(lx - lastLabelX) < 20) continue; // guarantee minimum label spacing
    lastLabelX = lx;
    drawAxisLabel(waterfallCtx, formatHz(f), Math.max(12, lx), Math.min(h - 3, frontBaseY + 14));
  }
}

// Pitch memory and harmonic bar smoothing to eliminate intermittent dropouts
let lastValidFundFreq = 0;
let pitchHoldCounter = 0;
const smoothedHarmonicNorms = new Float32Array(16).fill(0);

// Fallback spectral peak detector for fundamental frequency when time-domain autocorrelation misses
function getSpectralFundamental(dataFreqL, nyquist) {
  const binCount = dataFreqL.length;
  let maxDb = -120;
  let peakBin = 0;
  const maxSearchBin = Math.floor(binCount * (1500 / nyquist));

  for (let b = 2; b < maxSearchBin; b++) {
    if (dataFreqL[b] > maxDb) {
      maxDb = dataFreqL[b];
      peakBin = b;
    }
  }
  if (maxDb > -75 && peakBin > 1) {
    return (peakBin * nyquist) / binCount;
  }
  return 0;
}

// 4. Harmonic Series (Discrete Partials 1f0 - 16f0 with Pitch Hold and Smoothing)
function renderHarmonics(dataFreqL, fundFreq, sampleRate, w, h) {
  harmonicsCtx.fillStyle = '#080a0f';
  harmonicsCtx.fillRect(0, 0, w, h);
  drawGrid(harmonicsCtx, w, h, 16, 4);

  const partialCount = 16;
  const barWidth = (w / partialCount) - 4;
  const nyquist = sampleRate / 2;
  const binCount = dataFreqL.length;

  // Require legitimate musical fundamental frequency from autocorrelation or strong spectral peak
  const activeFund = fundFreq > 20 ? fundFreq : (dynamicPeakDb > -60.0 ? getSpectralFundamental(dataFreqL, nyquist) : 0);
  if (activeFund > 20) {
    lastValidFundFreq = activeFund;
    pitchHoldCounter = 12; // Short latch for note articulation
  } else if (pitchHoldCounter > 0) {
    pitchHoldCounter--;
  } else {
    lastValidFundFreq = 0;
  }

  const validPitch = lastValidFundFreq;
  const hasFundamental = validPitch > 20 && dynamicPeakDb > -65.0;

  for (let p = 1; p <= partialCount; p++) {
    const pFreq = validPitch * p;
    let ampDb = -120;

    if (hasFundamental && pFreq < 12000) {
      const centerBin = Math.round((pFreq / nyquist) * binCount);
      const searchRadius = Math.max(2, Math.round(binCount * (10 / nyquist)));
      for (let b = Math.max(0, centerBin - searchRadius); b <= Math.min(binCount - 1, centerBin + searchRadius); b++) {
        if (dataFreqL[b] > ampDb) ampDb = dataFreqL[b];
      }
    }

    const targetNorm = hasFundamental
      ? Math.max(0, Math.min(1, (ampDb - dynamicFloorDb) / (dynamicPeakDb - dynamicFloorDb)))
      : 0;

    // Decay smoothly towards zero when silence occurs
    if (targetNorm > smoothedHarmonicNorms[p - 1]) {
      smoothedHarmonicNorms[p - 1] = targetNorm;
    } else {
      smoothedHarmonicNorms[p - 1] = smoothedHarmonicNorms[p - 1] * 0.75 + targetNorm * 0.25;
      if (!hasFundamental && smoothedHarmonicNorms[p - 1] < 0.04) {
        smoothedHarmonicNorms[p - 1] = 0;
      }
    }

    const norm = smoothedHarmonicNorms[p - 1];
    const barHeight = norm * (h - 38);
    const x = (p - 1) * (barWidth + 4) + 2;
    const y = h - barHeight - 22;

    const isOdd = p % 2 !== 0;
    harmonicsCtx.fillStyle = isOdd ? 'rgba(0, 255, 136, 0.88)' : 'rgba(255, 170, 0, 0.88)';
    harmonicsCtx.fillRect(x, y, barWidth, barHeight);

    // Label with partial and harmonic number
    harmonicsCtx.fillStyle = norm > 0.4 ? (isOdd ? '#00ff88' : '#ffaa00') : '#8b9bb4';
    harmonicsCtx.font = '10px JetBrains Mono';
    harmonicsCtx.textAlign = 'center';
    harmonicsCtx.fillText(`${p}f`, x + barWidth / 2, h - 6);
  }
}

// Precomputed 256-entry RGB heat palette LUT for zero-allocation Spectrogram rendering
const SPEC_LUT_R = new Uint8Array(256);
const SPEC_LUT_G = new Uint8Array(256);
const SPEC_LUT_B = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const norm = i / 255;
  SPEC_LUT_R[i] = Math.min(255, Math.floor(Math.pow(norm, 0.85) * 280));
  SPEC_LUT_G[i] = Math.min(255, Math.floor(Math.pow(norm, 1.6) * 255));
  SPEC_LUT_B[i] = Math.min(255, Math.floor(Math.pow(norm, 3.0) * 320 + (norm > 0.05 ? 35 : 0)));
}
let specStripImageData = null;

// 5. Spectrogram Waterfall Heatmap (Single ImageData strip putImageData per frame)
function renderSpectrogram(dataFreqL, w, h, sampleRate) {
  const intW = Math.floor(w);
  const intH = Math.floor(h);
  if (intW <= 0 || intH <= 20) return;

  // Shift existing canvas down by 2px (above bottom axis bar)
  specCtx.drawImage(spectrogramCanvas, 0, 0, intW, intH - 20, 0, 2, intW, intH - 20);

  if (!specStripImageData || specStripImageData.width !== intW) {
    specStripImageData = specCtx.createImageData(intW, 2);
  }
  const pixels = specStripImageData.data;

  const nyquist = (sampleRate || 48000) / 2;
  const binCount = dataFreqL.length;
  const mode = specScale ? specScale.value : 'mel';

  const minHz = 30;
  const maxHz = Math.min(nyquist, 12000);
  const minMel = hzToMel(minHz);
  const maxMel = hzToMel(maxHz);
  const minLog = Math.log10(minHz);
  const maxLog = Math.log10(maxHz);
  const invSpan = 1 / Math.max(1e-6, dynamicPeakDb - dynamicFloorDb);
  const denom = Math.max(1, intW - 1);
  const rowStride = intW * 4;

  for (let x = 0; x < intW; x++) {
    const fraction = x / denom;
    let hz = 0;

    if (mode === 'mel') {
      hz = melToHz(minMel + fraction * (maxMel - minMel));
    } else if (mode === 'log') {
      hz = Math.pow(10, minLog + fraction * (maxLog - minLog));
    } else {
      hz = minHz + fraction * (maxHz - minHz);
    }

    // Surgical fractional bin interpolation from high-resolution FFT buffer
    const binFloat = (hz / nyquist) * binCount;
    const b0 = Math.max(0, Math.min(binCount - 1, Math.floor(binFloat)));
    const b1 = Math.min(binCount - 1, b0 + 1);
    const t = binFloat - b0;
    const db = dataFreqL[b0] * (1 - t) + dataFreqL[b1] * t;

    const norm = Math.max(0, Math.min(1, (db - dynamicFloorDb) * invSpan));
    const lutIdx = Math.round(norm * 255);
    const r = SPEC_LUT_R[lutIdx];
    const g = SPEC_LUT_G[lutIdx];
    const b = SPEC_LUT_B[lutIdx];

    const idx0 = x * 4;
    pixels[idx0] = r;
    pixels[idx0 + 1] = g;
    pixels[idx0 + 2] = b;
    pixels[idx0 + 3] = 255;

    const idx1 = rowStride + idx0;
    pixels[idx1] = r;
    pixels[idx1 + 1] = g;
    pixels[idx1 + 2] = b;
    pixels[idx1 + 3] = 255;
  }

  specCtx.putImageData(specStripImageData, 0, 0);

  // Frequency axis overlay (bottom strip with subtle grid & labels)
  const specFreqs = [100, 250, 500, 1000, 2000, 4000, 6000, 7000, 8000, 10000];
  specCtx.fillStyle = 'rgba(10, 14, 22, 0.78)';
  specCtx.fillRect(0, h - 18, w, 18);
  specCtx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  specCtx.lineWidth = 1;

  for (const f of specFreqs) {
    if (f < minHz || f > maxHz) continue;
    let fraction = 0;
    if (mode === 'mel') {
      fraction = (hzToMel(f) - minMel) / (maxMel - minMel);
    } else if (mode === 'log') {
      fraction = (Math.log10(f) - minLog) / (maxLog - minLog);
    } else {
      fraction = (f - minHz) / (maxHz - minHz);
    }
    const x = fraction * w;

    // Small tick
    specCtx.beginPath();
    specCtx.moveTo(x, h - 18);
    specCtx.lineTo(x, h - 12);
    specCtx.stroke();

    // Text label
    specCtx.fillStyle = 'rgba(139, 155, 180, 0.88)';
    specCtx.font = '9px JetBrains Mono';
    specCtx.textAlign = 'center';
    specCtx.fillText(formatHz(f), x, h - 4);
  }
}

const chromaBins = new Float32Array(12);

// 6. Chromagram Pitch-Class Dial
function renderChromagram(dataFreqL, sampleRate, w, h) {
  chromaCtx.fillStyle = '#080a0f';
  chromaCtx.fillRect(0, 0, w, h);

  chromaBins.fill(0);
  const nyquist = sampleRate / 2;
  const binCount = dataFreqL.length;

  // Accumulate energy per pitch class across all octaves (skip quiet noise bins < -85 dB)
  if (chromaBinPitchClass) {
    const limit = Math.min(Math.floor(binCount / 2), chromaBinPitchClass.length);
    for (let i = 2; i < limit; i++) {
      const db = dataFreqL[i];
      if (db < -85) continue;
      const pClass = chromaBinPitchClass[i];
      if (pClass >= 0) {
        chromaBins[pClass] += Math.pow(10, db / 20);
      }
    }
  } else {
    for (let i = 2; i < binCount / 2; i++) {
      const db = dataFreqL[i];
      if (db < -85) continue;
      const freq = (i * nyquist) / binCount;
      if (freq < 50 || freq > 4500) continue;
      const midi = noteFromPitch(freq);
      const pClass = ((midi % 12) + 12) % 12;
      chromaBins[pClass] += Math.pow(10, db / 20);
    }
  }

  let maxChroma = 0.000001;
  for (let i = 0; i < 12; i++) {
    if (chromaBins[i] > maxChroma) maxChroma = chromaBins[i];
  }
  const cx = w / 2;
  const cy = h / 2;
  const rOuter = Math.min(w, h) * 0.38;
  const rInner = rOuter * 0.45;

  // Signal presence threshold (above -65 dB peak)
  const hasSignal = dynamicPeakDb > -65.0 && maxChroma > 0.0001;

  for (let i = 0; i < 12; i++) {
    const angleStart = (i * Math.PI * 2) / 12 - Math.PI / 2;
    const angleEnd = ((i + 1) * Math.PI * 2) / 12 - Math.PI / 2;
    const val = hasSignal ? Math.min(1, chromaBins[i] / maxChroma) : 0;

    chromaCtx.beginPath();
    chromaCtx.arc(cx, cy, rInner + val * (rOuter - rInner), angleStart, angleEnd);
    chromaCtx.arc(cx, cy, rInner, angleEnd, angleStart, true);
    chromaCtx.closePath();

    chromaCtx.fillStyle = hasSignal
      ? `hsla(${i * 30}, 85%, 55%, ${0.20 + val * 0.80})`
      : 'rgba(255, 255, 255, 0.03)';
    chromaCtx.fill();

    // Label
    const midAngle = (angleStart + angleEnd) / 2;
    const lx = cx + Math.cos(midAngle) * (rOuter + 14);
    const ly = cy + Math.sin(midAngle) * (rOuter + 14);
    chromaCtx.fillStyle = (hasSignal && val > 0.4) ? '#00f0ff' : '#8b9bb4';
    chromaCtx.font = '10px JetBrains Mono';
    chromaCtx.textAlign = 'center';
    chromaCtx.textBaseline = 'middle';
    chromaCtx.fillText(NOTE_STRINGS[i], lx, ly);
  }
}

// 7. Stereo Phase Scope (Goniometer with dynamic auto-expansion & mono collapse)
let phasePeakSmooth = 0.05;

function renderPhaseScope(dataTimeL, dataTimeR, w, h) {
  phaseCtx.fillStyle = 'rgba(8, 10, 15, 0.25)';
  phaseCtx.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const targetRadius = Math.min(w, h) * 0.40;

  const len = Math.min(dataTimeL.length, dataTimeR.length);

  // Compute peak magnitude in recent window for dynamic scaling
  let peakMagL = 0.001;
  let peakMagR = 0.001;
  for (let i = 0; i < len; i += 4) {
    const l = Math.abs(dataTimeL[i]);
    const r = Math.abs(dataTimeR[i]);
    if (l > peakMagL) peakMagL = l;
    if (r > peakMagR) peakMagR = r;
  }
  const peakMag = Math.max(peakMagL, peakMagR);

  // Smooth attack / slow decay
  if (peakMag > phasePeakSmooth) {
    phasePeakSmooth = phasePeakSmooth * 0.6 + peakMag * 0.4;
  } else {
    phasePeakSmooth = phasePeakSmooth * 0.96 + peakMag * 0.04;
  }

  // Detect single-channel mono input (e.g. TS jack plugged into TRS line-in where Right is silent, or vice versa)
  const isMonoL = peakMagL > 0.004 && peakMagR < 0.0015;
  const isMonoR = peakMagR > 0.004 && peakMagL < 0.0015;

  // Auto-gain multiplier (fill ~80% of reticle, clamped to avoid blowing up silence)
  const normFloor = 0.02; // ~ -34 dB minimum reference
  const gain = Math.min(40.0, 0.82 / Math.max(normFloor, phasePeakSmooth));
  const scale = targetRadius * gain;

  phaseCtx.strokeStyle = '#bb86fc';
  phaseCtx.shadowColor = '#bb86fc';
  phaseCtx.shadowBlur = 6;
  phaseCtx.lineWidth = 1.8;
  phaseCtx.beginPath();

  for (let i = 0; i < len; i += 2) {
    let l = dataTimeL[i];
    let r = dataTimeR[i];
    if (isMonoL) r = l;
    else if (isMonoR) l = r;

    const x = cx + ((l - r) * 0.707) * scale;
    const y = cy - ((l + r) * 0.707) * scale;
    if (i === 0) phaseCtx.moveTo(x, y);
    else phaseCtx.lineTo(x, y);
  }
  phaseCtx.stroke();
  phaseCtx.shadowBlur = 0;

  // Reticle
  phaseCtx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  phaseCtx.beginPath();
  phaseCtx.arc(cx, cy, targetRadius * 0.95, 0, Math.PI * 2);
  phaseCtx.arc(cx, cy, targetRadius * 0.50, 0, Math.PI * 2);
  phaseCtx.moveTo(cx - targetRadius, cy); phaseCtx.lineTo(cx + targetRadius, cy);
  phaseCtx.moveTo(cx, cy - targetRadius); phaseCtx.lineTo(cx, cy + targetRadius);
  phaseCtx.stroke();

  if (isMonoL || isMonoR) {
    phaseCtx.fillStyle = 'rgba(187, 134, 252, 0.85)';
    phaseCtx.font = '10px JetBrains Mono, monospace';
    phaseCtx.textAlign = 'center';
    phaseCtx.fillText('MONO (AUTO-COLLAPSED)', cx, cy + targetRadius + 14);
  }
}

// Main Render Loop
function renderLoop() {
  if (!audioCtx) return;
  animationId = requestAnimationFrame(renderLoop);
  if (isFrozen) return;

  renderFrameCount++;

  // Ensure persistent static buffers match analyser dimensions
  if (!bufTimeL || bufTimeL.length !== analyserLeft.fftSize) {
    bufTimeL = new Float32Array(analyserLeft.fftSize);
    bufTimeR = new Float32Array(analyserRight.fftSize);
    bufFreqL = new Float32Array(analyserLeft.frequencyBinCount);
  }
  if (!bufFineTime || bufFineTime.length !== analyserFine.fftSize) {
    bufFineTime = new Float32Array(analyserFine.fftSize);
    bufFineFreq = new Float32Array(analyserFine.frequencyBinCount);
  }

  const dataTimeL = bufTimeL;
  const dataTimeR = bufTimeR;
  const dataFreqL = bufFreqL;
  const fineTime = bufFineTime;
  const fineFreq = bufFineFreq;

  analyserLeft.getFloatTimeDomainData(dataTimeL);
  analyserRight.getFloatTimeDomainData(dataTimeR);
  analyserLeft.getFloatFrequencyData(dataFreqL);
  analyserFine.getFloatTimeDomainData(fineTime);
  analyserFine.getFloatFrequencyData(fineFreq);

  // If Pi Whine Kill is active, keep hardware notches at fixed preset frequencies
  // and only suppress razor-narrow electrical whine spikes (>= +14 dB above local shoulders)
  // so musical harmonics are never clobbered.
  if (filterWhineOn && audioCtx) {
    const nyq = audioCtx.sampleRate / 2;
    const binCount = dataFreqL.length;
    const fineBinCount = fineFreq.length;
    const presetWhineFreqs = [1500, 3000, 6470, 7850, 12940, 15625, 18750];

    for (let k = 0; k < presetWhineFreqs.length; k++) {
      const f = presetWhineFreqs[k];
      if (f >= nyq) continue;

      // Coarse buffer narrowband spike check
      const cBin = Math.round((f / nyq) * binCount);
      const wBins = 2;
      const rawLeft = dataFreqL[Math.max(0, cBin - wBins - 2)];
      const rawRight = dataFreqL[Math.min(binCount - 1, cBin + wBins + 2)];
      const leftRef = Number.isFinite(rawLeft) ? rawLeft : -95;
      const rightRef = Number.isFinite(rawRight) ? rawRight : -95;
      const baseline = (leftRef + rightRef) * 0.5;
      let localPeak = -120;
      for (let b = Math.max(0, cBin - wBins); b <= Math.min(binCount - 1, cBin + wBins); b++) {
        if (dataFreqL[b] > localPeak) localPeak = dataFreqL[b];
      }
      if (localPeak - baseline >= 14) {
        for (let b = Math.max(0, cBin - wBins); b <= Math.min(binCount - 1, cBin + wBins); b++) {
          dataFreqL[b] = Math.min(dataFreqL[b], baseline);
        }
      }

      // High-resolution buffer narrowband spike check
      const fineCenter = Math.round((f / nyq) * fineBinCount);
      const fineWBins = 4;
      const rawFLeft = fineFreq[Math.max(0, fineCenter - fineWBins - 4)];
      const rawFRight = fineFreq[Math.min(fineBinCount - 1, fineCenter + fineWBins + 4)];
      const fLeft = Number.isFinite(rawFLeft) ? rawFLeft : -95;
      const fRight = Number.isFinite(rawFRight) ? rawFRight : -95;
      const fBaseline = (fLeft + fRight) * 0.5;
      let fLocalPeak = -120;
      for (let b = Math.max(0, fineCenter - fineWBins); b <= Math.min(fineBinCount - 1, fineCenter + fineWBins); b++) {
        if (fineFreq[b] > fLocalPeak) fLocalPeak = fineFreq[b];
      }
      if (fLocalPeak - fBaseline >= 14) {
        for (let b = Math.max(0, fineCenter - fineWBins); b <= Math.min(fineBinCount - 1, fineCenter + fineWBins); b++) {
          fineFreq[b] = Math.min(fineFreq[b], fBaseline);
        }
      }
    }

    // Clamp high-frequency electrical ground noise floor (> 14.2 kHz, matching hardware LPFs)
    const highCutBin = Math.floor((14200 / nyq) * binCount);
    for (let b = highCutBin; b < binCount; b++) {
      dataFreqL[b] = Math.min(dataFreqL[b], -100);
    }
    const fineHighCutBin = Math.floor((14200 / nyq) * fineBinCount);
    for (let b = fineHighCutBin; b < fineBinCount; b++) {
      fineFreq[b] = Math.min(fineFreq[b], -100);
    }
  }

  // Meter & Pitch computation
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < dataTimeL.length; i++) {
    const val = dataTimeL[i];
    sumSquares += val * val;
    if (Math.abs(val) > peak) peak = Math.abs(val);
  }
  const rms = Math.sqrt(sumSquares / dataTimeL.length);
  const rmsDb = rms > 0.00001 ? 20 * Math.log10(rms) : -100;
  const peakDb = peak > 0.00001 ? 20 * Math.log10(peak) : -100;

  rmsReadout.textContent = `${rmsDb > -90 ? rmsDb.toFixed(1) : '-inf'} / ${peakDb > -90 ? peakDb.toFixed(1) : '-inf'} dB`;
  const meterPct = Math.max(0, Math.min(100, (peakDb + 60) * (100 / 60)));
  meterLevel.style.width = `${meterPct}%`;

  // Clip detection on raw input (pre digital gain); hold ~1 s
  const gainNow = inputGainNode ? inputGainNode.gain.value : 1;
  if (gainNow > 0 && peak / gainNow >= 0.85) clipHoldFrames = 60;
  else if (clipHoldFrames > 0) clipHoldFrames--;
  if (clipIndicator) clipIndicator.classList.toggle('active', clipHoldFrames > 0);

  // Interleaved pitch detection with pitch hold to eliminate transient flickering
  let detectedFreq = 0;
  if (renderFrameCount % 2 === 0) {
    const rawFreq = autoCorrelate(fineTime, audioCtx.sampleRate);
    if (rawFreq > 20 && rawFreq < 4000) {
      detectedFreq = rawFreq;
      lastDetectedFreq = rawFreq;
      pitchHoldFrames = 6;
    } else if (pitchHoldFrames > 0) {
      pitchHoldFrames--;
      detectedFreq = lastDetectedFreq;
    } else if (dynamicPeakDb > -60.0) {
      // Fallback spectral peak for complex synth waveforms when autocorrelation misses
      const specFund = getSpectralFundamental(fineFreq, audioCtx.sampleRate / 2);
      if (specFund > 20) {
        detectedFreq = specFund;
        lastDetectedFreq = specFund;
      }
    }
  } else {
    detectedFreq = lastDetectedFreq;
  }

  if (detectedFreq > 20 && detectedFreq < 4000) {
    const midi = noteFromPitch(detectedFreq);
    const note = NOTE_STRINGS[midi % 12];
    const octave = Math.floor(midi / 12) - 1;
    pitchReadout.textContent = `${note}${octave}`;
    freqReadout.textContent = `${detectedFreq.toFixed(1)} Hz`;
  } else {
    pitchReadout.textContent = '--';
    freqReadout.textContent = '-- Hz';
  }

  // Update dynamic range AGC for spectrogram auto-scaling using fine resolution
  updateDynamicRange(fineFreq, audioCtx.sampleRate / 2);

  const activeFreq = detectedFreq > 20 ? detectedFreq : 0;

  // Draw 6 comprehensive synth graphs
  renderOscilloscope(dataTimeL, oscCanvas.width, oscCanvas.height, activeFreq, audioCtx.sampleRate);
  renderFFT(fineFreq, fftCanvas.width, fftCanvas.height, audioCtx.sampleRate);
  render3DWaterfall(dataFreqL, waterfallCanvas.width, waterfallCanvas.height, audioCtx.sampleRate);
  renderHarmonics(fineFreq, activeFreq, audioCtx.sampleRate, harmonicsCanvas.width, harmonicsCanvas.height);
  renderSpectrogram(fineFreq, spectrogramCanvas.width, spectrogramCanvas.height, audioCtx.sampleRate);
  if (renderFrameCount === 1 || renderFrameCount % 3 === 0) {
    renderChromagram(fineFreq, audioCtx.sampleRate, chromaCanvas.width, chromaCanvas.height);
  }
  renderPhaseScope(dataTimeL, dataTimeR, phaseCanvas.width, phaseCanvas.height);
}

// Event Listeners
toggleAudioBtn.addEventListener('click', () => {
  if (audioCtx) {
    stopAudio();
  } else {
    startAudio();
  }
});
freezeBtn.addEventListener('click', () => {
  isFrozen = !isFrozen;
  freezeBtn.textContent = isFrozen ? 'Resume' : 'Freeze View';
  freezeBtn.classList.toggle('frozen', isFrozen);
});

// 3D Waterfall Camera Interaction (Drag: Rotate/Orbit, Ctrl+Drag: Pan/Move Inside, Scroll: Zoom)
waterfallCanvas.addEventListener('mousedown', (e) => {
  camera3D.isDragging = true;
  camera3D.lastMouseX = e.clientX;
  camera3D.lastMouseY = e.clientY;
});

window.addEventListener('mousemove', (e) => {
  if (!camera3D.isDragging) return;
  const dx = e.clientX - camera3D.lastMouseX;
  const dy = e.clientY - camera3D.lastMouseY;
  camera3D.lastMouseX = e.clientX;
  camera3D.lastMouseY = e.clientY;

  if (e.ctrlKey || e.metaKey || e.shiftKey || e.buttons === 2) {
    // Ctrl + Drag: Pan/Move directly inside the graph coordinate space
    camera3D.panX += dx * 1.2;
    camera3D.panY += dy * 1.2;
  } else {
    // Normal Drag: Orbit (Yaw & Pitch)
    camera3D.yaw += dx * 0.0035;
    camera3D.pitch = Math.max(0.02, Math.min(1.4, camera3D.pitch - dy * 0.0035));
  }
});

// Prevent context menu when right-clicking to pan
waterfallCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('mouseup', () => {
  camera3D.isDragging = false;
});

waterfallCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const zoomFactor = e.deltaY < 0 ? 1.08 : 0.92;
  camera3D.zoom = Math.max(0.4, Math.min(3.0, camera3D.zoom * zoomFactor));
}, { passive: false });

inputGain.addEventListener('input', () => {
  const g = parseFloat(inputGain.value);
  gainVal.textContent = `${g.toFixed(1)}x`;
  if (inputGainNode && audioCtx) {
    inputGainNode.gain.setTargetAtTime(g, audioCtx.currentTime, 0.02);
  }
});

monitorToggle.addEventListener('change', () => {
  monitorOn = monitorToggle.checked;
  if (monitorState) {
    monitorState.textContent = monitorOn ? 'On' : 'Off';
  }
  try {
    localStorage.setItem('waveform_monitor_speaker', String(monitorOn));
  } catch (_) {}
  if (monitorGainNode && audioCtx) {
    monitorGainNode.gain.setTargetAtTime(monitorOn ? 1.0 : 0, audioCtx.currentTime, 0.02);
  }
});

function updateWhineFilterRouting() {
  if (!audioCtx || !inputGainNode || !lowpassFilter1 || !lowpassFilter2 || !notchFilter1 || !notchFilter2 || !notchFilter3 || !notchFilter4) return;
  try {
    inputGainNode.disconnect();
    lowpassFilter1.disconnect();
    lowpassFilter2.disconnect();
    notchFilter1.disconnect();
    notchFilter2.disconnect();
    notchFilter3.disconnect();
    notchFilter4.disconnect();
  } catch (e) {
    // ignore disconnect errors during re-route
  }

  if (filterWhineOn) {
    // Cascade 6-stage anti-whine filter:
    // inputGain -> Lowpass1 (14.2k) -> Lowpass2 (14.2k) -> Notch1 (15.6k) -> Notch2 (1.5k) -> Notch3 (6.47k) -> Notch4 (12.94k) -> Splitter / Monitor
    inputGainNode.connect(lowpassFilter1);
    lowpassFilter1.connect(lowpassFilter2);
    lowpassFilter2.connect(notchFilter1);
    notchFilter1.connect(notchFilter2);
    notchFilter2.connect(notchFilter3);
    notchFilter3.connect(notchFilter4);
    if (splitterNode) notchFilter4.connect(splitterNode);
    if (monitorGainNode) notchFilter4.connect(monitorGainNode);
  } else {
    // Direct bypass
    if (splitterNode) inputGainNode.connect(splitterNode);
    if (monitorGainNode) inputGainNode.connect(monitorGainNode);
  }
}

filterWhineToggle.addEventListener('change', () => {
  filterWhineOn = filterWhineToggle.checked;
  if (filterWhineState) {
    filterWhineState.textContent = filterWhineOn ? 'On' : 'Off';
  }
  try {
    localStorage.setItem('waveform_filter_whine', String(filterWhineOn));
  } catch (_) {}
  updateWhineFilterRouting();
});

deviceSelect.addEventListener('change', () => {
  localStorage.setItem(STORAGE_DEVICE_KEY, deviceSelect.value);
  if (audioCtx) startAudio();
});

// Drag and drop reordering for chart panels
const chartsLayout = document.getElementById('chartsLayout');
const STORAGE_PANEL_ORDER_KEY = 'roland_s1_charts_order';

function initDraggablePanels() {
  if (!chartsLayout) return;

  // Restore saved panel order from localStorage
  const savedOrder = localStorage.getItem(STORAGE_PANEL_ORDER_KEY);
  if (savedOrder) {
    try {
      const orderIds = JSON.parse(savedOrder);
      const panelsById = new Map();
      chartsLayout.querySelectorAll('.chart-panel').forEach(p => {
        const id = p.getAttribute('data-panel-id');
        if (id) panelsById.set(id, p);
      });
      orderIds.forEach(id => {
        const panel = panelsById.get(id);
        if (panel) chartsLayout.appendChild(panel);
      });
    } catch (e) {
      console.warn("Could not restore panel order:", e);
    }
  }

  function getGridColumnCount() {
    const w = window.innerWidth;
    if (w <= 900) return 1;
    if (w <= 1350) return 2;
    return 3;
  }

  function movePanel(panel, direction) {
    const panels = Array.from(chartsLayout.querySelectorAll('.chart-panel'));
    const idx = panels.indexOf(panel);
    if (idx === -1) return;

    const cols = getGridColumnCount();
    let targetIdx = idx;

    if (direction === 'left') {
      targetIdx = idx - 1;
    } else if (direction === 'right') {
      targetIdx = idx + 1;
    } else if (direction === 'up') {
      targetIdx = idx - cols;
    } else if (direction === 'down') {
      targetIdx = idx + cols;
    }

    if (targetIdx < 0 || targetIdx >= panels.length || targetIdx === idx) return;

    const targetPanel = panels[targetIdx];
    if (targetIdx > idx) {
      chartsLayout.insertBefore(panel, targetPanel.nextSibling);
    } else {
      chartsLayout.insertBefore(panel, targetPanel);
    }

    savePanelOrder();
    resizeCanvases();
  }

  let draggedPanel = null;

  chartsLayout.querySelectorAll('.chart-panel').forEach(panel => {
    // Add directional move controls to the panel title header if not present
    const titleEl = panel.querySelector('.panel-title');
    if (titleEl && !titleEl.querySelector('.panel-move-controls')) {
      const controls = document.createElement('div');
      controls.className = 'panel-move-controls';
      controls.innerHTML = `
        <button class="panel-move-btn" data-dir="left" title="Move Left">&larr;</button>
        <button class="panel-move-btn" data-dir="up" title="Move Up">&uarr;</button>
        <button class="panel-move-btn" data-dir="down" title="Move Down">&darr;</button>
        <button class="panel-move-btn" data-dir="right" title="Move Right">&rarr;</button>
      `;

      controls.querySelectorAll('.panel-move-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          e.preventDefault();
          movePanel(panel, btn.getAttribute('data-dir'));
        });
      });

      titleEl.appendChild(controls);
    }

    panel.setAttribute('draggable', 'false');

    // Isolate all interactive elements so dragging them NEVER initiates a panel drag
    panel.querySelectorAll('input, select, button, label, canvas, .panel-actions').forEach(el => {
      el.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        panel.setAttribute('draggable', 'false');
      });
      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        panel.setAttribute('draggable', 'false');
      });
    });

    // Only allow panel dragging when initiated from the drag grip (⠿) or header title
    panel.addEventListener('mousedown', (e) => {
      if (e.target.closest('.panel-actions') || e.target.closest('.panel-move-controls') || ['INPUT', 'SELECT', 'CANVAS', 'BUTTON', 'LABEL'].includes(e.target.tagName)) {
        panel.setAttribute('draggable', 'false');
        return;
      }
      if (e.target.closest('.drag-grip') || e.target.closest('.panel-title')) {
        panel.setAttribute('draggable', 'true');
      } else {
        panel.setAttribute('draggable', 'false');
      }
    });

    panel.addEventListener('dragstart', (e) => {
      // Strictly require initiation from drag grip or title
      if (!e.target.closest('.drag-grip') && !e.target.closest('.panel-title')) {
        e.preventDefault();
        return;
      }
      if (e.target.closest('.panel-actions') || e.target.closest('.panel-move-controls') || e.target.closest('canvas') || ['INPUT', 'SELECT', 'CANVAS', 'BUTTON', 'LABEL'].includes(e.target.tagName)) {
        e.preventDefault();
        return;
      }
      draggedPanel = panel;
      setTimeout(() => {
        if (draggedPanel) panel.classList.add('panel-dragging');
      }, 0);
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', panel.getAttribute('data-panel-id') || 'panel');
      }
    });

    panel.addEventListener('dragend', () => {
      panel.setAttribute('draggable', 'false');
      chartsLayout.querySelectorAll('.chart-panel').forEach(p => {
        p.classList.remove('panel-dragging');
        p.classList.remove('panel-drag-over');
        p.setAttribute('draggable', 'false');
      });
      draggedPanel = null;
      resizeCanvases();
    });

    panel.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!draggedPanel || draggedPanel === panel) return;
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'move';
      }
      panel.classList.add('panel-drag-over');
    });

    panel.addEventListener('dragleave', (e) => {
      if (!panel.contains(e.relatedTarget)) {
        panel.classList.remove('panel-drag-over');
      }
    });

    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      panel.classList.remove('panel-drag-over');
      if (!draggedPanel || draggedPanel === panel) return;

      const rect = panel.getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      const midY = rect.top + rect.height / 2;

      // Determine before vs after insertion
      const isBefore = (e.clientY < midY - 20) || (Math.abs(e.clientY - midY) <= 40 && e.clientX < midX);

      if (isBefore) {
        chartsLayout.insertBefore(draggedPanel, panel);
      } else {
        chartsLayout.insertBefore(draggedPanel, panel.nextSibling);
      }

      savePanelOrder();
      resizeCanvases();
    });
  });

  function savePanelOrder() {
    const currentOrder = Array.from(chartsLayout.querySelectorAll('.chart-panel'))
      .map(p => p.getAttribute('data-panel-id'))
      .filter(Boolean);
    try {
      localStorage.setItem(STORAGE_PANEL_ORDER_KEY, JSON.stringify(currentOrder));
    } catch (err) {
      console.warn("Could not save panel order:", err);
    }
  }
}

initDraggablePanels();
populateDevices();

/* ==============================================================================
   Live MIDI Telemetry & Categorized Controller Logs Client
   ============================================================================== */
function initMidiTelemetry() {
  const section = document.getElementById("midiTelemetrySection");
  if (!section) return;

  const statusElements = {
    mpk: document.getElementById("mpkStatus"),
    apc: document.getElementById("apcStatus"),
    magic_pad: document.getElementById("magicStatus"),
  };

  const logContainers = {
    mpk: document.getElementById("mpkLog"),
    apc: document.getElementById("apcLog"),
    magic_pad: document.getElementById("magicLog"),
  };

  const clearBtn = document.getElementById("midiClearLogsBtn");
  const collapseBtn = document.getElementById("midiToggleCollapseBtn");
  const grid = document.getElementById("midiColumnsGrid");

  // Track whether the user has intentionally scrolled up to read past logs
  const userScrolledUp = { mpk: false, apc: false, magic_pad: false };

  Object.entries(logContainers).forEach(([dev, container]) => {
    if (!container) return;
    container.addEventListener("scroll", () => {
      // If within 30px of bottom, auto-lock back to bottom tracking
      const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      userScrolledUp[dev] = distFromBottom > 30;
    });
  });

  let isCollapsed = false;
  if (collapseBtn && grid) {
    collapseBtn.addEventListener("click", () => {
      isCollapsed = !isCollapsed;
      grid.style.display = isCollapsed ? "none" : "grid";
      collapseBtn.textContent = isCollapsed ? "Expand" : "Collapse";
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      Object.entries(logContainers).forEach(([dev, c]) => {
        if (c) {
          c.innerHTML = '<div class="log-placeholder">Logs cleared.</div>';
          userScrolledUp[dev] = false;
        }
      });
    });
  }

  function appendLogEntry(dev, entry, forceScroll = false, coalesced = false) {
    const container = logContainers[dev];
    if (!container || !entry || !entry.text) return;

    // Remove placeholder on first entry
    const placeholder = container.querySelector(".log-placeholder");
    if (placeholder) placeholder.remove();

    const isKnob = entry.text.startsWith("[KNOB ");
    const knobPrefix = isKnob ? entry.text.split("]")[0] : null;

    if (coalesced || isKnob) {
      const last = container.lastElementChild;
      if (last && last.classList.contains("midi-log-entry")) {
        const lastTextEl = last.querySelector(".midi-log-text");
        if (lastTextEl && knobPrefix && lastTextEl.textContent.startsWith(knobPrefix)) {
          lastTextEl.textContent = entry.text;
          const lastTimeEl = last.querySelector(".midi-log-time");
          if (lastTimeEl && entry.time) lastTimeEl.textContent = entry.time;
          return;
        }
      }
    }

    const div = document.createElement("div");
    div.className = "midi-log-entry";

    const txt = entry.text;
    if (txt.includes("SET MELÓDICO") || txt.includes("KEYBOARD SELECT") || txt.includes("Instrumento Siguiente") || txt.includes("Instrumento Anterior")) {
      div.classList.add("log-melodic");
    } else if (txt.includes("DRUM SET") || txt.includes("DRUM KIT")) {
      div.classList.add("log-drum");
    } else if (txt.includes("RANDOM")) {
      div.classList.add("log-random");
    } else if (txt.includes("PRESET BEAT")) {
      div.classList.add("log-preset");
    } else if (txt.includes("LOOPER") || txt.includes("RE-VOICE")) {
      div.classList.add("log-looper");
    }

    const timeSpan = document.createElement("span");
    timeSpan.className = "midi-log-time";
    timeSpan.textContent = entry.time || "";

    const textSpan = document.createElement("span");
    textSpan.className = "midi-log-text";
    textSpan.textContent = entry.text;

    div.appendChild(timeSpan);
    div.appendChild(textSpan);
    container.appendChild(div);

    // Keep DOM bounded to last 250 lines
    while (container.childNodes.length > 250) {
      container.removeChild(container.firstChild);
    }

    if (forceScroll || !userScrolledUp[dev]) {
      requestAnimationFrame(() => {
        container.scrollTop = container.scrollHeight;
      });
    }
  }

  function updateStatus(dev, statusText) {
    const el = statusElements[dev];
    if (el && statusText) {
      el.textContent = statusText;
    }
  }

  const headerToggleCard = document.getElementById("midiLogsToggleCard");
  const headerToggle = document.getElementById("midiLogsToggle");
  const headerToggleState = document.getElementById("midiLogsState");

  // Probe server state endpoint
  fetch("/api/midi/state", { cache: "no-store" })
    .then(res => {
      if (!res.ok) throw new Error("MIDI telemetry not available on this host");
      return res.json();
    })
    .then(data => {
      if (!data || !data.online) return;

      if (data.hostname) {
        const hostBadge = document.getElementById("hostBadge");
        if (hostBadge) {
          hostBadge.textContent = data.hostname;
          hostBadge.style.display = "inline-block";
        }
        document.title = `Waveform Lab · ${data.hostname}`;
      }

      // Reveal header toggle switch on host/VPN
      if (headerToggleCard) headerToggleCard.style.display = "flex";

      const savedVisible = localStorage.getItem("waveform_show_midi_logs");
      let isMidiVisible = savedVisible !== "false";

      function setMidiVisibility(visible) {
        isMidiVisible = visible;
        section.style.display = visible ? "flex" : "none";
        if (headerToggle) headerToggle.checked = visible;
        if (headerToggleState) headerToggleState.textContent = visible ? "Show" : "Hide";
        try {
          localStorage.setItem("waveform_show_midi_logs", String(visible));
        } catch (_) {}
      }

      if (headerToggle) {
        headerToggle.addEventListener("change", (e) => {
          setMidiVisibility(e.target.checked);
        });
      }

      setMidiVisibility(isMidiVisible);

      // Render initial statuses
      if (data.status) {
        Object.entries(data.status).forEach(([dev, st]) => updateStatus(dev, st));
      }

      // Render initial logs and scroll to bottom
      if (data.logs) {
        Object.entries(data.logs).forEach(([dev, entries]) => {
          if (Array.isArray(entries) && entries.length > 0) {
            const container = logContainers[dev];
            if (container) {
              container.innerHTML = "";
              entries.forEach(e => appendLogEntry(dev, e, true));
              userScrolledUp[dev] = false;
              requestAnimationFrame(() => {
                container.scrollTop = container.scrollHeight;
              });
            }
          }
        });
      }

      // Connect to SSE stream
      let evtSource = null;
      function connectSSE() {
        evtSource = new EventSource("/api/midi/stream");

        evtSource.onmessage = (e) => {
          try {
            const msg = JSON.parse(e.data);
            if (msg.device) {
              if (msg.entry) appendLogEntry(msg.device, msg.entry, false, Boolean(msg.coalesced));
              if (msg.status) updateStatus(msg.device, msg.status);
            }
          } catch (err) {
            // Ignore parse errors on keepalive comments
          }
        };

        evtSource.onerror = () => {
          if (evtSource) {
            evtSource.close();
            evtSource = null;
          }
          // Retry connection after 5 seconds
          setTimeout(connectSSE, 5000);
        };
      }

      connectSSE();
    })
    .catch(() => {
      // Offline fallback: keep section hidden (e.g. running statically on GitHub Pages)
      section.style.display = "none";
    });
}

initMidiTelemetry();
