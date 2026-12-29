/**
 * Vercel Serverless Webhook cho Telegram Quotes Bot -> Quotes of Life (Google Sheet "Log")
 *
 * Biến môi trường cần cấu hình trên Vercel:
 *   GAS_WEBAPP_URL            = https://script.google.com/macros/s/.../exec (đã có sẵn)
 *   TELEGRAM_QUOTES_BOT_TOKEN = Token của con Bot Quotes lấy từ @BotFather
 *   TELEGRAM_ALLOWED_CHAT_ID  = Chat ID của bạn (dùng chung với Bot To-Do)
 *   GEMINI_API_KEY            = (Tùy chọn) AI tự tách nội dung quote, tác giả, chủ đề & thẻ
 */

const CATEGORY_LABELS = {
  faith: '🕊️ Đức tin & Bình an',
  growth: '🌱 Trưởng thành',
  love: '💛 Yêu thương & Biết ơn',
  strength: '🔥 Kiên cường',
  book: '📚 Sách & Bài học',
  other: '✨ Khác'
};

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

function parseQuoteRuleBased(rawText, forwardFrom) {
  let clean = String(rawText || '').trim();
  const tags = [];
  clean = clean.replace(/#([a-zA-Z0-9_\u00C0-\u024F\u1E00-\u1EFF\-]+)/g, (_, t) => {
    tags.push(t.toLowerCase());
    return '';
  }).trim();

  let author = '';
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2 && /^[—–\-~]\s*\S/.test(lines[lines.length - 1])) {
    author = lines.pop().replace(/^[—–\-~]\s*/, '').trim();
    clean = lines.join('\n').trim();
  } else {
    const m = clean.match(/^([\s\S]+?)\s+[—–]\s+([^\n]{2,60})$/);
    if (m) {
      clean = m[1].trim();
      author = m[2].trim();
    }
  }

  clean = clean.replace(/^["“”'‘’]+/, '').replace(/["“”'‘’]+$/, '').trim();
  if (!author && forwardFrom) author = forwardFrom;

  return {
    text: clean,
    author: author,
    category: 'other',
    note: '',
    tags: tags,
    favorite: false
  };
}

async function parseQuoteWithGemini(rawText, forwardFrom, apiKey) {
  if (!apiKey) return null;
  const prompt = [
    `Hãy đọc đoạn tin nhắn Telegram dưới đây và chuyển thành 1 mục Quotes of Life gọn đẹp bằng tiếng Việt (giữ nguyên ngôn ngữ gốc nếu là câu tiếng Anh).`,
    forwardFrom ? `Nguồn chuyển tiếp (forward): "${forwardFrom}".` : '',
    `Chọn đúng 1 mã category trong: "faith" (Đức tin & Bình an), "growth" (Trưởng thành), "love" (Yêu thương & Biết ơn), "strength" (Kiên cường), "book" (Sách & Bài học), "other" (Khác).`,
    `CHỈ trả về 1 đối tượng JSON hợp lệ (không thêm markdown \`\`\` hay chữ thừa):`,
    `{"text":"Nội dung câu nói trọn vẹn","author":"Tác giả hoặc nguồn (để trống nếu không rõ)","category":"faith","tags":["binh-an","duc-tin"]}`,
    ``,
    `[NỘI DUNG]:`,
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
      const obj = JSON.parse(txt);
      if (obj && typeof obj === 'object' && String(obj.text || '').trim()) {
        const cat = CATEGORY_LABELS[obj.category] ? obj.category : 'other';
        return {
          text: String(obj.text).trim(),
          author: String(obj.author || forwardFrom || '').trim(),
          category: cat,
          note: '',
          tags: Array.isArray(obj.tags) ? obj.tags.map(t => String(t).trim().replace(/^#+/, '')).filter(Boolean).slice(0, 5) : [],
          favorite: false
        };
      }
    } catch (e) {}
  }
  return null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const botToken = (process.env.TELEGRAM_QUOTES_BOT_TOKEN || '').trim();
  const gasUrl = (process.env.GAS_WEBAPP_URL || '').trim();
  const allowedRaw = (process.env.TELEGRAM_ALLOWED_CHAT_ID || '').trim();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      service: 'Telegram -> Quotes of Life Webhook',
      configured: {
        botToken: Boolean(botToken),
        gasUrl: Boolean(gasUrl),
        allowedChatId: Boolean(allowedRaw),
        geminiAi: Boolean(geminiKey)
      }
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!botToken || !gasUrl) {
    return res.status(200).json({ ok: false, error: 'Missing TELEGRAM_QUOTES_BOT_TOKEN or GAS_WEBAPP_URL' });
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const msg = update.message || update.edited_message;
    if (!msg || !msg.chat || !msg.chat.id) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    const chatId = String(msg.chat.id);
    const text = String(msg.text || msg.caption || '').trim();
    if (!text) return res.status(200).json({ ok: true, ignored: 'no text' });

    if (/^\/(start|id|help)\b/i.test(text)) {
      await sendTelegramReply(
        botToken,
        chatId,
        [
          `💬 Xin chào! Bot Quotes of Life đã sẵn sàng.`,
          `🔑 Chat ID của bạn: ${chatId}`,
          ``,
          `✨ Chỉ cần Forward (Chuyển tiếp) bất kỳ câu nói hay đoạn trích nào vào đây — Bot sẽ tự phân loại chủ đề, tác giả và lưu thẳng vào kệ 💬 Quotes của bạn!`
        ].join('\n')
      );
      return res.status(200).json({ ok: true, command: 'help' });
    }

    if (allowedRaw) {
      const allowedList = allowedRaw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      if (!allowedList.includes(chatId)) {
        return res.status(200).json({ ok: true, ignored: 'unauthorized chat' });
      }
    }

    const todayIso = getVietnamTodayIso();
    const forwardFrom = getForwardSourceLabel(msg);

    let parsed = null;
    if (geminiKey) {
      parsed = await parseQuoteWithGemini(text, forwardFrom, geminiKey);
    }
    if (!parsed) {
      parsed = parseQuoteRuleBased(text, forwardFrom);
    }

    const nowTs = Date.now();
    const quotePayload = {
      id: `quote_tg_${nowTs}`,
      date: todayIso,
      text: parsed.text,
      author: parsed.author,
      category: parsed.category,
      note: parsed.note || '',
      tags: parsed.tags || [],
      favorite: Boolean(parsed.favorite),
      updatedAt: nowTs
    };

    const gasResp = await fetch(gasUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'add_quotes', quotes: [quotePayload] })
    });

    const gasRaw = await gasResp.text();
    let gasJson;
    try {
      gasJson = JSON.parse(gasRaw);
    } catch (e) {
      gasJson = { ok: false, error: 'Google Apps Script chưa cập nhật bản mới (add_quotes).' };
    }

    if (!gasJson || !gasJson.ok) {
      await sendTelegramReply(botToken, chatId, `⚠️ Chưa lưu được Quote: ${gasJson?.error || 'Lỗi không rõ'}`);
      return res.status(200).json({ ok: false });
    }

    const preview = quotePayload.text.length > 160 ? quotePayload.text.slice(0, 160) + '…' : quotePayload.text;
    const catLabel = CATEGORY_LABELS[quotePayload.category] || CATEGORY_LABELS.other;
    await sendTelegramReply(
      botToken,
      chatId,
      `💬 Đã lưu vào Quotes of Life:\n“${preview}”\n${quotePayload.author ? `— ${quotePayload.author} · ` : ''}${catLabel}`
    );

    return res.status(200).json({ ok: true, added: 1 });
  } catch (err) {
    console.error('Telegram quotes webhook error:', err);
    return res.status(200).json({ ok: false, error: String(err) });
  }
};
