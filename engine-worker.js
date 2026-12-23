// Runs the crowd-removal model on sound from a few seconds ahead.
import * as ort from './ai/ort.jspi.bundle.min.mjs';
import { spectrum, waveform, FRAMES, BINS, CHUNK } from './stft.js';

const RATE = 44100;
const RING = 1 << 20;
const MARGIN = RATE / 2;                 // newest part of a result is less reliable
const MAX_HOP = CHUNK - MARGIN - 13230;  // most new sound one run can cover
const FADE = 1024;

let session, control, audio;
let runSeconds = 1;
let busy = false;
let sentLead = 0;

const ring = () => new Float32Array(RING);
const main = [ring(), ring()];
const ahead = [ring(), ring()];
let epoch = 0, start = 0, end = 0, done = 0, tail = null;
let expected = 0, lag = null, lastCheck = 0, misses = 0, failures = 0;

const tensor = (data) => new ort.Tensor('float32', data, [1, 4, BINS, FRAMES]);

async function infer(left, right) {
  const output = await session.run({ input: tensor(spectrum(left, right)) });
  const result = output.output;
  const data = result.data;
  const clean = waveform(data);
  result.dispose?.();
  return clean;
}

function read(source, from, length) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const p = from + i;
    if (p >= start && p < end) out[i] = source[p & (RING - 1)];
  }
  return out;
}

// New sound to collect before each run: enough that the graphics card rests.
const hop = () => Math.min(MAX_HOP, Math.max(1.5, 1.2 * runSeconds) * RATE);
// How far ahead to listen: collect + margin + run + a little slack.
const lead = () => hop() / RATE + MARGIN / RATE + runSeconds * 1.3 + 0.8;

async function work() {
  if (busy || !session) return;
  const goal = Math.min(end - MARGIN, done + MAX_HOP);
  if (goal - done < hop()) return;
  busy = true;
  const mine = epoch;
  try {
    const last = goal + MARGIN;
    const first = last - CHUNK;
    const began = performance.now();
    const [l, r] = await infer(read(ahead[0], first, CHUNK), read(ahead[1], first, CHUNK));
    runSeconds += 0.3 * ((performance.now() - began) / 1000 - runSeconds);
    if (mine !== epoch) return;
    const from = done - first;
    const to = goal - first;
    const left = l.slice(from, to);
    const right = r.slice(from, to);
    if (tail) {
      for (let i = 0; i < FADE; i++) {
        const w = i / FADE;
        left[i] = tail[0][i] * (1 - w) + left[i] * w;
        right[i] = tail[1][i] * (1 - w) + right[i] * w;
      }
    }
    tail = [l.slice(to, to + FADE), r.slice(to, to + FADE)];
    audio.postMessage({ epoch, start: done, left, right }, [left.buffer, right.buffer]);
    done = goal;
    // If the computer got busier, listen further ahead.
    if (lead() > sentLead + 1) sentLead = lead() + 1;
    control.postMessage({ runSeconds, lead: sentLead });
  } catch (error) {
    session = null;
    control.postMessage({ state: 'failed', reason: String(error) });
  } finally {
    busy = false;
  }
  setTimeout(work);
}

// How alike are what you hear now and what the ahead player played `d` ago?
function likeness(d, length) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = end - length; i < end; i++) {
    const a = main[0][i & (RING - 1)] + main[1][i & (RING - 1)];
    const j = i - d;
    const b = ahead[0][j & (RING - 1)] + ahead[1][j & (RING - 1)];
    ab += a * b; aa += a * a; bb += b * b;
  }
  if (aa < 1e-4) return null; // silent or muted: can't tell
  if (bb < 1e-4) return 0;
  return ab / Math.sqrt(aa * bb);
}

function setLag(value) {
  if (value === lag) return;
  lag = value;
  audio.postMessage({ epoch, lag });
}

