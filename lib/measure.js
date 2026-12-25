'use strict';

// قياسات حقيقية من الصوت نفسه: مدة دقيقة (مش تقدير من حجم الملف) + مواضع الكلام
// والوقفات عن طريق ffmpeg silencedetect. كل الدوال بتشتغل على Buffer في الذاكرة.

const { spawn } = require('child_process');

let FFMPEG = null;
try {
  FFMPEG = require('ffmpeg-static');
} catch (e) {
  FFMPEG = process.env.FFMPEG_PATH || null;
}

function available() {
  return Boolean(FFMPEG);
}

function fmtOf(format) {
  return format === 'wav' ? 'wav' : 'mp3';
}

// يرجّع { stdout, stderr } ويرمي لو خرج بكود غير صفر
function run(args, inputBuf) {
  return new Promise((resolve, reject) => {
    if (!FFMPEG) return reject(new Error('ffmpeg مش متاح'));
    const p = spawn(FFMPEG, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString();
      if (code !== 0) return reject(new Error('ffmpeg ' + code + ': ' + stderr.slice(-300)));
      resolve({ stdout, stderr });
    });
    p.stdin.on('error', () => {});
    p.stdin.end(inputBuf || Buffer.alloc(0));
  });
}

// مدة حقيقية بالميلي ثانية: فك ترميز الصوت لـPCM وعدّ العينات
async function duration(buf, format, rate) {
  const sr = Number(rate) || 24000;
  const { stdout } = await run([
    '-hide_banner', '-loglevel', 'error',
    '-f', fmtOf(format), '-i', 'pipe:0',
    '-ac', '1', '-ar', String(sr),
    '-f', 's16le', 'pipe:1'
  ], buf);
  return Math.round((stdout.length / 2 / sr) * 1000) / 1000;
}

// مواضع الكلام: نستخدم silencedetect ونحوّل الفجوات لمقاطع كلام
async function speechSegments(buf, format, opts) {
  const noise = (opts && opts.noise) || '-32dB';
  const minSilence = (opts && opts.minSilence) || 0.14;
  const { stderr } = await run([
    '-hide_banner', '-nostats',
    '-f', fmtOf(format), '-i', 'pipe:0',
    '-af', 'silencedetect=noise=' + noise + ':d=' + minSilence,
    '-f', 'null', '-'
  ], buf);

  let total = null;
  const mDur = /time=(\d+):(\d+):(\d+\.\d+)/g;
  let last = null;
  let mm;
  while ((mm = mDur.exec(stderr))) {
    last = Number(mm[1]) * 3600 + Number(mm[2]) * 60 + Number(mm[3]);
  }
  if (last) total = last;

  const starts = [];
  const ends = [];
  let s;
  const reS = /silence_start:\s*(-?[\d.]+)/g;
  while ((s = reS.exec(stderr))) starts.push(Math.max(0, Number(s[1])));
  const reE = /silence_end:\s*([\d.]+)/g;
  while ((s = reE.exec(stderr))) ends.push(Number(s[1]));

  if (total === null) {
    // مش لاقيين مدة: نجيبها من فك الترميز
    try { total = await duration(buf, format); } catch (e) { total = null; }
  }
  if (!total) return { total: null, segments: [] };

  // نبني الفجوات من أزواج (start, end)، ولو فيه فجوة مفتوحة في الآخر نقفلها عند النهاية
  const gaps = [];
  for (let i = 0; i < starts.length; i += 1) {
    const gs = starts[i];
    const ge = i < ends.length ? ends[i] : total;
    if (ge > gs) gaps.push([gs, ge]);
  }

  const segments = [];
  let cursor = 0;
  for (const [gs, ge] of gaps) {
    if (gs > cursor + 0.02) segments.push([cursor, gs]);
    cursor = Math.max(cursor, ge);
  }
  if (total > cursor + 0.02) segments.push([cursor, total]);

  const clean = segments.filter(([a, b]) => b - a > 0.08);
  return { total: Math.round(total * 1000) / 1000, segments: clean, gaps };
}


// مواضع انخفاض الطاقة (حدود الكلمات/المقاطع) — بنستخدمها عشان الكيوبات
// تتقرّب لأقرب وقفة حقيقية في الكلام بدل ما تتوزّع بالتساوي.
async function energyDips(buf, format, opts) {
  const sr = 16000;
  const { stdout } = await run([
    '-hide_banner', '-loglevel', 'error',
    '-f', fmtOf(format), '-i', 'pipe:0',
    '-ac', '1', '-ar', String(sr),
    '-f', 's16le', 'pipe:1'
  ], buf);
  const n = Math.floor(stdout.length / 2);
  if (!n) return [];
  const pcm = new Int16Array(stdout.buffer, stdout.byteOffset, n);
  const win = Math.round(sr * 0.02);
  const rms = [];
  for (let i = 0; i + win <= pcm.length; i += win) {
    let acc = 0;
    for (let j = 0; j < win; j += 1) { const v = pcm[i + j] / 32768; acc += v * v; }
    rms.push(Math.sqrt(acc / win));
  }
  const sm = rms.map((v, i) => {
    const a = Math.max(0, i - 1);
    const b = Math.min(rms.length - 1, i + 1);
    return (rms[a] + v + rms[b]) / 3;
  });
  const dips = [];
  const half = 8; // ±160 مللي
  for (let i = half; i < sm.length - half; i += 1) {
    if (!(sm[i] < sm[i - 1] && sm[i] <= sm[i + 1])) continue;
    let sum = 0;
    for (let k = i - half; k <= i + half; k += 1) sum += sm[k];
    const local = sum / (half * 2 + 1);
    if (local > 0 && sm[i] < 0.5 * local) dips.push(i * 0.02);
  }
  // نشيل اللي أقرب من 90 مللي من بعض
  const out = [];
  for (const t of dips) if (!out.length || t - out[out.length - 1] > 0.09) out.push(t);
  return out;
}

module.exports = { available, duration, speechSegments, energyDips, run };

