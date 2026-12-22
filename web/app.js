'use strict';

const OWNER = 'krajan121';
const STUDIO = 'voice';
const STORAGE = 'voice-storage';
const WORKFLOW = 'dialog-parallel.yml';
const API = 'https://api.github.com';
const IDLE_MS = 30 * 60 * 1000;
const MAX_SAMPLE_BYTES = 25 * 1024 * 1024;
const MAX_TEXT = 600;
const MAX_REF_TEXT = 300;
const NAME_RE = /^[a-z0-9_-]{1,32}$/;
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const FILE_RE = /^[A-Za-z0-9_-]+\.(wav|mp3|m4a|mp4)$/;
const TXT_RE = /^[A-Za-z0-9_-]+\.txt$/;
const LABEL = { queued: 'Antre', running: 'Berjalan', completed: 'Selesai', failed: 'Gagal' };

// Token hanya ada di variabel ini (memori). Tidak pernah ditulis ke storage browser.
let token = null;
let idleTimer = null;
let pollTimer = null;
let voices = [];
const objectUrls = [];
// Terpisah dari objectUrls: showResults mencabut objectUrls, pemutar sampel tidak boleh ikut mati.
const sampleUrls = new Map();
// Isi transkrip sampel yang sudah diunduh, kunci: sha berkas .txt. Hanya di memori, dikosongkan saat keluar.
const transcriptCache = new Map();
let draft = loadDraft();
let active = loadActive();

const $ = (id) => document.getElementById(id);

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'value') n.value = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v === true) n.setAttribute(k, '');
      else if (v !== false && v != null) n.setAttribute(k, String(v));
    }
  }
  for (const kid of kids) if (kid != null) n.append(kid);
  return n;
}

function say(text, kind) {
  const m = $('msg');
  m.textContent = text || '';
  m.className = kind || '';
}
const showErr = (e) => say('Gagal: ' + e.message, 'err');

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function gh(path, opts) {
  const o = opts || {};
  if (!token) throw new ApiError(401, 'Belum masuk');
  bumpIdle();
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: o.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, {
    method: o.method || 'GET',
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    cache: 'no-store'
  });
  if (!res.ok) {
    let m = '';
    try { m = (await res.json()).message || ''; } catch (_) { /* abaikan */ }
    throw new ApiError(res.status, m || ('HTTP ' + res.status));
  }
  if (o.raw) return res;
  if (res.status === 204) return null;
  return res.json();
}

const cpath = (p) => p.split('/').map(encodeURIComponent).join('/');
const contentsUrl = (repo, path) => '/repos/' + OWNER + '/' + repo + '/contents/' + cpath(path);

async function listDir(repo, path) {
  try {
    const r = await gh(contentsUrl(repo, path));
    return Array.isArray(r) ? r : [];
  } catch (e) {
    if (e.status === 404) return [];
    throw e;
  }
}
async function getSha(repo, path) {
  try {
    const r = await gh(contentsUrl(repo, path));
    return Array.isArray(r) ? null : r.sha;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}
async function putFile(repo, path, b64, message) {
  const sha = await getSha(repo, path);
  const body = { message, content: b64 };
  if (sha) body.sha = sha;
  return gh(contentsUrl(repo, path), { method: 'PUT', body });
}
async function deleteTree(repo, path) {
  const items = await listDir(repo, path);
  for (const it of items) {
    if (it.type === 'dir') await deleteTree(repo, it.path);
    else await gh(contentsUrl(repo, it.path), { method: 'DELETE', body: { message: 'Hapus ' + it.path, sha: it.sha } });
  }
}
async function fetchBlob(repo, path, type) {
  const res = await gh(contentsUrl(repo, path), { raw: true });
  return new Blob([await res.blob()], { type });
}

function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const textToB64 = (s) => toB64(new TextEncoder().encode(s));

// ---------- sesi ----------
function bumpIdle() {
  if (!token) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => logout('Keluar otomatis karena tidak ada aktivitas. Token dihapus dari memori.'), IDLE_MS);
}

