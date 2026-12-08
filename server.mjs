// allinone 静态服务 + 端到端加密同步存储
// 用法：node server.mjs  （默认 0.0.0.0:8788；PORT / DATA_DIR 可改）
import http from "node:http";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8788);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, ".data", "sync"));
const AI_CONFIG_PATH = path.join(path.dirname(DATA_DIR), "ai-config.json");
const MAX_BODY = 2 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

mkdirSync(DATA_DIR, { recursive: true });

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function isValidId(id) {
  return /^[a-f0-9]{32}$/.test(id);
}

function fileFor(id) {
  return path.join(DATA_DIR, id + ".json");
}

function readRecord(id) {
  try {
    const raw = readFileSync(fileFor(id), "utf8");
    const data = JSON.parse(raw);
    if (!data || !Number.isInteger(data.rev) || typeof data.payload !== "string") return null;
    return data;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function writeRecord(id, baseRev, payload) {
  const current = readRecord(id);
  const rev = current?.rev ?? 0;
  if (rev !== baseRev) {
    const err = new Error("rev-conflict");
    err.rev = rev;
    throw err;
  }
  const record = { rev: rev + 1, payload, updatedAt: Date.now() };
  const tmp = fileFor(id) + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(record), "utf8");
  renameSync(tmp, fileFor(id));
  return { rev: record.rev, updatedAt: record.updatedAt };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("too-large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const AI_TIMEOUT_MS = 90_000;

function readAiConfig() {
  try {
    const data = JSON.parse(readFileSync(AI_CONFIG_PATH, "utf8"));
    return {
      baseUrl: typeof data.baseUrl === "string" ? data.baseUrl : "",
      apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
      model: typeof data.model === "string" ? data.model : "",
    };
  } catch (err) {
    if (err?.code === "ENOENT") return { baseUrl: "", apiKey: "", model: "" };
    return { baseUrl: "", apiKey: "", model: "" };
  }
}

function writeAiConfig(config) {
  const tmp = AI_CONFIG_PATH + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(config, null, 2), "utf8");
  renameSync(tmp, AI_CONFIG_PATH);
}

function aiStatus() {
  const cfg = readAiConfig();
  return {
    configured: Boolean(cfg.baseUrl && cfg.apiKey && cfg.model),
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    hasKey: Boolean(cfg.apiKey),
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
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
        signal: controller.signal,
      });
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
    if (err?.name === "AbortError") throw new Error("AI 请求超时（90 秒），请稍后重试");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function handleAi(req, res, action) {
  if (action === "status") {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" });
      return res.end();
    }
    return json(res, 200, aiStatus());
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" });
    return res.end();
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return json(res, err?.status || 400, { error: "请求体不是 JSON" });
  }
  if (action === "config") {
    const current = readAiConfig();
    const baseUrl = cleanText(body?.baseUrl, 500);
    const model = cleanText(body?.model, 120);
    const apiKey = typeof body?.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : current.apiKey;
    if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) return json(res, 400, { error: "接口地址需要以 http:// 或 https:// 开头" });
    if (!model) return json(res, 400, { error: "请填写模型名称" });
    if (!apiKey) return json(res, 400, { error: "请填写 API Key" });
    writeAiConfig({ baseUrl, model, apiKey });
    return json(res, 200, aiStatus());
  }
  if (action === "clarify" || action === "plan") {
    const cfg = readAiConfig();
    if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) return json(res, 400, { error: "还没有配置 AI 接口，请先在设置里填写" });
    const goal = cleanText(body?.goal, 500);
    if (goal.length < 2) return json(res, 400, { error: "请先写下目标" });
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
        return json(res, 200, { clarify: plan, model: cfg.model });
      } catch (err) {
        return json(res, 502, { error: err?.message || "AI 澄清失败" });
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
      return json(res, 200, {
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
      });
    } catch (err) {
      return json(res, 502, { error: err?.message || "AI 拆解失败" });
    }
  }
  return json(res, 404, { error: "not found" });
}

async function handleSync(req, res, id) {
  if (!isValidId(id)) return json(res, 400, { error: "无效的同步 id" });
  if (req.method === "GET") {
    const record = readRecord(id);
    if (!record) return json(res, 200, { rev: 0, payload: null, updatedAt: 0 });
    return json(res, 200, record);
  }
  if (req.method === "PUT") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, err?.status || 400, { error: err?.status === 413 ? "数据太大" : "请求体不是 JSON" });
    }
    const baseRev = Number(body?.baseRev);
    const payload = body?.payload;
    if (!Number.isInteger(baseRev) || baseRev < 0) return json(res, 400, { error: "baseRev 无效" });
    if (typeof payload !== "string" || payload.length < 20) return json(res, 400, { error: "payload 无效" });
    if (payload.length > MAX_BODY) return json(res, 413, { error: "数据太大" });
    try {
      const result = writeRecord(id, baseRev, payload);
      return json(res, 200, result);
    } catch (err) {
      if (err?.rev !== undefined) return json(res, 409, { error: "版本冲突", rev: err.rev });
      throw err;
    }
  }
  res.writeHead(405, { allow: "GET, PUT" });
  res.end();
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/") rel = "/index.html";
  const target = path.resolve(ROOT, "." + rel);
  if (!target.startsWith(ROOT + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  const ext = path.extname(target).toLowerCase();
  const noCache = [".html", ".js", ".css", ".webmanifest"].includes(ext);
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "cache-control": noCache ? "no-cache" : "public, max-age=86400",
  });
  createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;
    if (pathname === "/api/health") return json(res, 200, { ok: true });
    const match = pathname.match(/^\/api\/sync\/([a-f0-9]{32})$/);
    if (match) return await handleSync(req, res, match[1]);
    const aiMatch = pathname.match(/^\/api\/ai\/(status|config|clarify|plan)$/);
    if (aiMatch) return await handleAi(req, res, aiMatch[1]);
    if (pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      return res.end();
    }
    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: "服务器错误" });
    else res.end();
  }
});

server.listen(PORT, "0.0.0.0", () => {
  const nets = os.networkInterfaces();
  const ips = Object.values(nets)
    .flat()
    .filter((n) => n && n.family === "IPv4" && !n.internal)
    .map((n) => n.address);
  console.log(`allinone 已启动：http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  手机（同一 Wi-Fi）：http://${ip}:${PORT}`);
  console.log(`  同步数据目录：${DATA_DIR}`);
});
