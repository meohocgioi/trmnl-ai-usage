// Bot Telegram điều khiển plugin (chỉ chủ bot dùng được)
import { getUsage, fetchUsage, parseCookie, getKey } from './claude.js';
import { buildPayload, buildExt } from './view.js';
import { getExternal, maybeDispatch, EXT } from './external.js';
import { checkUpdate } from './updater.js';
import { screenPayload } from './screen.js';
import { localPreview } from './preview.js';
import { esc, stamp } from './util.js';

const REPO = (env) => env.GH_REPO || 'meohocgioi/trmnl-ai-usage';
const API = (env, m) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${m}`;

export async function tg(env, method, body) {
  const r = await fetch(API(env, method), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({}));
}

const kbMarkup = (kb) => (kb ? { reply_markup: { inline_keyboard: kb } } : {});

export function sendMsg(env, chatId, text, kb) {
  return tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...kbMarkup(kb) });
}

async function editOrSend(env, chatId, msgId, text, kb) {
  if (msgId) {
    const r = await tg(env, 'editMessageText', {
      chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...kbMarkup(kb),
    });
    if (r.ok || String(r.description || '').includes('not modified')) return r;
  }
  return sendMsg(env, chatId, text, kb);
}

// Rich message của Telegram (bảng, tiêu đề…). Telegram từ chối vì lý do gì thì gửi bản chữ thường thay thế.
async function richOrText(env, chatId, msgId, html, text, kb) {
  if (html) {
    const rich_message = { html, skip_entity_detection: true };
    if (msgId) {
      const r = await tg(env, 'editMessageText', { chat_id: chatId, message_id: msgId, rich_message, ...kbMarkup(kb) });
      if (r.ok || String(r.description || '').includes('not modified')) return r;
    }
    const r = await tg(env, 'sendRichMessage', { chat_id: chatId, rich_message, ...kbMarkup(kb) });
    if (r.ok) return r;
    console.log('rich message bị từ chối:', r.description);
  }
  return editOrSend(env, chatId, msgId, text, kb);
}

async function sendPhotoBytes(env, chatId, bytes, type, caption, kb) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', caption);
  fd.append('parse_mode', 'HTML');
  if (kb) fd.append('reply_markup', JSON.stringify({ inline_keyboard: kb }));
  fd.append('photo', new Blob([bytes], { type: type || 'image/png' }), 'trmnl.png');
  return (await fetch(API(env, 'sendPhoto'), { method: 'POST', body: fd })).ok;
}

async function secretToken(env) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('trmnl-ai-usage:' + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

export async function ownerId(env) {
  return env.TELEGRAM_OWNER_ID || (await env.KV.get('owner'));
}

// ---------- Cài đặt ----------
export const DEFAULT_SETTINGS = { showClaude: true, showChatgpt: true, alertReset: true, alertWeek: true, alertSession: true };
export async function getSettings(env) {
  return { ...DEFAULT_SETTINGS, ...((await env.KV.get('settings', 'json')) || {}) };
}

const COMMANDS = [
  { command: 'status', description: '📊 Usage Claude hiện tại' },
  { command: 'cookie', description: '🔑 Gửi cookie Claude: /cookie sk-ant-...' },
  { command: 'cookiegpt', description: '🔑 Gửi cookie ChatGPT' },
  { command: 'preview', description: '🖼 Xem trước màn hình TRMNL' },

  { command: 'setting', description: '⚙️ Chọn dịch vụ hiện trên TRMNL + cảnh báo' },
  { command: 'trmnl', description: '🔗 Polling URL cho TRMNL' },
  { command: 'update', description: '🔄 Cập nhật ngay: số liệu + code mới nhất' },
  { command: 'version', description: '🏷 Phiên bản đang chạy' },
  { command: 'help', description: '❓ Hướng dẫn' },
];

const MAIN_KB = [
  [{ text: '📊 Usage', callback_data: 'status' }, { text: '🖼 Preview TRMNL', callback_data: 'preview' }],
  [{ text: '⚙️ Cài đặt', callback_data: 'settings' }, { text: '🔑 Cookie', callback_data: 'cookiehelp' }],
];

export async function setupWebhook(env, origin, opts = {}) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'Chưa có TELEGRAM_BOT_TOKEN' };
  const url = origin + '/tg';
  const retry = (method, body) => tg(env, method, body);
  const me = await tg(env, 'getMe', {});
  if (!me.ok) return { ok: false, version: env.VERSION || null, bot: me }; // bot đang bị Telegram khoá tạm — thử lại sau
  let info = await tg(env, 'getWebhookInfo', {});
  let webhook = { ok: true, skipped: 'đã đúng URL' };
  if (info?.result?.url !== url) {
    webhook = await retry('setWebhook', {
      url,
      secret_token: await secretToken(env),
      allowed_updates: ['message', 'callback_query'],
    });
    info = await tg(env, 'getWebhookInfo', {});
  }
  const commands = await retry('setMyCommands', { commands: COMMANDS });
  let notified = false;
  const owner = await ownerId(env);
  const hookOk = info?.result?.url === url;
  // Lần đầu bot nối được: chào + hướng dẫn gửi cookie
  if (opts.welcome && hookOk && owner && !(await env.KV.get('welcomed:' + env.TELEGRAM_BOT_TOKEN.split(':')[0]))) {
    const has = !!(await getKey(env));
    await sendMsg(env, owner,
      `👋 <b>Bot Claude usage đã kết nối!</b>\n\n` + (has ? 'Đã có cookie Claude. Bấm 📊 Usage để xem.' : '🔑 <b>Bước tiếp theo:</b> gửi cookie Claude.\n\n' + COOKIE_HELP), MAIN_KB);
    await env.KV.put('welcomed:' + env.TELEGRAM_BOT_TOKEN.split(':')[0], '1');
  }
  if (owner && env.VERSION && (await env.KV.get('notifiedVersion')) !== env.VERSION) {
    await sendMsg(env, owner, `✅ <b>Đã cập nhật xong!</b>\n🏷 Phiên bản <code>${esc(env.VERSION)}</code>\n📝 ${esc(env.VERSION_MSG || '')}`, MAIN_KB);
    await env.KV.put('notifiedVersion', env.VERSION);
    notified = true;
  }
  const hook = info?.result || {};
  return {
    ok: hook.url === url,
    version: env.VERSION || null,
    bot: me?.result ? '@' + me.result.username : me,
    webhook_url: hook.url || null,
    webhook_last_error: hook.last_error_message || null,
    pending: hook.pending_update_count ?? null,
    notified, webhook, commands,
  };
}

// ---------- Nội dung ----------
const tbar = (pct, n = 12) => {
  const f = pct > 0 ? Math.max(1, Math.round((Math.min(100, pct) / 100) * n)) : 0; // đã dùng chút ít vẫn hiện 1 nấc
  return '▰'.repeat(f) + '▱'.repeat(n - f);
};

// Tin nhắn Usage: mỗi dịch vụ một khối cùng kiểu — thanh % thẳng cột, chi tiết thụt dòng bên dưới
const padLabel = (t, n) => t + ' '.repeat(Math.max(0, n - [...t].length));
const meterRow = (label, pct, w) => `<code>${esc(padLabel(label, w))} ${tbar(pct, 10)} ${String(pct).padStart(3)}%</code>`;
const sub = (parts) => `   └ ${parts.filter(Boolean).join(' · ')}`;

function meterLines(b, label, w, { pace = false, idleNote = 'chưa bắt đầu' } = {}) {
  const L = [meterRow(label, b.pct, w)];
  if (b.idle) L.push(sub([`<i>${b.pct > 0 ? 'đã qua giờ reset' : idleNote}</i>`]));
  else if (b.reset_at) L.push(sub([`reset ${b.reset_at}`, b.reset_in && `còn <b>${b.reset_in}</b>`, pace && b.pace_label && `<i>${b.pace_label}</i>`]));
  return L;
}

function claudeBlock(p) {
  const L = [`<b>✳️ Claude</b>${p.plan ? ` · ${esc(p.plan)}` : ''}`];
  const w = Math.max(5, ...[p.session && 'Phiên', p.week && 'Tuần'].filter(Boolean).map((t) => [...t].length));
  L.push(...meterLines(p.session, 'Phiên', w, { idleNote: 'chưa bắt đầu — tính từ tin nhắn đầu tiên' }));
  if (p.week) {
    L.push(...meterLines(p.week, 'Tuần', w, { pace: true }));
    if (p.parts.length) L.push(sub([p.parts.map((x) => `${esc(x.name)} ${x.pct}%`).join(' · ')]));
  }
  if (p.reset) {
    const r = p.reset;
    L.push(`♻️ Full reset <b>${r.left}/${r.total}</b> lượt`);
    L.push(sub([r.expires_short && `hạn ${r.expires_short}`, r.remaining && `còn <b>${r.remaining}</b>${r.urgent ? ' ⚠️' : ''}`]));
  } else {
    L.push('♻️ Full reset: <i>không có lượt</i>');
  }
  if (p.error) L.push(`⚠️ <i>Đang hiện số liệu cũ — ${esc(p.error)}</i>`);
  return L;
}

function extBlock(r) {
  const L = [`<b>${r.key === 'chatgpt' ? '🟢' : '🔷'} ${esc(r.name)}</b>${r.plan ? ` · ${esc(r.plan)}` : ''}`];
  if (r.has_data) {
    const rows = [r.session, r.week].filter(Boolean).map((b) => [b, b.label_short || b.label || 'Tuần']);
    const w = Math.max(5, ...rows.map(([, t]) => [...t].length));
    for (const [b, t] of rows) L.push(...meterLines(b, t, w, { pace: b === r.week }));
    if (r.resets) {
      L.push(`♻️ Lượt reset <b>${r.resets.big}</b>`);
      L.push(sub([r.resets.left <= 0 ? 'đã hết lượt' : r.resets.usable > 0 ? '<b>dùng ngay được</b>' : 'dùng được khi chạm giới hạn']));
    }
  }
  if (r.error) L.push(`⚠️ <i>${r.has_data ? 'Đang hiện số liệu cũ — ' : ''}${esc(r.error)}</i>`);
  return L;
}

function statusText(p, rows = []) {
  if (!p.has_data) {
    return p.error_code === 'nokey'
      ? '🔑 <b>Chưa có cookie Claude.</b>\n\n' + COOKIE_HELP
      : `❌ <b>Chưa đọc được usage</b>\n<code>${esc(p.error)}</code>`;
  }
  const ext = rows.filter(Boolean);
  const blocks = [claudeBlock(p), ...ext.map(extBlock)].map((b) => b.join('\n'));
  const times = [['Claude', p.data_at], ...ext.filter((r) => r.has_data).map((r) => [r.name, r.data_at])];
  blocks.push(times.length > 1 ? `🕒 ${times.map(([n, t]) => `${n} ${t}`).join(' · ')}` : `🕒 Số liệu lúc ${p.data_at}`);
  return blocks.join('\n\n');
}

// Tin nhắn Usage dạng rich message: mỗi dịch vụ một tiêu đề + một bảng (Hạn mức · Đã dùng · Reset)
const td = (h, align) => `<td${align ? ` align="${align}"` : ''}>${h}</td>`;
const tr3 = (a, b, c) => `<tr>${td(a)}${td(b, 'right')}${td(c)}</tr>`;
const table = (rows) => `<table striped compact><tr><th>Hạn mức</th><th>Đã dùng</th><th>Reset</th></tr>${rows.join('')}</table>`;
const meterCell = (pct) => `<code>${tbar(pct, 8)}</code> <b>${pct}%</b>`;
function resetCell(b, { pace = false, idleNote = 'chưa bắt đầu' } = {}) {
  if (b.idle) return `<i>${b.pct > 0 ? 'đã qua giờ reset' : idleNote}</i>`;
  if (!b.reset_at) return '';
  return [esc(b.reset_at), b.reset_in && `còn ${esc(b.reset_in)}`, pace && b.pace_label && `<i>${esc(b.pace_label)}</i>`].filter(Boolean).join(' · ');
}
const heading = (icon, name, plan) => `<h3>${icon} ${esc(name)}${plan ? ` · ${esc(plan)}` : ''}</h3>`;
const warn = (t) => `<blockquote>⚠️ ${t}</blockquote>`;

function claudeRich(p) {
  const rows = [tr3('Phiên', meterCell(p.session.pct), resetCell(p.session, { idleNote: 'chưa bắt đầu — tính từ tin nhắn đầu tiên' }))];
  if (p.week) {
    rows.push(tr3('Tuần', meterCell(p.week.pct), resetCell(p.week, { pace: true })));
    for (const x of p.parts) rows.push(tr3(`↳ ${esc(x.name)}`, `${x.pct}%`, ''));
  }
  if (p.reset) {
    const r = p.reset;
    rows.push(tr3('Full reset', `<b>${r.left}/${r.total}</b> lượt`,
      [r.expires_short && `hạn ${esc(r.expires_short)}`, r.remaining && `còn ${esc(r.remaining)}${r.urgent ? ' ⚠️' : ''}`].filter(Boolean).join(' · ')));
  } else {
    rows.push(tr3('Full reset', '<b>0</b>', '<i>không có lượt</i>'));
  }
  return heading('✳️', 'Claude', p.plan) + table(rows) + (p.error ? warn(`Đang hiện số liệu cũ — ${esc(p.error)}`) : '');
}

function extRich(r) {
  let h = heading(r.key === 'chatgpt' ? '🟢' : '🔷', r.name, r.plan);
  if (r.has_data) {
    const rows = [r.session, r.week].filter(Boolean).map((b) => tr3(esc(b.label_short || b.label || 'Tuần'), meterCell(b.pct), resetCell(b, { pace: b === r.week })));
    if (r.resets) {
      rows.push(tr3('Lượt reset', `<b>${esc(r.resets.big)}</b>`,
        r.resets.left <= 0 ? 'đã hết lượt' : r.resets.usable > 0 ? '<b>dùng ngay được</b>' : 'dùng được khi chạm giới hạn'));
    }
    h += table(rows);
  }
  if (r.error) h += warn(`${r.has_data ? 'Đang hiện số liệu cũ — ' : ''}${esc(r.error)}`);
  return h;
}

// Trả về null khi chưa có số liệu Claude (khi đó dùng tin nhắn chữ hướng dẫn như cũ)
function statusRich(p, rows = []) {
  if (!p.has_data) return null;
  const ext = rows.filter(Boolean);
  const times = [['Claude', p.data_at], ...ext.filter((r) => r.has_data).map((r) => [r.name, r.data_at])];
  const foot = times.length > 1 ? `🕒 Số liệu lúc: ${times.map(([n, t]) => `${esc(n)} ${esc(t)}`).join(' · ')}` : `🕒 Số liệu lúc ${esc(p.data_at)}`;
  return [claudeRich(p), ...ext.map(extRich)].join('<hr/>') + `<footer>${foot}</footer>`;
}

const COOKIE_HELP =
  `<b>Cách lấy cookie</b> (trên máy tính, Chrome đã đăng nhập claude.ai):\n` +
  `1. Mở <b>claude.ai</b> → bấm <b>F12</b> (Mac: <b>Cmd+Option+I</b>)\n` +
  `2. Tab <b>Application</b> → <b>Cookies</b> → <b>https://claude.ai</b>\n` +
  `3. Tìm dòng <b>sessionKey</b> → bấm đúp ô Value → copy (bắt đầu bằng <code>sk-ant-sid</code>)\n` +
  `4. Gửi cho bot: <code>/cookie sk-ant-sid...</code>\n\n` +
  `🔒 Bot sẽ xoá tin nhắn chứa cookie ngay sau khi lưu. Cookie mở được tài khoản Claude của bạn — không gửi cho ai khác.\n` +
  `ℹ️ Nếu bạn bấm <b>Log out</b> trên trình duyệt đó, cookie mất hiệu lực → bot sẽ báo để bạn gửi cookie mới.`;

