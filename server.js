'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');

const audio = require('./lib/audio');
const texttools = require('./lib/texttools');
const keystore = require('./lib/keystore');
const { PROVIDERS, providerList, providerError } = require('./lib/providers');

const ACCESS = (process.env.ACCESS_PATH || 'sawt').replace(/^\/+|\/+$/g, '');
const MAX_CHARS = Number(process.env.MAX_CHARS || 1500);
const CHUNK_CHARS = Number(process.env.CHUNK_CHARS || 900);
const PER_IP_LIMIT = Number(process.env.PER_IP_LIMIT || 40);
const PORT = Number(process.env.PORT || 3000);
const ENV_GEMINI = process.env.GEMINI_API_KEY || '';

keystore.load();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
app.get('/healthz', (req, res) => res.json({ ok: true, providers: Object.keys(PROVIDERS) }));

/* ---------- rate limit ---------- */
const hits = new Map();
function rateOk(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
  if (arr.length >= PER_IP_LIMIT) return false;
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 2000) hits.clear();
  return true;
}

/* ---------- short-lived wav store ---------- */
const wavStore = new Map();
function putWav(buf) {
  const id = crypto.randomBytes(9).toString('hex');
  wavStore.set(id, { buf, at: Date.now() });
  return id;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of wavStore) if (now - v.at > 15 * 60e3) wavStore.delete(k);
}, 60e3).unref();

/* ---------- key pools ---------- */
function keysFor(provider) {
  const list = [];
  if (provider === 'gemini' && ENV_GEMINI) list.push({ id: 'env', label: 'المفتاح الأساسي (السيرفر)', secret: ENV_GEMINI, env: true });
  for (const k of keystore.pool(provider)) list.push({ id: k.id, label: k.label, secret: k.secret, env: false });
  return list;
}

function cooldownMs(err) {
  const m = /retry in ([0-9]+)h([0-9]+)m/.exec(String(err && err.message));
  if (m) return (Number(m[1]) * 60 + Number(m[2]) + 5) * 60e3;
  return 60 * 60e3;
}

async function withKeys(provider, fn) {
  const def = PROVIDERS[provider];
  if (!def) throw providerError(400, 'مزود غير معروف', 'unknown');
  if (def.available === false) throw providerError(400, def.note, def.label);
  const keys = keysFor(provider);
  if (!keys.length) {
    const err = new Error('مفيش مفتاح للمزود ده. ضيفه من صفحة الإعدادات.');
    err.code = 'no_key';
    throw err;
  }
  let lastErr = null;
  for (const k of keys) {
    try {
      const out = await fn(k);
      return { out, key: k };
    } catch (e) {
      lastErr = e;
      if (e.code === 'quota' || e.code === 'auth') {
        if (!k.env) keystore.cooldown(k.id, cooldownMs(e), e.message);
        continue;
      }
      throw e;
    }
  }
  const err = new Error(lastErr ? lastErr.message : 'فشل التوليد');
  err.code = lastErr ? lastErr.code : 'other';
  err.status = lastErr ? lastErr.status : 502;
  throw err;
}

function describeError(e) {
  const code = e.code || 'other';
  if (code === 'no_key') return { code, message: e.message };
  if (code === 'quota') return { code, message: 'الحصة المجانية خلصت على كل المفاتيح المتاحة لهذا المزود. جرب بكرة (الحصة المجانية من جوجل ١٠ طلبات في اليوم لكل مفتاح) أو ضيف مفتاح تاني من الإعدادات.', detail: e.message };
  if (code === 'auth') return { code, message: 'المفتاح مرفوض من المزود. راجع المفتاح في الإعدادات.', detail: e.message };
  if (code === 'bad_request') return { code, message: 'المزود رفض الطلب: ' + e.message, detail: e.message };
  return { code, message: e.message || 'فشل التوليد', detail: e.message };
}

/* ---------- generation ---------- */
async function synthOne({ provider, voice, style, text }) {
  const def = PROVIDERS[provider];
  const { out, key } = await withKeys(provider, (k) => def.synth({ secret: k.secret, text, voice, style }));
  return { out, keyLabel: key.label };
}

async function generate({ provider, voice, style, text }) {
  const chunks = texttools.chunkText(text, CHUNK_CHARS);
  const wavs = [];
  const mp3s = [];
  let kind = null;
  for (const chunk of chunks) {
    const { out, keyLabel } = await synthOne({ provider, voice, style, text: chunk });
    kind = out.kind;
    if (out.kind === 'wav') wavs.push(out.audio);
    else mp3s.push(out.audio);
    if (chunks.length === 1) return { ...out, keyLabel, chunks: 1 };
    var lastKey = keyLabel;
  }
  if (kind === 'wav') {
    const merged = audio.concatWavs(wavs);
    if (!merged) throw providerError(502, 'تعذر دمج مقاطع الصوت', provider);
    return { audio: merged, kind: 'wav', keyLabel: lastKey, chunks: chunks.length };
  }
  return { audio: audio.concatMp3(mp3s), kind: 'mp3', keyLabel: lastKey, chunks: chunks.length };
}

/* ---------- routes ---------- */
const router = express.Router();
router.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  }
}));

router.get('/api/info', (req, res) => {
  res.json({
    maxChars: MAX_CHARS,
    chunkChars: CHUNK_CHARS,
    model: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
    providers: providerList(),
    envKey: Boolean(ENV_GEMINI)
  });
});

router.get('/api/keys', (req, res) => {
  res.json({ envGemini: Boolean(ENV_GEMINI), keys: keystore.listPublic() });
});

