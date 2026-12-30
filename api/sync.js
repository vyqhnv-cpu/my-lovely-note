/**
 * Vercel Serverless API cho Nhật Ký Tín Ngưỡng
 * Ưu tiên dùng Supabase (bảo mật tuyệt đối bằng RLS + Service Role Key trên server, phản hồi ~100ms).
 * Tự động nhập 100% dữ liệu cũ từ Google Sheet ("Log") ở lần đồng bộ đầu tiên nếu vẫn còn GAS_WEBAPP_URL.
 * Nếu chưa gắn biến Supabase trên Vercel, tự động dự phòng (fallback) qua GAS_WEBAPP_URL để app không bị gián đoạn.
 *
 * Biến môi trường trên Vercel:
 *   SUPABASE_URL              = https://ftqjldbbdjmfxhgmatjn.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY = Secret / service_role key của project Supabase
 *   GAS_WEBAPP_URL            = (Tùy chọn) URL Google Apps Script cũ để tự nhập dữ liệu lần đầu
 */

const {
  isSupabaseConfigured,
  sbUpsertPrimaryRow,
  mergeJournalState,
  formatJournalApiResponse,
  ensureJournalRowSeeded
} = require('./_supabase');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const useSupabase = isSupabaseConfigured();
  const gasUrl = (process.env.GAS_WEBAPP_URL || '').trim();
  const action = String((req.query && req.query.action) || '').toLowerCase();

  // Endpoint kiểm tra trạng thái cấu hình (frontend gọi lúc khởi động)
  if (req.method === 'GET' && action === 'status') {
    return res.status(200).json({
      ok: true,
      configured: Boolean(useSupabase || gasUrl),
      storage: useSupabase ? 'supabase' : (gasUrl ? 'google_sheet' : 'none')
    });
  }

  // ==================== CHẾ ĐỘ SUPABASE (BẢO MẬT & SIÊU NHANH) ====================
  if (useSupabase) {
    try {
      if (req.method === 'GET') {
        const row = await ensureJournalRowSeeded();
        return res.status(200).json(formatJournalApiResponse(row));
      }

      if (req.method === 'POST') {
        const payload = typeof req.body === 'string'
          ? JSON.parse(req.body || '{}')
          : (req.body || {});
        const currentRow = await ensureJournalRowSeeded();
        const merged = mergeJournalState(currentRow, payload);
        const savedRow = await sbUpsertPrimaryRow('journal_state', merged);
        return res.status(200).json(formatJournalApiResponse(savedRow));
      }

      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: 'Lỗi đồng bộ Supabase: ' + (err && err.message ? err.message : String(err))
      });
    }
  }

  // ==================== CHẾ ĐỘ DỰ PHÒNG GOOGLE SHEET (KHI CHƯA GẮN KEY SUPABASE) ====================
  if (!gasUrl) {
    return res.status(503).json({
      ok: false,
      error: 'Chưa cấu hình SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (hoặc GAS_WEBAPP_URL) trên Vercel.'
    });
  }

  try {
    let response;
    if (req.method === 'GET') {
      const sep = gasUrl.includes('?') ? '&' : '?';
      const targetUrl = `${gasUrl}${sep}action=pull&_ts=${Date.now()}`;
      response = await fetch(targetUrl, { method: 'GET', redirect: 'follow' });
    } else if (req.method === 'POST') {
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      response = await fetch(gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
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
        error: 'Google Apps Script không trả về JSON hợp lệ.'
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
