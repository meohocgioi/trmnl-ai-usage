import { buildPayload, buildExt, claudeRow } from './view.js';
import { getExternal, EXT } from './external.js';
import { hhmm, stamp } from './util.js';
import { getSettings } from './telegram.js';

// Toàn bộ dữ liệu cho màn hình TRMNL: Claude (chi tiết) + các dịch vụ khác đã cài cookie
export async function screenPayload(env, data, error, now = Date.now()) {
  const claude = buildPayload(data, error, now);
  const ext = await getExternal(env);
  const s = await getSettings(env);
  const show = { claude: s.showClaude !== false, chatgpt: s.showChatgpt !== false, gemini: true };
  const rows = [];
  if (show.claude) rows.push(claudeRow(claude));
  for (const k of EXT) {
    const r = show[k] ? buildExt(k, ext[k], now) : null;
    if (r) rows.push(r);
  }
  if (!rows.length) rows.push(claudeRow(claude)); // phòng khi không còn dịch vụ nào
  // Chỉ Claude → màn hình chi tiết Claude; còn lại → màn hình gộp (kể cả chỉ có ChatGPT)
  const multi = !(rows.length === 1 && rows[0].key === 'claude');
  return { updated: hhmm(now), updated_full: stamp(now), multi, count: rows.length, rows, claude };
}