async function login() {
  const val = $('token').value.trim();
  $('token').value = '';
  if (!val) { say('Masukkan token dulu.', 'err'); return; }
  token = val;
  try {
    const st = await gh('/repos/' + OWNER + '/' + STORAGE);
    await gh('/repos/' + OWNER + '/' + STUDIO);
    $('login').hidden = true;
    $('app').hidden = false;
    $('logout').hidden = false;
    bumpIdle();
    say(st.permissions && st.permissions.push === false ? 'Peringatan: token tampaknya tidak punya izin tulis di repo storage.' : '', 'err');
    await refreshVoices();
    renderAll();
    if (active) track();
  } catch (e) {
    token = null;
    say('Token ditolak atau tidak punya akses ke kedua repo (' + e.message + ').', 'err');
  }
}

function logout(reason) {
  token = null;
  clearTimeout(idleTimer);
  clearInterval(pollTimer);
  objectUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  sampleUrls.forEach((u) => URL.revokeObjectURL(u));
  sampleUrls.clear();
  transcriptCache.clear();
  $('voiceList').replaceChildren();
  $('speakers').replaceChildren();
  $('app').hidden = true;
  $('login').hidden = false;
  $('logout').hidden = true;
  $('results').replaceChildren();
  $('status').replaceChildren();
  say(reason || 'Sudah keluar. Token dihapus dari memori.');
}

// ---------- draf (tanpa token) ----------
// refFrom: path sampel yang transkripnya sudah pernah dicoba diisi otomatis (supaya yang sengaja dikosongkan tidak diisi ulang).
function defaultDraft() {
  return { speakers: [{ name: 'ayah', voice: '', refText: '', refFrom: '' }], lines: [{ speaker: 'ayah', text: '', pause: 400 }], ref: 8, ts: 10, cfg: 2 };
}
function loadDraft() {
  try {
    const d = JSON.parse(localStorage.getItem('vds.draft') || 'null');
    if (d && Array.isArray(d.speakers) && Array.isArray(d.lines)) {
      const num = (v, f) => (Number.isFinite(Number(v)) ? Number(v) : f);
      return {
        speakers: d.speakers.slice(0, 3).map((s) => ({ name: String(s.name || ''), voice: String(s.voice || ''), refText: String(s.refText || '').slice(0, MAX_REF_TEXT), refFrom: String(s.refFrom || '') })),
        lines: d.lines.slice(0, 20).map((l) => ({ speaker: String(l.speaker || ''), text: String(l.text || ''), pause: num(l.pause, 400) })),
        ref: num(d.ref, 8), ts: num(d.ts, 10), cfg: num(d.cfg, 2)
      };
    }
  } catch (_) { /* abaikan */ }
  return defaultDraft();
}
function saveDraft() { try { localStorage.setItem('vds.draft', JSON.stringify(draft)); } catch (_) { /* abaikan */ } }
function loadActive() {
  try { return JSON.parse(localStorage.getItem('vds.active') || 'null'); } catch (_) { return null; }
}
function saveActive() {
  try {
    if (active) localStorage.setItem('vds.active', JSON.stringify(active));
    else localStorage.removeItem('vds.active');
  } catch (_) { /* abaikan */ }
}

const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();

// ---------- transkrip sampel (berkas pendamping voices/<nama>.txt) ----------
function baseName(file) {
  return file.replace(/\.[^./]+$/, '');
}
function txtPath(audioPath) {
  return audioPath.replace(/\.[^./]+$/, '.txt');
}

async function readTranscript(v) {
  if (!v || !v.tx) return '';
  if (transcriptCache.has(v.tx.sha)) return transcriptCache.get(v.tx.sha);
  const res = await gh(contentsUrl(STORAGE, v.tx.path), { raw: true });
  const t = normText(await res.text()).slice(0, MAX_REF_TEXT);
  transcriptCache.set(v.tx.sha, t);
  return t;
}

// Simpan (t tidak kosong) atau hapus (t kosong) transkrip milik sampel v.
async function saveTranscript(v, t) {
  if (t) {
    await putFile(STORAGE, txtPath(v.path), textToB64(t + '\n'), 'Simpan transkrip ' + v.name);
  } else if (v.tx) {
    await gh(contentsUrl(STORAGE, v.tx.path), { method: 'DELETE', body: { message: 'Hapus ' + v.tx.path, sha: v.tx.sha } });
  }
}

