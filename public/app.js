'use strict';

const $ = (id) => document.getElementById(id);
const state = { voices: [], maxChars: 1500, history: [], seq: 0 };

const AR = new Intl.NumberFormat('ar-EG');

function fmtChars(n) {
  return AR.format(n) + ' حرف';
}

function toastError(msg) {
  $('errorText').textContent = msg;
  $('errorCard').hidden = false;
}

function clearError() {
  $('errorCard').hidden = true;
}

function fillVoices() {
  const sel = $('voice');
  const q = ($('voiceFilter').value || '').trim().toLowerCase();
  const list = state.voices.filter((v) => {
    if (!q) return true;
    return [v.name, v.id, v.gender, v.pitch, v.accent, v.description].join(' ').toLowerCase().includes(q);
  });
  sel.innerHTML = '';
  if (!list.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = state.voices.length ? 'مفيش صوت مطابق للبحث' : 'مفيش أصوات متاحة';
    sel.appendChild(o);
    return;
  }
  for (const v of list) {
    const o = document.createElement('option');
    o.value = v.id;
    const bits = [v.name];
    if (v.gender) bits.push(v.gender === 'male' ? 'رجالي' : v.gender === 'female' ? 'نسائي' : v.gender);
    o.textContent = bits.join(' — ');
    sel.appendChild(o);
  }
  const first = list[0];
  sel.value = first.id;
  showVoiceMeta(first);
}

function showVoiceMeta(v) {
  const parts = [];
  if (v.accent) parts.push(v.accent);
  if (v.pitch) parts.push('نبرة ' + v.pitch);
  if (v.description) parts.push(v.description);
  $('voiceMeta').textContent = parts.length ? parts.join(' · ') : '—';
}

async function loadInfo() {
  try {
    const r = await fetch('api/info');
    const j = await r.json();
    state.maxChars = j.maxChars || 1500;
    $('engineBadge').textContent = 'المحرك: ' + (j.model || '—');
    $('footModel').textContent = j.model || '';
    $('limitHint').textContent = 'الحد: ' + fmtChars(state.maxChars);
    if (!j.key) toastError('المفتاح مش مضبوط على السيرفر — التوليد مش هيشتغل لحد ما يتضبط.');
  } catch (e) {
    toastError('تعذر الاتصال بالسيرفر.');
  }
}

async function loadVoices() {
  try {
    const r = await fetch('api/voices');
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'خطأ');
    state.voices = j.voices || [];
    fillVoices();
    $('limitHint').textContent = 'الحد: ' + fmtChars(state.maxChars) + ' · ' + AR.format(state.voices.length) + ' صوت';
  } catch (e) {
    $('voice').innerHTML = '<option value="">تعذر تحميل الأصوات</option>';
    toastError('تعذر تحميل قائمة الأصوات: ' + e.message);
  }
}

function updateCounter() {
  const n = $('text').value.length;
  $('counter').textContent = fmtChars(n);
  $('counter').style.color = n > state.maxChars ? 'var(--error)' : '';
}

function addHistory(entry) {
  state.history.unshift(entry);
  if (state.history.length > 8) {
    const dropped = state.history.pop();
    if (dropped && dropped.url) URL.revokeObjectURL(dropped.url);
  }
  const ul = $('history');
  ul.innerHTML = '';
  if (!state.history.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'لسه مفيش توليد.';
    ul.appendChild(li);
    return;
  }
  for (const h of state.history) {
    const li = document.createElement('li');
    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.textContent = h.text.length > 90 ? h.text.slice(0, 90) + '…' : h.text;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = h.voice + ' · ' + h.time + ' · ' + h.seconds + ' ث';
    const a = document.createElement('a');
    a.href = h.url;
    a.download = h.filename;
    a.textContent = 'تنزيل MP3';
    const play = document.createElement('button');
    play.className = 'primary ghost';
    play.style.padding = '6px 12px';
    play.textContent = 'تشغيل';
    play.onclick = () => {
      $('player').src = h.url;
      $('resultCard').hidden = false;
      $('player').play();
    };
    const left = document.createElement('div');
    left.appendChild(txt);
    left.appendChild(meta);
    const right = document.createElement('div');
    right.className = 'row';
    right.style.marginTop = '0';
    right.appendChild(play);
    right.appendChild(a);
    li.appendChild(left);
    li.appendChild(right);
    ul.appendChild(li);
  }
}

async function generate() {
  clearError();
  const text = $('text').value.trim();
  const voice = $('voice').value;
  const style = $('style').value;
  if (!text) return toastError('اكتب النص الأول.');
  if (text.length > state.maxChars) return toastError('النص أطول من الحد (' + fmtChars(state.maxChars) + ').');
  if (!voice) return toastError('اختر صوتاً.');

  const btn = $('generate');
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'بيولّد…';
  try {
    const r = await fetch('api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice, style })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'فشل التوليد');
    const bin = atob(j.mp3);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    const voiceName = ($('voice').selectedOptions[0] || {}).textContent || j.voice;
    const stamp = new Date();
    const filename = 'sawt-' + stamp.toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.mp3';

    $('player').src = url;
    $('download').href = url;
    $('download').download = filename;
    $('resultCard').hidden = false;
    $('resultMeta').textContent = voiceName + ' · ' + j.seconds + ' ث · ' + Math.round(j.bytes / 1024) + ' ك.ب';
    $('player').play().catch(() => {});

    state.seq += 1;
    addHistory({
      id: state.seq,
      text,
      voice: voiceName,
      time: stamp.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }),
      seconds: j.seconds,
      url,
      filename
    });
  } catch (e) {
    toastError(e.message || 'فشل التوليد.');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

$('text').addEventListener('input', updateCounter);
$('voiceFilter').addEventListener('input', fillVoices);
$('voice').addEventListener('change', () => {
  const v = state.voices.find((x) => x.id === $('voice').value);
  if (v) showVoiceMeta(v);
});
$('generate').addEventListener('click', generate);

loadInfo().then(loadVoices);
updateCounter();
