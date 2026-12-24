'use strict';

let lameReady = null;
function getLame() {
  if (!lameReady) lameReady = import('@breezystack/lamejs');
  return lameReady;
}

function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let p = 12;
  let fmt = null;
  let data = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'fmt ') {
      fmt = {
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      data = { start: body, size: Math.min(size, buf.length - body) };
    }
    if (fmt && data) break;
    p = body + size + (size % 2);
  }
  if (!fmt || !data) return null;
  return { fmt, data };
}

function pcmFromWav(buf) {
  const parsed = parseWav(buf);
  if (!parsed || parsed.fmt.bits !== 16) return null;
  const { fmt, data } = parsed;
  const ab = buf.buffer.slice(buf.byteOffset + data.start, buf.byteOffset + data.start + data.size);
  return {
    pcm: new Int16Array(ab),
    sampleRate: fmt.sampleRate,
    channels: fmt.channels === 2 ? 2 : 1
  };
}

function wavFromPcm(pcm, sampleRate, channels) {
  const dataSize = pcm.length * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  const body = Buffer.alloc(dataSize);
  for (let i = 0; i < pcm.length; i += 1) body.writeInt16LE(pcm[i], i * 2);
  return Buffer.concat([header, body]);
}

async function pcmToMp3(pcm, sampleRate, channels, kbps) {
  const { Mp3Encoder } = await getLame();
  const enc = new Mp3Encoder(channels, sampleRate, kbps || 64);
  const block = 1152;
  const parts = [];
  if (channels === 1) {
    for (let i = 0; i < pcm.length; i += block) {
      const b = enc.encodeBuffer(pcm.subarray(i, i + block));
      if (b.length) parts.push(Buffer.from(b));
    }
  } else {
    const L = new Int16Array(block);
    const R = new Int16Array(block);
    for (let i = 0; i < pcm.length; i += block * 2) {
      const n = Math.min(block, Math.floor((pcm.length - i) / 2));
      for (let k = 0; k < n; k += 1) {
        L[k] = pcm[i + k * 2];
        R[k] = pcm[i + k * 2 + 1];
      }
      const b = enc.encodeBuffer(L.subarray(0, n), R.subarray(0, n));
      if (b.length) parts.push(Buffer.from(b));
    }
  }
  const tail = enc.flush();
  if (tail.length) parts.push(Buffer.from(tail));
  return Buffer.concat(parts);
}

async function wavToMp3(wavBuf) {
  const pcm = pcmFromWav(wavBuf);
  if (!pcm) return null;
  const mp3 = await pcmToMp3(pcm.pcm, pcm.sampleRate, pcm.channels, 64);
  return { mp3, seconds: pcm.pcm.length / pcm.channels / pcm.sampleRate, wav: wavBuf };
}

function concatWavs(list) {
  if (!list.length) return null;
  const first = pcmFromWav(list[0]);
  if (!first) return null;
  let total = 0;
  const parts = [];
  for (const w of list) {
    const p = pcmFromWav(w);
    if (!p || p.sampleRate !== first.sampleRate || p.channels !== first.channels) return null;
    parts.push(p.pcm);
    total += p.pcm.length;
  }
  const merged = new Int16Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.length;
  }
  return wavFromPcm(merged, first.sampleRate, first.channels);
}

function concatMp3(list) {
  if (!list.length) return null;
  return Buffer.concat(list);
}

module.exports = { parseWav, pcmFromWav, wavFromPcm, pcmToMp3, wavToMp3, concatWavs, concatMp3 };
