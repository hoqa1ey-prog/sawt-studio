'use strict';

const $ = (id) => document.getElementById(id);
const AR = new Intl.NumberFormat('ar-EG');
const STORE_HIST = 'sawt.history.v1';

const APPROVED = {
  'ar-eg-advisor-6': 'دكتور ٣٢ — واثق',
  'ar-eg-podcaster-3': 'مذيع بودكاست ٤٥ — عميق',
  'ar-eg-storyteller-2': 'راوي ٣٩ — دافي',
  'ar-eg-storyteller-4': 'راوية ٣٨ — مباشرة'
};

const state = {
  info: null,
  providers: [],
  voices: {},          // provider -> list
  history: [],
  cmpTargets: [],
  current: null
};

/* ---------------- helpers ---------------- */
const fmtChars = (n) => AR.format(n) + ' حرف';
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  $('errorText').textContent = msg;
  $('errorCard').hidden = false;
}
function clearError() { $('errorCard').hidden = true; }

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

function providerLabel(id) {
  const p = state.providers.find((x) => x.id === id);
  return p ? p.label : id;
}

/* ---------------- tabs ---------------- */
function showTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== 'panel-' + name;
  if (name === 'settings') { loadKeys(); renderFreeKeys(); loadPronunciation(); loadLog(); }
  if (name === 'help') renderProviderHelp();
}
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.tab');
  if (b) showTab(b.dataset.tab);
});

/* ---------------- info + providers ---------------- */
async function fetchJson(url, tries) {
  let lastErr = null;
  for (let i = 0; i < (tries || 3); i += 1) {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
  }
  throw lastErr || new Error('network');
}

async function loadInfo() {
  const j = await fetchJson('api/info', 4);
  state.info = j;
  state.allProviders = j.providers || [];
  state.providers = (j.providers || []).filter((p) => p.available !== false);
  const sel = $('provider');
  sel.innerHTML = '';
  const ksel = $('keyProvider');
  ksel.innerHTML = '';
  for (const p of state.providers) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label + (p.available === false ? ' (مش متاح عبر API)' : '');
    o.disabled = p.available === false;
    sel.appendChild(o);
    if (p.available !== false) {
      const k = document.createElement('option');
      k.value = p.id;
      k.textContent = p.label;
      ksel.appendChild(k);
    }
  }
  $('limitHint').textContent = 'الحد: ' + fmtChars(j.maxChars);
  $('footModel').textContent = j.model || '';
  sel.value = 'gemini';
  renderCmpTargets();
  await loadVoices('gemini');
  renderProviderNote();
}

function renderProviderNote() {
  const id = $('provider').value;
  const p = state.providers.find((x) => x.id === id);
  $('providerNote').textContent = p ? p.note : '';
}

async function loadVoices(provider) {
  const sel = $('voice');
  if (state.voices[provider]) { fillVoices(); return; }
  sel.innerHTML = '<option value="">جارٍ تحميل الأصوات…</option>';
  try {
    const key = await providerKey(provider);
    const headers = key ? { 'x-provider-key': key } : {};
    const r = await fetch('api/voices?provider=' + encodeURIComponent(provider), { headers });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'تعذر تحميل الأصوات');
    state.voices[provider] = j.voices || [];
    fillVoices();
    if (j.note) $('voiceMeta').textContent = j.note;
  } catch (e) {
    state.voices[provider] = [];
    sel.innerHTML = '<option value="">تعذر تحميل الأصوات</option>';
    $('voiceMeta').textContent = e.message;
  }
}

function voiceOptionLabel(v) {
  if (APPROVED[v.id]) return '⭐ ' + APPROVED[v.id] + ' (' + v.name + ')';
  const bits = [v.name];
  if (v.gender) bits.push(v.gender === 'male' ? 'رجالي' : v.gender === 'female' ? 'نسائي' : v.gender);
  return bits.join(' — ');
}

function fillVoices() {
  const provider = $('provider').value;
  const list = state.voices[provider] || [];
  const q = ($('voiceFilter').value || '').trim().toLowerCase();
  const approvedOnly = $('approvedOnly') && $('approvedOnly').checked && provider === 'gemini';
  let filtered = list.filter((v) => !q || [v.name, v.id, v.gender, v.pitch, v.accent, v.description].join(' ').toLowerCase().includes(q));
  if (approvedOnly) filtered = filtered.filter((v) => APPROVED[v.id]);
  if (provider === 'gemini') {
    filtered = filtered.slice().sort((a, b) => (APPROVED[b.id] ? 1 : 0) - (APPROVED[a.id] ? 1 : 0));
  }
  const sel = $('voice');
  sel.innerHTML = '';
  if (!filtered.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = list.length ? 'مفيش صوت مطابق للبحث' : 'مفيش أصوات متاحة';
    sel.appendChild(o);
    $('voiceMeta').textContent = '—';
    return;
  }
  for (const v of filtered) {
    const o = document.createElement('option');
    o.value = v.id;
    o.textContent = voiceOptionLabel(v);
    sel.appendChild(o);
  }
  sel.value = filtered[0].id;
  showVoiceMeta(filtered[0]);
}

