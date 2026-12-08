#!/usr/bin/env node
/** AI 拆解冒烟：本地起一个 OpenAI 兼容的假上游，浏览器走完配置→拆解→预览→应用。 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const BASE = "http://127.0.0.1:8788";
const MOCK_PORT = 8799;
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const AI_CONFIG = path.resolve(".data/ai-config.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const TOMORROW = keyOf(new Date(Date.now() + 86400000));
const IN_TWO_WEEKS = keyOf(new Date(Date.now() + 14 * 86400000));

const MOCK_PLAN = {
  restatement: "三个月内上线一个个人作品集网站",
  assumptions: ["每周至少能投入 5 小时", "已有可用的个人照片和作品截图"],
  risks: ["临时工作占用周末时间", "选题范围过大导致迟迟不能上线"],
  milestones: [
    { title: "完成信息架构", successCriteria: "列出 5 个页面及每页的内容清单", targetDate: IN_TWO_WEEKS },
    { title: "完成首个可访问版本", successCriteria: "手机和电脑都能打开，内容完整", targetDate: IN_TWO_WEEKS },
  ],
  projects: [
    { title: "作品集网站", description: "一个可上线的静态站点，展示 3 个代表作品", area: "工作与成长", next: "列出 5 个页面的内容" },
  ],
  weeklyTasks: [
    { week: 1, date: TOMORROW, text: "列出 5 个页面的内容清单", area: "工作与成长", estimateMinutes: 60, firstStep: "新建一个文档" },
    { week: 1, text: "选一个静态站点模板", area: "工作与成长", estimateMinutes: 45, firstStep: "打开模板站" },
    { week: 2, text: "写完首页文案", area: "工作与成长", estimateMinutes: 90, firstStep: "写一句自我介绍" },
  ],
};

function assert(cond, message) {
  if (!cond) throw new Error("断言失败：" + message);
  console.log("  ok -", message);
}

function startMock() {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404).end("not found");
        return;
      }
      const auth = req.headers.authorization || "";
      if (auth !== "Bearer test-key") {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      const body = JSON.parse(raw || "{}");
      if (body.model !== "test-model") {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad model" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(MOCK_PLAN) }, finish_reason: "stop" }] }));
    });
  });
  return new Promise((resolve) => server.listen(MOCK_PORT, "127.0.0.1", () => resolve(server)));
}

class Browser {
  constructor(port) {
    this.port = port;
    this.profile = fs.mkdtempSync(path.join(os.tmpdir(), "allinone-ai-"));
    this.chrome = spawn(
      CHROME,
      ["--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", `--remote-debugging-port=${port}`, `--user-data-dir=${this.profile}`, "about:blank"],
      { stdio: "ignore" },
    );
    this.pending = new Map();
    this.nextId = 1;
    this.errors = [];
  }
  async connect() {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${this.port}/json/version`)).ok) break;
      } catch {}
      await sleep(200);
    }
    const target = await fetch(`http://127.0.0.1:${this.port}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === "Page.javascriptDialogOpening") this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      if (msg.method === "Runtime.exceptionThrown") this.errors.push(msg.params?.exceptionDetails?.exception?.description || "exception");
    });
    await this.send("Page.enable");
    await this.send("Runtime.enable");
  }
  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("CDP 超时：" + method));
        }
      }, 30_000);
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async waitFor(expression, timeout = 20_000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await this.eval(expression)) return true;
      await sleep(300);
    }
    return false;
  }
  close() {
    try {
      this.ws?.close();
    } catch {}
    this.chrome.kill();
  }
}

async function main() {
  const mock = await startMock();
  const browser = new Browser(9333);
  const previousConfig = fs.existsSync(AI_CONFIG) ? fs.readFileSync(AI_CONFIG) : null;
  try {
    // 配置指向假上游
    const cfgRes = await fetch(BASE + "/api/ai/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, apiKey: "test-key", model: "test-model" }),
    });
    assert(cfgRes.ok, "保存 AI 配置");
    const status = await fetch(BASE + "/api/ai/status").then((r) => r.json());
    assert(status.configured === true && status.model === "test-model", "状态接口显示已配置");
    assert(!("apiKey" in status), "状态接口不返回密钥");

    await browser.connect();
    await browser.send("Page.navigate", { url: BASE + "/" });
    await sleep(2600);
    assert(await browser.eval("Boolean(window.AllinoneAI && window.__kineticWorkbench)"), "页面与 AI 模块已加载");

    const panelText = await browser.eval("document.getElementById('aiSettings')?.textContent || ''");
    assert(panelText.includes("已配置"), "设置页显示 AI 已配置");

    // 打开拆解弹窗
    await browser.eval(`document.querySelector('[data-action="ai-plan"]').click()`);
    assert(await browser.waitFor("Boolean(document.getElementById('aiGoalInput'))"), "拆解表单出现");

    await browser.eval(`(() => {
      document.getElementById('aiGoalInput').value = '三个月内做一个个人作品集网站';
      document.getElementById('aiAreaInput').value = '工作与成长';
      document.getElementById('aiHoursInput').value = '5';
      document.querySelector('[data-ai-action="generate"]').click();
    })()`);
    assert(await browser.waitFor("Boolean(document.getElementById('aiGoalTarget'))", 30_000), "AI 预览出现");
    const preview = await browser.eval("document.getElementById('aiPlanBody').textContent");
    assert(preview.includes("三个月内上线一个个人作品集网站"), "预览显示 AI 复述的目标");
    assert(preview.includes("作品集网站"), "预览显示项目");
    assert(preview.includes("列出 5 个页面的内容清单"), "预览显示任务");

    // 应用
    await browser.eval(`document.querySelector('[data-ai-action="apply"]').click()`);
    assert(await browser.waitFor("document.getElementById('aiPlanModal').hidden === true"), "应用后弹窗关闭");

    const view = await browser.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      const goal = state.goals.find(g => g.title === '三个月内上线一个个人作品集网站');
      const project = state.projects.find(p => p.title === '作品集网站');
      const milestone = state.milestones.find(m => m.title === '完成信息架构');
      const allTasks = Object.entries(state.days || {}).flatMap(([date, day]) => (day.tasks || []).map(t => ({ date, text: t.text })));
      return {
        goal: goal ? { id: goal.id, area: goal.area } : null,
        project: project ? { goalId: project.goalId, area: project.area, status: project.status } : null,
        milestone: milestone ? { note: milestone.note } : null,
        tasks: allTasks.filter(t => ['列出 5 个页面的内容清单', '选一个静态站点模板', '写完首页文案'].includes(t.text)),
      };
    })()`);
    assert(view.goal && view.goal.area === "工作与成长", "创建了年度目标");
    assert(view.project && view.project.goalId === view.goal.id, "项目关联到新目标");
    assert(view.project.status === "未开始", "项目状态为未开始");
    assert(view.milestone && view.milestone.note.includes("目标日期 " + IN_TWO_WEEKS), "里程碑写入完成标准与日期");
    assert(view.tasks.some((t) => t.date === TOMORROW && t.text === "列出 5 个页面的内容清单"), "指定日期的任务落到 " + TOMORROW);
    assert(view.tasks.some((t) => t.text === "选一个静态站点模板" && t.date), "无日期任务自动排期");
    assert(view.tasks.some((t) => t.text === "写完首页文案" && t.date), "第二周任务自动排期");

    const goalCount = await browser.eval("JSON.parse(localStorage.getItem('serene-personal-workspace-v1')).goals.filter(g => g.title === '三个月内上线一个个人作品集网站').length");
    assert(goalCount === 1, "重复应用不会产生重复目标");

    assert(browser.errors.length === 0, "页面无脚本异常");
    console.log("\nALL OK");
  } finally {
    browser.close();
    mock.close();
    try {
      if (previousConfig) {
        fs.writeFileSync(AI_CONFIG, previousConfig);
        console.log("已恢复测试前的 AI 配置");
      } else {
        fs.unlinkSync(AI_CONFIG);
        console.log("已清理测试 AI 配置");
      }
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
