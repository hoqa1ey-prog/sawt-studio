'use strict';

// توقيتات حقيقية للكابشن: بنقسّم النص لجمل قصيرة، وبنوزّع الزمن على مقاطع الكلام
// اللي اتقاست من الصوت نفسه (silencedetect)، فالوقفات الحقيقية بتفضل وقفات
// في الـSRT بدل ما الزمن يتوزّع بالتساوي على المدة كلها.

function splitSentences(text) {
  const clean = String(text || '').replace(/\r/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const hard = clean.split(/(?<=[.!?؟…])\s+/u).filter(Boolean);
  const out = [];
  for (const part of hard) {
    if (part.length <= 95) { out.push(part); continue; }
    // جملة طويلة: نقسمها عند الفاصلة أو الفاصلة المنقوطة
    const pieces = part.split(/(?<=[،؛:])\s+/u).filter(Boolean);
    let buf = '';
    for (const p of pieces) {
      if ((buf + ' ' + p).trim().length > 95 && buf) { out.push(buf.trim()); buf = p; }
      else buf = (buf + ' ' + p).trim();
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out;
}

// تقسيم إضافي للعرض: سطور قصيرة قابلة للقراءة، ومن غير كلمة معلّقة لوحدها
function wrapCue(sentence, max) {
  const limit = max || 44;
  const words = String(sentence).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = [];
  for (const w of words) {
    const cand = cur.concat(w).join(' ');
    if (cand.length > limit && cur.length) { out.push(cur.join(' ')); cur = []; }
    cur.push(w);
  }
  if (cur.length) out.push(cur.join(' '));
  // دمج الأجزاء القصيرة جدًا مع اللي قبلها
  const merged = [];
  for (const c of out) {
    if (merged.length && c.length < 14) merged[merged.length - 1] += ' ' + c;
    else merged.push(c);
  }
  return merged.length ? merged : [sentence];
}

function weight(s) {
  return String(s).replace(/\s+/g, '').length || 1;
}

// segments: [[start,end], ...] مواضع الكلام الحقيقية | total: مدة الصوت الكلية
function buildCues(text, segments, total, dips) {
  const sentences = splitSentences(text);
  if (!sentences.length) return [];
  const chunks = [];
  for (const s of sentences) for (const c of wrapCue(s)) chunks.push(c);

  const segs = Array.isArray(segments) && segments.length
    ? segments.map(([a, b]) => [Math.max(0, a), Math.max(0, b)]).filter(([a, b]) => b > a)
    : [[0, Number(total) || 0]];
  const speechTime = segs.reduce((acc, [a, b]) => acc + (b - a), 0);
  if (!(speechTime > 0)) return [];

  const totalWeight = chunks.reduce((acc, c) => acc + weight(c), 0);

  // مؤشر على خط زمن الكلام (بدون الفجوات)
  let segIndex = 0;
  let segOffset = 0; // ثواني داخل المقطع الحالي
  function advance(seconds) {
    let left = seconds;
    while (left > 0 && segIndex < segs.length) {
      const segLen = segs[segIndex][1] - segs[segIndex][0];
      const remain = segLen - segOffset;
      if (left < remain) { segOffset += left; left = 0; break; }
      left -= remain;
      segIndex += 1;
      segOffset = 0;
    }
    return segIndex < segs.length
      ? segs[segIndex][0] + segOffset
      : segs[segs.length - 1][1];
  }

  const dipList = Array.isArray(dips) ? dips.slice().sort((a, b) => a - b) : [];
  function snap(t) {
    if (!dipList.length) return t;
    let best = null;
    for (const d of dipList) {
      if (Math.abs(d - t) <= 0.4 && (best === null || Math.abs(d - t) < Math.abs(best - t))) best = d;
    }
    return best === null ? t : best;
  }

  const cues = [];
  let prevEnd = 0;
  for (const c of chunks) {
    const start = advance(0);
    const dur = (weight(c) / totalWeight) * speechTime;
    const end = advance(dur);
    const s = Math.max(snap(start), prevEnd);
    const e = Math.max(snap(end), s + 0.25);
    cues.push({
      start: Math.round(s * 1000) / 1000,
      end: Math.round(e * 1000) / 1000,
      text: c
    });
    prevEnd = e;
  }
  return cues;
}

module.exports = { splitSentences, wrapCue, buildCues };
