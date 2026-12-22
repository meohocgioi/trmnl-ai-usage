import { getUsage } from './claude.js';
import { screenPayload } from './screen.js';
import { handleIngest, handleCollectConfig, maybeDispatch } from './external.js';
import { handleTelegram, setupWebhook } from './telegram.js';
import { autoUpdate } from './updater.js';
import { runAlerts } from './alerts.js';

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

// Telegram có thể tạm khoá bot mới tạo (lỗi 429). Cron tự thử nối webhook mỗi 10 phút tới khi được,
// rồi nhắn chủ bot. Origin lấy từ lần gọi /setup gần nhất (GitHub Actions gọi sau mỗi lần deploy).
async function autoConnect(env) {
  if (!env.TELEGRAM_BOT_TOKEN || (await env.KV.get('tg:ready')) === env.TELEGRAM_BOT_TOKEN.split(':')[0]) return;
  const origin = (await env.KV.get('origin')) || 'https://trmnl-ai-usage.meohocgioi.workers.dev';
  const r = await setupWebhook(env, origin, { welcome: true });
  if (r.ok) await env.KV.put('tg:ready', env.TELEGRAM_BOT_TOKEN.split(':')[0]);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === '/' || p === '/health') return json({ ok: true, name: 'trmnl-ai-usage', version: env.VERSION || null });

    // Dữ liệu cho TRMNL (Polling) — đếm ngược tính đúng lúc TRMNL lấy dữ liệu
    if (p === '/trmnl') {
      // Số liệu được cron làm mới mỗi 5 phút; TRMNL chỉ gọi claude.ai khi bản lưu đã cũ hơn 10 phút
      const { data, error } = await getUsage(env, { maxAge: 10 * 60000 });
      return json(await screenPayload(env, data, error));
    }

    if (p === '/ingest' && req.method === 'POST') return handleIngest(req, env);
    if (p === '/collect-config') return handleCollectConfig(req, env);

    if (p === '/tg' && req.method === 'POST') return handleTelegram(req, env, ctx);
    if (p === '/setup') {
      await env.KV.put('origin', url.origin);
      const r = await setupWebhook(env, url.origin, { welcome: true });
      if (r.ok && env.TELEGRAM_BOT_TOKEN) await env.KV.put('tg:ready', env.TELEGRAM_BOT_TOKEN.split(':')[0]);
      return json(r);
    }

    return new Response('Not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlerts(env).catch((e) => console.error('alerts', e)));
    ctx.waitUntil(autoConnect(env).catch((e) => console.error('autoConnect', e)));
    ctx.waitUntil(maybeDispatch(env).catch((e) => console.error('dispatch', e)));
    ctx.waitUntil(autoUpdate(env).catch((e) => console.error('autoUpdate', e)));
  },
};
