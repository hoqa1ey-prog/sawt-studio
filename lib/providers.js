'use strict';

const crypto = require('crypto');

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function providerError(status, bodyText, providerLabel) {
  const text = String(bodyText || '');
  let message = text.slice(0, 300);
  try {
    const j = JSON.parse(text);
    message = (j.error && (j.error.message || j.error)) || j.message || message;
  } catch (_) { /* keep raw */ }
  let code = 'other';
  const lower = String(message).toLowerCase();
  // 429 مش معناها دايمًا إن الحصة اليومية خلصت: ممكن تكون حصة الدقيقة (RPM)
  const rawLower = String(text).toLowerCase();
  const perMinute = /perminute|per_minute|per minute/.test(rawLower) || /perminute|per_minute|per minute/.test(lower);
  const perDay = /perday|per_day|per day/.test(rawLower) || /perday|per_day|per day/.test(lower);
  if (lower.includes('api key not valid') || lower.includes('api_key_invalid') || lower.includes('invalid api key') || lower.includes('unauthorized') || status === 401 || status === 403) code = 'auth';
  else if (status === 429 && (perMinute || (!perDay && lower.includes('rate limit')))) code = 'rate';
  else if (status === 429 || lower.includes('rate limit') || lower.includes('quota') || lower.includes('exceeded')) code = 'quota';
  else if (status === 400 || status === 404) code = 'bad_request';
  const err = new Error(message);
  err.code = code;
  err.status = status;
  err.provider = providerLabel;
  return err;
}

/* ---------------- Gemini ---------------- */
const geminiVoiceCache = new Map();
function keyTag(secret) {
  return crypto.createHash('sha256').update(String(secret || '')).digest('hex').slice(0, 16);
}

async function geminiVoices(secret) {
  const tag = keyTag(secret);
  const cached = geminiVoiceCache.get(tag);
  if (cached && Date.now() - cached.at < 6 * 3600e3) return cached.list;
  const out = [];
  let token = null;
  let guard = 0;
  do {
    const u = new URL(GEMINI_BASE + '/voices');
    u.searchParams.set('language_code', 'ar-EG');
    u.searchParams.set('page_size', '1000');
    if (token) u.searchParams.set('page_token', token);
    const r = await fetch(u, { headers: { 'x-goog-api-key': secret } });
    const txt = await r.text();
    if (!r.ok) throw providerError(r.status, txt, 'Gemini');
    const j = JSON.parse(txt);
    for (const v of j.voices || []) {
      const id = String(v.id || v.name || '').replace(/^voices\//, '');
      out.push({
        id,
        name: v.display_name || v.displayName || id,
        gender: v.gender || '',
        pitch: v.pitch || '',
        accent: v.accent || '',
        description: v.description || ''
      });
    }
    token = j.next_page_token || j.nextPageToken || null;
    guard += 1;
  } while (token && guard < 6);
  geminiVoiceCache.set(tag, { at: Date.now(), list: out });
  return out;
}

async function geminiSynth({ secret, text, voice, style, model }) {
  const item = { type: 'text', text };
  if (style) item.annotations = [{ type: 'speech_metadata', style }];
  const payload = {
    model: model || process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
    input: [{ type: 'user_input', content: [item] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice }] }
  };
  const r = await fetch(GEMINI_BASE + '/interactions', {
    method: 'POST',
    headers: { 'x-goog-api-key': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const raw = await r.text();
  if (!r.ok) throw providerError(r.status, raw, 'Gemini');
  let audio = null;
  try {
    const j = JSON.parse(raw);
    for (const st of j.steps || []) {
      if (st.type && st.type !== 'model_output') continue;
      for (const c of st.content || []) if (c.type === 'audio' && c.data) audio = c.data;
    }
    if (!audio && j.output_audio && j.output_audio.data) audio = j.output_audio.data;
  } catch (e) {
    throw providerError(502, 'رد Gemini مش مفهوم', 'Gemini');
  }
  if (!audio) throw providerError(502, 'Gemini رجّع رد بدون صوت', 'Gemini');
  return { audio: Buffer.from(audio, 'base64'), kind: 'wav' };
}

/* ---------------- ElevenLabs ---------------- */
async function elevenVoices(secret) {
  const r = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': secret } });
  const txt = await r.text();
  if (!r.ok) throw providerError(r.status, txt, 'ElevenLabs');
  const j = JSON.parse(txt);
  return (j.voices || []).map((v) => ({
    id: v.voice_id,
    name: v.name,
    gender: (v.labels && v.labels.gender) || '',
    pitch: '',
    accent: (v.labels && v.labels.accent) || '',
    description: (v.labels && (v.labels.description || v.labels.use_case)) || ''
  }));
}

async function elevenSynth({ secret, text, voice }) {
  const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voice) + '?output_format=mp3_44100_128', {
    method: 'POST',
    headers: { 'xi-api-key': secret, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({
      text,
      model_id: process.env.ELEVEN_MODEL || 'eleven_multilingual_v2',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 }
    })
  });
  if (!r.ok) throw providerError(r.status, await r.text(), 'ElevenLabs');
  const buf = Buffer.from(await r.arrayBuffer());
  return { audio: buf, kind: 'mp3' };
}

/* ---------------- Fish Audio ---------------- */
async function fishVoices(secret) {
  const r = await fetch('https://api.fish.audio/model?page_size=50&page_number=1', {
    headers: { Authorization: 'Bearer ' + secret }
  });
  const txt = await r.text();
  if (!r.ok) throw providerError(r.status, txt, 'Fish Audio');
  const j = JSON.parse(txt);
  const items = j.items || j.models || [];
  return items.map((m) => ({
    id: m._id || m.id,
    name: m.title || m.name || 'صوت',
    gender: (m.tags || []).includes('male') ? 'male' : (m.tags || []).includes('female') ? 'female' : '',
    pitch: '',
    accent: (m.languages || []).join(', '),
    description: (m.description || '').slice(0, 160)
  }));
}

async function fishSynth({ secret, text, voice }) {
  const r = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, reference_id: voice, format: 'mp3', chunk_length: 200, normalize: true })
  });
  if (!r.ok) throw providerError(r.status, await r.text(), 'Fish Audio');
  return { audio: Buffer.from(await r.arrayBuffer()), kind: 'mp3' };
}