function settingsView(s, note = '') {
  const on = (v) => (v ? '✅ BẬT' : '⬜ TẮT');
  const box = (v) => (v ? '☑️' : '⬜');
  const text =
    `<b>⚙️ Cài đặt</b>\n\n` +
    `<b>📺 Hiện trên TRMNL</b> (bấm để tích / bỏ tích)\n` +
    `${box(s.showClaude)} Claude\n${box(s.showChatgpt)} ChatGPT\n` +
    `<i>Chỉ tích Claude → màn hình chi tiết Claude. Tích cả hai → màn hình gộp AI USAGE.\nTRMNL đổi ở lần làm mới tới (≤ 15 phút) — hoặc /preview để xem ngay.</i>\n\n` +
    `<b>🔔 Cảnh báo qua Telegram</b>\n` +
    `♻️ Nhắc dùng <b>Full reset</b> trước khi hết hạn (còn 3 ngày, 1 ngày): <b>${on(s.alertReset)}</b>\n` +
    `📅 Claude tuần đạt 90% / 100%: <b>${on(s.alertWeek)}</b>\n` +
    `⏱ Claude phiên chạm 100% (kèm giờ reset): <b>${on(s.alertSession)}</b>\n` +
    `<i>Cookie hết hạn luôn được báo.</i>\n\n` +
    `🔄 Số liệu + code tự cập nhật <b>15 phút/lần</b> · ép cập nhật ngay: /update` +
    (note ? `\n\n${note}` : '');
  const kb = [
    [
      { text: `${box(s.showClaude)} Claude`, callback_data: 'tog:showClaude' },
      { text: `${box(s.showChatgpt)} ChatGPT`, callback_data: 'tog:showChatgpt' },
    ],
    [{ text: `♻️ Nhắc Full reset: ${s.alertReset ? 'BẬT' : 'TẮT'}`, callback_data: 'tog:alertReset' }],
    [{ text: `📅 Tuần 90%: ${s.alertWeek ? 'BẬT' : 'TẮT'}`, callback_data: 'tog:alertWeek' }, { text: `⏱ Phiên 100%: ${s.alertSession ? 'BẬT' : 'TẮT'}`, callback_data: 'tog:alertSession' }],
    [{ text: '🖼 Xem trước TRMNL', callback_data: 'preview' }, { text: '⬅️ Menu', callback_data: 'status' }],
  ];
  return { text, kb };
}