function showVoiceMeta(v) {
  const parts = [];
  if (v.accent) parts.push(v.accent);
  if (v.description) parts.push(v.description);
  $('voiceMeta').textContent = parts.length ? parts.join(' · ') : '—';
}

/* ---------------- generation ---------------- */
function updateCounter() {
  const n = $('text').value.length;
  $('counter').textContent = fmtChars(n);
  $('counter').style.color = state.info && n > state.info.maxChars ? 'var(--error)' : '';
}

function setBusy(btn, busy, label) {
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.textContent = label || 'بيولّد…';
    btn.disabled = true;
  } else {
    btn.textContent = btn.dataset.label || btn.textContent;
    btn.disabled = false;
  }
}

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

async function generate() {
  clearError();
  const text = $('text').value.trim();
  const provider = $('provider').value;
  const voice = $('voice').value;
  const style = $('style').value;
  if (!text) return toast('اكتب النص الأول.');
  if (state.info && text.length > state.info.maxChars) return toast('النص أطول من الحد.');
  if (!voice) return toast('اختار صوت.');

  const btn = $('generate');
  setBusy(btn, true);
  $('genStatus').textContent = 'بيولّد… لو النص طويل بيتقسم تلقائيًا.';
  try {
    const r = await fetch('api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, member: localStorage.getItem(LS_MEMBER) || '', provider, voice, style, tempo: Number(($('tempo') || {}).value) || 1, realism: $('realism').checked, targets: [{ provider, voice, key: await providerKey(provider) }] })
    });
    const j = await r.json();
    if (!r.ok || !j.results || !j.results[0] || !j.results[0].ok) {
      throw new Error(j.error || (j.results && j.results[0] && j.results[0].error) || 'فشل التوليد');
    }
    const res = j.results[0];
    const blob = b64ToBlob(res.mp3, 'audio/mpeg');
    const url = URL.createObjectURL(blob);
    const voiceName = ($('voice').selectedOptions[0] || {}).textContent || res.voice;
    const filename = 'sawt-' + stamp() + '.mp3';
    $('player').src = url;
    $('downloadMp3').href = url;
    $('downloadMp3').download = filename;
    if (res.wavId) {
      $('downloadWav').href = 'api/audio/' + res.wavId + '.wav';
      $('downloadWav').download = filename.replace('.mp3', '.wav');
      $('downloadWav').hidden = false;
    } else {
      $('downloadWav').hidden = true;
    }
    $('resultMeta').textContent = [
      voiceName,
      providerLabel(res.provider),
      res.seconds ? res.seconds + ' ث' : null,
      Math.round(res.bytes / 1024) + ' ك.ب',
      res.chunks > 1 ? res.chunks + ' أجزاء' : null,
      res.keyLabel ? 'مفتاح: ' + res.keyLabel : null,
      (j.pronunciationApplied && j.pronunciationApplied.length) ? 'نطق: ' + j.pronunciationApplied.join('، ') : null
    ].filter(Boolean).join(' · ');
    if (res.originalAudioId) {
      $('playerBefore').src = 'api/audio/' + res.originalAudioId + '.mp3';
      $('playerAfter').src = url;
      $('abBox').hidden = false;
      $('loudness').textContent = res.loudness
        ? 'بعد التحسين: ' + res.loudness.input_i + ' LUFS (الهدف −14) · الذروة ' + res.loudness.input_tp + ' dBTP (الحد −1.5)'
        : '';
    } else {
      $('abBox').hidden = true;
    }
    $('resultCard').hidden = false;
    $('player').play().catch(() => {});
    state.current = { url, filename };
    addHistory({ text, provider: res.provider, voice: res.voice, voiceName, style, seconds: res.seconds, bytes: res.bytes, filename, wavId: res.wavId });
    $('genStatus').textContent = 'تم في ' + (j.ms / 1000).toFixed(1) + ' ثانية.';
  } catch (e) {
    toast(e.message || 'فشل التوليد.');
    $('genStatus').textContent = '';
  } finally {
    setBusy(btn, false);
  }
}

/* ---------------- history / projects ---------------- */
function loadHistory() {
  try {
    state.history = JSON.parse(localStorage.getItem(STORE_HIST) || '[]');
  } catch (e) { state.history = []; }
  renderHistory();
}

function saveHistory() {
  try { localStorage.setItem(STORE_HIST, JSON.stringify(state.history.slice(0, 20))); } catch (e) { /* ignore */ }
}

