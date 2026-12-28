/**
 * Vercel Serverless API Proxy cho Nhật Ký Tín Ngưỡng
 * Kết nối ứng dụng web trên Vercel với Google Sheet ("Log") thông qua Google Apps Script Web App.
 *
 * Biến môi trường cần cấu hình trên Vercel:
 *   GAS_WEBAPP_URL = https://script.google.com/macros/s/.../exec
 */

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const gasUrl = (process.env.GAS_WEBAPP_URL || '').trim();
  const action = String((req.query && req.query.action) || '').toLowerCase();

  // Endpoint kiểm tra trạng thái cấu hình (frontend gọi lúc khởi động)
  if (req.method === 'GET' && action === 'status') {
    return res.status(200).json({
      ok: true,
      configured: Boolean(gasUrl)
    });
  }

  if (!gasUrl) {
    return res.status(503).json({
      ok: false,
      error: 'Chưa cấu hình biến môi trường GAS_WEBAPP_URL trên Vercel.'
    });
  }

  try {
    let response;

    if (req.method === 'GET') {
      const sep = gasUrl.includes('?') ? '&' : '?';
      const targetUrl = `${gasUrl}${sep}action=pull&_ts=${Date.now()}`;
      response = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow'
      });
    } else if (req.method === 'POST') {
      const bodyStr = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body || {});
      response = await fetch(gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8'
        },
        body: bodyStr
      });
    } else {
      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      return res.status(502).json({
        ok: false,
        error: 'Google Apps Script không trả về JSON hợp lệ. Hãy kiểm tra lại URL /exec và đảm bảo đã Deploy với quyền truy cập "Bất kỳ ai (Anyone)".'
      });
    }

    return res.status(response.ok ? 200 : response.status).json(data);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: 'Lỗi kết nối đến Google Apps Script: ' + (err && err.message ? err.message : String(err))
    });
  }
};
