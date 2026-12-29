/**
 * Vercel Serverless API Proxy cho Gemini AI (Quét chữ Mana OCR & AI Gợi ý chỉnh sửa)
 * Biến môi trường cần cấu hình trên Vercel:
 *   GEMINI_API_KEY = AIza... (lấy miễn phí tại https://aistudio.google.com/apikey)
 */

const MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, configured: Boolean(apiKey) });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!apiKey) {
    return res.status(503).json({
      ok: false,
      error: 'Chưa cấu hình biến môi trường GEMINI_API_KEY trên Vercel.'
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const payload = body.payload || body;
    if (!payload || !Array.isArray(payload.contents)) {
      return res.status(400).json({ ok: false, error: 'Thiếu nội dung gửi lên Gemini AI.' });
    }

    let lastError = '';
    for (const model of MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (resp.ok) {
        const json = await resp.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
        if (text) {
          return res.status(200).json({ ok: true, model, text });
        }
      } else {
        lastError = `HTTP ${resp.status} (${model})`;
      }
    }

    return res.status(502).json({
      ok: false,
      error: 'Gemini AI tạm bận hoặc API key chưa hợp lệ: ' + lastError
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: 'Lỗi gọi Gemini AI: ' + (err && err.message ? err.message : String(err))
    });
  }
};