function addHistory(entry) {
  state.history.unshift({ ...entry, id: Date.now() + '-' + Math.random().toString(16).slice(2, 6), at: new Date().toISOString() });
  saveHistory();
  renderHistory();
}

function renderHistory() {
  const ul = $('history');
  ul.innerHTML = '';
  if (!state.history.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'لسه مفيش حاجة محفوظة.';
    ul.appendChild(li);
    return;
  }
  for (const h of state.history) {
    const li = document.createElement('li');
    const left = document.createElement('div');
    left.className = 'txt';
    left.innerHTML = '<div>' + esc(h.text.slice(0, 110)) + (h.text.length > 110 ? '…' : '') + '</div>' +
      '<div class="meta">' + esc([h.voiceName, providerLabel(h.provider), h.seconds ? h.seconds + ' ث' : null, new Date(h.at).toLocaleString('ar-EG')].filter(Boolean).join(' · ')) + '</div>';
    const right = document.createElement('div');
    right.className = 'row';
    right.style.margin = '0';
    const restore = document.createElement('button');
    restore.className = 'chip';
    restore.textContent = 'استرجاع';
    restore.onclick = () => {
      $('text').value = h.text;
      updateCounter();
      if (h.provider) { $('provider').value = h.provider; renderProviderNote(); loadVoices(h.provider).then(() => { $('voice').value = h.voice; }); }
      if (h.style) $('style').value = h.style;
      showTab('gen');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
    const again = document.createElement('button');
    again.className = 'chip';
    again.textContent = 'توليد تاني';
    again.onclick = () => {
      $('text').value = h.text; updateCounter();
      $('provider').value = h.provider; renderProviderNote();
      loadVoices(h.provider).then(() => { $('voice').value = h.voice; generate(); });
      showTab('gen');
    };
    right.appendChild(restore);
    right.appendChild(again);
    li.appendChild(left);
    li.appendChild(right);
    ul.appendChild(li);
  }
}

/* ---------------- compare ---------------- */
function addCmpTarget(initial) {
  if (state.cmpTargets.length >= 4) return;
  state.cmpTargets.push(initial || { provider: 'gemini', voice: '' });
  renderCmpTargets();
}

function renderCmpTargets() {
  const box = $('cmpTargets');
  box.innerHTML = '';
  state.cmpTargets.forEach((t, idx) => {
    const row = document.createElement('div');
    row.className = 'cmp-row';
    const psel = document.createElement('select');
    for (const p of state.providers) {
      if (p.available === false) continue;
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.label;
      psel.appendChild(o);
    }
    psel.value = t.provider;
    const vsel = document.createElement('select');
    const fill = (list) => {
      vsel.innerHTML = '';
      for (const v of list) {
        const o = document.createElement('option');
        o.value = v.id;
        o.textContent = voiceOptionLabel(v);
        vsel.appendChild(o);
      }
      if (t.voice) vsel.value = t.voice;
    };
    const ensure = () => {
      if (state.voices[t.provider]) { fill(state.voices[t.provider]); return; }
      vsel.innerHTML = '<option value="">جارٍ التحميل…</option>';
      fetch('api/voices?provider=' + encodeURIComponent(t.provider)).then((r) => r.json()).then((j) => {
        state.voices[t.provider] = j.voices || [];
        fill(state.voices[t.provider]);
      }).catch(() => { vsel.innerHTML = '<option value="">تعذر</option>'; });
    };
    psel.onchange = () => { t.provider = psel.value; t.voice = ''; ensure(); };
    vsel.onchange = () => { t.voice = vsel.value; };
    ensure();
    const del = document.createElement('button');
    del.className = 'chip';
    del.textContent = 'حذف';
    del.onclick = () => { state.cmpTargets.splice(idx, 1); renderCmpTargets(); };
    row.appendChild(psel);
    row.appendChild(vsel);
    row.appendChild(del);
    box.appendChild(row);
  });
}

async function runCompare() {
  const text = $('cmpText').value.trim();
  if (!text) return;
  const targets = [];
  for (const t of state.cmpTargets.filter((x) => x.voice)) {
    targets.push({ provider: t.provider, voice: t.voice, key: await providerKey(t.provider) });
  }
  if (!targets.length) { $('cmpStatus').textContent = 'اختار صوت واحد على الأقل.'; return; }
  const btn = $('cmpGo');
  setBusy(btn, true, 'بيقارن…');
  $('cmpStatus').textContent = '';
  $('cmpError').hidden = true;
  try {
    const r = await fetch('api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, targets, style: $('style').value })
    });
    const j = await r.json();
    const list = $('cmpList');
    list.innerHTML = '';
    for (const res of j.results || []) {
      const card = document.createElement('div');
      card.className = 'cmp-card';
      if (res.ok) {
        const blob = b64ToBlob(res.mp3, 'audio/mpeg');
        const url = URL.createObjectURL(blob);
        const voiceName = res.voice;
        card.innerHTML = '<div class="cmp-title">' + esc(providerLabel(res.provider)) + ' — ' + esc(voiceName) + '</div>';
        const a = document.createElement('audio');
        a.controls = true;
        a.src = url;
        card.appendChild(a);
        const meta = document.createElement('div');
        meta.className = 'small';
        meta.textContent = [res.seconds ? res.seconds + ' ث' : null, Math.round(res.bytes / 1024) + ' ك.ب', res.keyLabel ? 'مفتاح: ' + res.keyLabel : null].filter(Boolean).join(' · ');
        card.appendChild(meta);
        const dl = document.createElement('a');
        dl.href = url;
        dl.download = 'sawt-cmp-' + res.voice + '-' + stamp() + '.mp3';
        dl.className = 'primary ghost';
        dl.textContent = 'تنزيل MP3';
        card.appendChild(dl);
      } else {
        card.innerHTML = '<div class="cmp-title">' + esc(providerLabel(res.provider)) + ' — ' + esc(res.voice) + '</div><p class="error">' + esc(res.error) + '</p>';
      }
      list.appendChild(card);
    }
    $('cmpResults').hidden = false;
  } catch (e) {
    $('cmpErrorText').textContent = e.message || 'فشل';
    $('cmpError').hidden = false;
  } finally {
    setBusy(btn, false);
  }
}

