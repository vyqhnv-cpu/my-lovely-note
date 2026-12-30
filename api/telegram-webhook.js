/**
 * Vercel Serverless Webhook cho Telegram Bot -> To-Do List (Supabase / Google Sheet)
 *
 * Biến môi trường cần cấu hình trên Vercel:
 *   SUPABASE_URL              = https://ftqjldbbdjmfxhgmatjn.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY = Secret / service_role key của Supabase
 *   TELEGRAM_BOT_TOKEN        = Token lấy từ @BotFather
 *   TELEGRAM_ALLOWED_CHAT_ID  = Chat ID của riêng bạn (nhắn /id cho bot để lấy, bảo mật tuyệt đối)
 *   GEMINI_API_KEY            = (Tùy chọn) AI tự bóc tách nhiều đầu việc & ngày hạn từ tin nhắn forward dài
 */

const {
  isSupabaseConfigured,
  sbPatchPrimaryRow,
  ensureJournalRowSeeded
} = require('./_supabase');

function getVietnamTodayIso() {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function sendTelegramReply(token, chatId, text) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        disable_web_page_preview: true
      })
    });
  } catch (err) {
    console.warn('Telegram reply error:', err);
  }
}

function getForwardSourceLabel(msg) {
  if (!msg) return '';
  if (msg.forward_origin) {
    const o = msg.forward_origin;
    if (o.sender_user) return [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(' ');
    if (o.sender_user_name) return o.sender_user_name;
    if (o.chat && o.chat.title) return o.chat.title;
  }
  if (msg.forward_from) return [msg.forward_from.first_name, msg.forward_from.last_name].filter(Boolean).join(' ');
  if (msg.forward_sender_name) return msg.forward_sender_name;
  if (msg.forward_from_chat && msg.forward_from_chat.title) return msg.forward_from_chat.title;
  return '';
}

function parseTodosRuleBased(rawText, todayIso, forwardFrom) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);

  const items = [];
  lines.forEach(line => {
    let clean = line.replace(/^[\-\*•▪►✓✔☐☑\[\]\d\.\)\s]+/, '').trim();
    if (!clean) return;
    let priority = 'normal';
    if (/^(!+|⭐|\*|#qt\b|#quantrong\b)/i.test(line) || /(#qt|#quantrong|\bgấp\b|\bkhẩn\b|\bdeadline\b)/i.test(clean)) {
      priority = 'high';
      clean = clean.replace(/^(!+|⭐)\s*/, '').replace(/(#qt|#quantrong)\b/gi, '').trim();
    }
    if (!clean) return;
    const prefix = forwardFrom && lines.length === 1 ? `[${forwardFrom}] ` : '';
    items.push({
      title: (prefix + clean).slice(0, 220),
      dueDate: todayIso,
      priority: priority
    });
  });

  if (!items.length && rawText.trim()) {
    items.push({ title: rawText.trim().slice(0, 220), dueDate: todayIso, priority: 'normal' });
  }
  return items;
}

async function parseTodosWithGemini(rawText, todayIso, forwardFrom, apiKey) {
  if (!apiKey) return null;
  const prompt = [
    `Hôm nay là ngày ${todayIso} (múi giờ Việt Nam UTC+7).`,
    forwardFrom ? `Tin nhắn này được chuyển tiếp (forward) từ: "${forwardFrom}".` : '',
    `Hãy đọc tin nhắn Telegram dưới đây và trích xuất danh sách các đầu việc cần làm (To-Do) thật ngắn gọn, rõ ràng bằng tiếng Việt.`,
    `- Nếu tin nhắn có nhiều việc, tách thành từng mục riêng.`,
    `- Nếu tin nhắn nhắc thời hạn (vd: "mai", "thứ 6", "30/12"), quy đổi thành ngày dạng YYYY-MM-DD; nếu không nhắc thì dùng "${todayIso}".`,
    `- Đặt priority = "high" nếu việc có tính khẩn cấp/quan trọng/có deadline/bắt đầu bằng "!" hoặc "#qt"; ngược lại đặt "normal".`,
    `- CHỈ trả về 1 mảng JSON hợp lệ (không thêm markdown \`\`\` hay chữ thừa), định dạng:`,
    `[{"title":"Nội dung ngắn gọn","dueDate":"YYYY-MM-DD","priority":"normal"}]`,
    ``,
    `[NỘI DUNG TIN NHẮN]:`,
    rawText.slice(0, 3000)
  ].filter(Boolean).join('\n');

  const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'];
  for (const model of models) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }]
          })
        }
      );
      if (!resp.ok) continue;
      const json = await resp.json();
      let txt = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      txt = txt.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
      const arr = JSON.parse(txt);
      if (Array.isArray(arr) && arr.length) {
        return arr
          .map(x => ({
            title: String(x && x.title || '').trim().slice(0, 220),
            dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(x && x.dueDate || '')) ? String(x.dueDate) : todayIso,
            priority: x && x.priority === 'high' ? 'high' : 'normal'
          }))
          .filter(x => x.title);
      }
    } catch (e) {
      // Thử model tiếp theo hoặc rơi về rule-based
    }
  }
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const useSupabase = isSupabaseConfigured();
  const gasUrl = (process.env.GAS_WEBAPP_URL || '').trim();
  const allowedRaw = (process.env.TELEGRAM_ALLOWED_CHAT_ID || '').trim();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'Telegram -> To-Do List Webhook',
      storage: useSupabase ? 'supabase' : (gasUrl ? 'google_sheet' : 'none'),
      configured: {
        botToken: Boolean(botToken),
        supabase: useSupabase,
        gasUrl: Boolean(gasUrl),
        allowedChatId: Boolean(allowedRaw),
        geminiAi: Boolean(geminiKey)
      }
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!botToken || (!useSupabase && !gasUrl)) {
    return res.status(200).json({ ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or storage config' });
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const msg = update.message || update.edited_message;
    if (!msg || !msg.chat || !msg.chat.id) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const chatId = String(msg.chat.id);
    const text = String(msg.text || msg.caption || '').trim();

    if (!text) {
      return res.status(200).json({ ok: true, ignored: 'no text' });
    }

    // Lệnh lấy Chat ID để người dùng dán vào Vercel
    if (/^\/(start|id|help)\b/i.test(text)) {
      await sendTelegramReply(
        botToken,
        chatId,
        [
          `👋 Xin chào! Bot đã sẵn sàng nhận việc cho To-Do List.`,
          `🔑 Chat ID của bạn là: ${chatId}`,
          ``,
          `📌 Cách dùng nhanh:`,
          `• Forward (Chuyển tiếp) bất kỳ tin nhắn giao việc nào vào đây.`,
          `• Hoặc nhắn trực tiếp (mỗi dòng 1 việc; thêm dấu ! ở đầu để đánh dấu ⭐ Quan trọng).`,
          `• Việc sẽ tự động lưu vào Google Sheet "Log" và hiện trong tab ✅ To-Do trên app!`
        ].join('\n')
      );
      return res.status(200).json({ ok: true, command: 'help' });
    }

    // Kiểm tra quyền Chat ID (nếu đã cấu hình TELEGRAM_ALLOWED_CHAT_ID)
    if (allowedRaw) {
      const allowedList = allowedRaw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      if (!allowedList.includes(chatId)) {
        return res.status(200).json({ ok: true, ignored: 'unauthorized chat' });
      }
    }

    const todayIso = getVietnamTodayIso();
    const forwardFrom = getForwardSourceLabel(msg);

    // Dùng Gemini AI nếu đã gắn GEMINI_API_KEY và tin nhắn là đoạn forward hoặc nhiều chữ; ngược lại tách nhanh siêu tốc
    let parsedTodos = null;
    if (geminiKey && (forwardFrom || text.length > 55)) {
      parsedTodos = await parseTodosWithGemini(text, todayIso, forwardFrom, geminiKey);
    }
    if (!parsedTodos || !parsedTodos.length) {
      parsedTodos = parseTodosRuleBased(text, todayIso, forwardFrom);
    }

    const nowTs = Date.now();
    const todosPayload = parsedTodos.map((t, idx) => ({
      id: `todo_tg_${nowTs}_${idx}`,
      dueDate: t.dueDate || todayIso,
      title: t.title,
      priority: t.priority === 'high' ? 'high' : 'normal',
      linkedGoalId: '',
      done: false,
      updatedAt: nowTs
    }));

    if (useSupabase) {
      const currentRow = await ensureJournalRowSeeded();
      const existingTodos = Array.isArray(currentRow.todos) ? currentRow.todos : [];
      const todoMap = Object.create(null);
      existingTodos.forEach(item => { if (item && item.id) todoMap[String(item.id)] = item; });
      todosPayload.forEach(item => { todoMap[String(item.id)] = item; });
      const mergedTodos = Object.values(todoMap).sort((a, b) => {
        if (Boolean(a.done) !== Boolean(b.done)) return a.done ? 1 : -1;
        const cmp = String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
        if (cmp !== 0) return cmp;
        return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      });
      await sbPatchPrimaryRow('journal_state', { initialized: true, todos: mergedTodos });
    } else {
      const gasResp = await fetch(gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'add_todos', todos: todosPayload })
      });

      const gasRaw = await gasResp.text();
      let gasJson;
      try {
        gasJson = JSON.parse(gasRaw);
      } catch (e) {
        gasJson = { ok: false, error: 'Google Apps Script chưa cập nhật bản mới (add_todos).' };
      }

      if (!gasJson || !gasJson.ok) {
        await sendTelegramReply(botToken, chatId, `⚠️ Chưa lưu được vào cơ sở dữ liệu: ${gasJson?.error || 'Lỗi không rõ'}`);
        return res.status(200).json({ ok: false });
      }
    }

    const summaryLines = todosPayload.map(t => {
      const dParts = t.dueDate.split('-');
      const dLabel = dParts.length === 3 ? `${dParts[2]}/${dParts[1]}` : t.dueDate;
      return `• ${t.priority === 'high' ? '⭐ ' : ''}${t.title} (${dLabel})`;
    });
    await sendTelegramReply(
      botToken,
      chatId,
      `✅ Đã thêm ${todosPayload.length} việc vào To-Do List:\n${summaryLines.join('\n')}`
    );

    return res.status(200).json({ ok: true, added: todosPayload.length });
  } catch (err) {
    console.error('Telegram webhook error:', err);
    return res.status(200).json({ ok: false, error: String(err) });
  }
};