const HELP =
  `<b>❓ Hướng dẫn</b>\n\n` +
  `/status – usage Claude hiện tại\n` +
  `/cookie sk-ant-... – lưu cookie Claude (bot tự xoá tin nhắn)\n` +
  `/cookiegpt – cập nhật cookie ChatGPT (dán cookie, bot tự xoá tin nhắn)\n` +
  `/preview – xem trước màn hình TRMNL (đúng như lần refresh tới)\n` +

  `/preview all – xem cả 4 cỡ (full, nửa ngang, nửa dọc, 1/4)\n` +
  `/setting – chọn hiện Claude / ChatGPT trên TRMNL, bật/tắt cảnh báo\n` +
  `/trmnl – Polling URL để cài plugin trên TRMNL\n` +
  `/update – cập nhật ngay số liệu + code mới nhất (bình thường tự làm 15 phút/lần)\n` +
  `/version – phiên bản đang chạy`;

const VIEW_NAME = {
  markup_full: 'Toàn màn hình', markup_half_horizontal: 'Nửa ngang',
  markup_half_vertical: 'Nửa dọc', markup_quadrant: '1/4 màn hình',
};

async function doStatus(env, chatId, msgId, force = true) {
  const { data, error } = await getUsage(env, { force });
  const ext = await getExternal(env);
  const rows = EXT.map((k) => buildExt(k, ext[k]));
  const p = buildPayload(data, error);
  return richOrText(env, chatId, msgId, statusRich(p, rows), statusText(p, rows), MAIN_KB);
}