/* ---------------- member + local key vault ---------------- */
const LS_MEMBER = 'sawt.member';
const LS_KEYS = 'sawt.keys.v1';
const LS_TESTED = 'sawt.tested.v1';

const vault = { code: '', cryptoKey: null };

function b64(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))); }
function unb64(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }

async function deriveKey(code) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('sawt-studio-v1'), iterations: 150000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptText(text) {
  if (!vault.cryptoKey) throw new Error('حط كود العضو الأول في الإعدادات.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vault.cryptoKey, new TextEncoder().encode(text));
  return { iv: b64(iv), ct: b64(ct) };
}

async function decryptText(ivB64, ctB64) {
  if (!vault.cryptoKey) return '';
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(ivB64) },
      vault.cryptoKey,
      unb64(ctB64)
    );
    return new TextDecoder().decode(pt);
  } catch (e) {
    return '';
  }
}

function readKeys() {
  try { return JSON.parse(localStorage.getItem(LS_KEYS) || '{}'); } catch (e) { return {}; }
}
function writeKeys(obj) { localStorage.setItem(LS_KEYS, JSON.stringify(obj)); }

function readTested() {
  try { return JSON.parse(localStorage.getItem(LS_TESTED) || '{}'); } catch (e) { return {}; }
}
function writeTested(obj) { localStorage.setItem(LS_TESTED, JSON.stringify(obj)); }

async function providerKey(provider) {
  const entry = (readKeys()[provider] || [])[0];
  if (!entry) return '';
  return decryptText(entry.iv, entry.ct);
}

async function initMember() {
  vault.code = localStorage.getItem(LS_MEMBER) || '';
  $('memberCode').value = vault.code;
  if (vault.code) {
    vault.cryptoKey = await deriveKey(vault.code);
    $('memberStatus').textContent = 'الكود محفوظ في المتصفح ده.';
  } else {
    $('memberStatus').textContent = 'مفيش كود محفوظ — المفاتيح مش هتتخزن لحد ما تحطه.';
  }
}

async function saveMember() {
  const code = $('memberCode').value.trim();
  if (code.length < 4) { $('memberStatus').textContent = 'الكود لازم ٤ حروف على الأقل.'; return; }
  localStorage.setItem(LS_MEMBER, code);
  vault.code = code;
  vault.cryptoKey = await deriveKey(code);
  $('memberStatus').textContent = 'اتحفظ. أي مفاتيح قديمة اتخزنت بكود تاني مش هتتقرأ.';
  loadKeys();
}

function testBadge(entry) {
  if (!entry || !entry.state) return '<span class="badge warn">متجربش</span>';
  if (entry.state === 'ok') return '<span class="badge ok">متجرب ' + esc(entry.at || '') + '</span>';
  return '<span class="badge bad">مرفوض</span>';
}

