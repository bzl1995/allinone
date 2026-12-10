/**
 * allinone 同步 + AI 服务（Cloudflare Worker + KV）
 *
 * 同步：按 id 存取一段密文 + 版本号，接口与本地 server.mjs 的 /api/sync 完全一致。
 *   服务端拿不到数据内容（浏览器端 AES-GCM 加密，密钥由同步码派生）。
 *
 * AI：把本地 server.mjs 的 /api/ai/status、/api/ai/clarify、/api/ai/plan 搬到 Worker，
 *   模型密钥只存在 Worker Secret 里；前端用「AI 服务地址 + 访问口令」调用。
 *
 * 接口：
 *   GET  /api/sync/:id            → { rev, payload, updatedAt }
 *   PUT  /api/sync/:id            body { baseRev, payload } → 成功 { rev, payload, updatedAt }，版本不符 409
 *   GET  /api/ai/status           → { configured, model }
 *   POST /api/ai/clarify          body { goal, area, deadline, hoursPerWeek, context } → { clarify, model }
 *   POST /api/ai/plan             body 同上 + { answers } → { plan, model, usage }
 *   OPTIONS /api/*                → CORS 预检
 *
 * 绑定：
 *   KV 命名空间 SYNC
 *   Secret AI_BASE_URL / AI_API_KEY / AI_MODEL / AI_TOKEN（AI_TOKEN 同时是前端访问口令）
 */
const ALLOWED_ORIGINS = [
  "https://bzl1995.github.io",
  "http://localhost:8788",
  "http://127.0.0.1:8788",
  "http://localhost:8791",
  "http://127.0.0.1:8791",
];

const MAX_PAYLOAD = 2 * 1024 * 1024; // 2MB 足够存纯 JSON，KV 单值上限 25MB
const AI_TIMEOUT_MS = 90_000;

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "GET, PUT, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-ai-token",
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

/* ---------- AI ---------- */

function aiConfig(env) {
  return {
    baseUrl: String(env.AI_BASE_URL || "").trim(),
    apiKey: String(env.AI_API_KEY || "").trim(),
    model: String(env.AI_MODEL || "").trim(),
  };
}

function chatCompletionsUrl(baseUrl) {
  const url = String(baseUrl || "").replace(/\/+$/, "");
  return /\/chat\/completions$/.test(url) ? url : url + "/chat/completions";
}

function cleanText(value, max = 400) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isDateString(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function todayString() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    weekday: "周" + "日一二三四五六"[now.getDay()],
  };
}

function normalizeTask(item) {
  return {
    week: Number.isFinite(Number(item?.week)) ? Math.max(1, Math.min(26, Math.floor(Number(item.week)))) : 1,
    date: isDateString(item?.date) ? item.date : "",
    text: cleanText(item?.text, 160),
    area: cleanText(item?.area, 40),
    estimateMinutes: Number.isFinite(Number(item?.estimateMinutes))
      ? Math.max(5, Math.min(600, Math.floor(Number(item.estimateMinutes))))
      : 60,
    firstStep: cleanText(item?.firstStep, 200),
  };
}

function normalizePlan(raw) {
  const textList = (list, max, maxItems) =>
    (Array.isArray(list) ? list : [])
      .map((item) => cleanText(item, max))
      .filter(Boolean)
      .slice(0, maxItems);
  const plans = (Array.isArray(raw?.plans) ? raw.plans : [])
    .map((item, index) => ({
      index,
      title: cleanText(item?.title, 80),
      objective: cleanText(item?.objective, 300),
      startDate: isDateString(item?.startDate) ? item.startDate : "",
      endDate: isDateString(item?.endDate) ? item.endDate : "",
      tasks: (Array.isArray(item?.tasks) ? item.tasks : [])
        .map(normalizeTask)
        .filter((task) => task.text)
        .slice(0, 10),
    }))
    .filter((item) => item.title && item.tasks.length)
    .slice(0, 5)
    .map((item, index) => ({ ...item, index }));
  const project = raw?.project && typeof raw.project === "object" ? raw.project : {};
  const plan = {
    restatement: cleanText(raw?.restatement, 500),
    goalTitle: cleanText(raw?.goalTitle, 40),
    assumptions: textList(raw?.assumptions, 200, 6),
    risks: textList(raw?.risks, 200, 6),
    project: {
      title: cleanText(project.title, 120),
      description: cleanText(project.description, 500),
      area: cleanText(project.area, 40),
      next: cleanText(project.next, 200),
    },
    plans,
  };
  const taskCount = plans.reduce((sum, item) => sum + item.tasks.length, 0);
  if (!plan.restatement && !plan.project.title && !taskCount) {
    throw new Error("AI 返回的内容无法解析成拆解结果");
  }
  if (taskCount > 28) {
    // 总量上限之外再兜一层，防止模型忽略提示词
    let budget = 28;
    plan.plans = plans.map((item) => {
      const tasks = item.tasks.slice(0, Math.max(0, budget));
      budget -= tasks.length;
      return { ...item, tasks };
    }).filter((item) => item.tasks.length);
  }
  return plan;
}