// Isi kolom transkrip karakter dari berkas tersimpan, kecuali pengguna sudah mengubah sampel atau mengisinya sendiri.
async function autofillTranscript(s, rt, v) {
  try {
    const t = await readTranscript(v);
    if (!t || s.voice !== v.path || s.refText) return;
    s.refText = t;
    rt.value = t;
    saveDraft();
    say('Transkrip sampel ' + v.name + ' dimuat dari storage.');
  } catch (e) { showErr(e); }
}

// ---------- editor ----------
function renderAll() {
  renderSpeakers();
  renderLines();
  $('ref').value = draft.ref;
  $('ts').value = draft.ts;
  $('cfg').value = draft.cfg;
}

function renderSpeakers() {
  const box = $('speakers');
  box.replaceChildren();
  draft.speakers.forEach((s, i) => {
    const name = el('input', { type: 'text', maxlength: 32, placeholder: 'nama, mis. ayah', 'aria-label': 'Nama karakter ' + (i + 1) });
    name.value = s.name;
    name.addEventListener('input', () => {
      const old = s.name;
      s.name = name.value.toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (name.value !== s.name) name.value = s.name;
      draft.lines.forEach((l) => { if (l.speaker === old) l.speaker = s.name; });
      saveDraft();
      renderLines();
    });
    const sel = el('select', { 'aria-label': 'Sampel suara karakter ' + (i + 1) });
    sel.append(el('option', { value: '', text: '- pilih sampel -' }));
    voices.forEach((v) => sel.append(el('option', { value: v.path, text: v.name })));
    sel.value = s.voice;
    const slot = el('div', { class: 'slot' });
    const play = el('button', { type: 'button', class: 'fit', text: 'Putar', 'aria-label': 'Putar sampel karakter ' + (i + 1) });
    play.disabled = !sel.value;
    play.addEventListener('click', async () => {
      const path = sel.value;
      const v = voices.find((x) => x.path === path);
      if (!v) return;
      await playSample(v, slot, play, () => sel.value === path);
      play.disabled = !sel.value;
    });
    sel.addEventListener('change', () => {
      const old = slot.querySelector('audio');
      if (old) { old.pause(); old.remove(); }
      play.disabled = !sel.value;
      const changed = s.voice !== sel.value;
      s.voice = sel.value;
      if (changed) {
        const had = Boolean(s.refText);
        s.refText = '';
        rt.value = '';
        const nv = voices.find((x) => x.path === s.voice);
        s.refFrom = nv ? nv.path : '';
        if (nv && nv.tx) autofillTranscript(s, rt, nv);
        else if (had) say('Transkrip dikosongkan karena sampel suara diganti.');
      }
      saveDraft();
    });
    const rt = el('textarea', { rows: 2, maxlength: MAX_REF_TEXT, spellcheck: 'false', placeholder: 'Opsional. Ketik persis ucapan di sampel (sepanjang durasi referensi), akhiri dengan tanda baca.', 'aria-label': 'Transkrip sampel karakter ' + (i + 1) });
    rt.value = s.refText || '';
    rt.addEventListener('input', () => { s.refText = rt.value; saveDraft(); });
    // Sampel sudah dipilih tetapi transkrip tersimpannya belum pernah diisi ke karakter ini (mis. dari tempel naskah atau Narasi).
    const cur = voices.find((x) => x.path === s.voice);
    if (cur && s.refFrom !== cur.path) {
      s.refFrom = cur.path;
      saveDraft();
      if (!s.refText && cur.tx) autofillTranscript(s, rt, cur);
    }
    const del = el('button', {
      type: 'button', class: 'fit', text: 'Hapus', onclick: () => {
        draft.lines.forEach((l) => { if (l.speaker === s.name) l.speaker = ''; });
        draft.speakers.splice(i, 1);
        saveDraft();
        renderSpeakers();
        renderLines();
      }
    });
    box.append(el('div', { class: 'card' }, el('div', { class: 'row' }, name, del), el('div', { class: 'row' }, sel, play), slot, el('label', null, 'Transkrip sampel (mode kloning dengan transkrip)', rt)));
  });
}

