'use strict';

function chunkText(text, max) {
  const limit = max || 900;
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];
  const parts = clean.split(/(?<=[.!?؟।…])\s+|\n+/u).filter(Boolean);
  const out = [];
  let cur = '';
  for (const p of parts) {
    if (p.length > limit) {
      if (cur) { out.push(cur); cur = ''; }
      let rest = p;
      while (rest.length > limit) {
        let cut = rest.lastIndexOf(' ', limit);
        if (cut < limit * 0.5) cut = limit;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) cur = rest;
      continue;
    }
    if ((cur + ' ' + p).trim().length > limit) {
      out.push(cur.trim());
      cur = p;
    } else {
      cur = (cur + ' ' + p).trim();
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const TEENS = ['عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', 'عشرة', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

function below1000(n) {
  const out = [];
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h) out.push(HUNDREDS[h]);
  if (r) {
    if (r < 10) out.push(ONES[r]);
    else if (r < 20) out.push(TEENS[r - 10]);
    else {
      const t = Math.floor(r / 10);
      const o = r % 10;
      out.push(o ? ONES[o] + ' و' + TENS[t] : TENS[t]);
    }
  }
  return out.join(' و');
}

function numToWords(n) {
  if (n === 0) return 'صفر';
  const parts = [];
  const millions = Math.floor(n / 1000000);
  const thousands = Math.floor((n % 1000000) / 1000);
  const rest = n % 1000;
  if (millions) {
    if (millions === 1) parts.push('مليون');
    else if (millions === 2) parts.push('مليونان');
    else if (millions <= 10) parts.push(below1000(millions) + ' ملايين');
    else parts.push(below1000(millions) + ' مليون');
  }
  if (thousands) {
    if (thousands === 1) parts.push('ألف');
    else if (thousands === 2) parts.push('ألفان');
    else if (thousands <= 10) parts.push(below1000(thousands) + ' آلاف');
    else parts.push(below1000(thousands) + ' ألف');
  }
  if (rest) parts.push(below1000(rest));
  return parts.join(' و');
}

function numbersToWords(text) {
  return String(text || '').replace(/(\d+)/g, (m) => {
    const n = Number(m);
    if (!Number.isFinite(n) || m.length > 12) return m;
    return numToWords(n);
  });
}

module.exports = { chunkText, numbersToWords, numToWords };
