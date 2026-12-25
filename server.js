'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');

const audio = require('./lib/audio');
const texttools = require('./lib/texttools');
const keystore = require('./lib/keystore');
const { PROVIDERS, providerList, providerError } = require('./lib/providers');
const pronounce = require('./lib/pronounce');
const realism = require('./lib/realism');
const measure = require('./lib/measure');
const timing = require('./lib/timing');

const ACCESS = (process.env.ACCESS_PATH || 'sawt').replace(/^\/+|\/+$/g, '');
const MAX_CHARS = Number(process.env.MAX_CHARS || 1500);
const CHUNK_CHARS = Number(process.env.CHUNK_CHARS || 900);
const PER_IP_LIMIT = Number(process.env.PER_IP_LIMIT || 40);
const PORT = Number(process.env.PORT || 3000);
const ENV_GEMINI = process.env.GEMINI_API_KEY || '';

keystore.load();
pronounce.load();

/* ---------- keepalive: ping ourselves so the free instance stays warm ---------- */
const SELF_URL = process.env.SELF_URL || '';
setInterval(() => {
  const target = SELF_URL || ('http://127.0.0.1:' + PORT + '/healthz');
  fetch(target, { signal: AbortSignal.timeout(20000) }).catch(() => {});
}, 10 * 60e3).unref();

/* ---------- text cache (same text + voice + style + provider) ---------- */
const cache = new Map();
const CACHE_MAX = Number(process.env.CACHE_MAX || 200);
function cacheKey(o) {
  return crypto.createHash('sha256').update([o.provider, o.voice, o.style || '', o.text].join('|')).digest('hex');
}
function cacheGet(k) {
  const v = cache.get(k);
  if (!v) return null;
  if (Date.now() - v.at > 24 * 3600e3) { cache.delete(k); return null; }
  return v;
}
function cachePut(k, value) {
  cache.set(k, { ...value, at: Date.now() });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/* ---------- team log (memory only; export/import encrypted) ---------- */
const teamLog = [];
const LOG_MAX = Number(process.env.LOG_MAX || 500);
function logAdd(entry) {
  teamLog.unshift({ ...entry, ts: new Date().toISOString() });
  if (teamLog.length > LOG_MAX) teamLog.pop();
}

/* ---------- per-key daily usage ---------- */
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT || 10);
const usage = new Map();
function today() { return new Date().toISOString().slice(0, 10); }
function usageKey(id) { return today() + '|' + id; }
function usageGet(id) { return usage.get(usageKey(id)) || 0; }
function usageInc(id) { usage.set(usageKey(id), usageGet(id) + 1); }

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
function putWav(buf, mime) {
  const id = crypto.randomBytes(9).toString('hex');
  wavStore.set(id, { buf, mime: mime || 'audio/wav', at: Date.now() });
  return id;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of wavStore) if (now - v.at > 15 * 60e3) wavStore.delete(k);
}, 60e3).unref();

/* ---------- key pools ---------- */
function keysFor(provider, clientKey) {
  const list = [];
  if (clientKey) {
    // مفتاح العضو بيستخدم لوحده: مفيش رجوع تلقائي لمفتاح السيرفر، عشان النتيجة متبقاش مضللة
    return [{ id: 'client', label: 'مفتاح العضو (من متصفحه)', secret: String(clientKey), env: true }];
  }
  if (provider === 'gemini' && ENV_GEMINI) list.push({ id: 'env', label: 'المفتاح الأساسي (السيرفر)', secret: ENV_GEMINI, env: true });
  for (const k of keystore.pool(provider)) list.push({ id: k.id, label: k.label, secret: k.secret, env: false });
  return list;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cooldownMs(err) {
  const m = /retry in ([0-9]+)h([0-9]+)m/.exec(String(err && err.message));
  if (m) return (Number(m[1]) * 60 + Number(m[2]) + 5) * 60e3;
  return 60 * 60e3;
}

async function withKeys(provider, fn, clientKey) {
  const def = PROVIDERS[provider];
  if (!def) throw providerError(400, 'مزود غير معروف', 'unknown');
  if (def.available === false) throw providerError(400, def.note, def.label);
  const keys = keysFor(provider, clientKey);
  if (!keys.length) {
    const err = new Error('مفيش مفتاح للمزود ده. ضيفه من صفحة الإعدادات.');
    err.code = 'no_key';
    throw err;
  }
  let lastErr = null;
  for (const k of keys) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const out = await fn(k);
        usageInc(k.id);
        return { out, key: k };
      } catch (e) {
        lastErr = e;
        // حصة الدقيقة (RPM): نستنى ونحاول تاني بنفس المفتاح
        if (e.code === 'rate' && attempt < 2) {
          await sleep(attempt === 0 ? 4500 : 10000);
          continue;
        }
        if (e.code === 'quota' || e.code === 'auth' || e.code === 'rate') {
          if (!k.env) keystore.cooldown(k.id, cooldownMs(e), e.message);
          break;
        }
        throw e;
      }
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
  if (code === 'quota') return { code, message: 'الحصة اليومية خلصت على كل المفاتيح المتاحة لهذا المزود. جرب بكرة (الحصة المجانية من جوجل ١٠ طلبات في اليوم لكل مفتاح) أو ضيف مفتاح تاني من الإعدادات.', detail: e.message };
  if (code === 'rate') return { code, message: 'المزود رفض الطلب مؤقتًا (حد الطلبات في الدقيقة). استنى دقيقة وجرب تاني، أو قلّل عدد المشاهد في المرة.', detail: e.message };
  if (code === 'auth') return { code, message: 'المفتاح مرفوض من المزود. راجع المفتاح في الإعدادات.', detail: e.message };
  if (code === 'bad_request') return { code, message: 'المزود رفض الطلب: ' + e.message, detail: e.message };
  return { code, message: e.message || 'فشل التوليد', detail: e.message };
}