function renderLines() {
  const box = $('lines');
  box.replaceChildren();
  draft.lines.forEach((l, i) => {
    const sel = el('select', { 'aria-label': 'Karakter baris ' + (i + 1) });
    sel.append(el('option', { value: '', text: '- karakter -' }));
    draft.speakers.filter((s) => s.name).forEach((s) => sel.append(el('option', { value: s.name, text: s.name })));
    sel.value = l.speaker;
    sel.addEventListener('change', () => { l.speaker = sel.value; saveDraft(); });
    const ta = el('textarea', { rows: 2, maxlength: MAX_TEXT, placeholder: 'Teks dialog (maks ' + MAX_TEXT + ' karakter)', 'aria-label': 'Teks baris ' + (i + 1) });
    ta.value = l.text;
    ta.addEventListener('input', () => { l.text = ta.value; saveDraft(); });
    const pause = el('input', { type: 'number', min: 0, max: 5000, step: 50, 'aria-label': 'Jeda setelah baris ' + (i + 1) + ' (ms)' });
    pause.value = l.pause;
    pause.addEventListener('input', () => { l.pause = Number(pause.value); saveDraft(); });
    const move = (d) => () => {
      const j = i + d;
      if (j < 0 || j >= draft.lines.length) return;
      [draft.lines[i], draft.lines[j]] = [draft.lines[j], draft.lines[i]];
      saveDraft();
      renderLines();
    };
    const remove = () => { draft.lines.splice(i, 1); saveDraft(); renderLines(); };
    box.append(el('div', { class: 'card' },
      el('div', { class: 'row' }, sel, el('label', null, 'Jeda (ms)', pause)),
      ta,
      el('button', { type: 'button', text: 'Naik', onclick: move(-1) }),
      el('button', { type: 'button', text: 'Turun', onclick: move(1) }),
      el('button', { type: 'button', text: 'Hapus', onclick: remove })
    ));
  });
}

function validate() {
  const errs = [];
  const names = draft.speakers.map((s) => s.name);
  if (draft.speakers.length < 1 || draft.speakers.length > 3) errs.push('Jumlah karakter harus 1-3.');
  draft.speakers.forEach((s, i) => {
    if (!NAME_RE.test(s.name)) errs.push('Karakter ' + (i + 1) + ': nama tidak valid.');
    if (!voices.some((v) => v.path === s.voice)) errs.push('Karakter "' + (s.name || (i + 1)) + '": pilih sampel suara.');
  });
  if (new Set(names).size !== names.length) errs.push('Nama karakter harus unik.');
  draft.speakers.forEach((s, i) => {
    if (normText(s.refText).length > MAX_REF_TEXT) errs.push('Karakter "' + (s.name || (i + 1)) + '": transkrip maks ' + MAX_REF_TEXT + ' karakter.');
  });
  if (draft.lines.length < 1 || draft.lines.length > 20) errs.push('Dialog harus 1-20 baris.');
  draft.lines.forEach((l, i) => {
    if (!l.speaker || !names.includes(l.speaker)) errs.push('Baris ' + (i + 1) + ': pilih karakter.');
    if (!l.text.replace(/\s+/g, ' ').trim()) errs.push('Baris ' + (i + 1) + ': teks kosong.');
    if (!Number.isInteger(l.pause) || l.pause < 0 || l.pause > 5000) errs.push('Baris ' + (i + 1) + ': jeda harus bilangan bulat 0-5000 ms.');
  });
  if (!Number.isInteger(draft.ref) || draft.ref < 3 || draft.ref > 20) errs.push('Durasi sampel referensi harus bilangan bulat 3-20.');
  if (!Number.isInteger(draft.ts) || draft.ts < 1 || draft.ts > 20) errs.push('Timesteps harus bilangan bulat 1-20.');
  if (!Number.isFinite(draft.cfg) || draft.cfg < 0 || draft.cfg > 5) errs.push('CFG harus 0-5.');
  return errs;
}

