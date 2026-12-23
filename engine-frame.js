// Hidden frame inside the YouTube page. It only starts the AI worker, which
// must live on the extension's own address, and passes the two ports on.
addEventListener('message', (event) => {
  if (event.data !== 'hushcrowd-start' || event.ports.length !== 2) return;
  const [control, audio] = event.ports;
  const worker = new Worker('engine-worker.js', { type: 'module' });
  worker.onerror = (error) => control.postMessage({ state: 'failed', reason: error.message });
  worker.postMessage({ control, audio }, [control, audio]);
}, { once: true });