async function doPreview(env, chatId, all) {
  const wait = await sendMsg(env, chatId, '⏳ Đang vẽ màn hình TRMNL với số liệu hiện tại… (~5–15 giây)');
  const views = all ? ['markup_full', 'markup_half_horizontal', 'markup_half_vertical', 'markup_quadrant'] : ['markup_full'];
  try {
    // Vẽ bằng đúng giao diện + dữ liệu mà TRMNL nhận, ngay trên Cloudflare (không cần khoá TRMNL)
    const { data, error } = await getUsage(env, { force: true });
    const imgs = await localPreview(env, await screenPayload(env, data, error), views);
    for (let i = 0; i < imgs.length; i++) {
      const im = imgs[i];
      const cap = i === 0
        ? `🖼 <b>Preview TRMNL</b> · ${VIEW_NAME[im.view] || im.view}\n<i>Đúng như màn hình sẽ hiện ở lần TRMNL refresh tới.</i>`
        : `🖼 ${VIEW_NAME[im.view] || im.view}`;
      await sendPhotoBytes(env, chatId, im.bytes, im.type, cap, i === imgs.length - 1 ? MAIN_KB : undefined);
    }
    if (wait?.result?.message_id) await tg(env, 'deleteMessage', { chat_id: chatId, message_id: wait.result.message_id });
  } catch (e) {
    await editOrSend(env, chatId, wait?.result?.message_id, `❌ Không lấy được preview.\n<code>${esc(e.message).slice(0, 500)}</code>`, MAIN_KB);
  }
}