function buildInput() {
  const v = {};
  const rt = {};
  draft.speakers.forEach((s) => {
    v[s.name] = s.voice;
    const t = normText(s.refText);
    if (t) rt[s.name] = t;
  });
  const out = {
    language: 'id',
    ref_seconds: draft.ref,
    timesteps: draft.ts,
    cfg: Number(draft.cfg.toFixed(1)),
    voices: v,
    dialogue: draft.lines.map((l) => ({ speaker: l.speaker, text: l.text.replace(/\s+/g, ' ').trim(), pause_after_ms: l.pause }))
  };
  if (Object.keys(rt).length) out.ref_texts = rt;
  return out;
}

// ---------- render dan status ----------
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

async function startRender() {
  const errs = validate();
  if (errs.length) { say(errs.join('\n'), 'err'); return; }
  $('render').disabled = true;
  try {
    const jobId = 'web-' + stamp();
    say('Mengunggah naskah...');
    await putFile(STORAGE, 'jobs/' + jobId + '/input.json', textToB64(JSON.stringify(buildInput(), null, 2) + '\n'), 'Tambah job ' + jobId);
    const t0 = new Date(Date.now() - 10000).toISOString();
    say('Memicu workflow...');
    await gh('/repos/' + OWNER + '/' + STUDIO + '/actions/workflows/' + WORKFLOW + '/dispatches', {
      method: 'POST', body: { ref: 'main', inputs: { job_id: jobId } }
    });
    active = { jobId, t0, runId: null };
    saveActive();
    say('');
    $('results').replaceChildren();
    track();
  } catch (e) {
    showErr(e);
  } finally {
    $('render').disabled = false;
  }
}

function setStatus(kind, text, url) {
  const s = $('status');
  s.replaceChildren();
  s.className = 'status ' + kind;
  s.append(el('strong', { text: LABEL[kind] + ' ' }), document.createTextNode(text || ''));
  if (url && url.startsWith('https://github.com/')) {
    s.append(document.createTextNode(' '), el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: 'lihat di GitHub' }));
  }
}

const mapStatus = (run) => {
  if (run.status === 'completed') return run.conclusion === 'success' ? 'completed' : 'failed';
  return run.status === 'in_progress' ? 'running' : 'queued';
};

function track() {
  clearInterval(pollTimer);
  if (!active) return;
  const tick = () => pollOnce().catch((e) => say('Gagal memeriksa status: ' + e.message, 'err'));
  tick();
  pollTimer = setInterval(tick, 10000);
}

async function pollOnce() {
  if (!active || !token) return;
  if (!active.runId) {
    const r = await gh('/repos/' + OWNER + '/' + STUDIO + '/actions/workflows/' + WORKFLOW + '/runs?event=workflow_dispatch&per_page=10');
    const t0 = Date.parse(active.t0);
    const cand = (r.workflow_runs || []).filter((x) => Date.parse(x.created_at) >= t0).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    if (!cand.length) { setStatus('queued', active.jobId + ': menunggu run dibuat...'); return; }
    active.runId = cand[0].id;
    saveActive();
  }
  const base = '/repos/' + OWNER + '/' + STUDIO + '/actions/runs/' + active.runId;
  const run = await gh(base);
  const st = mapStatus(run);
  const jobs = ((await gh(base + '/jobs?per_page=50')).jobs) || [];
  const gen = jobs.filter((j) => j.name.startsWith('gen'));
  const done = gen.filter((j) => j.status === 'completed').length;
  let detail = active.jobId;
  if (st === 'running' || st === 'queued') {
    const cur = jobs.filter((j) => j.status === 'in_progress').map((j) => j.name).join(', ');
    detail += ': ' + (cur || 'menunggu') + (gen.length ? ' | baris selesai ' + done + '/' + gen.length : '');
  } else if (st === 'failed') {
    detail += ': ' + (jobs.filter((j) => j.conclusion === 'failure').map((j) => j.name).join(', ') || run.conclusion);
  }
  setStatus(st, detail, run.html_url);
  if (st === 'completed' || st === 'failed') {
    clearInterval(pollTimer);
    const finished = active;
    active = null;
    saveActive();
    if (st === 'completed') await showResults(finished.jobId, String(finished.runId));
  }
}