async function loadKeys() {
  const keys = readKeys();
  const tested = readTested();
  const box = $('keysList');
  box.innerHTML = '';
  let any = false;
  for (const p of state.providers) {
    const list = keys[p.id] || [];
    const head = document.createElement('div');
    head.className = 'key-row';
    head.innerHTML = '<span><strong>' + esc(p.label) + '</strong> ' + testBadge(tested[p.id]) +
      '</span><span class="small">' + (list.length ? list.length + ' مفتاح' : 'مفيش مفاتيح') + '</span>';
    box.appendChild(head);
    for (const k of list) {
      any = true;
      const row = document.createElement('div');
      row.className = 'key-row';
      row.innerHTML = '<span>' + esc(k.label) + ' <span class="small">(' + esc(k.hint) + ')</span></span>';
      const test = document.createElement('button');
      test.className = 'chip';
      test.textContent = 'اختبر المفتاح';
      test.onclick = () => testKey(p.id, k);
      const del = document.createElement('button');
      del.className = 'chip';
      del.textContent = 'حذف';
      del.onclick = () => {
        const all = readKeys();
        all[p.id] = (all[p.id] || []).filter((x) => x.id !== k.id);
        writeKeys(all);
        loadKeys();
      };
      const right = document.createElement('span');
      right.className = 'row';
      right.style.margin = '0';
      right.appendChild(test);
      right.appendChild(del);
      row.appendChild(right);
      box.appendChild(row);
    }
  }
  if (!any) {
    const p = document.createElement('p');
    p.className = 'small';
    p.textContent = 'مفيش مفاتيح في المتصفح. المفتاح الأساسي لـGemini على السيرفر شغال افتراضيًا.';
    box.appendChild(p);
  }
}

async function addKey() {
  const provider = $('keyProvider').value;
  const label = $('keyLabel').value.trim() || 'مفتاح';
  const secret = $('keySecret').value.trim();
  if (!secret) { $('keyStatus').textContent = 'الصق المفتاح الأول.'; return; }
  if (!vault.cryptoKey) { $('keyStatus').textContent = 'حط كود العضو الأول فوق.'; return; }
  const { iv, ct } = await encryptText(secret);
  const all = readKeys();
  if (!all[provider]) all[provider] = [];
  all[provider].push({
    id: Math.random().toString(16).slice(2, 10),
    label,
    hint: secret.slice(0, 4) + '••••' + secret.slice(-4),
    iv,
    ct
  });
  writeKeys(all);
  $('keySecret').value = '';
  $('keyLabel').value = '';
  $('keyStatus').textContent = 'اتحفظ مشفّر في المتصفح.';
  state.voices[provider] = null;
  loadKeys();
  if ($('provider').value === provider) loadVoices(provider);
}

async function testKey(provider, entry) {
  $('keyStatus').textContent = 'بيختبر ' + provider + '…';
  const key = await decryptText(entry.iv, entry.ct);
  if (!key) { $('keyStatus').textContent = 'تعذر فك تشفير المفتاح — الكود مختلف؟'; return; }
  try {
    const r = await fetch('api/providers/' + encodeURIComponent(provider) + '/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key })
    });
    const j = await r.json();
    const tested = readTested();
    if (j.ok) {
      tested[provider] = { state: 'ok', at: new Date().toLocaleDateString('ar-EG') };
      writeTested(tested);
      $('keyStatus').textContent = 'المفتاح شغال — ' + j.voices + ' صوت متاح في ' + j.ms + ' مللي ثانية.';
      state.voices[provider] = null;
      loadKeys();
    } else {
      tested[provider] = { state: 'fail', at: new Date().toLocaleDateString('ar-EG') };
      writeTested(tested);
      $('keyStatus').textContent = 'المفتاح مش شغال: ' + (j.error || 'سبب غير معروف');
      loadKeys();
    }
  } catch (e) {
    $('keyStatus').textContent = 'تعذر الاختبار: ' + e.message;
  }
}

const FREE_KEYS = [
  {
    id: 'gemini',
    title: 'Google Gemini (AI Studio)',
    steps: [
      'افتح aistudio.google.com/apikey وادخل بحساب Google عادي (بدون كارت).',
      'دوس Create API key وانسخ المفتاح.',
      'الصقه هنا في الإعدادات واختار المزود Google Gemini TTS.',
      'كل مفتاح مجاني بيدي ١٠ طلبات توليد صوت في اليوم، وبيرجع نص الليل بتوقيت المحيط الهادي.'
    ],
    url: 'https://aistudio.google.com/apikey'
  },
  {
    id: 'elevenlabs',
    title: 'ElevenLabs',
    steps: [
      'اعمل حساب مجاني على elevenlabs.io (الخطة Free: ١٠ آلاف كريدت في الشهر).',
      'من Settings → API Keys اعمل مفتاح وانسخه.',
      'الصقه هنا واختار ElevenLabs، وبعدها دوس «اختبر المفتاح».'
    ],
    url: 'https://elevenlabs.io/app/settings/api-keys'
  },
  {
    id: 'fish',
    title: 'Fish Audio',
    steps: [
      'اعمل حساب على fish.audio وافتح صفحة API.',
      'اعمل مفتاح وانسخه والصقه هنا.',
      'لو الحصة المجانية خلصت، الأداة هتقولك وتنقل لمفتاح تاني.'
    ],
    url: 'https://fish.audio/go-api/'
  },
  {
    id: 'openai',
    title: 'OpenAI (مدفوع بالاستخدام — اختياري)',
    steps: [
      'مفيش حصة مجانية للتوليد الصوتي في OpenAI، فمش جزء من «مجاني».',
      'لو عندك مفتاح متاح، ضيفه واختار OpenAI TTS.'
    ],
    url: 'https://platform.openai.com/api-keys'
  }
];

