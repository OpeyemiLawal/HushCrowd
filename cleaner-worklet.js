// The audio thread. BasicCleaner is the quick filter used until the AI result
// is ready; ConcertMixer (at the end) switches between them.
//
// For each moment and frequency it asks: does this look like music?
//   - sung or played notes: steady in time, narrow in frequency
//   - drum hits: short in time, wide in frequency
//   - crowd roar: neither, and usually spread differently in left and right
// Whatever looks like crowd is turned down.

const N = 4096;
const HOP = N / 4;
const K = N / 2 + 1;
const T = 9;          // frames in the time median (about 0.2 s)
const LOOKAHEAD = 1;  // frames of future the decision can see
const FW = 31;        // bins in the frequency median
const FH = FW >> 1;

const COS = new Float64Array(N / 2);
const SIN = new Float64Array(N / 2);
for (let i = 0; i < N / 2; i++) {
  COS[i] = Math.cos((2 * Math.PI * i) / N);
  SIN[i] = Math.sin((2 * Math.PI * i) / N);
}
const REV = new Uint16Array(N);
for (let i = 1; i < N; i++) REV[i] = (REV[i >> 1] >> 1) | (i & 1 ? N >> 1 : 0);

// In-place FFT. Swapping the two arguments gives the unscaled inverse.
function fft(re, im) {
  for (let i = 0; i < N; i++) {
    const j = REV[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1;
    const step = N / size;
    for (let start = 0; start < N; start += size) {
      for (let j = 0, t = 0; j < half; j++, t += step) {
        const a = start + j;
        const b = a + half;
        const xr = re[b] * COS[t] + im[b] * SIN[t];
        const xi = im[b] * COS[t] - re[b] * SIN[t];
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

const smoothstep = (x, lo, hi) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

class BasicCleaner {
  constructor() {
    this.enabled = true;
    this.strength = 0.7;

    this.win = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
    }
    this.inL = new Float32Array(N);
    this.inR = new Float32Array(N);
    this.outL = new Float32Array(N);
    this.outR = new Float32Array(N);
    this.pos = 0;   // write position in the circular buffers
    this.fill = 0;  // samples since the last frame

    const frames = (count, size) =>
      Array.from({ length: count }, () => new Float64Array(size));
    this.re = frames(LOOKAHEAD + 1, N);
    this.im = frames(LOOKAHEAD + 1, N);
    this.mag = frames(T, K);
    this.frame = 0;

    this.sLL = new Float64Array(K);
    this.sRR = new Float64Array(K);
    this.sXr = new Float64Array(K);
    this.sXi = new Float64Array(K);
    this.wide = new Float64Array(K);
    this.raw = new Float64Array(K);
    this.gain = new Float64Array(K).fill(1);
    this.sorted = new Float64Array(FW);
    this.tmp = new Float64Array(T);

    // Crowds have little deep bass, so leave kick and bass guitar alone.
    this.protect = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      this.protect[k] = 1 - smoothstep((k * sampleRate) / N, 90, 220);
    }
  }

  // Median across neighbouring bins, using a sorted sliding window.
  frequencyMedian(m) {
    const s = this.sorted;
    const at = (k) => m[k < 0 ? -k : k >= K ? 2 * K - 2 - k : k];
    for (let i = 0; i < FW; i++) s[i] = at(i - FH);
    s.sort();
    for (let k = 0; k < K; k++) {
      this.wide[k] = s[FH];
      const old = at(k - FH);
      const add = at(k + FH + 1);
      let i = 0;
      while (i < FW - 1 && s[i] < old) i++;
      while (i < FW - 1 && s[i + 1] < add) { s[i] = s[i + 1]; i++; }
      while (i > 0 && s[i - 1] > add) { s[i] = s[i - 1]; i--; }
      s[i] = add;
    }
  }

  timeMedian(k) {
    const s = this.tmp;
    for (let i = 0; i < T; i++) {
      const v = this.mag[i][k];
      let j = i - 1;
      while (j >= 0 && s[j] > v) { s[j + 1] = s[j]; j--; }
      s[j + 1] = v;
    }
    return s[T >> 1];
  }

  processFrame() {
    const slot = this.frame % (LOOKAHEAD + 1);
    const re = this.re[slot];
    const im = this.im[slot];
    const mag = this.mag[this.frame % T];

    // Left goes in the real part and right in the imaginary part: one FFT for both.
    for (let i = 0; i < N; i++) {
      const p = (this.pos + i) % N;
      re[i] = this.inL[p] * this.win[i];
      im[i] = this.inR[p] * this.win[i];
    }
    fft(re, im);

    for (let k = 0; k < K; k++) {
      const n = (N - k) % N;
      const lr = (re[k] + re[n]) / 2;
      const li = (im[k] - im[n]) / 2;
      const rr = (im[k] + im[n]) / 2;
      const ri = (re[n] - re[k]) / 2;
      const ll = lr * lr + li * li;
      const r2 = rr * rr + ri * ri;
      mag[k] = Math.sqrt(ll + r2);
      this.sLL[k] += 0.2 * (ll - this.sLL[k]);
      this.sRR[k] += 0.2 * (r2 - this.sRR[k]);
      this.sXr[k] += 0.2 * (lr * rr + li * ri - this.sXr[k]);
      this.sXi[k] += 0.2 * (li * rr - lr * ri - this.sXi[k]);
    }

    const target = this.frame - LOOKAHEAD;
    this.frame++;
    if (target < 0) return;

    const tRe = this.re[target % (LOOKAHEAD + 1)];
    const tIm = this.im[target % (LOOKAHEAD + 1)];
    this.updateGain(this.mag[target % T]);

    for (let k = 0; k < K; k++) {
      const g = this.gain[k];
      tRe[k] *= g; tIm[k] *= g;
      if (k > 0 && k < N / 2) { tRe[N - k] *= g; tIm[N - k] *= g; }
    }
    fft(tIm, tRe);
    const scale = 1 / (2 * N);
    for (let i = 0; i < N; i++) {
      const p = (this.pos + i) % N;
      this.outL[p] += tRe[i] * this.win[i] * scale;
      this.outR[p] += tIm[i] * this.win[i] * scale;
    }
  }

  updateGain(now) {
    const { raw, gain, wide } = this;
    if (!this.enabled || this.strength === 0) {
      for (let k = 0; k < K; k++) gain[k] += 0.5 * (1 - gain[k]);
      return;
    }
    const floor = Math.pow(10, (-30 * this.strength) / 20);
    const lo = 1 + 3 * this.strength;
    const hi = lo + 6;
    const eps = 1e-9;

    this.frequencyMedian(now);
    for (let k = 0; k < K; k++) {
      const steady = this.timeMedian(k) + eps;
      const broad = wide[k] + eps;
      const noteDb = 20 * Math.log10(steady / broad);
      const hitDb = -noteDb;
      // Lets sliding or wobbling notes through, which the time median misses.
      const peakDb = 20 * Math.log10((now[k] + eps) / broad) - 5;
      const xr = this.sXr[k];
      const xi = this.sXi[k];
      const same = Math.sqrt((xr * xr + xi * xi) / (this.sLL[k] * this.sRR[k] + 1e-30));
      const diffuse = 1 - Math.min(1, same);
      const evidence = Math.max(noteDb, hitDb, peakDb) - 6 * diffuse;
      const music = Math.max(this.protect[k], smoothstep(evidence, lo, hi));
      raw[k] = floor + (1 - floor) * music;
    }
    // Smooth the result so it doesn't chirp or flutter.
    for (let k = 0; k < K; k++) {
      const a = raw[k > 0 ? k - 1 : 0];
      const b = raw[k < K - 1 ? k + 1 : K - 1];
      const g = 0.25 * a + 0.5 * raw[k] + 0.25 * b;
      gain[k] += (g > gain[k] ? 0.8 : 0.45) * (g - gain[k]);
    }
  }

  // Basic cleaner, one sample in and one out, about 0.1 s late.
  step(l, r) {
    const p = this.pos;
    this.basicL = this.outL[p];
    this.basicR = this.outR[p];
    this.outL[p] = 0;
    this.outR[p] = 0;
    this.inL[p] = l;
    this.inR[p] = r;
    this.pos = (p + 1) % N;
    if (++this.fill === HOP) {
      this.fill = 0;
      this.processFrame();
    }
  }
}

const RING = 1 << 20;   // about 24 s of cleaned sound
const BLOCK = 4096;
const FADE = 1 / 2205;  // 50 ms

// Input 0 is what you hear now. Input 1 is the same video a few seconds ahead.
// Input 1 goes to the AI, and its result is played when input 0 gets there.
class ConcertMixer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.basic = new BasicCleaner();
    this.enabled = false;
    this.amount = 1;
    this.volume = 1;
    this.level = 1;
    this.now = 0;       // samples since start
    this.epoch = 0;
    this.lag = null;    // how many samples ago input 1 played this moment
    this.nextLag = null;
    this.wClean = 0;
    this.wBasic = 0;
    this.warm = 0;      // samples the basic cleaner has been running
    this.cleanL = new Float32Array(RING);
    this.cleanR = new Float32Array(RING);
    this.clearClean();
    this.newBlock();
    this.port.onmessage = ({ data }) => this.control(data);
  }
  clearClean() {
    this.cleanStart = Infinity;
    this.cleanEnd = -Infinity;
  }
  newBlock() {
    this.block = Array.from({ length: 4 }, () => new Float32Array(BLOCK));
    this.blockFill = 0;
  }
  control(data) {
    if (data.engine) {
      this.engine = data.engine;
      this.engine.onmessage = (event) => this.fromEngine(event.data);
    }
    if ('enabled' in data) this.enabled = data.enabled;
    if ('amount' in data) {
      this.amount = data.amount;
      this.basic.strength = 0.7 * data.amount;
    }
    if ('volume' in data) this.volume = data.volume;
    if ('listening' in data) this.listening = data.listening;
    if (data.reset) {
      this.epoch++;
      this.nextLag = null;
      this.dropClean = true;
      this.newBlock();
      this.blockStart = this.now;
      this.engine?.postMessage({ reset: true, epoch: this.epoch, start: this.now, lead: data.lead });
    }
  }
  fromEngine(data) {
    if (data.epoch !== this.epoch) return;
    if ('lag' in data) this.nextLag = data.lag;
    if (data.left) {
      if (this.dropClean) { this.clearClean(); this.dropClean = false; this.lag = null; this.wClean = 0; }
      for (let i = 0; i < data.left.length; i++) {
        const p = (data.start + i) & (RING - 1);
        this.cleanL[p] = data.left[i];
        this.cleanR[p] = data.right[i];
      }
      this.cleanStart = Math.min(this.cleanStart, data.start);
      this.cleanEnd = data.start + data.left.length;
    }
  }
  process(inputs, outputs) {
    const main = inputs[0];
    const ahead = inputs[1];
    const [outL, outR] = outputs[0];
    const size = outL.length;
    const mL = main[0];
    const mR = main[1] || mL;
    const aL = ahead[0];
    const aR = ahead[1] || aL;
    // The basic cleaner rests while clean sound is comfortably available.
    const covered = this.lag !== null && this.lag === this.nextLag && !this.dropClean
      && this.now - this.lag + 16384 < this.cleanEnd;
    const runBasic = this.enabled && !(covered && this.wClean === 1);
    this.warm = runBasic ? Math.min(this.warm + size, 1e6) : 0;
    const keep = 1 - this.amount;

    for (let i = 0; i < size; i++) {
      const l = mL ? mL[i] : 0;
      const r = mR ? mR[i] : 0;
      if (this.wClean === 0 && this.lag !== this.nextLag) this.lag = this.nextLag;

      const at = this.now - (this.lag ?? 0);
      const hasClean = this.enabled && this.lag !== null && this.lag === this.nextLag
        && !this.dropClean && at >= this.cleanStart && at + 2400 < this.cleanEnd;
      this.wClean = Math.min(1, Math.max(0, this.wClean + (hasClean ? FADE : -FADE)));
      if (runBasic) this.basic.step(l, r);
      const wantBasic = runBasic && this.warm > 8192;
      this.wBasic = Math.min(1, Math.max(0, this.wBasic + (wantBasic ? FADE : -FADE)));
      this.level += 0.002 * (this.volume - this.level);

      let x = l;
      let y = r;
      if (this.wBasic > 0) {
        x += this.wBasic * ((this.basic.basicL || 0) - x);
        y += this.wBasic * ((this.basic.basicR || 0) - y);
      }
      if (this.wClean > 0) {
        const p = at & (RING - 1);
        const cl = this.cleanL[p] * this.level;
        const cr = this.cleanR[p] * this.level;
        x += this.wClean * (cl + keep * (l - cl) - x);
        y += this.wClean * (cr + keep * (r - cr) - y);
      }
      outL[i] = x;
      if (outR) outR[i] = y;

      if (this.listening && this.engine) {
        const b = this.block;
        const f = this.blockFill++;
        if (f === 0) this.blockStart = this.now;
        b[0][f] = l; b[1][f] = r;
        b[2][f] = aL ? aL[i] : 0; b[3][f] = aR ? aR[i] : 0;
        if (this.blockFill === BLOCK) {
          this.engine.postMessage(
            { epoch: this.epoch, start: this.blockStart, block: b },
            b.map((x) => x.buffer),
          );
          this.newBlock();
        }
      }
      this.now++;
    }
    this.sinceReport = (this.sinceReport || 0) + size;
    if (this.sinceReport > 11025) {
      this.sinceReport = 0;
      this.port.postMessage({ mode: this.wClean > 0.5 ? 'ai' : this.wBasic > 0.5 ? 'basic' : 'off' });
    }
    return true;
  }
}

registerProcessor('concert-mixer', ConcertMixer);
