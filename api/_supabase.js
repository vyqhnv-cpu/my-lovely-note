/**
 * Shared zero-dependency Supabase REST helper & 2-way merge engine
 * Dùng riêng cho các Vercel Serverless API trong thư mục /api.
 *
 * Biến môi trường cần cấu hình trên Vercel:
 *   SUPABASE_URL              = https://<project-ref>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY = Secret / service_role key (CHỈ lưu trên server Vercel, không bao giờ lộ ra frontend)
 */

function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();
  return { url, key, configured: Boolean(url && key) };
}

function isSupabaseConfigured() {
  return getSupabaseConfig().configured;
}

function sbHeaders(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

async function sbGetPrimaryRow(table) {
  const { url, key, configured } = getSupabaseConfig();
  if (!configured) throw new Error('Supabase chưa được cấu hình.');
  const resp = await fetch(
    `${url}/rest/v1/${encodeURIComponent(table)}?id=eq.primary&select=*`,
    {
      method: 'GET',
      headers: sbHeaders(key)
    }
  );
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Supabase GET ${table} thất bại (${resp.status}): ${errText.slice(0, 200)}`);
  }
  const rows = await resp.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function sbUpsertPrimaryRow(table, rowPatch) {
  const { url, key, configured } = getSupabaseConfig();
  if (!configured) throw new Error('Supabase chưa được cấu hình.');
  const body = {
    id: 'primary',
    ...rowPatch,
    updated_at: new Date().toISOString()
  };
  const resp = await fetch(`${url}/rest/v1/${encodeURIComponent(table)}`, {
    method: 'POST',
    headers: sbHeaders(key, {
      Prefer: 'resolution=merge-duplicates,return=representation'
    }),
    body: JSON.stringify(body)
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Supabase UPSERT ${table} thất bại (${resp.status}): ${errText.slice(0, 200)}`);
  }
  const rows = await resp.json();
  return Array.isArray(rows) && rows.length ? rows[0] : body;
}