// Lines up the two players to the exact sample.
function align() {
  if (end - lastCheck < RATE / 3) return;
  lastCheck = end;
  const SPAN = 16384;
  if (lag !== null) {
    const match = likeness(lag, SPAN);
    if (match === null || match > 0.8) { misses = 0; return; }
    if (++misses < 2) return;
    expected = lag;
  }
  // Look near the expected spot first, then wider if it isn't there.
  const reach = Math.round(Math.min(4, 0.6 * (1 + failures)) * RATE);
  const oldest = end - SPAN - expected - reach;
  if (end - SPAN < start || oldest + 2 * reach < start) return;
  const span = Math.min(2 * reach, expected + reach);

  // Coarse search at 1/8 speed, then exact search around the best few.
  const D = 8;
  const shrink = (source, from, n) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < D; j++) {
        const p = from + i * D + j;
        if (p >= start) s += source[0][p & (RING - 1)] + source[1][p & (RING - 1)];
      }
      out[i] = s;
    }
    return out;
  };
  const n = SPAN / D;
  const shifts = Math.floor(span / D);
  const a = shrink(main, end - SPAN, n);
  const b = shrink(ahead, oldest, n + shifts);
  let energy = 0;
  for (let i = 0; i < n; i++) energy += b[i] * b[i];
  const scores = new Float32Array(shifts);
  for (let s = 0; s < shifts; s++) {
    let ab = 0;
    for (let i = 0; i < n; i++) ab += a[i] * b[s + i];
    scores[s] = ab / Math.sqrt(energy + 1e-9);
    energy += b[s + n] * b[s + n] - b[s] * b[s];
  }
  let best = 0, bestLag = null;
  for (let pick = 0; pick < 3; pick++) {
    let top = 0;
    for (let s = 1; s < shifts; s++) if (scores[s] > scores[top]) top = s;
    const around = end - SPAN - (oldest + top * D);
    for (let d = around - D; d <= around + D; d++) {
      if (end - SPAN - d < start) continue;
      const match = likeness(d, 4096) ?? 0;
      if (match > best) { best = match; bestLag = d; }
    }
    scores.fill(-1, Math.max(0, top - 3), top + 4);
  }
  if (bestLag !== null && (likeness(bestLag, SPAN) ?? 0) > 0.9) {
    misses = 0;
    failures = 0;
    setLag(bestLag);
  } else {
    failures++;
    setLag(null);
  }
}

function onAudio({ data }) {
  if (data.reset) {
    ({ epoch, start } = data);
    end = done = lastCheck = start;
    tail = null;
    lag = null;
    misses = 0;
    failures = 0;
    expected = Math.round(data.lead * RATE);
    return;
  }
  if (data.epoch !== epoch || data.start < end) return;
  const { block } = data;
  const size = block[0].length;
  for (let i = 0; i < size; i++) {
    const p = (data.start + i) & (RING - 1);
    main[0][p] = block[0][i]; main[1][p] = block[1][i];
    ahead[0][p] = block[2][i]; ahead[1][p] = block[3][i];
  }
  end = data.start + size;
  align();
  work();
}

// Chrome can briefly report no graphics chip, for example while it restarts it.
async function findGraphics() {
  for (let i = 0; navigator.gpu && i < 4; i++) {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (adapter) return adapter;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return null;
}

async function startUp() {
  const adapter = await findGraphics();
  if (!adapter) {
    control.postMessage({ state: 'failed', reason: 'no-gpu' });
    return;
  }
  const { vendor, architecture } = adapter.info;
  control.postMessage({ chip: `${vendor} ${architecture}`.trim() });
  ort.env.logLevel = 'error';
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: new URL('./ai/ort-wasm-simd-threaded.jspi.wasm', import.meta.url).href };
  // The model is stored in two halves to keep each file small.
  const parts = await Promise.all([0, 1].map(async (i) =>
    (await fetch(new URL(`./ai/crowd-model.part${i}`, import.meta.url))).blob()));
  session = await ort.InferenceSession.create(
    new Uint8Array(await new Blob(parts).arrayBuffer()),
    { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' },
  );
  // The first run compiles; the later ones show the real speed.
  const noise = Float32Array.from({ length: CHUNK }, () => (Math.random() - 0.5) / 10);
  await infer(noise, noise);
  // Take the best of three, because the page is often still busy loading.
  runSeconds = Infinity;
  for (let i = 0; i < 3; i++) {
    const began = performance.now();
    await infer(noise, noise);
    runSeconds = Math.min(runSeconds, (performance.now() - began) / 1000);
  }
  if (runSeconds * 1.08 * RATE > MAX_HOP) {
    session = null;
    control.postMessage({ state: 'failed', reason: 'slow', runSeconds });
    return;
  }
  sentLead = lead();
  control.postMessage({ state: 'ready', runSeconds, lead: sentLead });
}

onmessage = ({ data }) => {
  ({ control, audio } = data);
  audio.onmessage = onAudio;
  control.postMessage({ state: 'loading' });
  startUp().catch((error) => control.postMessage({ state: 'failed', reason: String(error) }));
};
