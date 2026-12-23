// Turns sound into the picture the model reads, and back.
export const SIZE = 5120;
export const HOP = 1024;
export const FRAMES = 256;
export const BINS = 2560;
export const CHUNK = HOP * (FRAMES - 1);
const GAIN = 1.02; // level correction published with the model
const HALF = SIZE / 2;

const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE));
const COS = Float64Array.from({ length: SIZE }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const SIN = Float64Array.from({ length: SIZE }, (_, i) => Math.sin((2 * Math.PI * i) / SIZE));
const M = 1024;
const rev = new Uint16Array(M);
for (let i = 1; i < M; i++) rev[i] = (rev[i >> 1] >> 1) | (i & 1 ? M >> 1 : 0);
const pr = Array.from({ length: 5 }, () => new Float64Array(M));
const pi = Array.from({ length: 5 }, () => new Float64Array(M));

function fft1024(re, im) {
  for (let size = 2; size <= M; size <<= 1) {
    const half = size >> 1;
    const step = SIZE / size;
    for (let s = 0; s < M; s += size) {
      for (let j = 0, t = 0; j < half; j++, t += step) {
        const a = s + j, b = a + half;
        const xr = re[b] * COS[t] + im[b] * SIN[t];
        const xi = im[b] * COS[t] - re[b] * SIN[t];
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

// 5120 = 5 x 1024. Swap the arguments for the unscaled inverse.
export function fft(re, im) {
  for (let q = 0; q < 5; q++) {
    for (let i = 0; i < M; i++) {
      pr[q][rev[i]] = re[5 * i + q];
      pi[q][rev[i]] = im[5 * i + q];
    }
    fft1024(pr[q], pi[q]);
  }
  for (let k = 0; k < SIZE; k++) {
    const m = k & (M - 1);
    let xr = pr[0][m], xi = pi[0][m];
    for (let q = 1; q < 5; q++) {
      const t = (q * k) % SIZE;
      xr += pr[q][m] * COS[t] + pi[q][m] * SIN[t];
      xi += pi[q][m] * COS[t] - pr[q][m] * SIN[t];
    }
    re[k] = xr; im[k] = xi;
  }
}

const re = new Float64Array(SIZE);
const im = new Float64Array(SIZE);
const PLANE = BINS * FRAMES;

export function spectrum(left, right) {
  const out = new Float32Array(4 * PLANE);
  const mirror = (i) => (i < 0 ? -i : i >= CHUNK ? 2 * CHUNK - 2 - i : i);
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < SIZE; i++) {
      const p = mirror(f * HOP + i - HALF);
      re[i] = left[p] * win[i];
      im[i] = right[p] * win[i];
    }
    fft(re, im);
    for (let k = 3; k < BINS; k++) { // the model expects the lowest bins empty
      const n = SIZE - k;
      const at = k * FRAMES + f;
      out[at] = (re[k] + re[n]) / 2;
      out[PLANE + at] = (im[k] - im[n]) / 2;
      out[2 * PLANE + at] = (im[k] + im[n]) / 2;
      out[3 * PLANE + at] = (re[n] - re[k]) / 2;
    }
  }
  return out;
}

export function waveform(data) {
  const left = new Float32Array(CHUNK);
  const right = new Float32Array(CHUNK);
  const weight = new Float32Array(CHUNK);
  for (let f = 0; f < FRAMES; f++) {
    re.fill(0);
    im.fill(0);
    for (let k = 0; k < BINS; k++) {
      const at = k * FRAMES + f;
      const lr = data[at], rr = data[2 * PLANE + at];
      const li = k ? data[PLANE + at] : 0, ri = k ? data[3 * PLANE + at] : 0;
      re[k] = lr - ri;
      im[k] = li + rr;
      if (k) { re[SIZE - k] = lr + ri; im[SIZE - k] = rr - li; }
    }
    fft(im, re);
    for (let i = 0; i < SIZE; i++) {
      const p = f * HOP + i - HALF;
      if (p < 0 || p >= CHUNK) continue;
      left[p] += (re[i] / SIZE) * win[i];
      right[p] += (im[i] / SIZE) * win[i];
      weight[p] += win[i] * win[i];
    }
  }
  for (let i = 0; i < CHUNK; i++) {
    left[i] *= GAIN / weight[i];
    right[i] *= GAIN / weight[i];
  }
  return [left, right];
}
