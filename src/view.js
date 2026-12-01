// Biến dữ liệu usage thành biến cho màn hình TRMNL (tính sẵn chữ, %, đếm ngược theo giờ VN)
import { when, durLong, durShort, stamp, hhmm, ddmm, wdFull, clamp } from './util.js';

const H5 = 5 * 3600000;
const D7 = 7 * 86400000;

// Tên chu kỳ theo độ dài thật của nó (5 giờ, ngày, tuần, tháng…)
export function windowLabel(ms) {
  const h = ms / 3600000, d = h / 24;
  if (h <= 36 && Math.abs(h - 24) > 2) { const n = Math.round(h); return { label: `Phiên ${n} giờ`, label_short: 'Phiên' }; }
  if (Math.abs(d - 1) < 0.1) return { label: 'Ngày', label_short: 'Ngày' };
  if (Math.abs(d - 7) < 0.6) return { label: 'Tuần', label_short: 'Tuần' };
  if (d >= 27 && d <= 32) return { label: 'Tháng', label_short: 'Tháng' };
  return { label: `${Math.round(d)} ngày`, label_short: `${Math.round(d)} ngày` };
}

function bar(b, windowMs, now) {
  if (!b) return null;
  const pct = Math.round(b.pct ?? 0);
  const out = {
    ...windowLabel(windowMs),
    pct,
    fill: clamp(pct),
    full: pct >= 100,
    reset_in: '', reset_in_short: '', reset_at: '', pace: null, pace_label: '',
  };
  if (b.resetsAt && b.resetsAt > now) {
    out.reset_in = durLong(b.resetsAt - now);
    out.reset_in_short = durShort(b.resetsAt - now);
    out.reset_at = when(b.resetsAt, now);
    // Vạch "thời gian đã trôi" trong chu kỳ: dùng nhịp này để biết đang dùng nhanh hay chậm
    const start = b.startedAt || b.resetsAt - windowMs;
    const pace = Math.round(clamp(((now - start) / (b.resetsAt - start)) * 100));
    out.pace = pace;
    out.pace_label = pct > pace + 5 ? 'nhanh hơn nhịp' : pct < pace - 5 ? 'chậm hơn nhịp' : 'đúng nhịp';
  }
  return out;
}

export function buildPayload(data, error, now = Date.now()) {
  const p = {
    updated: hhmm(now),
    updated_full: stamp(now),
    ok: !!data && !error,
    has_data: !!data,
    error: error ? error.message : '',
    // Chỉ coi là "số liệu cũ" khi bản lưu đã quá 30 phút (lỗi lẻ tẻ thì cron 5 phút sẽ tự lấy lại)
    stale: !!(error && data && now - data.at > 30 * 60000),
    error_code: error ? error.code : '',
    data_at: data ? stamp(data.at) : '',
    plan: data?.plan || '',
    session: null, week: null, reset: null, parts: [],
  };
  if (!data) return p;

  p.session = bar(data.session, H5, now) || { pct: 0, fill: 0, full: false, reset_in: '', reset_in_short: '', reset_at: '', pace: null, pace_label: '' };
  if (!data.session?.resetsAt || data.session.resetsAt <= now) {
    p.session.idle = true; // chưa có phiên — bắt đầu khi gửi tin nhắn đầu tiên
    p.session.reset_in = '';
  }
  p.week = bar(data.week, D7, now);

  const r = (data.resets || [])[0];
  if (r) {
    const left = r.endsAt ? r.endsAt - now : null;
    p.reset = {
      left: r.left,
      total: r.total,
      dots: Array.from({ length: Math.min(r.total, 6) }, (_, i) => i < r.left),
      usable: r.usable && r.left > 0,
      expires: r.endsAt ? `${hhmm(r.endsAt)} · ${wdFull(r.endsAt)} ${ddmm(r.endsAt)}` : '',
      expires_short: r.endsAt ? `${hhmm(r.endsAt)} ${ddmm(r.endsAt)}` : '',
      remaining: left != null ? durLong(left) : '',
      remaining_short: left != null ? durShort(left) : '',
      days: left != null ? Math.floor(left / 86400000) : null,
      hours: left != null ? Math.floor((left % 86400000) / 3600000) : null,
      urgent: left != null && left < 3 * 86400000 && r.left > 0,
    };
  }
  p.parts = (data.parts || []).filter((x) => x.pct > 0 || x.share > 0).slice(0, 3);
  return p;
}

// ---------- ChatGPT / Gemini (số liệu từ GitHub Actions) ----------
const NAMES = { chatgpt: 'ChatGPT', gemini: 'Gemini' };
// Tên gói hiển thị ("prolite" là mã ChatGPT trả về cho gói Pro 5x)
const PLAN_NAMES = { prolite: 'Pro 5x' };
const PLAN = (s) => (s ? PLAN_NAMES[String(s).toLowerCase()] || String(s).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : '');

