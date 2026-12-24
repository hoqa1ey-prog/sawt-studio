'use strict';

const express = require('express');
const path = require('path');
let lameReady = null;
function getLame() {
  if (!lameReady) lameReady = import('@breezystack/lamejs');
  return lameReady;
}

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
const ACCESS = (process.env.ACCESS_PATH || 'sawt').replace(/^\/+|\/+$/g, '');
const MAX_CHARS = Number(process.env.MAX_CHARS || 1500);
const PER_IP_LIMIT = Number(process.env.PER_IP_LIMIT || 25);
const PORT = Number(process.env.PORT || 3000);

if (!API_KEY) console.warn('[sawt] GEMINI_API_KEY غير مضبوط — التوليد مش هيشتغل.');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
app.get('/healthz', (req, res) => res.json({ ok: true, model: MODEL, key: Boolean(API_KEY) }));

/* ---------- rate limit (in-memory, per IP, sliding hour) ---------- */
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

/* ---------- voices (cached 6h) ---------- */
let voiceCache = { at: 0, list: null };

async function fetchVoices() {
  const out = [];
  let token = null;
  let guard = 0;
  do {
    const u = new URL(API_BASE + '/voices');
    u.searchParams.set('language_code', 'ar-EG');
    u.searchParams.set('page_size', '1000');
    if (token) u.searchParams.set('page_token', token);
    const r = await fetch(u, { headers: { 'x-goog-api-key': API_KEY } });
    const txt = await r.text();
    if (!r.ok) throw new Error('voices_' + r.status + ': ' + txt.slice(0, 300));
    const j = JSON.parse(txt);
    for (const v of j.voices || []) {
      const id = v.id || v.name || v.voice_id || '';
      out.push({
        id: String(id).replace(/^voices\//, ''),
        name: v.display_name || v.displayName || String(id).replace(/^voices\//, ''),
        gender: v.gender || '',
        pitch: v.pitch || '',
        accent: v.accent || '',
        description: v.description || ''
      });
    }
    token = j.next_page_token || j.nextPageToken || null;
    guard += 1;
  } while (token && guard < 6);
  return out;
}

/* ---------- wav -> mp3 ---------- */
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

async function wavToMp3(wav) {
  const parsed = parseWav(wav);
  if (!parsed || parsed.fmt.bits !== 16) return null;
  const { fmt, data } = parsed;
  const ab = wav.buffer.slice(wav.byteOffset + data.start, wav.byteOffset + data.start + data.size);
  const pcm = new Int16Array(ab);
  const channels = fmt.channels === 2 ? 2 : 1;
  const { Mp3Encoder } = await getLame();
  const enc = new Mp3Encoder(channels, fmt.sampleRate, 64);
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
  return { mp3: Buffer.concat(parts), seconds: pcm.length / channels / fmt.sampleRate };
}

/* ---------- app routes (only under the secret path) ---------- */
const router = express.Router();
router.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h' }));

router.get('/api/info', async (req, res) => {
  res.json({ model: MODEL, maxChars: MAX_CHARS, key: Boolean(API_KEY), voices: voiceCache.list ? voiceCache.list.length : null });
});

router.get('/api/voices', async (req, res) => {
  try {
    if (!API_KEY) return res.status(500).json({ error: 'المفتاح غير مضبوط على السيرفر' });
    if (!voiceCache.list || Date.now() - voiceCache.at > 6 * 3600e3) {
      voiceCache = { at: Date.now(), list: await fetchVoices() };
    }
    res.json({ count: voiceCache.list.length, voices: voiceCache.list });
  } catch (e) {
    res.status(502).json({ error: 'تعذر تحميل قائمة الأصوات من Gemini', detail: String(e.message || e).slice(0, 300) });
  }
});

router.post('/api/tts', async (req, res) => {
  const started = Date.now();
  try {
    if (!API_KEY) return res.status(500).json({ error: 'المفتاح غير مضبوط على السيرفر' });
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x').split(',')[0].trim();
    if (!rateOk(ip)) return res.status(429).json({ error: 'تجاوزت حد التوليد المسموح في الساعة. جرب بعد شوية.' });

    const body = req.body || {};
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const voice = typeof body.voice === 'string' ? body.voice.trim() : '';
    const style = typeof body.style === 'string' ? body.style.trim().slice(0, 200) : '';

    if (!text) return res.status(400).json({ error: 'اكتب النص الأول.' });
    if (text.length > MAX_CHARS) return res.status(400).json({ error: 'النص أطول من الحد (' + MAX_CHARS + ' حرف).' });
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(voice)) return res.status(400).json({ error: 'اختر صوتاً صالحاً.' });

    const item = { type: 'text', text };
    if (style) item.annotations = [{ type: 'speech_metadata', style }];
    const payload = {
      model: MODEL,
      input: [{ type: 'user_input', content: [item] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice }] }
    };

    const r = await fetch(API_BASE + '/interactions', {
      method: 'POST',
      headers: { 'x-goog-api-key': API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const raw = await r.text();
    if (!r.ok) {
      let msg = 'Gemini رفض الطلب (' + r.status + ')';
      try {
        const j = JSON.parse(raw);
        const m = j.error && j.error.message ? j.error.message : raw.slice(0, 300);
        msg += ': ' + m;
      } catch (_) {
        msg += ': ' + raw.slice(0, 300);
      }
      return res.status(502).json({ error: msg });
    }

    let audio = null;
    try {
      const j = JSON.parse(raw);
      const steps = j.steps || [];
      for (const st of steps) {
        if (st.type && st.type !== 'model_output') continue;
        for (const c of st.content || []) {
          if (c.type === 'audio' && c.data) audio = c.data;
        }
      }
      if (!audio && j.output_audio && j.output_audio.data) audio = j.output_audio.data;
    } catch (e) {
      return res.status(502).json({ error: 'رد Gemini مش مفهوم.' });
    }
    if (!audio) return res.status(502).json({ error: 'Gemini رجّع رد بدون صوت.' });

    const wav = Buffer.from(audio, 'base64');
    const encoded = await wavToMp3(wav);
    if (!encoded || !encoded.mp3.length) return res.status(502).json({ error: 'تعذر تحويل الصوت إلى MP3.' });

    res.json({
      mp3: encoded.mp3.toString('base64'),
      bytes: encoded.mp3.length,
      seconds: Math.round(encoded.seconds * 10) / 10,
      chars: text.length,
      voice,
      model: MODEL,
      ms: Date.now() - started
    });
  } catch (e) {
    res.status(500).json({ error: 'خطأ غير متوقع', detail: String(e.message || e).slice(0, 300) });
  }
});

app.use('/' + ACCESS, router);
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

if (require.main === module) {
  app.listen(PORT, () => console.log('[sawt] listening on ' + PORT + ' path=/' + ACCESS + ' model=' + MODEL));
}

module.exports = { app, wavToMp3, parseWav };