async function loadLog() {
  try {
    const j = await fetchJson('api/log?limit=25', 2);
    const box = $('logList');
    box.innerHTML = '';
    if (!j.entries || !j.entries.length) {
      const p = document.createElement('p');
      p.className = 'small';
      p.textContent = 'مفيش توليدات مسجلة بعد.';
      box.appendChild(p);
      return;
    }
    for (const e of j.entries) {
      const row = document.createElement('div');
      row.className = 'key-row';
      row.innerHTML = '<span>' + esc(e.member || 'بدون كود') + ' · ' + esc(providerLabel(e.provider)) + ' · ' + esc(e.voice) +
        '</span><span class="small">' + esc((e.chars || 0) + ' حرف · ' + (e.seconds || '?') + ' ث · ' + new Date(e.ts).toLocaleString('ar-EG')) + (e.cached ? ' · من الكاش' : '') + '</span>';
      box.appendChild(row);
    }
    $('logStatus').textContent = 'إجمالي ' + j.count + ' توليد.';
  } catch (e) {
    $('logStatus').textContent = 'تعذر تحميل السجل.';
  }
}

async function exportLog() {
  const r = await fetch('api/log/export');
  const j = await r.json();
  if (!r.ok) { $('logStatus').textContent = j.error || 'تعذر'; return; }
  $('logBlob').hidden = false;
  $('logBlob').value = JSON.stringify(j);
  $('logStatus').textContent = 'انسخ النص ده واحتفظ بيه.';
}

async function importLog() {
  const raw = $('logBlob').value.trim();
  if (!raw) { $('logStatus').textContent = 'الصق النسخة الأول.'; return; }
  try {
    const r = await fetch('api/log/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
    const j = await r.json();
    $('logStatus').textContent = j.ok ? 'اتسترجع: ' + j.count + ' توليد.' : (j.error || 'فشل');
    if (j.ok) loadLog();
  } catch (e) {
    $('logStatus').textContent = 'النسخة مش صالحة.';
  }
}

async function loadPronunciation() {
  try {
    const j = await fetchJson('api/pronunciation', 2);
    const box = $('prList');
    box.innerHTML = '';
    for (const [word, repl] of Object.entries(j.dictionary || {})) {
      const row = document.createElement('div');
      row.className = 'key-row';
      const builtin = (j.builtin || []).includes(word);
      row.innerHTML = '<span>' + esc(word) + ' → ' + esc(repl) + (builtin ? ' <span class="badge">أساسي</span>' : '') + '</span>';
      if (!builtin) {
        const del = document.createElement('button');
        del.className = 'chip';
        del.textContent = 'حذف';
        del.onclick = async () => {
          await fetch('api/pronunciation/' + encodeURIComponent(word), { method: 'DELETE' });
          loadPronunciation();
        };
        row.appendChild(del);
      }
      box.appendChild(row);
    }
  } catch (e) { /* ignore */ }
}

async function addPronunciation() {
  const word = $('prWord').value.trim();
  const replacement = $('prRepl').value.trim();
  if (!word || !replacement) { $('prStatus').textContent = 'اكتب الكلمة والبديل.'; return; }
  const r = await fetch('api/pronunciation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ word, replacement })
  });
  if (r.ok) {
    $('prStatus').textContent = 'اتضاف.';
    $('prWord').value = '';
    $('prRepl').value = '';
    loadPronunciation();
  } else {
    $('prStatus').textContent = 'تعذر الإضافة.';
  }
}

function renderFreeKeys() {
  const box = $('freeKeys');
  if (!box) return;
  box.innerHTML = '';
  for (const p of FREE_KEYS) {
    const d = document.createElement('div');
    d.className = 'help-row';
    d.innerHTML = '<strong>' + esc(p.title) + '</strong><ol class="steps">' +
      p.steps.map((s) => '<li>' + esc(s) + '</li>').join('') +
      '</ol><div class="small"><a href="' + esc(p.url) + '" target="_blank" rel="noreferrer">' + esc(p.url) + '</a></div>';
    box.appendChild(d);
  }
}

