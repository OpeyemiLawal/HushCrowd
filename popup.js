const enabled = document.getElementById('enabled');
const strength = document.getElementById('strength');
const value = document.getElementById('value');
const status = document.getElementById('status');

document.getElementById('version').textContent = `Version ${chrome.runtime.getManifest().version}`;

const showValue = () => { value.textContent = `${strength.value}%`; };

function describe(s) {
  if (!s.hasVideo) return 'Open a YouTube video to begin.';
  if (!enabled.checked) return 'Off. You hear the original sound.';
  if (s.problem) return s.problem;
  if (s.mode === 'ai') return 'AI is on. Crowd removed.';
  if (s.ai === 'failed') {
    if (s.reason === 'no-gpu') {
      return 'Basic cleaning only: Chrome is not using your graphics chip. In Chrome Settings, open System, '
        + 'turn on “Use graphics acceleration when available”, then relaunch Chrome.';
    }
    if (s.reason === 'slow') {
      return `Basic cleaning only: the AI took ${s.runSeconds.toFixed(1)} s per run and needs under 4.7 s (chip: ${s.chip}). `
        + 'Close other heavy tabs, then refresh the page.';
    }
    return `Basic cleaning only: the AI could not start. Refresh to retry. (${String(s.reason).slice(0, 160)})`;
  }
  if (!s.normalSpeed) return 'Basic cleaning. Set speed to Normal to use the AI.';
  if (s.ai !== 'ready') return 'Loading the AI. Basic cleaning until then…';
  if (!s.canListenAhead) return 'Basic cleaning. Refresh the page to use the AI.';
  return `AI is listening ahead. It takes over in about ${Math.ceil(s.lead)} seconds of play…`;
}

async function showStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    status.textContent = describe(await chrome.tabs.sendMessage(tab.id, 'status'));
  } catch {
    status.textContent = 'Open a YouTube video. If one is already open, refresh the page.';
  }
}

chrome.storage.local.get({ enabled: false, amount: 1 }).then((saved) => {
  enabled.checked = saved.enabled;
  strength.value = Math.round(saved.amount * 100);
  showValue();
  showStatus();
  setInterval(showStatus, 500);
});
enabled.addEventListener('change', () => {
  chrome.storage.local.set({ enabled: enabled.checked });
  showStatus();
});
strength.addEventListener('input', () => {
  showValue();
  chrome.storage.local.set({ amount: strength.value / 100 });
});
