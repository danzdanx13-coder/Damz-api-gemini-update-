// Glofira AI — Netlify Functions v2: /api (backend Gemini)
// Aksi (POST JSON): register, login, me, logout, chat
// Environment variable di Netlify: API_KEY = API key Gemini (AQ... atau AIza...)
// Opsional: GEMINI_MODEL = nama model (default gemini-flash-latest)

import crypto from 'crypto';
import { getStore } from '@netlify/blobs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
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

const reply = (statusCode, body) => new Response(JSON.stringify(body), {
  status: statusCode,
  headers: { ...CORS, 'Content-Type': 'application/json' }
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
function bearer(req) {
  const v = req.headers.get('authorization') || '';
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
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const res = await fetch(url, {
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
    const msg = String(data.error?.message || '');
    if (res.status === 429) return fail(429, 'Batas pemakaian API Gemini habis. Coba lagi beberapa menit lagi.');
    if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(msg))) {
      return fail(502, 'API key Gemini tidak valid. Cek Environment variables → API_KEY di Netlify.');
    }
    if (res.status === 404) return fail(502, `Model Gemini "${GEMINI_MODEL}" tidak ditemukan. Atur GEMINI_MODEL di Netlify.`);
    return fail(502, msg || `Gemini error (${res.status})`);
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  if (!text) return fail(502, 'Maaf, AI tidak memberi jawaban. Coba ubah pertanyaanmu.');
  return reply(200, { content: [{ text }] });
}

async function chat(store, token, body) {
  const sess = await getSession(store, token);
  if (!sess) return fail(401, 'Sesi habis. Silakan masuk lagi.');
  const key = process.env.API_KEY || process.env.GEMINI_API_KEY;
  if (!key) return fail(500, 'API key Gemini belum diset di Netlify (Environment variables → API_KEY).');
  const contents = toGeminiContents(Array.isArray(body.messages) ? body.messages : []);
  if (!contents.length) return fail(400, 'Pesan kosong.');
  return callGemini(key, contents);
}

export const config = { path: '/api' };

export default async (req) => {
  if (req.method === 'OPTIONS') return new Response('', { status: 200, headers: CORS });
  if (req.method !== 'POST') return fail(405, 'Method tidak diizinkan');
  let body;
  try {
    body = (await req.json()) || {};
  } catch (e) {
    return fail(400, 'Format tidak valid');
  }
  try {
    const store = db();
    const token = bearer(req);
    switch (body.action) {
      case 'register':
        return await register(store, body);
      case 'login':
        return await login(store, body);
      case 'me': {
        const sess = await getSession(store, token);
        return sess ? reply(200, { username: sess.username }) : fail(401, 'Sesi tidak valid');
      }
      case 'logout': {
        if (token) await store.delete('sess:' + token);
        return reply(200, { ok: true });
      }
      case 'chat':
        return await chat(store, token, body);
      default:
        return fail(400, 'Aksi tidak dikenal');
    }
  } catch (err) {
    return fail(500, 'Server error: ' + err.message);
  }
};
