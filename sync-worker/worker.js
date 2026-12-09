/**
 * allinone 同步服务（Cloudflare Worker + KV）
 *
 * 只做一件事：按 id 存取一段密文 + 版本号，接口与本地 server.mjs 的 /api/sync 完全一致。
 * 服务端拿不到数据内容（浏览器端 AES-GCM 加密，密钥由同步码派生）。
 *
 * 接口：
 *   GET  /api/sync/:id            → { rev, payload, updatedAt }
 *   PUT  /api/sync/:id            body { baseRev, payload } → 成功 { rev, payload, updatedAt }，版本不符 409
 *   OPTIONS /api/sync/:id         → CORS 预检
 *
 * 绑定：KV 命名空间，变量名 SYNC
 */
const ALLOWED_ORIGINS = [
  "https://bzl1995.github.io",
  "http://localhost:8788",
  "http://127.0.0.1:8788",
];

const MAX_PAYLOAD = 2 * 1024 * 1024; // 2MB 足够存纯 JSON，KV 单值上限 25MB

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "GET, PUT, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(origin) },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const match = url.pathname.match(/^\/api\/sync\/([a-f0-9]{32})$/);
    if (!match) return json({ error: "not found" }, 404, origin);

    const id = match[1];
    const key = `sync:${id}`;

    if (request.method === "GET") {
      const record = await env.SYNC.get(key, "json");
      if (!record) return json({ rev: 0, payload: null, updatedAt: 0 }, 200, origin);
      return json(record, 200, origin);
    }

    if (request.method === "PUT") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "请求体不是 JSON" }, 400, origin);
      }

      const baseRev = Number(body?.baseRev);
      const payload = body?.payload;
      if (!Number.isInteger(baseRev) || baseRev < 0) return json({ error: "baseRev 无效" }, 400, origin);
      if (typeof payload !== "string" || payload.length < 20) return json({ error: "payload 无效" }, 400, origin);
      if (payload.length > MAX_PAYLOAD) return json({ error: "数据太大" }, 413, origin);

      const current = (await env.SYNC.get(key, "json")) || { rev: 0 };
      if (Number(current.rev || 0) !== baseRev) {
        return json({ error: "版本冲突", rev: Number(current.rev || 0) }, 409, origin);
      }

      const next = { rev: baseRev + 1, payload, updatedAt: Date.now() };
      await env.SYNC.put(key, JSON.stringify(next));
      return json(next, 200, origin);
    }

    return new Response(null, { status: 405, headers: { allow: "GET, PUT, OPTIONS", ...corsHeaders(origin) } });
  },
};
