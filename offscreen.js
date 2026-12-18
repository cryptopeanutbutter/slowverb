// Audio engine: captured tab -> dry + reverb -> limiter/tap -> speakers (and recorder).
const SAMPLE_RATE = 48000;
const IDLE_CLOSE_MS = 3000;
const sessions = new Map(); // tabId -> session
const meter = new BroadcastChannel('slowverb-meter');
let audio; // promise of { ctx, impulse }

function makeImpulse(ctx, seconds = 3.2, preDelay = 0.018) {
  const length = Math.floor(seconds * ctx.sampleRate);
  const start = Math.floor(preDelay * ctx.sampleRate);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let low = 0, energy = 0;
    for (let i = start; i < length; i++) {
      const t = (i - start) / (length - start);
      // Noise that decays by 60 dB and darkens as it fades, like a large hall.
      low += (0.65 * (1 - t) ** 2 + 0.06) * (Math.random() * 2 - 1 - low);
      data[i] = low * Math.exp(-6.9 * t) * Math.min(1, (i - start) / 480);
      energy += data[i] ** 2;
    }
    const scale = 1 / Math.sqrt(energy); // unit energy: wet is as loud as dry
    for (let i = start; i < length; i++) data[i] *= scale;
  }
  return buffer;
}

function getAudio() {
  return audio ??= (async () => {
    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule('tap.worklet.js');
      return { ctx, impulse: makeImpulse(ctx) };
    } catch (err) {
      audio = null;
      if (ctx) ctx.close().catch(() => {});
      throw err;
    }
  })();
}

function setReverb(s, reverb, now = false) {
  s.reverb = reverb;
  for (const [node, value] of [[s.dry, 1 - 0.45 * reverb], [s.wet, 0.95 * reverb]]) {
    if (now) node.gain.value = value;
    else node.gain.setTargetAtTime(value, node.context.currentTime, 0.04);
  }
}

function close(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  sessions.delete(tabId);
  clearTimeout(s.idle);
  s.stream.getTracks().forEach((t) => t.stop()); // the tab plays normally again
  for (const n of [s.source, s.dry, s.convolver, s.wet, s.tap]) n.disconnect();
  if (!sessions.size) getAudio().then(({ ctx }) => { if (!sessions.size) ctx.suspend(); }).catch(() => {});
}

// With no reverb and no recording there is nothing to do, so let go of the tab.
function scheduleIdle(tabId) {
  const s = sessions.get(tabId);
  if (!s) return;
  clearTimeout(s.idle);
  if (!s.reverb && !s.rec && !s.finishing) s.idle = setTimeout(() => close(tabId), IDLE_CLOSE_MS);
}

async function finish(s) {
  const { rec } = s;
  if (!rec) return null;
  s.rec = null;
  s.finishing = rec; // still receives the tap's last chunk
  const done = new Promise((resolve, reject) => {
    rec.worker.onmessage = (e) => (e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.blob));
    rec.worker.onerror = (e) => reject(new Error(e.message || 'Encoding failed'));
  });
  await new Promise((resolve) => {
    const giveUp = setTimeout(() => {
      rec.onFlushed = null;
      resolve();
    }, 1500);
    rec.onFlushed = () => { clearTimeout(giveUp); resolve(); };
    s.tap.port.postMessage('stop');
  });
  s.finishing = null;
  rec.worker.postMessage({ type: 'stop' });
  try {
    return { url: URL.createObjectURL(await done), name: rec.name };
  } finally {
    rec.worker.terminate();
  }
}

const handlers = {
  status({ tabId }) {
    const s = sessions.get(tabId);
    scheduleIdle(tabId);
    return {
      active: Boolean(s),
      recording: s?.rec ? { seconds: s.rec.frames / SAMPLE_RATE, format: s.rec.format } : null,
    };
  },

  async open({ tabId, streamId, reverb }) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    });
    const { ctx, impulse } = await getAudio();
    await ctx.resume();
    if (sessions.has(tabId)) close(tabId);
    const s = {
      stream,
      source: ctx.createMediaStreamSource(stream),
      dry: ctx.createGain(),
      wet: ctx.createGain(),
      convolver: new ConvolverNode(ctx, { buffer: impulse, disableNormalization: true }),
      tap: new AudioWorkletNode(ctx, 'tap', {
        outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit',
      }),
      rec: null,
      finishing: null,
    };
    setReverb(s, reverb, true);
    s.source.connect(s.dry).connect(s.tap);
    s.source.connect(s.convolver).connect(s.wet).connect(s.tap);
    s.tap.connect(ctx.destination);
    s.tap.port.onmessage = ({ data }) => {
      const rec = s.rec || s.finishing;
      if (!rec) return;
      if (data === 'stopped') return rec.onFlushed?.();
      rec.frames += data.left.length;
      meter.postMessage({ tabId, level: data.peak, seconds: rec.frames / SAMPLE_RATE });
      rec.worker.postMessage({ type: 'chunk', left: data.left, right: data.right }, [data.left.buffer, data.right.buffer]);
    };
    stream.getAudioTracks()[0].addEventListener('ended', async () => {
      const file = await finish(s).catch(() => null);
      close(tabId);
      chrome.runtime.sendMessage({ target: 'sw', type: 'ended', tabId, file });
    });
    sessions.set(tabId, s);
    scheduleIdle(tabId);
  },

  reverb({ tabId, reverb }) {
    const s = sessions.get(tabId);
    if (!s) return;
    setReverb(s, reverb);
    scheduleIdle(tabId);
  },

  record({ tabId, format, name }) {
    const s = sessions.get(tabId);
    if (!s) throw new Error('Tab audio is not available');
    if (s.rec || s.finishing) return;
    const worker = new Worker('encoder.worker.js');
    worker.postMessage({ type: 'start', format, sampleRate: SAMPLE_RATE });
    s.rec = { worker, format, name, frames: 0 };
    s.tap.port.postMessage('start');
    scheduleIdle(tabId);
  },

  async stop({ tabId }) {
    const s = sessions.get(tabId);
    try {
      return { file: s ? await finish(s) : null };
    } finally {
      scheduleIdle(tabId);
    }
  },

  release({ url }) {
    URL.revokeObjectURL(url);
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'engine' || !Object.hasOwn(handlers, msg.type)) return;
  (async () => handlers[msg.type](msg))()
    .then((res) => reply(res || {}), (e) => reply({ error: e.message || String(e) }));
  return true;
});