/* ---------------- OpenAI ---------------- */
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];
async function openaiVoices() {
  return OPENAI_VOICES.map((v) => ({ id: v, name: v, gender: '', pitch: '', accent: 'multilingual', description: '' }));
}
async function openaiSynth({ secret, text, voice }) {
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts', voice, input: text, response_format: 'mp3' })
  });
  if (!r.ok) throw providerError(r.status, await r.text(), 'OpenAI');
  return { audio: Buffer.from(await r.arrayBuffer()), kind: 'mp3' };
}

/* ---------------- registry ---------------- */
const PROVIDERS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini TTS',
    keyLabel: 'مفتاح Google AI Studio',
    keyUrl: 'https://aistudio.google.com/apikey',
    note: 'الافتراضي للمجموعة. مجاني: ١٠ طلبات توليد في اليوم لكل مفتاح — ضيف أكتر من مفتاح وبيتنقل بينهم تلقائي.',
    voicesFromApi: true,
    synthKind: 'wav',
    listVoices: geminiVoices,
    synth: geminiSynth
  },
  elevenlabs: {
    id: 'elevenlabs',
    label: 'ElevenLabs',
    keyLabel: 'مفتاح ElevenLabs',
    keyUrl: 'https://elevenlabs.io/app/settings/api-keys',
    note: 'جودة عالية، والخطة المجانية حصة حروف شهرية. الأصوات بتتقرأ من حسابك.',
    voicesFromApi: true,
    synthKind: 'mp3',
    listVoices: elevenVoices,
    synth: elevenSynth
  },
  fish: {
    id: 'fish',
    label: 'Fish Audio',
    keyLabel: 'مفتاح Fish Audio',
    keyUrl: 'https://fish.audio/go-api/',
    note: 'أصوات مستنسخة ومكتبة عامة. الحصة المجانية محدودة.',
    voicesFromApi: true,
    synthKind: 'mp3',
    listVoices: fishVoices,
    synth: fishSynth
  },
  openai: {
    id: 'openai',
    label: 'OpenAI TTS',
    keyLabel: 'مفتاح OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: 'مدفوع بالاستخدام (مش مجاني) — ضيفه بس لو عندك مفتاح متاح.',
    voicesFromApi: false,
    synthKind: 'mp3',
    listVoices: openaiVoices,
    synth: openaiSynth
  },
  luvvoice: {
    id: 'luvvoice',
    label: 'Luvvoice',
    keyLabel: '—',
    keyUrl: 'https://luvvoice.com',
    note: 'مفيش واجهة برمجية عامة موثقة. الفريق بيستخدمه من الموقع مباشرة؛ الأداة دي مش بتقدر تنادي عليه.',
    available: false,
    listVoices: async () => [],
    synth: async () => { throw providerError(400, 'Luvvoice مش متاح عبر API', 'Luvvoice'); }
  }
};

function providerList() {
  return Object.values(PROVIDERS).map((p) => ({
    id: p.id,
    label: p.label,
    keyLabel: p.keyLabel,
    keyUrl: p.keyUrl,
    note: p.note,
    available: p.available !== false,
    voicesFromApi: p.voicesFromApi,
    synthKind: p.synthKind
  }));
}

module.exports = { PROVIDERS, providerList, providerError };