/* ---------- generation ---------- */
async function synthOne({ provider, voice, style, text, clientKey }) {
  const def = PROVIDERS[provider];
  const { out, key } = await withKeys(provider, (k) => def.synth({ secret: k.secret, text, voice, style }), clientKey);
  return { out, keyLabel: key.label };
}

async function generate({ provider, voice, style, text, clientKey }) {
  const ck = cacheKey({ provider, voice, style, text });
  const hit = cacheGet(ck);
  if (hit) return { ...hit.value, cached: true };
  const out = await generateUncached({ provider, voice, style, text, clientKey });
  cachePut(ck, { value: out });
  return out;
}

async function generateUncached({ provider, voice, style, text, clientKey }) {
  const chunks = texttools.chunkText(text, CHUNK_CHARS);
  const wavs = [];
  const mp3s = [];
  let kind = null;
  for (const chunk of chunks) {
    const { out, keyLabel } = await synthOne({ provider, voice, style, text: chunk, clientKey });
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
    realism: realism.available(),
    maxChars: MAX_CHARS,
    chunkChars: CHUNK_CHARS,
    maxScenes: Number(process.env.MAX_SCENES || 8),
    sceneConcurrency: Number(process.env.SCENE_CONCURRENCY || 2),
    cues: true,
    tempo: { min: 0.9, max: 1.1, default: 1 },
    model: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
    providers: providerList(),
    envKey: Boolean(ENV_GEMINI)
  });
});

