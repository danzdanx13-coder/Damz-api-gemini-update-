// netlify/functions/chat.js
// Satu file untuk semua backend: chat, generate-image, generate-video,
// video-status, video-download. Dibedakan lewat ?action=... di URL.
// Set env var GEMINI_API_KEY di Netlify (Site settings > Environment variables)

const SYSTEM_PROMPT = `Kamu adalah Damz AI, asisten AI yang ramah, jelas, dan membantu. Jawab dalam Bahasa Indonesia kecuali diminta bahasa lain.

Jika pengguna secara EKSPLISIT meminta dibuatkan GAMBAR (contoh: "buatkan gambar...", "generate gambar...", "gambarkan..."), tulis balasan singkat lalu tambahkan tag berikut di baris akhir:
[GENERATE_IMAGE: <deskripsi gambar dalam Bahasa Inggris, detail dan jelas>]

Jika pengguna secara EKSPLISIT meminta dibuatkan VIDEO (contoh: "buatkan video...", "generate video..."), tulis balasan singkat lalu tambahkan tag berikut di baris akhir:
[GENERATE_VIDEO: <deskripsi video dalam Bahasa Inggris, detail dan sinematik, jelaskan gerakan/adegan>]

Jangan pernah memakai tag ini kecuali diminta secara eksplisit. Untuk pertanyaan biasa, jawab seperti biasa tanpa tag.`;

exports.handler = async (event) => {
  const apiKey = process.env.GEMINI_API_KEY;
  const action = event.queryStringParameters?.action;

  if (!apiKey) {
    return json({ error: { message: 'GEMINI_API_KEY belum di-set di environment variables Netlify.' } });
  }

  try {
    if (action === 'chat') return await handleChat(event, apiKey);
    if (action === 'generate-image') return await handleGenerateImage(event, apiKey);
    if (action === 'generate-video') return await handleGenerateVideo(event, apiKey);
    if (action === 'video-status') return await handleVideoStatus(event, apiKey);
    if (action === 'video-download') return await handleVideoDownload(event, apiKey);
    return json({ error: { message: 'action tidak dikenali.' } }, 400);
  } catch (e) {
    return json({ error: { message: e.message } });
  }
};

function json(body, statusCode = 200) {
  return { statusCode, body: JSON.stringify(body) };
}

// ===== CHAT (gemini-3.5-flash) =====
async function handleChat(event, apiKey) {
  if (event.httpMethod !== 'POST') return json({ error: { message: 'Method not allowed' } }, 405);
  const { messages } = JSON.parse(event.body || '{}');
  if (!Array.isArray(messages) || messages.length === 0) {
    return json({ error: { message: 'messages kosong.' } });
  }

  const contents = messages.map(m => {
    let parts;
    if (typeof m.content === 'string') {
      parts = [{ text: m.content }];
    } else {
      parts = (m.content || []).map(c => {
        if (c.type === 'text') return { text: c.text };
        if (c.type === 'image') return { inlineData: { mimeType: c.mime_type, data: c.data } };
        return null;
      }).filter(Boolean);
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system_instruction: { parts: [{ text: SYSTEM_PROMPT }] }, contents })
    }
  );
  const data = await res.json();
  if (data.error) return json({ error: data.error });

  const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  return json({ content: [{ text }] });
}

// ===== GENERATE IMAGE (gemini-3.1-flash-image / Nano Banana 2) =====
async function handleGenerateImage(event, apiKey) {
  if (event.httpMethod !== 'POST') return json({ error: { message: 'Method not allowed' } }, 405);
  const { prompt } = JSON.parse(event.body || '{}');
  if (!prompt) return json({ error: { message: 'prompt kosong.' } });

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    }
  );
  const data = await res.json();
  if (data.error) return json({ error: data.error });

  const part = (data.candidates?.[0]?.content?.parts || []).find(p => p.inlineData);
  if (!part) return json({ error: { message: 'Tidak ada gambar dihasilkan.' } });

  return json({ image: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` });
}

// ===== GENERATE VIDEO - mulai (veo-3.1-fast-generate-preview) =====
async function handleGenerateVideo(event, apiKey) {
  if (event.httpMethod !== 'POST') return json({ error: { message: 'Method not allowed' } }, 405);
  const { prompt } = JSON.parse(event.body || '{}');
  if (!prompt) return json({ error: { message: 'prompt kosong.' } });

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-fast-generate-preview:predictLongRunning?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instances: [{ prompt }] })
    }
  );
  const data = await res.json();
  if (data.error) return json({ error: data.error });
  if (!data.name) return json({ error: { message: 'Gagal memulai video generation.' } });

  return json({ operationName: data.name });
}

// ===== VIDEO STATUS (polling) =====
async function handleVideoStatus(event, apiKey) {
  const name = event.queryStringParameters?.name;
  if (!name) return json({ error: { message: 'name kosong.' } });

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/${name}?key=${apiKey}`);
  const data = await res.json();
  if (data.error) return json({ error: data.error });
  if (!data.done) return json({ done: false });

  const videoFile = data.response?.generateVideoResponse?.generatedSamples?.[0]?.video;
  if (!videoFile?.uri) return json({ error: { message: 'Video tidak ditemukan di response.' } });

  return json({ done: true, uri: videoFile.uri });
}

// ===== VIDEO DOWNLOAD (proxy bytes, biar API key nggak ke-expose) =====
async function handleVideoDownload(event, apiKey) {
  const uri = event.queryStringParameters?.uri;
  if (!uri) return { statusCode: 400, body: 'Missing uri' };

  const sep = uri.includes('?') ? '&' : '?';
  const res = await fetch(`${uri}${sep}key=${apiKey}`);
  const buf = Buffer.from(await res.arrayBuffer());

  return {
    statusCode: 200,
    headers: { 'Content-Type': 'video/mp4' },
    body: buf.toString('base64'),
    isBase64Encoded: true
  };
}
