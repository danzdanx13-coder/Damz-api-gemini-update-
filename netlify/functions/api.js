// Glofira AI — Netlify Function: /api
// Aksi (POST JSON): register, login, me, logout, chat
// Environment variable di Netlify: API_KEY = API key Gemini (AIza...)

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const SESSION_DAYS = 30;
const MAX_HISTORY = 30;
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

const SYSTEM_PROMPT = [
  'Kamu adalah Glofira AI, asisten AI yang ramah dan membantu.',
  'Gunakan bahasa Indonesia kecuali pengguna memakai bahasa lain.',
  'Jawab singkat, padat, dan langsung ke inti. Pertanyaan sederhana cukup 1-3 kalimat.',
  'Jika pengguna meminta gambar, jawab dengan satu kalimat pendek, lalu tulis tepat satu tag di baris baru dengan format:',
  '[GENERATE_IMAGE:deskripsi gambar yang detail dalam bahasa Inggris]',
  'Jika pengguna meminta website atau kode HTML/CSS/JS, berikan SATU file HTML lengkap dalam satu blok kode (```html) agar bisa langsung dijalankan sebagai preview.',
  'Untuk bahasa pemrograman lain, gunakan blok kode dengan nama bahasanya.'
].join('\n');

const reply = (statusCode, body) => ({
  statusCode,
  headers: { ...CORS, 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});
const fail = (statusCode, message) => reply(statusCode, { error: { message } });
const db = () => getStore('glofira-auth');

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function samePassword(password, user) {
  const a = Buffer.from(hashPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function bearer(event) {
  const h = event.headers || {};
  const v = h.authorization || h.Authorization || '';
  return v.startsWith('Bearer ') ? v.slice(7).trim() : '';
}
async function getJson(store, key) {
  return store.get(key, { type: 'json', consistency: 'strong' });
}
async function createSession(store, username) {
  const token = crypto.randomBytes(32).toString('hex');
  await store.setJSON('sess:' + token, { username, exp: Date.now() + SESSION_DAYS * 86400000 });
  return token;
}
async function getSession(store, token) {
  if (!token) return null;
  const sess = await getJson(store, 'sess:' + token);
  if (!sess) return null;
  if (Date.now() > sess.exp) {
    await store.delete('sess:' + token);
    return null;
  }
  return sess;
}

async function register(store, body) {
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!USERNAME_RE.test(username)) return fail(400, 'Username 3-20 karakter: huruf kecil, angka, atau _');
  if (password.length < 6 || password.length > 200) return fail(400, 'Password minimal 6 karakter');
  if (await getJson(store, 'user:' + username)) return fail(409, 'Username sudah dipakai');
  const salt = crypto.randomBytes(16).toString('hex');
  await store.setJSON('user:' + username, { username, salt, hash: hashPassword(password, salt) });
  return reply(200, { token: await createSession(store, username), username });
}

async function login(store, body) {
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  const user = USERNAME_RE.test(username) ? await getJson(store, 'user:' + username) : null;
  if (!user || !samePassword(password, user)) return fail(401, 'Username atau password salah');
  return reply(200, { token: await createSession(store, username), username });
}

function toGeminiContents(messages) {
  const contents = [];
  for (const m of messages.slice(-MAX_HISTORY)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || m.content == null) continue;
    const parts = [];
    if (typeof m.content === 'string') {
      if (m.content.trim()) parts.push({ text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'text' && b.text && b.text.trim()) parts.push({ text: b.text });
        if (b.type === 'image' && b.data) parts.push({ inlineData: { mimeType: b.mime_type || 'image/jpeg', data: b.data } });
      }
    }
    if (parts.length) contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  while (contents.length && contents[0].role !== 'user') contents.shift();
  return contents;
}

async function callGemini(key, contents) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: 8192 }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 429) return fail(429, 'Batas pemakaian API Gemini habis. Coba lagi beberapa menit lagi.');
    return fail(502, data.error?.message || `Gemini error (${res.status})`);
  }
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  if (!text) return fail(502, 'Maaf, AI tidak memberi jawaban. Coba ubah pertanyaanmu.');
  return reply(200, { content: [{ text }] });
}

async function chat(store, event, body) {
  const sess = await getSession(store, bearer(event));
  if (!sess) return fail(401, 'Sesi habis. Silakan masuk lagi.');
  const key = process.env.API_KEY || process.env.GEMINI_API_KEY;
  if (!key) return fail(500, 'API key Gemini belum diset di Netlify (Environment variables → API_KEY).');
  const contents = toGeminiContents(Array.isArray(body.messages) ? body.messages : []);
  if (!contents.length) return fail(400, 'Pesan kosong.');
  return callGemini(key, contents);
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return fail(405, 'Method tidak diizinkan');
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return fail(400, 'Format tidak valid');
  }
  try {
    const store = db();
    switch (body.action) {
      case 'register':
        return await register(store, body);
      case 'login':
        return await login(store, body);
      case 'me': {
        const sess = await getSession(store, bearer(event));
        return sess ? reply(200, { username: sess.username }) : fail(401, 'Sesi tidak valid');
      }
      case 'logout': {
        const token = bearer(event);
        if (token) await store.delete('sess:' + token);
        return reply(200, { ok: true });
      }
      case 'chat':
        return await chat(store, event, body);
      default:
        return fail(400, 'Aksi tidak dikenal');
    }
  } catch (err) {
    return fail(500, 'Server error: ' + err.message);
  }
};