// ---------- hasil ----------
async function showResults(jobId, runId) {
  const box = $('results');
  objectUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  box.replaceChildren(el('h2', { text: 'Hasil ' + jobId }));
  const base = 'jobs/' + jobId + '/runs/' + runId;
  const files = await listDir(STORAGE, base);
  const by = {};
  files.filter((f) => f.type === 'file').forEach((f) => { by[f.name] = f; });
  if (!by['output.mp3'] && !by['output.wav']) {
    box.append(el('p', { text: 'Berkas hasil tidak ditemukan di run ' + runId + '.' }));
    return;
  }
  if (by['output.mp3']) {
    const url = URL.createObjectURL(await fetchBlob(STORAGE, by['output.mp3'].path, 'audio/mpeg'));
    objectUrls.push(url);
    box.append(el('audio', { controls: true, src: url }), el('a', { class: 'btn', href: url, download: jobId + '.mp3', text: 'Unduh MP3' }));
  }
  if (by['output.wav']) {
    box.append(el('button', {
      type: 'button', text: 'Unduh WAV', onclick: async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        try {
          const url = URL.createObjectURL(await fetchBlob(STORAGE, by['output.wav'].path, 'audio/wav'));
          const a = el('a', { href: url, download: jobId + '.wav' });
          document.body.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch (err) { showErr(err); } finally { b.disabled = false; }
      }
    }));
  }
  if (by['metrics.txt']) {
    const res = await gh(contentsUrl(STORAGE, by['metrics.txt'].path), { raw: true });
    box.append(el('details', null, el('summary', { text: 'Metrik' }), el('pre', { text: await res.text() })));
  }
}

// ---------- profil suara ----------
async function refreshVoices() {
  const items = await listDir(STORAGE, 'voices');
  const txt = new Map(items.filter((i) => i.type === 'file' && TXT_RE.test(i.name)).map((i) => [baseName(i.name), { path: i.path, sha: i.sha }]));
  voices = items.filter((i) => i.type === 'file' && FILE_RE.test(i.name)).map((i) => ({
    name: i.name, path: i.path, sha: i.sha, size: i.size, tx: txt.get(baseName(i.name)) || null
  }));
}