router.post('/api/script', async (req, res) => {
  const started = Date.now();
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x').split(',')[0].trim();
  if (!rateOk(ip)) return res.status(429).json({ error: 'تجاوزت حد التوليد المسموح في الساعة.' });
  const body = req.body || {};
  const provider = String(body.provider || 'gemini');
  const voice = String(body.voice || '');
  const style = typeof body.style === 'string' ? body.style.trim().slice(0, 200) : '';
  const member = String(body.member || '').slice(0, 40);
  const realismWanted = body.realism !== false;
  const clientKey = body.key ? String(body.key) : '';
  const scenes = String(body.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, Number(process.env.MAX_SCENES || 8));
  if (!scenes.length) return res.status(400).json({ error: 'اكتب سطر لكل مشهد.' });
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(voice)) return res.status(400).json({ error: 'اختر صوتاً صالحاً.' });
  const totalChars = scenes.join(' ').length;
  if (totalChars > MAX_CHARS * 4) return res.status(400).json({ error: 'السكريبت طويل أوي.' });

  const results = new Array(scenes.length);
  const conc = Math.max(1, Math.min(Number(process.env.SCENE_CONCURRENCY || 2), scenes.length));
  const tempo = Number(body.tempo) || 1;
  let next = 0;
  const failures = [];
  async function worker() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= scenes.length) return;
      const line = scenes[i];
      const applied = pronounce.apply(line);
      try {
        const gen = await generate({ provider, voice, style, text: applied.text, clientKey });
        const encoded = gen.kind === 'wav' ? await audio.wavToMp3(gen.audio) : null;
        const mp3 = gen.kind === 'wav' ? encoded.mp3 : gen.audio;
        let finalMp3 = mp3;
        let loudness = null;
        if (realismWanted && realism.available()) {
          try {
            const enh = await realism.enhanceToTarget(gen.kind === 'wav' ? gen.audio : mp3, gen.kind === 'wav' ? 'wav' : 'mp3', { tempo });
            finalMp3 = enh.mp3;
            loudness = enh.measured;
          } catch (e) { finalMp3 = mp3; }
        }
        // مدة حقيقية من الصوت النهائي (مش تقدير من حجم الملف) + كيوبات من مواضع الكلام الحقيقية
        let seconds = null;
        try { seconds = await measure.duration(finalMp3, 'mp3'); } catch (e) { seconds = null; }
        if (seconds == null) seconds = encoded ? encoded.seconds : Math.round((finalMp3.length * 8) / 96 * 10) / 10;
        let cues = [];
        try {
          const seg = await measure.speechSegments(finalMp3, 'mp3');
          let dips = [];
          try { dips = await measure.energyDips(finalMp3, 'mp3'); } catch (e2) { dips = []; }
          cues = timing.buildCues(line, seg.segments, seg.total || seconds, dips);
        } catch (e) {
          cues = timing.buildCues(line, [], seconds);
        }
        const file = 'scene-' + String(i + 1).padStart(2, '0') + '.mp3';
        results[i] = { index: i + 1, file, text: line, spoken: applied.text, seconds, cues, mp3: finalMp3.toString('base64'), loudness };
        logAdd({ member, provider, voice, chars: applied.text.length, seconds, cached: Boolean(gen.cached), scene: i + 1 });
      } catch (e) {
        failures.push({ scene: i + 1, message: describeError(e).message });
      }
    }
  }
  await Promise.all(Array.from({ length: conc }, () => worker()));
  if (failures.length) {
    failures.sort((a, b) => a.scene - b.scene);
    return res.status(502).json({
      error: 'وقف عند المشهد ' + failures[0].scene + ': ' + failures[0].message,
      scenesDone: results.filter(Boolean).map((r) => ({ index: r.index, file: r.file })),
      failed: failures
    });
  }
  const out = [];
  let cursor = 0;
  for (const r of results) {
    r.start = Math.round(cursor * 1000) / 1000;
    cursor += r.seconds;
    r.end = Math.round(cursor * 1000) / 1000;
    // كيوبات بوقت مطلق على التايم لاين كله
    r.cues = (r.cues || []).map((c) => ({
      start: Math.round((r.start + c.start) * 1000) / 1000,
      end: Math.round((r.start + c.end) * 1000) / 1000,
      text: c.text
    }));
    out.push(r);
  }
  res.json({
    scenes: out,
    total: Math.round(cursor * 1000) / 1000,
    ms: Date.now() - started,
    timeline: out.map((o) => ({ scene: o.index, file: o.file, start: o.start, end: o.end, duration: o.seconds, text: o.text }))
  });
});

router.get('/api/log', (req, res) => {
  const limit = Math.min(Number(req.query.limit || 50), 200);
  res.json({ count: teamLog.length, entries: teamLog.slice(0, limit) });
});

router.get('/api/log/export', (req, res) => {
  try {
    const key = crypto.createHash('sha256').update(String(process.env.KEY_SECRET || 'sawt-local')).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(teamLog), 'utf8')), cipher.final()]);
    res.json({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') });
  } catch (e) {
    res.status(500).json({ error: 'تعذر التصدير' });
  }
});

router.post('/api/log/import', (req, res) => {
  try {
    const p = req.body || {};
    const key = crypto.createHash('sha256').update(String(process.env.KEY_SECRET || 'sawt-local')).digest();
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(p.iv, 'base64'));
    d.setAuthTag(Buffer.from(p.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(p.data, 'base64')), d.final()]);
    const rows = JSON.parse(plain.toString('utf8'));
    if (Array.isArray(rows)) {
      teamLog.length = 0;
      rows.slice(0, LOG_MAX).forEach((r) => teamLog.push(r));
    }
    res.json({ ok: true, count: teamLog.length });
  } catch (e) {
    res.status(400).json({ ok: false, error: 'النسخة مش صالحة' });
  }
});

router.get('/api/pronunciation', (req, res) => {
  res.json({ dictionary: pronounce.all(), builtin: Object.keys(pronounce.BUILTIN) });
});

router.post('/api/pronunciation', (req, res) => {
  try {
    const { word, replacement } = req.body || {};
    res.json({ ok: true, custom: pronounce.add(word, replacement) });
  } catch (e) {
    res.status(400).json({ error: 'اكتب الكلمة والبديل' });
  }
});

router.delete('/api/pronunciation/:word', (req, res) => {
  res.json({ ok: true, custom: pronounce.remove(req.params.word) });
});

router.post('/api/pronunciation/preview', (req, res) => {
  const text = String((req.body || {}).text || '');
  res.json(pronounce.apply(text));
});

