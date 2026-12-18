// Encodes while recording, so stopping is quick even after an hour.
const FLUSH_BYTES = 4 * 1024 * 1024;
const MAX_WAV_DATA_BYTES = 0xffffffff - 36;
let format, sampleRate, mp3, parts, pending, pendingBytes, dataBytes;

function push(bytes) {
  if (!bytes.byteLength) return;
  pending.push(bytes);
  pendingBytes += bytes.byteLength;
  dataBytes += bytes.byteLength;
  if (!mp3 && dataBytes > MAX_WAV_DATA_BYTES) {
    throw new Error('WAV recording exceeds 4 GB format limit');
  }
  if (pendingBytes >= FLUSH_BYTES) flush();
}

// Blobs can live on disk, so long recordings don't pile up in memory.
function flush() {
  if (!pending.length) return;
  parts.push(new Blob(pending));
  pending = [];
  pendingBytes = 0;
}

function toInt16(f) {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, f[i])) * 32767);
  return out;
}

function wavHeader() {
  const v = new DataView(new ArrayBuffer(44));
  const text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 4, true);
  v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, dataBytes, true);
  return v;
}

const handlers = {
  start(m) {
    ({ format, sampleRate } = m);
    mp3 = null;
    failure = null;
    parts = []; pending = []; pendingBytes = dataBytes = 0;
    if (format === 'mp3') {
      if (!self.lamejs) importScripts('vendor/lame.min.js');
      mp3 = new lamejs.Mp3Encoder(2, sampleRate, 320);
    }
  },
  chunk({ left, right }) {
    const l = toInt16(left), r = toInt16(right);
    if (mp3) return push(mp3.encodeBuffer(l, r));
    const both = new Int16Array(l.length * 2);
    for (let i = 0; i < l.length; i++) { both[2 * i] = l[i]; both[2 * i + 1] = r[i]; }
    push(both);
  },
  stop() {
    if (mp3) push(mp3.flush());
    flush();
    const blob = mp3
      ? new Blob(parts, { type: 'audio/mpeg' })
      : new Blob([wavHeader(), ...parts], { type: 'audio/wav' });
    parts = [];
    mp3 = null;
    postMessage({ blob });
  },
};

let failure;
onmessage = ({ data }) => {
  try {
    if (!failure || data.type === 'start') return handlers[data.type](data);
  } catch (e) {
    failure = e.message || String(e);
    parts = []; pending = []; pendingBytes = 0; mp3 = null;
  }
  if (data.type === 'stop') postMessage({ error: failure });
};