/* ---------------- text helpers ---------------- */
async function tashkeel() {
  const text = $('text').value.trim();
  if (!text) return toast('اكتب النص الأول.');
  $('helperNote').textContent = 'بيشكّل…';
  try {
    const r = await fetch('api/tashkeel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'فشل التشكيل');
    $('text').value = j.text;
    updateCounter();
    $('helperNote').textContent = 'اتشكّل.';
  } catch (e) {
    $('helperNote').textContent = e.message;
  }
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

function numbersToWords() {
  const src = $('text').value;
  const out = src.replace(/(\d+)/g, (m) => {
    const n = Number(m);
    if (!Number.isFinite(n) || m.length > 12) return m;
    return numToWords(n);
  });
  $('text').value = out;
  updateCounter();
  $('helperNote').textContent = 'الأرقام اتحولت لكلام.';
}

function renderProviderHelp() {
  const box = $('providerHelp');
  box.innerHTML = '';
  for (const p of (state.allProviders || state.providers)) {
    const d = document.createElement('div');
    d.className = 'help-row';
    d.innerHTML = '<strong>' + esc(p.label) + '</strong><div class="small">' + esc(p.note || '') + '</div>' +
      (p.keyUrl ? '<div class="small">مفتاح: <a href="' + esc(p.keyUrl) + '" target="_blank" rel="noreferrer">' + esc(p.keyUrl) + '</a></div>' : '');
    box.appendChild(d);
  }
}


/* ---------------- script / scenes ---------------- */
function srtTime(sec) {
  const t = Math.max(0, Number(sec) || 0);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.round((t - Math.floor(t)) * 1000);
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  return pad(h) + ':' + pad(m) + ':' + pad(s) + ',' + pad(ms, 3);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function sceneBlob(scene) {
  return b64ToBlob(scene.mp3, 'audio/mpeg');
}

const LS_SCRIPTQ = 'sawt.scriptQueue.v1';

function saveScriptQueue(text) {
  try { localStorage.setItem(LS_SCRIPTQ, JSON.stringify({ text, at: Date.now() })); } catch (e) { /* ignore */ }
}

function readScriptQueue() {
  try { return JSON.parse(localStorage.getItem(LS_SCRIPTQ) || 'null'); } catch (e) { return null; }
}

function clearScriptQueue() {
  try { localStorage.removeItem(LS_SCRIPTQ); } catch (e) { /* ignore */ }
}

function isNetError(e) {
  return Boolean(e) && (e.name === 'TypeError' || e.name === 'AbortError' || navigator.onLine === false);
}

async function runScript() {
  const raw = $('scriptText').value.trim();
  const provider = $('provider').value;
  const voice = $('voice').value;
  const style = $('style').value;
  if (!raw) return toast('اكتب سطر لكل مشهد.');
  if (!voice) return toast('اختار صوت من تبويب «توليد» الأول.');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 8) return toast('الحد الأقصى ٨ مشاهد في المرة.');
  $('scriptError').hidden = true;
  const btn = $('scriptGo');
  setBusy(btn, true);
  $('scriptStatus').textContent = 'بيولّد ' + lines.length + ' مشهد… كل مشهد طلب لوحده، فاستنى شوية.';
  try {
    const r = await fetch('api/script', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: raw,
        member: localStorage.getItem(LS_MEMBER) || '',
        provider,
        voice,
        style,
        tempo: Number(($('tempo') || {}).value) || 1,
        realism: $('realism').checked,
        key: await providerKey(provider)
      })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'فشل توليد المشاهد');
    state.script = j;
    clearScriptQueue();
    renderScript(j);
    $('scriptStatus').textContent = 'خلص: ' + j.scenes.length + ' مشهد · ' + j.total + ' ث كلام · ' + (j.ms / 1000).toFixed(1) + ' ث توليد.';
  } catch (e) {
    if (isNetError(e)) {
      saveScriptQueue(raw);
      $('scriptErrorText').textContent = 'النت قطع والسكريبت محفوظ في المتصفح. لما النت يرجع اضغط «ولّد المشاهد» تاني وهيكمّل من الأول.';
      $('scriptStatus').textContent = '';
    } else {
      $('scriptErrorText').textContent = e.message || 'فشل توليد المشاهد.';
      $('scriptStatus').textContent = '';
    }
    $('scriptError').hidden = false;
  } finally {
    setBusy(btn, false);
  }
}

function renderScript(j) {
  const box = $('scriptList');
  box.innerHTML = '';
  for (const sc of j.scenes) {
    const row = document.createElement('div');
    row.className = 'help-row';
    const url = URL.createObjectURL(sceneBlob(sc));
    row.innerHTML = '<strong>' + esc(sc.file) + '</strong> <span class="small">' + sc.seconds + ' ث · ' +
      sc.start + '→' + sc.end + ' ث</span>' +
      (sc.loudness ? ' <span class="small">' + sc.loudness.input_i + ' LUFS</span>' : '') +
      '<div class="small">' + esc(sc.text) + '</div>' +
      (sc.spoken && sc.spoken !== sc.text ? '<div class="small">نطق: ' + esc(sc.spoken) + '</div>' : '');
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = url;
    audio.style.width = '100%';
    audio.style.marginTop = '6px';
    const dl = document.createElement('a');
    dl.href = url;
    dl.download = sc.file;
    dl.className = 'chip';
    dl.textContent = 'تنزيل ' + sc.file;
    dl.style.display = 'inline-block';
    dl.style.marginTop = '6px';
    row.appendChild(audio);
    row.appendChild(dl);
    box.appendChild(row);
  }
  $('scriptResult').hidden = false;
}

