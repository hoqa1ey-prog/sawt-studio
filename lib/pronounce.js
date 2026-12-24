'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'pronunciation.json');

// قاموس الفريق: الكلمة كما تُكتب → النص اللي بيتقرا
const BUILTIN = {
  'الاستزارة': 'الاِستِزارة',
  'الاستزَارة': 'الاِستِزارة',
  'الشرط الجزائي': 'الشَّرط الجَزائي',
  'قانون العقوبات': 'قانون العُقوبات',
  'المحكمة الدستورية': 'المَحكَمة الدُستوريَّة',
  'النيابة العامة': 'النِّيابة العُموميَّة',
  'الطعن بالنقض': 'الطَّعن بالنَّقض',
  'مستشارك القانوني': 'مُستشارك القانوني',
  'كلبوش': 'كَلْبوش',
  'القانون على السبورة': 'القانون على السَّبورة'
};

let custom = {};

function load() {
  try {
    if (fs.existsSync(FILE)) custom = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch (e) {
    custom = {};
  }
}

function save() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(FILE, JSON.stringify(custom, null, 2));
    return true;
  } catch (e) {
    return false;
  }
}

function all() {
  return { ...BUILTIN, ...custom };
}

function apply(text) {
  const dict = all();
  let out = String(text || '');
  const applied = [];
  const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (!k) continue;
    const re = new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    if (re.test(out)) {
      out = out.replace(re, dict[k]);
      applied.push(k);
    }
  }
  return { text: out, applied };
}

function add(word, replacement) {
  if (!word || !replacement) throw new Error('word_and_replacement_required');
  custom[String(word).trim()] = String(replacement).trim();
  save();
  return custom;
}

function remove(word) {
  if (custom[word]) {
    delete custom[word];
    save();
  }
  return custom;
}

module.exports = { load, all, apply, add, remove, BUILTIN };