router.post('/api/keys', (req, res) => {
  try {
    const { provider, label, secret } = req.body || {};
    if (!provider || !secret) return res.status(400).json({ error: 'المزود والمفتاح مطلوبين' });
    if (!PROVIDERS[provider]) return res.status(400).json({ error: 'مزود غير معروف' });
    const added = keystore.addKey(provider, label, secret);
    res.json({ ok: true, key: added });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.delete('/api/keys/:id', (req, res) => {
  res.json({ ok: keystore.removeKey(req.params.id) });
});

router.get('/api/keystore/export', (req, res) => {
  const blob = keystore.exportBlob();
  if (!blob) return res.status(404).json({ error: 'مفيش مفاتيح محفوظة' });
  res.json({ blob });
});

router.post('/api/keystore/import', (req, res) => {
  const ok = keystore.importBlob((req.body || {}).blob);
  res.json({ ok });
});

router.get('/api/voices', async (req, res) => {
  const provider = String(req.query.provider || 'gemini');
  const def = PROVIDERS[provider];
  if (!def) return res.status(400).json({ error: 'مزود غير معروف' });
  if (def.available === false) return res.json({ provider, count: 0, voices: [], note: def.note });
  try {
    const voices = await withKeys(provider, (k) => def.listVoices(k.secret));
    res.json({ provider, count: voices.out.length, voices: voices.out });
  } catch (e) {
    const d = describeError(e);
    res.status(502).json({ provider, error: d.message, detail: d.detail, code: d.code });
  }
});

router.post('/api/tts', async (req, res) => {
  const started = Date.now();
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x').split(',')[0].trim();
  if (!rateOk(ip)) return res.status(429).json({ error: 'تجاوزت حد التوليد المسموح في الساعة. جرب بعد شوية.' });
  const body = req.body || {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const style = typeof body.style === 'string' ? body.style.trim().slice(0, 200) : '';
  if (!text) return res.status(400).json({ error: 'اكتب النص الأول.' });
  if (text.length > MAX_CHARS) return res.status(400).json({ error: 'النص أطول من الحد (' + MAX_CHARS + ' حرف).' });

  const targets = Array.isArray(body.targets) && body.targets.length
    ? body.targets.slice(0, 4)
    : [{ provider: body.provider || 'gemini', voice: body.voice }];

  const results = [];
  for (const t of targets) {
    const provider = String(t.provider || 'gemini');
    const voice = String(t.voice || '');
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(voice)) {
      results.push({ provider, voice, ok: false, error: 'اختر صوتاً صالحاً.' });
      continue;
    }
    try {
      const out = await generate({ provider, voice, style, text });
      const encoded = out.kind === 'wav' ? await audio.wavToMp3(out.audio) : null;
      const mp3 = out.kind === 'wav' ? encoded.mp3 : out.audio;
      const seconds = encoded ? Math.round(encoded.seconds * 10) / 10 : null;
      const wavId = out.kind === 'wav' ? putWav(out.audio) : null;
      results.push({
        provider,
        voice,
        ok: true,
        mp3: mp3.toString('base64'),
        bytes: mp3.length,
        seconds,
        wavId,
        chunks: out.chunks,
        keyLabel: out.keyLabel
      });
    } catch (e) {
      const d = describeError(e);
      results.push({ provider, voice, ok: false, error: d.message, code: d.code, detail: d.detail });
    }
  }

  const anyOk = results.some((r) => r.ok);
  const payload = { results, ms: Date.now() - started, chars: text.length };
  if (results.length === 1 && results[0].ok) Object.assign(payload, results[0]);
  res.status(anyOk ? 200 : 502).json(payload);
});

router.get('/api/audio/:id.wav', (req, res) => {
  const item = wavStore.get(req.params.id);
  if (!item) return res.status(404).type('text/plain').send('expired');
  res.type('audio/wav').send(item.buf);
});

router.post('/api/tashkeel', async (req, res) => {
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'اكتب النص الأول.' });
  if (text.length > 800) return res.status(400).json({ error: 'التشكيل للنصوص القصيرة (٨٠٠ حرف).' });
  const prompt = 'شكّل النص العربي التالي بالحركات الكاملة (فتحة، ضمة، كسرة، سكون، شدّة) من غير أي شرح أو إضافات. رجّع النص المشكّل فقط:\n\n' + text;
  const models = [process.env.TEXT_MODEL || 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
  let lastMessage = '';
  for (const model of models) {
    try {
      const { out } = await withKeys('gemini', async (k) => {
        const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: { 'x-goog-api-key': k.secret, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, input: prompt })
        });
        const raw = await r.text();
        if (!r.ok) throw providerError(r.status, raw, 'Gemini');
        const j = JSON.parse(raw);
        let outText = '';
        for (const st of j.steps || []) {
          for (const c of st.content || []) if (c.type === 'text' && c.text) outText += c.text;
        }
        return { text: outText.trim() };
      });
      if (out.text) return res.json({ text: out.text, model });
      lastMessage = 'مفيش نتيجة من الموديل.';
    } catch (e) {
      lastMessage = e.message || 'فشل';
    }
  }
  res.status(502).json({ error: 'التشكيل مش متاح دلوقتي: ' + String(lastMessage).slice(0, 160) + ' — جرّب تاني بعد شوية.' });
});

app.use('/' + ACCESS, router);
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

if (require.main === module) {
  app.listen(PORT, () => console.log('[sawt] listening on ' + PORT + ' path=/' + ACCESS));
}

module.exports = { app, audio, texttools };