function downloadAllScenes() {
  const j = state.script;
  if (!j || !j.scenes || !j.scenes.length) return toast('مفيش مشاهد متولدة.');
  j.scenes.forEach((sc, i) => {
    setTimeout(() => downloadBlob(sceneBlob(sc), sc.file), i * 350);
  });
}

function downloadTimeline() {
  const j = state.script;
  if (!j || !j.timeline) return toast('مفيش تايم لاين.');
  const body = JSON.stringify({ total: j.total, scenes: j.timeline }, null, 2);
  downloadBlob(new Blob([body], { type: 'application/json' }), 'timeline-' + stamp() + '.json');
}

function downloadSrt() {
  const j = state.script;
  if (!j || !j.scenes || !j.scenes.length) return toast('مفيش مشاهد متولدة.');
  // الكيوبات جاية من السيرفر بتوقيتات مقاسة من الصوت نفسه (مواضع الكلام الحقيقية)
  const cues = [];
  for (const sc of j.scenes) {
    if (Array.isArray(sc.cues) && sc.cues.length) {
      for (const c of sc.cues) cues.push({ start: c.start, end: c.end, text: c.text });
    } else {
      cues.push({ start: sc.start, end: sc.end, text: sc.text });
    }
  }
  cues.sort((a, b) => a.start - b.start);
  const lines = cues.map((c, i) => String(i + 1) + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + c.text + '\n');
  downloadBlob(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }), 'sawt-' + stamp() + '.srt');
}

/* ---------------- wiring ---------------- */
$('text').addEventListener('input', updateCounter);
$('voiceFilter').addEventListener('input', fillVoices);
$('provider').addEventListener('change', () => {
  renderProviderNote();
  loadVoices($('provider').value);
});
$('voice').addEventListener('change', () => {
  const list = state.voices[$('provider').value] || [];
  const v = list.find((x) => x.id === $('voice').value);
  if (v) showVoiceMeta(v);
});
$('generate').addEventListener('click', generate);
$('btnTashkeel').addEventListener('click', tashkeel);
$('btnNumbers').addEventListener('click', numbersToWords);
$('btnClear').addEventListener('click', () => { $('text').value = ''; updateCounter(); $('helperNote').textContent = ''; });
$('btnClearHistory').addEventListener('click', () => { state.history = []; saveHistory(); renderHistory(); });
$('cmpAdd').addEventListener('click', () => addCmpTarget());
$('cmpGo').addEventListener('click', runCompare);
$('keyAdd').addEventListener('click', addKey);
$('saveMember').addEventListener('click', saveMember);
$('prAdd').addEventListener('click', addPronunciation);
$('logRefresh').addEventListener('click', loadLog);
$('scriptGo').addEventListener('click', runScript);
$('dlAll').addEventListener('click', downloadAllScenes);
$('dlTimeline').addEventListener('click', downloadTimeline);
$('dlSrt').addEventListener('click', downloadSrt);
$('logExport').addEventListener('click', exportLog);
$('logImportBtn').addEventListener('click', importLog);
$('approvedOnly').addEventListener('change', fillVoices);
loadHistory();
initMember().then(loadKeys);
renderFreeKeys();
addCmpTarget();
updateCounter();
loadInfo().catch((e) => toast('تعذر الاتصال بالسيرفر: ' + e.message));


/* ---------------- offline tolerance ---------------- */
(function initOffline() {
  const q = readScriptQueue();
  if (q && q.text) {
    $('scriptText').value = q.text;
    $('scriptStatus').textContent = 'فيه سكريبت محفوظ من آخر مرة النت قطع — اضغط «ولّد المشاهد» تكمّل.';
  }
  window.addEventListener('offline', () => {
    if ($('scriptText').value.trim()) saveScriptQueue($('scriptText').value.trim());
    $('scriptStatus').textContent = 'النت قطع — النص محفوظ، وكمّل لما يرجع.';
    $('genStatus').textContent = 'النت قطع — النص في الصندوق مش هيضيع.';
  });
  window.addEventListener('online', () => {
    $('scriptStatus').textContent = 'النت رجع — اضغط «ولّد المشاهد» تكمّل.';
    $('genStatus').textContent = '';
  });
  $('scriptText').addEventListener('input', () => {
    if (readScriptQueue()) clearScriptQueue();
  });
})();