async function sbPatchPrimaryRow(table, patch) {
  const { url, key, configured } = getSupabaseConfig();
  if (!configured) throw new Error('Supabase chưa được cấu hình.');
  const resp = await fetch(
    `${url}/rest/v1/${encodeURIComponent(table)}?id=eq.primary`,
    {
      method: 'PATCH',
      headers: sbHeaders(key, { Prefer: 'return=representation' }),
      body: JSON.stringify({
        ...patch,
        updated_at: new Date().toISOString()
      })
    }
  );
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Supabase PATCH ${table} thất bại (${resp.status}): ${errText.slice(0, 200)}`);
  }
  const rows = await resp.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

/* ============================================================================
   GỘP DỮ LIỆU HAI CHIỀU CHO NHẬT KÝ TÍN NGƯỠNG (journal_state)
   ============================================================================ */

function toIdSet(arr) {
  const map = Object.create(null);
  if (Array.isArray(arr)) {
    arr.forEach(id => {
      if (id !== undefined && id !== null && String(id).trim()) {
        map[String(id).trim()] = true;
      }
    });
  }
  return map;
}

function mergeByIdAndUpdatedAt(remoteArr, clientArr, deletedIds, requireField) {
  const delSet = toIdSet(deletedIds);
  const map = Object.create(null);

  (Array.isArray(remoteArr) ? remoteArr : []).forEach(item => {
    if (!item || !item.id) return;
    const id = String(item.id);
    if (delSet[id]) return;
    map[id] = { ...item, id };
  });

  (Array.isArray(clientArr) ? clientArr : []).forEach(raw => {
    if (!raw || !raw.id) return;
    const id = String(raw.id);
    if (delSet[id]) return;
    if (requireField && !String(raw[requireField] || '').trim()) return;
    const existing = map[id];
    const clientTs = Number(raw.updatedAt) || 0;
    const remoteTs = Number(existing && existing.updatedAt) || 0;
    if (!existing || clientTs >= remoteTs) {
      map[id] = { ...raw, id, updatedAt: clientTs || Date.now() };
    }
  });

  return Object.values(map);
}

function mergeVisionMeta(remoteMeta, clientMeta) {
  const r = (remoteMeta && typeof remoteMeta === 'object') ? remoteMeta : {};
  const c = (clientMeta && typeof clientMeta === 'object') ? clientMeta : {};
  const merged = { ...r };
  Object.keys(c).forEach(yearKey => {
    const cm = c[yearKey];
    const rm = r[yearKey];
    if (!cm || typeof cm !== 'object') return;
    if (!rm || (Number(cm.updatedAt) || 0) >= (Number(rm.updatedAt) || 0)) {
      merged[yearKey] = cm;
    }
  });
  return merged;
}

function mergeJournalState(remoteRow, clientPayload) {
  const remote = remoteRow || {};
  const data = (clientPayload && typeof clientPayload === 'object') ? clientPayload : {};

  // 1. Nhật ký
  const entries = mergeByIdAndUpdatedAt(remote.entries, data.entries, data.deletedEntryIds);
  entries.sort((a, b) => {
    const cmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (cmp !== 0) return cmp;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });

  // 2. Quotes of Life
  const quotes = mergeByIdAndUpdatedAt(remote.quotes, data.quotes, data.deletedQuoteIds, 'text');
  quotes.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

  // 3. Vision Board
  const visionGoals = mergeByIdAndUpdatedAt(remote.vision_goals, data.visionGoals, data.deletedVisionGoalIds, 'title');
  visionGoals.sort((a, b) => {
    if ((Number(b.year) || 0) !== (Number(a.year) || 0)) return (Number(b.year) || 0) - (Number(a.year) || 0);
    if (a.scope !== b.scope) return a.scope === 'year' ? -1 : 1;
    if ((Number(a.month) || 0) !== (Number(b.month) || 0)) return (Number(a.month) || 0) - (Number(b.month) || 0);
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });

  // 4. Thành tựu
  const achievements = mergeByIdAndUpdatedAt(remote.achievements, data.achievements, data.deletedAchievementIds, 'title');
  achievements.sort((a, b) => {
    const cmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (cmp !== 0) return cmp;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });

  // 5. Phiên tĩnh lặng
  const delSessionSet = toIdSet(data.deletedSessionIds);
  const sessionMap = Object.create(null);
  (Array.isArray(remote.quiet_sessions) ? remote.quiet_sessions : []).forEach(item => {
    if (item && item.id && !delSessionSet[String(item.id)]) sessionMap[String(item.id)] = item;
  });
  (Array.isArray(data.quietSessions) ? data.quietSessions : []).forEach(raw => {
    if (!raw || !raw.id || delSessionSet[String(raw.id)]) return;
    sessionMap[String(raw.id)] = {
      id: String(raw.id),
      date: String(raw.date || ''),
      seconds: Math.max(0, Number(raw.seconds) || 0)
    };
  });
  const quietSessions = Object.values(sessionMap).sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || ''))
  );

  // 6. Pride Bank
  const delPrideSet = toIdSet(data.deletedPrideTxIds);
  const prideMap = Object.create(null);
  (Array.isArray(remote.pride_transactions) ? remote.pride_transactions : []).forEach(item => {
    if (item && item.id && !delPrideSet[String(item.id)]) prideMap[String(item.id)] = item;
  });
  (Array.isArray(data.prideTransactions) ? data.prideTransactions : []).forEach(raw => {
    if (!raw || !raw.id || delPrideSet[String(raw.id)]) return;
    if (!String(raw.note || '').trim()) return;
    prideMap[String(raw.id)] = { ...raw, id: String(raw.id) };
  });
  const prideTransactions = Object.values(prideMap).sort(
    (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
  );

  // 7. To-Do List
  const todos = mergeByIdAndUpdatedAt(remote.todos, data.todos, data.deletedTodoIds, 'title');
  todos.sort((a, b) => {
    if (Boolean(a.done) !== Boolean(b.done)) return a.done ? 1 : -1;
    const cmp = String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
    if (cmp !== 0) return cmp;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });

  // 8. Phòng Cầu Nguyện Riêng (tách biệt hoàn toàn khỏi Nhật ký)
  const remoteSettings = (remote.settings && typeof remote.settings === 'object') ? remote.settings : {};
  const clientSettings = (data.settings && typeof data.settings === 'object') ? data.settings : {};
  const privatePrayers = mergeByIdAndUpdatedAt(
    remoteSettings.privatePrayers,
    data.privatePrayers,
    data.deletedPrivatePrayerIds,
    'content'
  );
  privatePrayers.sort((a, b) => (Number(b.createdAt || b.updatedAt) || 0) - (Number(a.createdAt || a.updatedAt) || 0));

  // 9. Cài đặt & PIN & Vision Meta
  const mergedVisionMeta = mergeVisionMeta(
    remote.vision_meta || remoteSettings.visionMeta,
    data.visionMeta || clientSettings.visionMeta
  );

  const mergedSettings = {
    ...remoteSettings,
    theme: ['warm', 'mist', 'night'].includes(clientSettings.theme)
      ? clientSettings.theme
      : (remoteSettings.theme || 'warm'),
    fontSize: ['sm', 'md', 'lg'].includes(clientSettings.fontSize)
      ? clientSettings.fontSize
      : (remoteSettings.fontSize || 'md'),
    fontFamily: ['handwriting', 'patrick', 'classic'].includes(clientSettings.fontFamily)
      ? clientSettings.fontFamily
      : (remoteSettings.fontFamily || 'handwriting'),
    autoLockPast: typeof clientSettings.autoLockPast === 'boolean'
      ? clientSettings.autoLockPast
      : (typeof remoteSettings.autoLockPast === 'boolean' ? remoteSettings.autoLockPast : true),
    prideCardHolderName: String(clientSettings.prideCardHolderName || remoteSettings.prideCardHolderName || 'NGƯỜI DŨNG CẢM').trim(),
    prideAutoPoints: typeof clientSettings.prideAutoPoints === 'boolean'
      ? clientSettings.prideAutoPoints
      : (typeof remoteSettings.prideAutoPoints === 'boolean' ? remoteSettings.prideAutoPoints : true),
    prideMissPenalty: (Number(clientSettings.prideMissPenalty) === -3 || Number(clientSettings.prideMissPenalty) === -1)
      ? Number(clientSettings.prideMissPenalty)
      : (Number(remoteSettings.prideMissPenalty) === -3 ? -3 : -1),
    pinHash: remoteSettings.pinHash || '',
    pinRecoveryHash: remoteSettings.pinRecoveryHash || '',
    pinUpdatedAt: Number(remoteSettings.pinUpdatedAt) || 0,
    visionMeta: mergedVisionMeta,
    privatePrayers
  };

  const clientPinTs = Number(clientSettings.pinUpdatedAt) || 0;
  if (clientPinTs > mergedSettings.pinUpdatedAt) {
    mergedSettings.pinHash = String(clientSettings.pinHash || '');
    mergedSettings.pinRecoveryHash = String(clientSettings.pinRecoveryHash || '');
    mergedSettings.pinUpdatedAt = clientPinTs;
  }

  return {
    initialized: true,
    entries,
    quotes,
    vision_meta: mergedVisionMeta,
    vision_goals: visionGoals,
    achievements,
    quiet_sessions: quietSessions,
    pride_transactions: prideTransactions,
    todos,
    settings: mergedSettings
  };
}

function formatJournalApiResponse(row) {
  const settings = (row && row.settings && typeof row.settings === 'object') ? row.settings : {};
  const visionMeta = (row && row.vision_meta && typeof row.vision_meta === 'object')
    ? row.vision_meta
    : (settings.visionMeta || {});
  return {
    ok: true,
    storage: 'supabase',
    sheetName: 'Supabase (khai-huyen-90-ngay)',
    syncedAt: (row && row.updated_at) || new Date().toISOString(),
    entries: Array.isArray(row && row.entries) ? row.entries : [],
    quotes: Array.isArray(row && row.quotes) ? row.quotes : [],
    visionMeta,
    visionGoals: Array.isArray(row && row.vision_goals) ? row.vision_goals : [],
    achievements: Array.isArray(row && row.achievements) ? row.achievements : [],
    quietSessions: Array.isArray(row && row.quiet_sessions) ? row.quiet_sessions : [],
    prideTransactions: Array.isArray(row && row.pride_transactions) ? row.pride_transactions : [],
    todos: Array.isArray(row && row.todos) ? row.todos : [],
    privatePrayers: Array.isArray(settings.privatePrayers) ? settings.privatePrayers : [],
    settings: { ...settings, visionMeta }
  };
}

/**
 * Đảm bảo bảng journal_state đã có dữ liệu:
 * Nếu lần đầu chuyển sang Supabase (initialized === false) và vẫn còn GAS_WEBAPP_URL,
 * tự động kéo 100% dữ liệu cũ từ Google Sheet "Log" sang Supabase 1 lần duy nhất.
 */
async function ensureJournalRowSeeded() {
  let row = await sbGetPrimaryRow('journal_state');
  if (row && row.initialized) return row;

  const gasUrl = (process.env.GAS_WEBAPP_URL || '').trim();
  if (gasUrl) {
    try {
      const sep = gasUrl.includes('?') ? '&' : '?';
      const resp = await fetch(`${gasUrl}${sep}action=pull&_ts=${Date.now()}`, {
        method: 'GET',
        redirect: 'follow'
      });
      if (resp.ok) {
        const legacy = await resp.json();
        if (legacy && legacy.ok) {
          const seeded = mergeJournalState(row || {}, legacy);
          row = await sbUpsertPrimaryRow('journal_state', seeded);
          return row;
        }
      }
    } catch (err) {
      console.warn('Auto-import from GAS_WEBAPP_URL skipped:', err && err.message ? err.message : err);
    }
  }

  return row || {
    id: 'primary',
    initialized: false,
    entries: [],
    quotes: [],
    vision_meta: {},
    vision_goals: [],
    achievements: [],
    quiet_sessions: [],
    pride_transactions: [],
    todos: [],
    settings: {}
  };
}

/* ============================================================================
   GỘP DỮ LIỆU HAI CHIỀU CHO KINH THÁNH & MANA (bible_reading_state)
   ============================================================================ */

function parseIsoTime(val) {
  if (!val) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const t = Date.parse(String(val));
  return Number.isFinite(t) ? t : 0;
}

function mergeBibleState(remoteRaw, clientRaw) {
  const remote = (remoteRaw && typeof remoteRaw === 'object') ? remoteRaw : {};
  const client = (clientRaw && typeof clientRaw === 'object') ? clientRaw : {};

  if (!Object.keys(remote).length) return client;
  if (!Object.keys(client).length) return remote;

  const merged = {
    ...remote,
    ...client,
    goals: { daily: 1, weekly: 7, monthly: 30, ...(remote.goals || {}), ...(client.goals || {}) },
    deletedIds: {
      mana: { ...(remote.deletedIds?.mana || {}), ...(client.deletedIds?.mana || {}) },
      timeLogs: { ...(remote.deletedIds?.timeLogs || {}), ...(client.deletedIds?.timeLogs || {}) }
    }
  };

  if (parseIsoTime(remote.settingsUpdatedAt) > parseIsoTime(client.settingsUpdatedAt)) {
    ['enVersion', 'viewMode', 'theme', 'fontSize', 'fontFamily', 'goals', 'manaAutoOcr', 'geminiApiKey', 'settingsUpdatedAt'].forEach(k => {
      if (remote[k] !== undefined) merged[k] = remote[k];
    });
  }

  const rPin = remote.pinLock || {};
  const cPin = client.pinLock || {};
  if (parseIsoTime(rPin.updatedAt) > parseIsoTime(cPin.updatedAt)) {
    merged.pinLock = { enabled: false, hash: '', length: 4, recoveryHash: '', updatedAt: '', ...rPin };
  } else if (cPin.updatedAt || cPin.enabled) {
    merged.pinLock = { enabled: false, hash: '', length: 4, recoveryHash: '', updatedAt: '', ...cPin };
  }

  merged.highlights = { ...(remote.highlights || {}), ...(client.highlights || {}) };

  merged.notes = { ...(remote.notes || {}) };
  for (const [k, cn] of Object.entries(client.notes || {})) {
    const rn = merged.notes[k];
    if (!rn || parseIsoTime(cn && cn.updatedAt) >= parseIsoTime(rn && rn.updatedAt)) {
      merged.notes[k] = cn;
    }
  }

  merged.manaEntries = { ...(remote.manaEntries || {}) };
  for (const [id, cm] of Object.entries(client.manaEntries || {})) {
    const delTs = Number(merged.deletedIds.mana[id] || 0);
    if (delTs > parseIsoTime(cm && cm.updatedAt)) continue;
    const rm = merged.manaEntries[id];
    if (!rm || parseIsoTime(cm && cm.updatedAt) >= parseIsoTime(rm && rm.updatedAt)) {
      merged.manaEntries[id] = cm;
    }
  }
  for (const id of Object.keys(merged.manaEntries)) {
    if (Number(merged.deletedIds.mana[id] || 0) > parseIsoTime(merged.manaEntries[id]?.updatedAt)) {
      delete merged.manaEntries[id];
    }
  }

  merged.readChapters = Array.from(new Set([...(remote.readChapters || []), ...(client.readChapters || [])]));

  merged.readCounts = { ...(remote.readCounts || {}) };
  for (const [k, v] of Object.entries(client.readCounts || {})) {
    merged.readCounts[k] = Math.max(Number(merged.readCounts[k] || 0), Number(v || 0));
  }
  merged.openCounts = { ...(remote.openCounts || {}) };
  for (const [k, v] of Object.entries(client.openCounts || {})) {
    merged.openCounts[k] = Math.max(Number(merged.openCounts[k] || 0), Number(v || 0));
  }

  const rlMap = new Map();
  [...(remote.readLogs || []), ...(client.readLogs || [])].forEach(l => {
    if (l && l.key) rlMap.set(`${l.key}_${l.ts || l.date}`, l);
  });
  merged.readLogs = Array.from(rlMap.values()).sort((a, b) => (b.ts || 0) - (a.ts || 0));

  const tlMap = new Map();
  [...(remote.timeLogs || []), ...(client.timeLogs || [])].forEach(t => {
    if (t && t.id && !merged.deletedIds.timeLogs[t.id]) tlMap.set(t.id, t);
  });
  merged.timeLogs = Array.from(tlMap.values()).sort((a, b) => (b.ts || 0) - (a.ts || 0));

  return merged;
}

async function ensureBibleRowSeeded() {
  let row = await sbGetPrimaryRow('bible_reading_state');
  if (row && row.initialized) return row;

  const bibleGasUrl = (process.env.BIBLE_GAS_WEBAPP_URL || '').trim();
  if (bibleGasUrl) {
    try {
      const sep = bibleGasUrl.includes('?') ? '&' : '?';
      const resp = await fetch(`${bibleGasUrl}${sep}action=pull&_ts=${Date.now()}`, {
        method: 'GET',
        redirect: 'follow'
      });
      if (resp.ok) {
        const legacy = await resp.json();
        if (legacy && legacy.ok !== false && legacy.data && typeof legacy.data === 'object') {
          row = await sbUpsertPrimaryRow('bible_reading_state', {
            initialized: true,
            data: legacy.data
          });
          return row;
        }
      }
    } catch (err) {
      console.warn('Auto-import from BIBLE_GAS_WEBAPP_URL skipped:', err && err.message ? err.message : err);
    }
  }

  return row || { id: 'primary', initialized: false, data: {} };
}

module.exports = {
  isSupabaseConfigured,
  sbGetPrimaryRow,
  sbUpsertPrimaryRow,
  sbPatchPrimaryRow,
  mergeJournalState,
  formatJournalApiResponse,
  ensureJournalRowSeeded,
  mergeBibleState,
  ensureBibleRowSeeded
};
