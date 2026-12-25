'use strict';

// سلسلة التحسين (v2): تنظيف ترددات، رفع وضوح الكلام، دي-إسر، كومبريشن ناعم،
// قص السكوت الزايد عند الأطراف، تقصير الوقفات الطويلة لوقفة طبيعية،
// وتطبيع مستوى على مرتين (loudnorm بقياسات حقيقية) عند −14 LUFS / −1.5 dBTP.
// اختياري: ضبط السرعة/الإيقاع بـatempo من غير ما الطبقة تتغير.

const { spawn } = require('child_process');
const fs = require('fs');

let FFMPEG = null;
try {
  FFMPEG = require('ffmpeg-static');
} catch (e) {
  FFMPEG = process.env.FFMPEG_PATH || null;
}

const DEFAULTS = {
  targetI: -14,
  targetTP: -1.5,
  lra: 11,
  tempo: 1,
  maxPause: 0.6,    // أطول وقفة مسموحة (أي سكوت أطول بيتقصّر لـ0.6 ث)
  keepPause: 0,     // زيادة على أقصى وقفة (ffmpeg بيجمع الاتنين)
  presence: 1.6,    // ديسيبل رفع الوضوح عند 3 كيلو
  mud: -1.2         // ديسيبل تخفيض الطين عند 210 هرتز
};

function clamp(n, a, b) {
  const v = Number(n);
  if (!Number.isFinite(v)) return a;
  return Math.min(b, Math.max(a, v));
}

function available() {
  return Boolean(FFMPEG && fs.existsSync(FFMPEG));
}

function chain(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const parts = [];
  const tempo = clamp(o.tempo, 0.85, 1.15);
  if (Math.abs(tempo - 1) > 0.001) parts.push('atempo=' + tempo.toFixed(3));
  parts.push('highpass=f=70');
  parts.push('lowpass=f=16000');
  parts.push('equalizer=f=210:t=q:w=1.1:g=' + Number(o.mud).toFixed(2));
  parts.push('equalizer=f=3000:t=q:w=1.4:g=' + Number(o.presence).toFixed(2));
  parts.push('deesser=i=0.28:m=0.5:f=0.5');
  parts.push('acompressor=threshold=-20dB:ratio=2.2:attack=15:release=240:makeup=1.2');
  // قص السكوت في الأول والآخر
  parts.push('silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB');
  parts.push('areverse');
  parts.push('silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB');
  parts.push('areverse');
  // تقصير الوقفات الطويلة لوقفة طبيعية
  parts.push('silenceremove=stop_periods=-1:stop_duration=' + Number(o.maxPause).toFixed(2) +
    ':stop_threshold=-45dB:stop_silence=' + Number(o.keepPause).toFixed(2));
  return parts.join(',');
}

function run(args, inputBuf) {
  return new Promise((resolve, reject) => {
    if (!FFMPEG) return reject(new Error('ffmpeg مش متاح على السيرفر'));
    const p = spawn(FFMPEG, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg ' + code + ': ' + Buffer.concat(err).toString().slice(-400)));
      resolve(Buffer.concat(out));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(inputBuf);
  });
}

const ENCODE = ['-ar', '24000', '-ac', '1', '-codec:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1'];

async function enhance(inputBuf, inputFormat, opts) {
  if (!available()) throw new Error('ffmpeg مش متاح على السيرفر');
  const ext = inputFormat === 'wav' ? 'wav' : 'mp3';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', ext, '-i', 'pipe:0',
    '-af', chain(opts)
  ].concat(ENCODE);
  const mp3 = await run(args, inputBuf);
  return { mp3, filter: chain(opts) };
}

async function measure(inputBuf, inputFormat) {
  if (!available()) return null;
  const ext = inputFormat === 'wav' ? 'wav' : 'mp3';
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, [
      '-hide_banner', '-nostats',
      '-f', ext, '-i', 'pipe:0',
      '-af', 'loudnorm=I=' + DEFAULTS.targetI + ':TP=' + DEFAULTS.targetTP + ':print_format=json',
      '-f', 'null', '-'
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const err = [];
    p.stderr.on('data', (d) => err.push(d));
    p.on('close', () => {
      const txt = Buffer.concat(err).toString();
      const m = txt.match(/\{[\s\S]*"input_i"[\s\S]*\}/);
      if (!m) return resolve(null);
      try {
        const j = JSON.parse(m[0]);
        resolve({
          input_i: Number(j.input_i),
          input_tp: Number(j.input_tp),
          input_lra: Number(j.input_lra),
          input_thresh: Number(j.input_thresh),
          target_offset: Number(j.target_offset),
          target: { i: DEFAULTS.targetI, tp: DEFAULTS.targetTP }
        });
      } catch (e) { resolve(null); }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(inputBuf);
  });
}

// تطبيع على مرتين: قياس، وبعدين تنفيذ بقياسات حقيقية (linear لو ممكن)
async function normalizeTwoPass(mp3Buf, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const first = await measure(mp3Buf, 'mp3');
  if (!first || !Number.isFinite(first.input_i)) return { mp3: mp3Buf, measured: null };
  const measured = {
    input_i: first.input_i,
    input_tp: first.input_tp,
    target: { i: o.targetI, tp: o.targetTP }
  };
  if (Math.abs(first.input_i - o.targetI) < 0.2 && first.input_tp <= o.targetTP + 0.1) {
    return { mp3: mp3Buf, measured };
  }
  const ln = [
    'loudnorm=I=' + o.targetI,
    'TP=' + o.targetTP,
    'LRA=' + o.lra,
    'measured_I=' + first.input_i,
    'measured_TP=' + first.input_tp,
    'measured_LRA=' + (Number.isFinite(first.input_lra) ? first.input_lra : o.lra),
    'measured_thresh=' + first.input_thresh,
    'offset=' + (Number.isFinite(first.target_offset) ? first.target_offset : 0),
    'linear=true',
    'print_format=summary'
  ].join(':');
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'mp3', '-i', 'pipe:0',
    '-af', ln + ',alimiter=limit=0.84:level=disabled'
  ].concat(ENCODE);
  try {
    const out = await run(args, mp3Buf);
    return { mp3: out, measured };
  } catch (e) {
    return { mp3: mp3Buf, measured };
  }
}

async function enhanceToTarget(inputBuf, inputFormat, opts) {
  const first = await enhance(inputBuf, inputFormat, opts);
  const second = await normalizeTwoPass(first.mp3, opts);
  return { mp3: second.mp3, measured: second.measured, filter: first.filter };
}

module.exports = { available, enhance, enhanceToTarget, measure, chain, DEFAULTS, FILTER: chain({}) };