async function saveCookie(env, chatId, msgId, text) {
  // Xoá tin nhắn có cookie trước tiên
  if (msgId) await tg(env, 'deleteMessage', { chat_id: chatId, message_id: msgId });
  const key = parseCookie(text);
  if (!key) return sendMsg(env, chatId, '⚠️ Không thấy cookie hợp lệ (phải bắt đầu bằng <code>sk-ant-</code>).\n\n' + COOKIE_HELP);
  const wait = await sendMsg(env, chatId, '🔐 Đã xoá tin nhắn chứa cookie. Đang kiểm tra với claude.ai…');
  const wid = wait?.result?.message_id;
  try {
    const data = await fetchUsage(env, key);
    await env.KV.put('claude:key', key);
    await env.KV.put('claude:last', JSON.stringify(data));
    await env.KV.delete('claude:err');
    await env.KV.delete('claude:gherr');
    await env.KV.delete('alert:cookie');
    await maybeDispatch(env, true).catch(() => {});
    return editOrSend(env, chatId, wid, '✅ <b>Đã lưu cookie, đọc usage thành công!</b>\n\n' + statusText(buildPayload(data, null)), MAIN_KB);
  } catch (e) {
    if (e.code === 'blocked' || e.code === 'http') {
      // Máy chủ bot bị claude.ai chặn kiểm tra → vẫn lưu, nhờ GitHub kiểm tra
      await env.KV.put('claude:key', key);
      await env.KV.delete('alert:cookie');
      await maybeDispatch(env, true).catch(() => {});
      return editOrSend(env, chatId, wid,
        '💾 <b>Đã lưu cookie.</b>\nMáy chủ của bot đang bị claude.ai chặn kiểm tra, nên GitHub sẽ kiểm tra giúp trong ~1 phút.\nGõ /status sau 1–2 phút: nếu vẫn báo cookie hết hạn thì cookie chưa đúng.', MAIN_KB);
    }
    return editOrSend(env, chatId, wid, `❌ Cookie không dùng được: <b>${esc(e.message)}</b>\n<i>Chưa lưu. Hãy lấy lại cookie mới.</i>\n\n` + COOKIE_HELP);
  }
}