function normalizeClarify(raw) {
  const questions = (Array.isArray(raw?.questions) ? raw.questions : [])
    .map((item) => {
      const question = cleanText(item?.question, 160);
      if (!question) return null;
      return {
        question,
        why: cleanText(item?.why, 120),
        examples: (Array.isArray(item?.examples) ? item.examples : [])
          .map((example) => cleanText(example, 60))
          .filter(Boolean)
          .slice(0, 3),
      };
    })
    .filter(Boolean)
    .slice(0, 4);
  return {
    restatement: cleanText(raw?.restatement, 300),
    questions,
    assumptions: (Array.isArray(raw?.assumptions) ? raw.assumptions : [])
      .map((item) => cleanText(item, 200))
      .filter(Boolean)
      .slice(0, 4),
  };
}

function stripCodeFence(text) {
  return String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

async function requestChat(cfg, messages, normalize = normalizePlan) {
  const body = {
    model: cfg.model,
    temperature: 0.4,
    max_tokens: 12000,
    messages,
    response_format: { type: "json_object" },
  };
  const send = (payload) =>
    fetch(chatCompletionsUrl(cfg.baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + cfg.apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
  try {
    let res = await send(body);
    if (res.status === 400 || res.status === 422) {
      // 部分中转不支持 response_format，去掉再试一次
      const retryBody = { ...body };
      delete retryBody.response_format;
      res = await send(retryBody);
    }
    const text = await res.text();
    if (!res.ok) {
      const message = cleanText(text, 300) || `上游返回 ${res.status}`;
      throw new Error(`AI 接口调用失败（${res.status}）：${message}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("AI 接口返回的不是 JSON");
    }
    const choice = data?.choices?.[0];
    let content = choice?.message?.content;
    if (Array.isArray(content)) {
      content = content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
    }
    if (choice?.finish_reason === "length") {
      const usageNote = data?.usage ? `（输出 ${data.usage.completion_tokens ?? "?"} tokens，其中推理 ${data.usage.completion_tokens_details?.reasoning_tokens ?? 0}）` : "";
      throw new Error(`AI 输出被截断${usageNote}，请减少目标里的细节或换一个输出更短的任务后重试`);
    }
    if (typeof content !== "string" || !content.trim()) throw new Error("AI 没有返回内容（模型可能只输出了思考过程），请重试");
    let parsed;
    try {
      parsed = JSON.parse(stripCodeFence(content));
    } catch {
      throw new Error("AI 返回的内容不是有效 JSON，请重试");
    }
    const usage = data?.usage && typeof data.usage === "object" ? data.usage : null;
    return { plan: normalize(parsed), usage };
  } catch (err) {
    if (err?.name === "AbortError" || err?.name === "TimeoutError") throw new Error("AI 请求超时（90 秒），请稍后重试");
    throw err;
  }
}

async function handleAi(request, env, origin, action) {
  const expected = String(env.AI_TOKEN || "");
  if (!expected) return json({ error: "远端 AI 未启用：请在 Worker 里配置 AI_TOKEN 等变量" }, 503, origin);
  const token = request.headers.get("x-ai-token") || "";
  if (token !== expected) return json({ error: "AI 访问口令不正确" }, 401, origin);

  const cfg = aiConfig(env);

  if (action === "status") {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405, origin);
    return json({ configured: Boolean(cfg.baseUrl && cfg.apiKey && cfg.model), model: cfg.model }, 200, origin);
  }

  if (request.method !== "POST") return json({ error: "method not allowed" }, 405, origin);
  if (action !== "clarify" && action !== "plan") return json({ error: "not found" }, 404, origin);
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    return json({ error: "后台还没有配置 AI 接口，请在 Worker 设置 AI_BASE_URL、AI_API_KEY、AI_MODEL" }, 400, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "请求体不是 JSON" }, 400, origin);
  }

  const goal = cleanText(body?.goal, 500);
  if (goal.length < 2) return json({ error: "请先写下目标" }, 400, origin);
  const area = cleanText(body?.area, 60);
  const deadline = isDateString(body?.deadline) ? body.deadline : "";
  const hoursPerWeek = Number(body?.hoursPerWeek);
  const context = cleanText(body?.context, 1200);
  const answers = (Array.isArray(body?.answers) ? body.answers : [])
    .map((item) => ({
      question: cleanText(item?.question, 160),
      answer: cleanText(item?.answer, 300),
    }))
    .filter((item) => item.question && item.answer)
    .slice(0, 6);
  const today = todayString();
  const baseContext = [
    `今天是：${today.date}（${today.weekday}）`,
    `目标：${goal}`,
    area ? `领域：${area}` : "",
    deadline ? `期望完成日期：${deadline}` : "",
    Number.isFinite(hoursPerWeek) && hoursPerWeek > 0 ? `每周可投入：约 ${Math.min(80, hoursPerWeek)} 小时` : "",
    context ? `补充信息：${context}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  if (action === "clarify") {
    const system = [
      "你是目标拆解前的澄清助手，帮助用户把模糊目标问清楚，再交给拆解流程。",
      "结构约定：一个目标只对应一个项目，项目下分阶段计划，计划下是任务。",
      "只提出 2-4 个会实质改变拆解方案的问题，优先问：验收标准、已有进度或基础、每周实际能投入的时间、硬性截止或前置条件、不能妥协的限制。",
      "不要问动力、情绪、感受这类不改变方案的问题；能在 assumptions 里直接假设的，就不要问。",
      "要求：问题短、具体、可以直接用一两句话回答，必要时给 examples 作为选项提示。",
      "只输出 JSON，不输出 Markdown 或解释。",
      'JSON 结构：{"restatement":"用一句话复述并量化目标","questions":[{"question":"需要用户回答的问题","why":"为什么这个问题会改变拆解","examples":["可选提示"]}],"assumptions":["你已经做出的关键假设"]}',
      "数量：questions 2-4 个，assumptions 0-3 条。",
    ].join("\n");
    try {
      const { plan } = await requestChat(
        cfg,
        [
          { role: "system", content: system },
          { role: "user", content: `${baseContext}\n请先给出澄清问题和你的假设。` },
        ],
        normalizeClarify,
      );
      return json({ clarify: plan, model: cfg.model }, 200, origin);
    } catch (err) {
      return json({ error: err?.message || "AI 澄清失败" }, 502, origin);
    }
  }

  const system = [
    "你是一个克制的个人目标拆解教练，擅长把模糊目标拆成可执行的小步骤。",
    "结构要求（严格遵守）：一个目标只对应一个项目；一个项目下按阶段分成 2-5 个计划；每个计划下是具体任务。不要输出里程碑、周报或其他层级。",
    "方法：先按验收标准和现实约束校准，再按时间顺序拆阶段计划，最后把计划落到具体日期的任务；每项任务都要能在一次专注时段内开始，并给出开始的第一步。",
    "约束：",
    "1. 只输出 JSON，不输出 Markdown、解释或代码块。",
    "2. 尊重用户给出的可用时间，任务量必须低于上限，宁可少而可完成。",
    "3. 任务要具体、可验证，避免“多学习”“提升能力”这类空话。",
    "4. 如果目标本身不可衡量，在 assumptions 里指出，并给出一个可衡量的替代版本。",
    "5. 不要编造用户没有提供的个人信息、机构、价格或医学结论。",
    "6. 日期使用 YYYY-MM-DD，从用户给出的今天开始安排，所有日期不得早于今天；每个计划给出 startDate 和 endDate，任务日期必须落在所属计划区间内。",
    "7. 简洁：goalTitle 不超过 20 字，计划名不超过 16 字，计划目标不超过 50 字，每条任务不超过 40 字，不要解释理由。",
    'JSON 结构：{"restatement":"用一句话复述并量化目标","goalTitle":"20 字以内的年度目标名称","assumptions":["关键假设"],"risks":["可能失败的原因或现实约束"],"project":{"title":"唯一的项目名称","description":"要交付什么","area":"领域","next":"下一步行动"},"plans":[{"title":"阶段计划名称","objective":"这个阶段要达成什么","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","tasks":[{"week":1,"date":"YYYY-MM-DD","text":"任务","area":"领域","estimateMinutes":60,"firstStep":"开始的第一步"}]}]}',
    "数量：plans 2-5 个，每个计划 3-8 个任务，总任务 8-20 个，按时间分布，不要排到 12 周以后。",
  ].join("\n");
  const user = [
    baseContext,
    answers.length
      ? "用户对澄清问题的回答：\n" + answers.map((item) => `问：${item.question}\n答：${item.answer}`).join("\n")
      : "",
    "请按 JSON 结构输出拆解结果。",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const { plan, usage } = await requestChat(cfg, [
      { role: "system", content: system },
      { role: "user", content: user },
    ]);
    return json({
      plan,
      model: cfg.model,
      usage: usage
        ? {
            prompt_tokens: usage.prompt_tokens ?? null,
            completion_tokens: usage.completion_tokens ?? null,
            total_tokens: usage.total_tokens ?? null,
            cache_hit_tokens: usage.prompt_cache_hit_tokens ?? null,
            cache_miss_tokens: usage.prompt_cache_miss_tokens ?? null,
            reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? null,
          }
        : null,
    }, 200, origin);
  } catch (err) {
    return json({ error: err?.message || "AI 拆解失败" }, 502, origin);
  }
}

/* ---------- 入口 ---------- */

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const aiMatch = url.pathname.match(/^\/api\/ai\/(status|clarify|plan)$/);
    if (aiMatch) return handleAi(request, env, origin, aiMatch[1]);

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

    return new Response(null, { status: 405, headers: { allow: "GET, PUT, POST, OPTIONS", ...corsHeaders(origin) } });
  },
};