const SAMPLE_TYPE = { wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4' };

// Sampel ada di repo privat, jadi diunduh dengan token lalu diputar dari blob di memori.
async function playSample(v, box, button, stillWanted) {
  let player = box.querySelector('audio');
  if (!player) {
    button.disabled = true;
    button.textContent = 'Memuat...';
    try {
      let url = sampleUrls.get(v.sha);
      if (!url) {
        const blob = await fetchBlob(STORAGE, v.path, SAMPLE_TYPE[v.name.split('.').pop()]);
        if (!token) return;
        url = URL.createObjectURL(blob);
        sampleUrls.set(v.sha, url);
      }
      if (stillWanted && !stillWanted()) return;
      player = el('audio', { controls: true, src: url, 'aria-label': 'Pemutar sampel ' + v.name });
      player.addEventListener('play', () => {
        document.querySelectorAll('audio').forEach((a) => { if (a !== player) a.pause(); });
      });
      box.append(player);
    } catch (e) {
      showErr(e);
      return;
    } finally {
      button.disabled = false;
      button.textContent = 'Putar';
    }
  }
  // Sebagian browser menolak putar otomatis setelah unduhan; kontrol pemutar tetap bisa dipakai.
  player.play().catch(() => { /* abaikan */ });
}

function renderVoices() {
  const ul = $('voiceList');
  ul.replaceChildren();
  if (!voices.length) ul.append(el('li', { text: 'Belum ada sampel.' }));
  voices.forEach((v) => {
    const li = el('li', null, el('span', { text: v.name + ' (' + Math.round(v.size / 1024) + ' KB)' + (v.tx ? ', ada transkrip' : '') }));
    const play = el('button', { type: 'button', text: 'Putar', onclick: () => playSample(v, li, play) });
    const del = el('button', {
      type: 'button', text: 'Hapus', onclick: async () => {
        if (!confirm('Hapus sampel ' + v.name + (v.tx ? ' beserta transkripnya' : '') + ' dari storage privat?')) return;
        let err = null;
        try {
          await gh(contentsUrl(STORAGE, v.path), { method: 'DELETE', body: { message: 'Hapus ' + v.path, sha: v.sha } });
          // Berkas transkrip dipakai bersama bila ada sampel lain dengan nama dasar yang sama (mis. ayah.wav dan ayah.mp3).
          const shared = voices.some((o) => o !== v && baseName(o.name) === baseName(v.name));
          if (v.tx && !shared) {
            await gh(contentsUrl(STORAGE, v.tx.path), { method: 'DELETE', body: { message: 'Hapus ' + v.tx.path, sha: v.tx.sha } });
          }
        } catch (e) { err = e; }
        try {
          await refreshVoices();
          renderVoices();
          renderSpeakers();
        } catch (e) { err = err || e; }
        if (err) showErr(err);
        else say('Sampel dihapus.');
      }
    });
    const ta = el('textarea', { rows: 2, maxlength: MAX_REF_TEXT, spellcheck: 'false', placeholder: 'Transkrip sampel (opsional): ketik persis ucapan di sampel, akhiri dengan tanda baca.', 'aria-label': 'Transkrip sampel ' + v.name });
    const save = el('button', {
      type: 'button', text: 'Simpan transkrip', onclick: async () => {
        const t = normText(ta.value);
        if (t.length > MAX_REF_TEXT) { say('Transkrip maks ' + MAX_REF_TEXT + ' karakter.', 'err'); return; }
        if (!t && !v.tx) { say('Transkrip masih kosong, tidak ada yang disimpan.'); return; }
        save.disabled = true;
        try {
          await saveTranscript(v, t);
          await refreshVoices();
          renderVoices();
          renderSpeakers();
          say(t ? 'Transkrip tersimpan untuk ' + v.name + '.' : 'Transkrip ' + v.name + ' dihapus.');
        } catch (e) {
          showErr(e);
          save.disabled = false;
        }
      }
    });
    // Selama transkrip lama belum terbaca, tombol simpan dimatikan supaya kolom kosong tidak menimpa atau menghapusnya.
    if (v.tx) {
      ta.disabled = true;
      save.disabled = true;
      readTranscript(v).then((t) => {
        ta.value = t;
        save.disabled = false;
      }).catch(showErr).finally(() => { ta.disabled = false; });
    }
    li.append(play, del, ta, save);
    ul.append(li);
  });
}

async function uploadVoice() {
  const name = $('voiceName').value.trim();
  const f = $('voiceFile').files[0];
  const t = normText($('voiceText').value);
  if (!PROFILE_RE.test(name)) { say('Nama profil: huruf, angka, _ atau -, maks 32 karakter.', 'err'); return; }
  if (!f) { say('Pilih berkas audio.', 'err'); return; }
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (!['wav', 'mp3', 'm4a', 'mp4'].includes(ext)) { say('Format harus wav, mp3, m4a, atau mp4.', 'err'); return; }
  if (f.size > MAX_SAMPLE_BYTES) { say('Berkas terlalu besar (maks 25 MB).', 'err'); return; }
  if (t.length > MAX_REF_TEXT) { say('Transkrip maks ' + MAX_REF_TEXT + ' karakter.', 'err'); return; }
  if (!$('voiceConsent').checked) { say('Centang pernyataan kepemilikan/izin suara dulu.', 'err'); return; }
  const file = name + '.' + ext;
  if (!voices.some((v) => v.name === file) && voices.length >= 3) { say('Maksimal 3 profil suara. Hapus salah satu dulu.', 'err'); return; }
  $('voiceUpload').disabled = true;
  try {
    say('Mengunggah...');
    await putFile(STORAGE, 'voices/' + file, toB64(await f.arrayBuffer()), 'Tambah sampel ' + file);
    // Transkrip lama tidak cocok lagi dengan sampel yang baru: diganti bila diisi, dihapus bila tidak.
    const txtFile = 'voices/' + name + '.txt';
    let dropped = false;
    if (t) {
      await putFile(STORAGE, txtFile, textToB64(t + '\n'), 'Simpan transkrip ' + file);
    } else {
      const sha = await getSha(STORAGE, txtFile);
      if (sha) {
        await gh(contentsUrl(STORAGE, txtFile), { method: 'DELETE', body: { message: 'Hapus transkrip lama ' + txtFile, sha } });
        dropped = true;
      }
    }
    $('voiceFile').value = '';
    $('voiceText').value = '';
    $('voiceConsent').checked = false;
    await refreshVoices();
    renderVoices();
    renderSpeakers();
    say('Sampel tersimpan: ' + file + (t ? ' beserta transkrip.' : dropped ? '. Transkrip lama dihapus karena sampel diganti.' : ''));
  } catch (e) {
    showErr(e);
  } finally {
    $('voiceUpload').disabled = false;
  }
}

// ---------- riwayat ----------
async function loadHistory() {
  const ul = $('historyList');
  ul.replaceChildren();
  const names = (await listDir(STORAGE, 'jobs')).filter((i) => i.type === 'dir').map((i) => i.name).sort().reverse();
  if (!names.length) ul.append(el('li', { text: 'Belum ada job.' }));
  names.forEach((name) => {
    const li = el('li', null, el('span', { text: name }));
    const open = el('button', { type: 'button', text: 'Buka', onclick: () => openJob(name).catch(showErr) });
    li.append(open);
    if (name.startsWith('web-')) {
      li.append(el('button', {
        type: 'button', text: 'Hapus', onclick: async () => {
          if (!confirm('Hapus job ' + name + ' beserta semua hasilnya dari storage privat?')) return;
          try {
            say('Menghapus...');
            await deleteTree(STORAGE, 'jobs/' + name);
            say('Job dihapus.');
            await loadHistory();
          } catch (e) { showErr(e); }
        }
      }));
    }
    ul.append(li);
  });
}

async function openJob(name) {
  say('Memuat ' + name + '...');
  const runs = (await listDir(STORAGE, 'jobs/' + name + '/runs')).filter((i) => i.type === 'dir' && /^[0-9]+$/.test(i.name)).map((i) => i.name).sort((a, b) => Number(b) - Number(a));
  if (!runs.length) { say('Belum ada hasil untuk ' + name + '.', 'err'); return; }
  await showResults(name, runs[0]);
  say('');
}

// ---------- inisialisasi ----------
function setupTabs() {
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== 'tab-' + b.dataset.tab; });
    if (b.dataset.tab === 'history') loadHistory().catch(showErr);
    if (b.dataset.tab === 'voices') refreshVoices().then(renderVoices).catch(showErr);
  }));
}

