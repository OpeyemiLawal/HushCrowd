// Runs inside the YouTube page. YouTube loads sound several seconds before it
// is played. This keeps a second, silent player fed with the same sound, so
// the cleaner can listen ahead and have the clean version ready in time.
(() => {
  if (window.__concertTap) return;
  window.__concertTap = true;

  const MS = MediaSource.prototype;
  const SB = SourceBuffer.prototype;
  const real = {
    add: MS.addSourceBuffer,
    append: SB.appendBuffer,
    remove: SB.remove,
    abort: SB.abort,
    changeType: SB.changeType,
    url: URL.createObjectURL,
  };
  const urls = new WeakMap();  // MediaSource -> blob URL
  const lanes = new WeakMap(); // YouTube's SourceBuffer -> our copy

  class Lane {
    constructor(source, type) {
      this.queue = [];
      this.buffer = null;
      this.media = new MediaSource();
      this.audio = document.createElement('audio');
      this.audio.dataset.concertAhead = urls.get(source) || '';
      this.audio.style.display = 'none';
      this.audio.src = real.url.call(URL, this.media);
      document.documentElement.append(this.audio);
      this.media.addEventListener('sourceopen', () => {
        try {
          this.buffer = real.add.call(this.media, type);
          this.buffer.addEventListener('updateend', () => this.next());
          this.next();
        } catch { this.close(); }
      }, { once: true });
      source.addEventListener('sourceclose', () => this.close());
    }
    push(job) {
      if (this.closed) return;
      this.queue.push(job);
      this.next();
    }
    next() {
      while (this.buffer && !this.closed && this.queue.length && !this.buffer.updating) {
        try {
          this.queue[0](this.buffer);
          this.queue.shift();
        } catch (error) {
          if (error.name !== 'QuotaExceededError') { this.queue.shift(); continue; }
          // Full: drop sound that was played long ago, then try again.
          const old = this.audio.currentTime - 20;
          if (this.trimmed === old || old <= 0) { this.queue.shift(); continue; }
          this.trimmed = old;
          real.remove.call(this.buffer, 0, old);
        }
      }
    }
    close() {
      this.closed = true;
      this.queue = [];
      this.audio.removeAttribute('src');
      this.audio.remove();
    }
  }

  const guard = (fn) => { try { fn(); } catch { /* never disturb YouTube */ } };

  URL.createObjectURL = function (object) {
    const url = real.url.call(this, object);
    if (object instanceof MediaSource) urls.set(object, url);
    return url;
  };
  MS.addSourceBuffer = function (type) {
    const buffer = real.add.call(this, type);
    if (/^audio\//i.test(type)) guard(() => lanes.set(buffer, new Lane(this, type)));
    return buffer;
  };
  SB.appendBuffer = function (data) {
    const lane = lanes.get(this);
    let job;
    if (lane) {
      guard(() => {
        const copy = data instanceof ArrayBuffer
          ? data.slice(0)
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        const { timestampOffset, appendWindowStart, appendWindowEnd } = this;
        job = (b) => {
          if (b.timestampOffset !== timestampOffset) b.timestampOffset = timestampOffset;
          if (b.appendWindowStart !== appendWindowStart) b.appendWindowStart = appendWindowStart;
          if (b.appendWindowEnd !== appendWindowEnd) b.appendWindowEnd = appendWindowEnd;
          real.append.call(b, copy);
        };
      });
    }
    const result = real.append.call(this, data);
    if (job) lane.push(job);
    return result;
  };
  SB.remove = function (start, end) {
    const result = real.remove.call(this, start, end);
    lanes.get(this)?.push((b) => real.remove.call(b, start, end));
    return result;
  };
  SB.abort = function () {
    const result = real.abort.call(this);
    lanes.get(this)?.push((b) => real.abort.call(b));
    return result;
  };
  SB.changeType = function (type) {
    const result = real.changeType.call(this, type);
    lanes.get(this)?.push((b) => real.changeType.call(b, type));
    return result;
  };
})();