export function buildExt(key, rec, now = Date.now()) {
  const p = {
    key, name: NAMES[key] || key, plan: PLAN(rec?.plan), has_data: false,
    session: null, week: null, error: '', error_code: '', stale: false, data_at: '',
  };
  if (!rec) return null; // chưa cài cookie
  if (rec.resetCredits) {
    const left = rec.resetCredits.available || 0, usable = rec.resetCredits.usable || 0;
    const total = Math.max(rec.resetCredits.max || 0, left, 1); // tổng = số cao nhất plugin từng thấy
    p.resets = {
      label: 'Lượt reset', big: `${left}/${total}`, left, total, usable, urgent: false,
      dots: Array.from({ length: Math.min(total, 6) }, (_, i) => i < left),
      n1: left <= 0 ? 'Hết lượt reset' : usable > 0 ? 'Dùng ngay được' : 'Dùng được khi',
      n2: left > 0 && usable <= 0 ? 'chạm giới hạn' : '',
      short: left <= 0 ? 'hết lượt' : usable > 0 ? 'dùng ngay được' : 'khi chạm giới hạn',
    };
  }
  if (rec.error) { p.error = rec.error.message || ''; p.error_code = rec.error.code || 'http'; }
  if (rec.session || rec.week) {
    p.has_data = true;
    p.data_at = stamp(rec.at);
    // Chu kỳ chưa bắt đầu (0% và mốc reset = bây giờ + nguyên chu kỳ, tính từ lúc GitHub lấy số liệu)
    const notStarted = (b, sec) => b && !b.pct && b.resetsAt && b.resetsAt - (rec.at || now) >= sec * 1000 - 120000;
    // Tự nhận chu kỳ theo độ dài dịch vụ trả về (mỗi gói có chu kỳ khác nhau, vd. Pro 5x chỉ có chu kỳ tuần):
    // chu kỳ ngắn (≤ 2 ngày) vào ô thứ nhất, chu kỳ dài vào ô thứ hai; thiếu chu kỳ nào thì ô đó không hiện.
    const wins = [[rec.session, 18000], [rec.week, 604800]].filter(([w]) => w).map(([w, def]) => ({ ...w, windowSec: w.windowSec || def }));
    const short = wins.filter((w) => w.windowSec <= 2 * 86400).sort((a, b) => a.windowSec - b.windowSec)[0] || null;
    const long = wins.filter((w) => w.windowSec > 2 * 86400).sort((a, b) => a.windowSec - b.windowSec)[0] || null;
    p.session = bar(short, (short?.windowSec || 18000) * 1000, now) || null;
    if (p.session && (!short.resetsAt || short.resetsAt <= now || notStarted(short, short.windowSec))) p.session.idle = true;
    p.week = bar(long, (long?.windowSec || 604800) * 1000, now);
    if (p.week && notStarted(long, long.windowSec)) p.week.idle = true;
    // Bộ lấy số liệu chạy 15 phút/lần → coi là cũ khi quá 45 phút
    p.stale = now - (rec.at || 0) > 45 * 60000;
  }
  return p;
}

// Một hàng gọn cho màn hình gộp nhiều dịch vụ
// Ô "Reset" của Claude (Full reset) — cùng dạng với ô reset của ChatGPT
function claudeResets(r) {
  const base = { label: 'Full reset', urgent: false };
  if (!r) return { ...base, big: '0', left: 0, dots: [false], n1: 'Không có lượt', n2: '', short: 'không có lượt' };
  const big = `${r.left}/${r.total}`;
  if (r.left <= 0) return { ...base, big, left: 0, dots: r.dots, n1: 'Đã dùng hết lượt', n2: r.expires_short ? `Hết kỳ ${r.expires_short}` : '', short: 'đã dùng hết' };
  if (!r.usable) return { ...base, big, left: r.left, dots: r.dots, n1: 'Chưa dùng được', n2: `Hết hạn ${r.expires_short}`, short: `hạn ${r.expires_short}` };
  return {
    ...base, big, left: r.left, dots: r.dots, urgent: !!r.urgent,
    n1: `Hết hạn ${r.expires_short}`, n2: `${r.urgent ? '⚠ ' : ''}còn ${r.remaining}`, short: `${r.urgent ? '⚠ ' : ''}còn ${r.remaining_short}`,
  };
}

export function claudeRow(c) {
  return {
    key: 'claude', name: 'Claude', plan: c.plan, has_data: c.has_data, resets: claudeResets(c.reset),
    session: c.session, week: c.week, error: c.error, error_code: c.error_code, stale: c.stale, data_at: c.data_at,
  };
}