// ---------- Cookie ChatGPT ----------
// Cookie ChatGPT rất dài (Telegram tự tách thành nhiều tin nhắn) → gom từng đoạn vào KV, bấm "Đã dán xong" để ghép.
// Máy chủ bot không gọi được chatgpt.com, nên GitHub kiểm tra cookie rồi bot báo kết quả.
const COOKIE_KB = [[{ text: '✳️ Claude', callback_data: 'ckh:claude' }, { text: '🟢 ChatGPT', callback_data: 'ckh:gpt' }]];
const GPT_DONE_KB = [[{ text: '✅ Đã dán xong', callback_data: 'gptdone' }, { text: '🚫 Huỷ', callback_data: 'gptcancel' }]];
const GPT_COOKIE_HELP =
  `<b>🟢 Cập nhật cookie ChatGPT</b>\n\n` +
  `Trên máy tính, Chrome đã đăng nhập chatgpt.com:\n` +
  `1. Mở <b>chatgpt.com</b> → bấm <b>F12</b> → tab <b>Network</b> → bấm <b>F5</b>\n` +
  `2. Gõ <code>backend-api</code> vào ô lọc → bấm một dòng bất kỳ\n` +
  `3. Tab <b>Headers</b> → <b>Request Headers</b> → dòng <b>cookie:</b> → chuột phải → <b>Copy value</b>\n` +
  `4. <b>Dán vào đây và gửi.</b> Cookie rất dài nên Telegram sẽ tự tách thành vài tin nhắn — cứ gửi hết\n` +
  `5. Bấm <b>✅ Đã dán xong</b>\n\n` +
  `🔒 Bot xoá từng tin nhắn chứa cookie ngay khi nhận. Bạn có 15 phút để dán.`;

