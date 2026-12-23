// Connects the YouTube player, the ahead player, the AI and the speakers.
const settings = { enabled: false, amount: 1 };
const sources = new WeakMap(); // media element -> audio source
let context, mixer, engine;    // built once, on first use
let video = null;
let aheadPlayer = null;
let busy = false;
let mode = 'off';
let problem = '';
const ai = { state: 'idle', lead: 0, reason: '' };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const findVideo = () =>
  document.querySelector('video.html5-main-video') || document.querySelector('video');
const findAhead = () => video && video.src &&
  [...document.querySelectorAll('audio[data-concert-ahead]')]
    .find((a) => a.dataset.concertAhead === video.src);

function source(element) {
  if (!sources.has(element)) sources.set(element, context.createMediaElementSource(element));
  return sources.get(element);
}

async function buildMixer() {
  context ||= new AudioContext({ sampleRate: 44100, latencyHint: 'balanced' });
  // Chrome blocks audio until the page is clicked. Connecting the video before
  // then would mute it, so wait: the next click or play tries again.
  await Promise.race([context.resume(), wait(1000)]);
  if (context.state !== 'running') {
    problem = 'Click anywhere on the YouTube page to start.';
    return false;
  }
  if (!mixer) {
    await context.audioWorklet.addModule(chrome.runtime.getURL('cleaner-worklet.js'));
    mixer = new AudioWorkletNode(context, 'concert-mixer', {
      numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit',
    });
    mixer.connect(context.destination);
    mixer.port.onmessage = ({ data }) => { mode = data.mode; };
    mixer.onprocessorerror = () => { // never leave the video silent
      mixer.disconnect();
      if (video) source(video).connect(context.destination);
      problem = 'The cleaner stopped. Refresh the page.';
    };
  }
  problem = '';
  return true;
}

function startEngine() {
  if (engine) return;
  ai.state = 'loading';
  engine = document.createElement('iframe');
  engine.style.display = 'none';
  engine.src = chrome.runtime.getURL('engine.html');
  engine.onload = () => {
    const control = new MessageChannel();
    const audio = new MessageChannel();
    control.port1.onmessage = ({ data }) => {
      Object.assign(ai, data);
      if (data.state === 'failed') console.warn('[HushCrowd]', data.reason);
      if (data.state === 'ready') tick();
    };
    mixer.port.postMessage({ engine: audio.port1 }, [audio.port1]);
    engine.contentWindow.postMessage('hushcrowd-start', new URL(engine.src).origin,
      [control.port2, audio.port2]);
  };
  document.documentElement.append(engine);
}

const sendVolume = () => mixer?.port.postMessage({ volume: video.muted ? 0 : video.volume });

async function apply() {
  if (busy) return;
  busy = true;
  try {
    const found = findVideo();
    if (!found || (!settings.enabled && !mixer)) return;
    if (!(await buildMixer())) return;
    if (found !== video) {
      if (video) source(video).disconnect();
      video = found;
      source(video).connect(mixer, 0, 0);
    }
    sendVolume();
    mixer.port.postMessage({ enabled: settings.enabled, amount: settings.amount });
    if (settings.enabled) startEngine();
  } catch (error) {
    console.warn('[HushCrowd]', error);
    problem = 'Could not start. Refresh the page and try again.';
  } finally {
    busy = false;
  }
  if (video) tick();
}

const isPlaying = () => video && !video.paused && !video.ended && video.readyState > 2;
const wantAhead = () => settings.enabled && ai.state === 'ready' && video?.playbackRate === 1;

function stopAhead() {
  if (!aheadPlayer) return;
  aheadPlayer.pause();
  source(aheadPlayer).disconnect();
  aheadPlayer = null;
  mixer.port.postMessage({ listening: false, reset: true, lead: ai.lead });
}

// Puts the ahead player the right distance in front and starts over.
function place() {
  const target = video.currentTime + ai.lead;
  const { buffered } = aheadPlayer;
  let loaded = false;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= target && buffered.end(i) > target + 1) loaded = true;
  }
  if (!loaded) return; // YouTube hasn't loaded that far yet; the next tick retries
  aheadPlayer.currentTime = target;
  aheadPlayer.play().catch(() => {});
  mixer.port.postMessage({ listening: true, reset: true, lead: ai.lead });
}

// Freezes both players together, so they are still lined up after a pause.
function rest() {
  aheadPlayer?.pause();
  context?.suspend().catch(() => {});
}

// Keeps everything in step. Runs once a second and on player events.
function tick() {
  if (!mixer || !video) { if (settings.enabled) apply(); return; }
  if (!wantAhead()) { stopAhead(); return; }
  const found = findAhead();
  if (found !== aheadPlayer) {
    stopAhead();
    if (!found) return;
    aheadPlayer = found;
    source(aheadPlayer).connect(mixer, 0, 1);
  }
  if (!aheadPlayer || aheadPlayer.seeking || video.seeking) return;
  if (!isPlaying()) { rest(); return; }
  if (context.state !== 'running') { context.resume().catch(() => {}); return; }
  if (video.duration - video.currentTime < ai.lead + 2) return; // let the end play out
  const gap = aheadPlayer.currentTime - video.currentTime;
  if (Math.abs(gap - ai.lead) > 0.5) place();
  else if (aheadPlayer.paused) aheadPlayer.play().catch(() => {});
}

function onPlayer(event) {
  if (event.target !== video) {
    if (event.type === 'play' || event.type === 'playing') apply();
    return;
  }
  if (event.type === 'volumechange') sendVolume();
  else if (event.type === 'pause' || event.type === 'waiting') {
    rest();
  } else if (event.type === 'play' || event.type === 'playing') {
    context.resume().catch(() => {});
    tick();
  } else tick();
}
for (const type of ['play', 'playing', 'pause', 'waiting', 'seeked', 'ratechange', 'volumechange']) {
  document.addEventListener(type, onPlayer, true);
}
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => {
    if (context && context.state !== 'running') context.resume().catch(() => {});
    if (!video) apply();
  }, true);
}
document.addEventListener('yt-navigate-finish', apply);
setInterval(tick, 1000);

chrome.storage.local.get(settings).then((saved) => {
  Object.assign(settings, saved);
  apply();
});
chrome.storage.onChanged.addListener((changes) => {
  for (const key of Object.keys(settings)) {
    if (changes[key]) settings[key] = changes[key].newValue;
  }
  apply();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message !== 'status') return;
  reply({
    hasVideo: !!findVideo(), problem, mode, ai: ai.state, reason: ai.reason, lead: ai.lead,
    chip: ai.chip, runSeconds: ai.runSeconds,
    canListenAhead: !!findAhead(), normalSpeed: !video || video.playbackRate === 1,
  });
});