router.get('/api/keys', (req, res) => {
  const keys = keystore.listPublic();
  for (const list of Object.values(keys)) {
    for (const k of list) {
      k.usedToday = usageGet(k.id);
      k.dailyLimit = DAILY_LIMIT;
      k.remainingToday = Math.max(0, DAILY_LIMIT - k.usedToday);
    }
  }
  res.json({ envGemini: Boolean(ENV_GEMINI), envUsedToday: usageGet('env'), dailyLimit: DAILY_LIMIT, keys, cacheSize: cache.size });
});

router.post('/api/providers/:id/test', async (req, res) => {
  const clientKey = (req.body || {}).key ? String(req.body.key) : '';
  const id = String(req.params.id);
  const def = PROVIDERS[id];
  if (!def || def.available === false) return res.status(400).json({ ok: false, error: 'مزود غير متاح' });
  const started = Date.now();
  try {
    const r = await withKeys(id, (k) => def.listVoices(k.secret), clientKey);
    res.json({ ok: true, ms: Date.now() - started, voices: (r.out || []).length, keyLabel: r.key.label });
  } catch (e) {
    const d = describeError(e);
    res.status(200).json({ ok: false, ms: Date.now() - started, error: d.message, code: d.code });
  }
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
  const clientKey = req.get('x-provider-key') ? String(req.get('x-provider-key')) : '';
  const def = PROVIDERS[provider];
  if (!def) return res.status(400).json({ error: 'مزود غير معروف' });
  if (def.available === false) return res.json({ provider, count: 0, voices: [], note: def.note });
  try {
    const voices = await withKeys(provider, (k) => def.listVoices(k.secret), clientKey);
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

  const applied = pronounce.apply(text);
  const spoken = applied.text;
  const tempo = Number(body.tempo) || 1;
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
      const out = await generate({ provider, voice, style, text: spoken, clientKey: t.key ? String(t.key) : '' });
      const encoded = out.kind === 'wav' ? await audio.wavToMp3(out.audio) : null;
      const mp3 = out.kind === 'wav' ? encoded.mp3 : out.audio;
      const seconds = encoded ? Math.round(encoded.seconds * 10) / 10 : null;
      const wavId = out.kind === 'wav' ? putWav(out.audio) : null;
      let finalMp3 = mp3;
      let originalId = null;
      let loudness = null;
      if (body.realism !== false && realism.available()) {
        try {
          const enh = await realism.enhanceToTarget(out.kind === 'wav' ? out.audio : mp3, out.kind === 'wav' ? 'wav' : 'mp3', { tempo });
          originalId = putWav(mp3, 'audio/mpeg');
          finalMp3 = enh.mp3;
          loudness = enh.measured;
        } catch (e) {
          finalMp3 = mp3;
        }
      }

      logAdd({
        member: String(body.member || '').slice(0, 40),
        provider,
        voice,
        chars: spoken.length,
        seconds,
        cached: Boolean(out.cached)
      });

      // مدة حقيقية من الملف النهائي + كيوبات من مواضع الكلام الحقيقية
      let realSeconds = seconds;
      try { realSeconds = await measure.duration(finalMp3, 'mp3'); } catch (e) { /* نكمل بالمدة المعروفة */ }
      let cues = [];
      try {
        const seg = await measure.speechSegments(finalMp3, 'mp3');
        let dips = [];
        try { dips = await measure.energyDips(finalMp3, 'mp3'); } catch (e2) { dips = []; }
        cues = timing.buildCues(text, seg.segments, seg.total || realSeconds, dips);
      } catch (e) {
        cues = timing.buildCues(text, [], realSeconds);
      }

      results.push({
        provider,
        voice,
        ok: true,
        mp3: finalMp3.toString('base64'),
        bytes: finalMp3.length,
        seconds: realSeconds,
        cues,
        wavId,
        originalAudioId: originalId,
        loudness,
        chunks: out.chunks,
        keyLabel: out.keyLabel,
        cached: Boolean(out.cached)
      });
    } catch (e) {
      const d = describeError(e);
      results.push({ provider, voice, ok: false, error: d.message, code: d.code, detail: d.detail });
    }
  }

  const anyOk = results.some((r) => r.ok);
  const payload = { results, ms: Date.now() - started, chars: text.length, spoken, pronunciationApplied: applied.applied };
  if (results.length === 1 && results[0].ok) Object.assign(payload, results[0]);
  res.status(anyOk ? 200 : 502).json(payload);
});

router.get('/api/audio/:id.wav', (req, res) => {
  const item = wavStore.get(req.params.id);
  if (!item) return res.status(404).type('text/plain').send('expired');
  res.type(item.mime || 'audio/wav').send(item.buf);
});

router.get('/api/audio/:id.mp3', (req, res) => {
  const item = wavStore.get(req.params.id);
  if (!item) return res.status(404).type('text/plain').send('expired');
  res.type(item.mime || 'audio/mpeg').send(item.buf);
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
