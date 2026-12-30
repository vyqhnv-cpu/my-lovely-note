/**
 * Vercel Serverless API cho Kinh Thánh & Mana (Holy Bible Reading)
 * Ưu tiên dùng Supabase (bảng riêng bible_reading_state, bật RLS + Service Role Key).
 * Tự động nhập dữ liệu cũ từ Google Sheet Kinh Thánh ở lần đồng bộ đầu tiên nếu còn BIBLE_GAS_WEBAPP_URL.
 * Dự phòng (fallback) về BIBLE_GAS_WEBAPP_URL nếu chưa cấu hình biến Supabase.
 */

const {
  isSupabaseConfigured,
  sbUpsertPrimaryRow,
  mergeBibleState,
  ensureBibleRowSeeded
} = require('./_supabase');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const useSupabase = isSupabaseConfigured();
  const gasUrl = (process.env.BIBLE_GAS_WEBAPP_URL || '').trim();
  const action = String((req.query && req.query.action) || '').toLowerCase();

  if (req.method === 'GET' && action === 'status') {
    return res.status(200).json({
      ok: true,
      configured: Boolean(useSupabase || gasUrl),
      storage: useSupabase ? 'supabase' : (gasUrl ? 'google_sheet' : 'none')
    });
  }

  // ==================== CHẾ ĐỘ SUPABASE ====================
  if (useSupabase) {
    try {
      if (req.method === 'GET') {
        const row = await ensureBibleRowSeeded();
        return res.status(200).json({
          ok: true,
          storage: 'supabase',
          data: (row && row.data && typeof row.data === 'object') ? row.data : {},
          syncedAt: (row && row.updated_at) || new Date().toISOString()
        });
      }

      if (req.method === 'POST') {
        const payload = typeof req.body === 'string'
          ? JSON.parse(req.body || '{}')
          : (req.body || {});
        const clientData = (payload && payload.data && typeof payload.data === 'object')
          ? payload.data
          : payload;
        const currentRow = await ensureBibleRowSeeded();
        const mergedData = mergeBibleState(currentRow.data, clientData);
        const savedRow = await sbUpsertPrimaryRow('bible_reading_state', {
          initialized: true,
          data: mergedData
        });
        return res.status(200).json({
          ok: true,
          storage: 'supabase',
          data: savedRow.data || mergedData,
          syncedAt: savedRow.updated_at || new Date().toISOString()
        });
      }

      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: 'Lỗi đồng bộ Kinh Thánh trên Supabase: ' + (err && err.message ? err.message : String(err))
      });
    }
  }

  // ==================== CHẾ ĐỘ DỰ PHÒNG GOOGLE SHEET ====================
  if (!gasUrl) {
    return res.status(503).json({
      ok: false,
      error: 'Chưa cấu hình SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (hoặc BIBLE_GAS_WEBAPP_URL) trên Vercel.'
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
        error: 'Google Apps Script Kinh Thánh không trả về JSON hợp lệ.'
      });
    }

    return res.status(response.ok ? 200 : response.status).json(data);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: 'Lỗi kết nối đến Google Apps Script Kinh Thánh: ' + (err && err.message ? err.message : String(err))
    });
  }
};
