'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let FFMPEG = null;
try {
  FFMPEG = require('ffmpeg-static');
} catch (e) {
  FFMPEG = process.env.FFMPEG_PATH || null;
}

// سلسلة «واقعية»: تنظيف ترددات، تخفيف حروف السيبِلانس، كومبريشن ناعم، وتطبيع صوت -14 LUFS / ذروة -1.5 dBTP
const FILTER = [
  'highpass=f=85',
  'lowpass=f=15000',
  'deesser=i=0.35:m=0.6:f=0.5',
  'acompressor=threshold=-18dB:ratio=2.8:attack=12:release=220:makeup=1.4',
  'loudnorm=I=-14:TP=-1.5:LRA=11'
].join(',');

function available() {
  return Boolean(FFMPEG && fs.existsSync(FFMPEG));
}

function run(args, inputBuf) {
  return new Promise((resolve, reject) => {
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

async function applyGain(inputBuf, inputFormat, deltaDb) {
  const ext = inputFormat === 'wav' ? 'wav' : 'mp3';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', ext, '-i', 'pipe:0',
    '-af', 'volume=' + deltaDb.toFixed(2) + 'dB,alimiter=limit=0.84:level=disabled',
    '-ar', '24000', '-ac', '1',
    '-codec:a', 'libmp3lame', '-b:a', '96k',
    '-f', 'mp3', 'pipe:1'
  ];
  return run(args, inputBuf);
}

async function enhanceToTarget(inputBuf, inputFormat) {
  const first = await enhance(inputBuf, inputFormat);
  let mp3 = first.mp3;
  let measured = await measure(mp3, 'mp3');
  if (measured && Number.isFinite(measured.input_i)) {
    const delta = -14 - measured.input_i;
    if (Math.abs(delta) >= 0.3) {
      try {
        mp3 = await applyGain(mp3, 'mp3', delta);
        measured = await measure(mp3, 'mp3');
      } catch (e) { /* keep first pass */ }
    }
  }
  return { mp3, measured, filter: FILTER };
}

async function enhance(inputBuf, inputFormat) {
  if (!available()) throw new Error('ffmpeg مش متاح على السيرفر');
  const ext = inputFormat === 'wav' ? 'wav' : 'mp3';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', ext, '-i', 'pipe:0',
    '-af', FILTER,
    '-ar', '24000', '-ac', '1',
    '-codec:a', 'libmp3lame', '-b:a', '96k',
    '-f', 'mp3', 'pipe:1'
  ];
  const mp3 = await run(args, inputBuf);
  return { mp3, filter: FILTER };
}

async function measure(inputBuf, inputFormat) {
  if (!available()) return null;
  const ext = inputFormat === 'wav' ? 'wav' : 'mp3';
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, [
      '-hide_banner', '-nostats',
      '-f', ext, '-i', 'pipe:0',
      '-af', 'loudnorm=I=-14:TP=-1.5:print_format=json',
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
        resolve({ input_i: Number(j.input_i), input_tp: Number(j.input_tp), target: { i: -14, tp: -1.5 } });
      } catch (e) { resolve(null); }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(inputBuf);
  });
}

module.exports = { available, enhance, enhanceToTarget, measure, applyGain, FILTER };
