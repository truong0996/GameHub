// Điểm vào Cloudflare Worker cho Celestials Game Hub.
// - Tệp tĩnh (public/ + games/*/ trừ server*.js): phục vụ trực tiếp bằng Workers Static Assets (miễn phí, không tính quota Worker).
// - /ws, /api/*, /avatar/*: chuyển tới Durable Object duy nhất (HubDO "main").
// - /avatar/<id>?v=<hash>: dùng Cloudflare Edge Cache nên sau lần đầu sẽ không cần đánh thức DO.
export { HubDO } from './hub-do.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Ảnh đại diện: tận dụng Edge Cache của Cloudflare vì URL đã gắn mã phiên bản ?v=<hash>
    if (url.pathname.startsWith('/avatar/') && request.method === 'GET' && url.searchParams.has('v')) {
      const cache = caches.default;
      const cached = await cache.match(request);
      if (cached) return cached;
      const stub = env.HUB.get(env.HUB.idFromName('main'));
      const res = await stub.fetch(request);
      if (res.status === 200) ctx.waitUntil(cache.put(request, res.clone()));
      return res;
    }

    if (url.pathname === '/ws' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/avatar/')) {
      const stub = env.HUB.get(env.HUB.idFromName('main'));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