async function gptPartKeys(env) {
  const l = await env.KV.list({ prefix: 'gpt:part:' });
  return (l.keys || []).map((k) => k.name).sort();
}
async function clearGptParts(env) {
  for (const k of await gptPartKeys(env)) await env.KV.delete(k);
  await env.KV.delete('gpt:mode');
}
async function startGptCookie(env, chatId) {
  await clearGptParts(env);
  await env.KV.put('gpt:mode', String(chatId), { expirationTtl: 900 });
  return sendMsg(env, chatId, GPT_COOKIE_HELP, [[{ text: '🚫 Huỷ', callback_data: 'gptcancel' }]]);
}
async function saveGptPart(env, chatId, msgId, raw) {
  if (msgId) await tg(env, 'deleteMessage', { chat_id: chatId, message_id: msgId });
  await env.KV.put('gpt:part:' + String(msgId || Date.now()).padStart(14, '0'), String(raw || ''), { expirationTtl: 900 });
  await env.KV.put('gpt:mode', String(chatId), { expirationTtl: 900 });
  return sendMsg(env, chatId, `📥 Đã nhận 1 đoạn (${String(raw || '').length} ký tự) và xoá tin nhắn.\nGửi hết các đoạn rồi bấm <b>✅ Đã dán xong</b>.`, GPT_DONE_KB);
}
async function saveGptFile(env, chatId, msg) {
  const d = msg.document;
  if (!d || d.file_size > 200000) return sendMsg(env, chatId, '⚠️ File quá lớn hoặc không đọc được. Hãy dán cookie dạng chữ.');
  const f = await tg(env, 'getFile', { file_id: d.file_id });
  const path = f?.result?.file_path;
  if (!path) return sendMsg(env, chatId, '⚠️ Không tải được file. Hãy dán cookie dạng chữ.');
  const txt = await (await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`)).text();
  return saveGptPart(env, chatId, msg.message_id, txt.trim());
}
// Ghép các đoạn thành chuỗi cookie; trả null nếu không có session-token
export function normalizeGptCookie(joined) {
  let c = String(joined || '').replace(/[\r\n]+/g, '').trim().replace(/^cookie:\s*/i, '');
  if (!c) return null;
  if (!/=/.test(c.slice(0, 80)) && !/[;\s]/.test(c) && c.length > 500) c = '__Secure-next-auth.session-token=' + c; // chỉ dán riêng giá trị token
  if (!/__Secure-next-auth\.session-token(\.\d+)?=[^;\s]{100,}/.test(c)) return null;
  return c;
}
async function finishGptCookie(env, chatId, msgId) {
  const keys = await gptPartKeys(env);
  if (!keys.length) return editOrSend(env, chatId, msgId, '⚠️ Chưa nhận được đoạn cookie nào. Gõ /cookiegpt rồi dán cookie.', MAIN_KB);
  let joined = '';
  for (const k of keys) joined += (await env.KV.get(k)) || '';
  const cookie = normalizeGptCookie(joined);
  if (!cookie) {
    await clearGptParts(env);
    return editOrSend(env, chatId, msgId,
      `❌ Trong ${keys.length} đoạn đã nhận (${joined.length} ký tự) không có <code>__Secure-next-auth.session-token</code> — chưa lưu gì.\nHãy copy lại đúng dòng <b>cookie:</b> rồi thử lại bằng /cookiegpt.`, MAIN_KB);
  }
  await env.KV.put('chatgpt:cookie', cookie);
  await clearGptParts(env);
  await env.KV.delete('alert:gptcookie');
  await env.KV.put('gpt:pending', JSON.stringify({ chatId, at: Date.now() }), { expirationTtl: 1800 });
  const d = await maybeDispatch(env, true).catch((e) => ({ error: String(e) }));
  return editOrSend(env, chatId, msgId,
    `💾 <b>Đã lưu cookie ChatGPT</b> (${keys.length} đoạn, ${cookie.length} ký tự).\n` +
    (d.status === 204 ? '⏳ GitHub đang kiểm tra với chatgpt.com — bot sẽ báo kết quả trong 1–2 phút.' : `⚠️ Chưa kích hoạt được GitHub (${esc(JSON.stringify(d))}) — lần lấy số liệu tự động tới (≤ 15 phút) sẽ kiểm tra.`), MAIN_KB);
}

// ---------- Xử lý update ----------
export async function handleTelegram(req, env) {
  if (!env.TELEGRAM_BOT_TOKEN) return new Response('no token', { status: 503 });
  if (req.headers.get('x-telegram-bot-api-secret-token') !== (await secretToken(env))) {
    return new Response('forbidden', { status: 403 });
  }
  const upd = await req.json();
  const origin = new URL(req.url).origin;
  const dk = 'upd:' + upd.update_id;
  if (await env.KV.get(dk)) return new Response('dup');
  await env.KV.put(dk, '1', { expirationTtl: 600 });
  try {
    await processUpdate(env, upd, origin);
  } catch (e) {
    console.error('telegram', e);
  }
  return new Response('ok');
}

async function processUpdate(env, upd, origin) {
  const msg = upd.message || upd.callback_query?.message;
  const from = upd.message?.from || upd.callback_query?.from;
  if (!msg || !from) return;
  const chatId = msg.chat.id;

  // Chủ bot: TELEGRAM_OWNER_ID, hoặc người đầu tiên bấm /start
  let owner = await ownerId(env);
  if (!owner) {
    owner = String(from.id);
    await env.KV.put('owner', owner);
  }
  if (String(from.id) !== String(owner)) {
    if (upd.message) await sendMsg(env, chatId, '⛔ Bot này là bot riêng.');
    return;
  }

  if (upd.callback_query) {
    const data = upd.callback_query.data || '';
    await tg(env, 'answerCallbackQuery', { callback_query_id: upd.callback_query.id });
    const mid = msg.message_id;
    if (data === 'status') return doStatus(env, chatId, mid);
    if (data === 'preview') return doPreview(env, chatId, false);
    if (data === 'cookiehelp') return sendMsg(env, chatId, '🔑 <b>Cập nhật cookie cho dịch vụ nào?</b>', COOKIE_KB);
    if (data === 'ckh:claude') return sendMsg(env, chatId, COOKIE_HELP);
    if (data === 'ckh:gpt') return startGptCookie(env, chatId);
    if (data === 'gptdone') return finishGptCookie(env, chatId, mid);
    if (data === 'gptcancel') { await clearGptParts(env); return editOrSend(env, chatId, mid, '🚫 Đã huỷ, không lưu gì.', MAIN_KB); }
    if (data === 'settings') { const v = settingsView(await getSettings(env)); return editOrSend(env, chatId, mid, v.text, v.kb); }
    if (data.startsWith('tog:')) {
      const s = await getSettings(env);
      const k = data.slice(4);
      let note = '';
      if (k in DEFAULT_SETTINGS) {
        s[k] = !s[k];
        if (!s.showClaude && !s.showChatgpt) { s[k] = true; note = '⚠️ Phải hiện ít nhất 1 dịch vụ.'; }
        else await env.KV.put('settings', JSON.stringify(s));
      }
      const v = settingsView(s, note);
      return editOrSend(env, chatId, mid, v.text, v.kb);
    }
    return;
  }

  const text = (msg.text || '').trim();
  const isCmd = /^\/[a-z_]+(@\w+)?(\s|$)/i.test(text);
  // Đang chờ cookie ChatGPT (hoặc tin nhắn trông giống cookie ChatGPT) → gom từng đoạn
  if (!isCmd && !/sk-ant-[\w-]{20,}/.test(text)) {
    const gptMode = await env.KV.get('gpt:mode');
    if (msg.document && gptMode) return saveGptFile(env, chatId, msg);
    if (text && (gptMode || /session-token/.test(text) || text.length > 1500)) return saveGptPart(env, chatId, msg.message_id, msg.text);
  }
  // Dán thẳng cookie Claude (không kèm lệnh) cũng nhận
  if (!text.startsWith('/') && /sk-ant-[\w-]{20,}/.test(text)) return saveCookie(env, chatId, msg.message_id, text);

  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = (cmdRaw || '').toLowerCase().replace(/@.*$/, '');
  const arg = rest.join(' ').trim();

  switch (cmd) {
    case '/start': {
      const has = !!(await getKey(env));
      return sendMsg(env, chatId,
        `<b>✳️ Claude usage → TRMNL</b>\n\nBot hiện usage gói Claude của bạn (phiên hiện tại, tuần này, Full reset) lên màn hình TRMNL.\n\n` +
        (has ? '🔑 Đã có cookie Claude. Bấm 📊 Usage để xem.' : '🔑 <b>Bước đầu tiên:</b> gửi cookie Claude.\n\n' + COOKIE_HELP), MAIN_KB);
    }
    case '/help':
      return sendMsg(env, chatId, HELP, MAIN_KB);
    case '/status':
      return doStatus(env, chatId, null);
    case '/cookiegpt':
      if (!arg) return startGptCookie(env, chatId);
      await env.KV.put('gpt:mode', String(chatId), { expirationTtl: 900 });
      return saveGptPart(env, chatId, msg.message_id, msg.text.replace(/^\/cookiegpt(@\w+)?\s+/i, ''));
    case '/cookie':
      if (!arg) return sendMsg(env, chatId, '🔑 <b>Cập nhật cookie cho dịch vụ nào?</b>', COOKIE_KB);
      if (/session-token/.test(arg)) return saveGptPart(env, chatId, msg.message_id, msg.text.replace(/^\/cookie(@\w+)?\s+/i, ''));
      return saveCookie(env, chatId, msg.message_id, arg);
    case '/setting':
    case '/settings': {
      const v = settingsView(await getSettings(env));
      return sendMsg(env, chatId, v.text, v.kb);
    }
    case '/refresh': {
      const r = await maybeDispatch(env, true);
      return sendMsg(env, chatId, r.status === 204
        ? '🔄 Đang lấy usage ChatGPT + Gemini trên GitHub… khoảng 1 phút nữa gõ /status để xem.'
        : `❌ Không kích hoạt được GitHub (${esc(JSON.stringify(r))})`);
    }
    case '/preview':
      return doPreview(env, chatId, /^(all|tat ca|tất cả)$/i.test(arg));
    case '/trmnl':
      return sendMsg(env, chatId, `<b>🖼 Cài đặt TRMNL</b>\n\nStrategy: <b>Polling</b>\nPolling URL:\n<code>${origin}/trmnl</code>`);
    case '/version':
      return sendMsg(env, chatId, `🏷 Phiên bản đang chạy: <code>${esc(env.VERSION || 'chưa rõ')}</code>\n📝 ${esc(env.VERSION_MSG || '')}`);
    case '/refresh':
    case '/update': {
      const wait = await sendMsg(env, chatId, '🔄 <b>Đang cập nhật…</b>');
      const wid = wait?.result?.message_id;
      const L = ['🔄 <b>Cập nhật ngay</b>', ''];
      // 1) Số liệu: Claude trực tiếp + GitHub (Claude + ChatGPT)
      const { data, error } = await getUsage(env, { force: true });
      L.push(data && !error ? `✅ Claude: đọc trực tiếp lúc ${stamp(data.at)}` : `⏳ Claude: đọc trực tiếp không được (${esc(error?.message || '?')}) — chờ GitHub`);
      const d = await maybeDispatch(env, true);
      L.push(d.status === 204 ? '⏳ GitHub đang lấy số liệu Claude + ChatGPT (~1 phút)' : `❌ Không kích hoạt được GitHub (${esc(JSON.stringify(d))})`);
      // 2) Code mới nhất
      if (!env.GH_TOKEN) L.push('⚠️ Chưa có secret <code>GH_TOKEN</code> nên không cập nhật code được.');
      else {
        try {
          const u = await checkUpdate(env, { force: true });
          L.push(u.isNew
            ? `🚀 Có code mới <code>${esc(u.latest.sha)}</code> (${esc(u.latest.msg)}) — đang deploy, bot báo ✅ khi xong`
            : `✅ Code đã mới nhất (<code>${esc(u.current || '?')}</code>) — vẫn deploy lại cho chắc`);
        } catch (e) { L.push(`❌ Kiểm tra code lỗi: ${esc(e.message)}`); }
      }
      L.push('', '<i>Khoảng 1–2 phút nữa gõ /status hoặc /preview để xem.</i>');
      return editOrSend(env, chatId, wid, L.join('\n'), MAIN_KB);
    }
    default:
      if (cmd) return sendMsg(env, chatId, '🤔 Không hiểu lệnh.\n\n' + HELP, MAIN_KB);
  }
}

export { statusText, statusRich, stamp };