function init() {
  $('loginBtn').addEventListener('click', login);
  $('token').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('logout').addEventListener('click', () => logout());
  $('addSpeaker').addEventListener('click', () => {
    if (draft.speakers.length >= 3) { say('Maksimal 3 karakter.', 'err'); return; }
    draft.speakers.push({ name: '', voice: '', refText: '', refFrom: '' });
    saveDraft();
    renderSpeakers();
  });
  $('addLine').addEventListener('click', () => {
    if (draft.lines.length >= 20) { say('Maksimal 20 baris.', 'err'); return; }
    const last = draft.lines[draft.lines.length - 1];
    draft.lines.push({ speaker: last ? last.speaker : '', text: '', pause: 400 });
    saveDraft();
    renderLines();
  });
  [['ref', 'ref'], ['ts', 'ts'], ['cfg', 'cfg']].forEach(([id, key]) => {
    $(id).addEventListener('input', () => { draft[key] = Number($(id).value); saveDraft(); });
  });
  $('render').addEventListener('click', startRender);
  $('voiceUpload').addEventListener('click', uploadVoice);
  $('refreshHistory').addEventListener('click', () => loadHistory().catch(showErr));
  ['click', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, bumpIdle, { passive: true }));
  setupTabs();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* abaikan */ });
}

init();
