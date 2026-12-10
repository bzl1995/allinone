#!/usr/bin/env node
/** 双设备同步冒烟：两个独立 Chrome 配置目录，模拟电脑和手机。 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.argv[2] || "http://127.0.0.1:8788";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Device {
  constructor(label, port) {
    this.label = label;
    this.port = port;
    this.profile = fs.mkdtempSync(path.join(os.tmpdir(), `allinone-sync-${label}-`));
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
        const res = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        if (res.ok) break;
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
      if (msg.method === "Page.javascriptDialogOpening") {
        this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      }
      if (msg.method === "Runtime.exceptionThrown") {
        this.errors.push(msg.params?.exceptionDetails?.exception?.description || "exception");
      }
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
          reject(new Error(`${this.label} CDP 超时：${method}`));
        }
      }, 30_000);
    });
  }

  async open() {
    await this.send("Page.navigate", { url: BASE + "/" });
    await sleep(2500);
    const ok = await this.eval("Boolean(window.__kineticWorkbench && window.AllinoneSync)");
    if (!ok) throw new Error(`${this.label}: 页面或同步模块没有加载`);
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) {
      throw new Error(`${this.label}: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result.value;
  }

  async close() {
    try {
      this.ws?.close();
    } catch {}
    this.chrome.kill();
  }
}

function assert(cond, message) {
  if (!cond) throw new Error("断言失败：" + message);
  console.log("  ok -", message);
}

async function main() {
  const A = new Device("pc", 9331);
  const B = new Device("phone", 9332);
  try {
    await A.connect();
    await B.connect();
    await A.open();
    await B.open();
    console.log("页面加载完成");

    // 电脑先造一条独特记录
    const projectId = "sync-test-a";
    await A.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      state.projects.push({ id: '${projectId}', title: '同步测试项目 A', description: '', symbol: 'A', area: '产品与空间', status: '进行中', progress: 10, next: '在手机看一眼', logs: [], createdAt: '2026-12-07' });
      state.days['2026-12-07'] = state.days['2026-12-07'] || { tasks: [], notes: '', inspiration: '', inspirationEn: '', mood: '', energy: '', calories: '', food: '', water: 0, fitness: false, workoutPlan: null, routines: { stand: false, jingang: false, longevity: false, back: false, face: false } };
      state.days['2026-12-07'].notes = '来自电脑的记录';
      state.days['2026-12-07'].tasks.push({ id: 'sync-test-task', text: '电脑当天的待办', done: false, area: '生活' });
      localStorage.setItem('serene-personal-workspace-v1', JSON.stringify(state));
      window.__kineticWorkbench.applyState();
    })()`);
    console.log("电脑本地数据已准备");

    // 电脑开启同步
    const created = await A.eval(`(async () => {
      const code = AllinoneCrypto.randomSyncCode();
      localStorage.removeItem('allinone.sync.ledger.v1');
      localStorage.setItem('allinone.sync.v1', JSON.stringify({ code: AllinoneCrypto.normalizeCode(code), auto: false }));
      const result = await AllinoneSync.syncNow();
      return { code, result };
    })()`);
    assert(created.result.ok, "电脑生成同步码并上传：" + created.code + " " + JSON.stringify(created.result));
    const code = created.code;

    // 手机加入
    await B.eval(`(() => {
      const input = document.getElementById('syncCodeInput');
      input.value = ${JSON.stringify(code.replace(/(.{4})(?=.)/g, "$1-"))};
      document.querySelector('[data-sync-action="join"]').click();
    })()`);
    await sleep(3000);
    const phoneJoined = await B.eval(`(() => {
      const cfg = AllinoneSync.getConfig();
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      return { cfg: Boolean(cfg), hasProject: state.projects.some(p => p.id === '${projectId}'), note: state.days['2026-12-07']?.notes || '' };
    })()`);
    assert(phoneJoined.cfg, "手机已保存同步配置");
    assert(phoneJoined.hasProject, "手机拿到了电脑新建的项目");
    assert(phoneJoined.note === "来自电脑的记录", "手机拿到了电脑写的当天记录");
    assert(await B.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      return (state.days['2026-12-07']?.tasks || []).some(t => t.id === 'sync-test-task');
    })()`), "手机拿到了电脑当天的待办");

    // 回归：手机打开 App 会为当天建一条空白记录，不能把电脑已有待办覆盖掉
    await B.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      state.days['2026-12-07'] = { tasks: [], notes: '', inspiration: '', inspirationEn: '', mood: '', energy: '', calories: '', food: '', water: 0, fitness: false, workoutPlan: null, routines: { stand: false, jingang: false, longevity: false, back: false, face: false } };
      localStorage.setItem('serene-personal-workspace-v1', JSON.stringify(state));
      window.__kineticWorkbench.applyState();
    })()`);
    assert((await B.eval("AllinoneSync.syncNow()")).ok, "手机上传空白当天记录");
    assert((await A.eval("AllinoneSync.syncNow()")).ok, "电脑再次同步");
    const keptTask = await A.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      return (state.days['2026-12-07']?.tasks || []).some(t => t.id === 'sync-test-task');
    })()`);
    assert(keptTask, "电脑当天的待办没有被手机空白记录覆盖");
    assert((await B.eval("AllinoneSync.syncNow()")).ok, "手机同步回待办");
    assert(await B.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      return (state.days['2026-12-07']?.tasks || []).some(t => t.id === 'sync-test-task');
    })()`), "手机重新拿到当天的待办");

    // 手机改项目，电脑同步
    await B.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      const p = state.projects.find(p => p.id === '${projectId}');
      p.title = '同步测试项目 A（手机改）';
      state.projects.push({ id: 'sync-test-b', title: '手机新增项目 B', description: '', symbol: 'B', area: '学习与兴趣', status: '未开始', progress: 0, next: '', logs: [], createdAt: '2026-12-07' });
      localStorage.setItem('serene-personal-workspace-v1', JSON.stringify(state));
      window.__kineticWorkbench.applyState();
    })()`);
    const syncB = await B.eval("AllinoneSync.syncNow()");
    assert(syncB.ok, "手机上传修改");

    const syncA = await A.eval("AllinoneSync.syncNow()");
    assert(syncA.ok, "电脑同步");
    const aView = await A.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      const p = state.projects.find(p => p.id === '${projectId}');
      return { title: p?.title, hasB: state.projects.some(x => x.id === 'sync-test-b') };
    })()`);
    assert(aView.title === "同步测试项目 A（手机改）", "电脑看到手机改的标题");
    assert(aView.hasB, "电脑看到手机新增的项目");

    // 电脑删除项目，手机同步后也删除
    await A.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      state.projects = state.projects.filter(p => p.id !== 'sync-test-b');
      localStorage.setItem('serene-personal-workspace-v1', JSON.stringify(state));
      window.__kineticWorkbench.applyState();
    })()`);
    const syncA2 = await A.eval("AllinoneSync.syncNow()");
    assert(syncA2.ok, "电脑上传删除");
    const syncB2 = await B.eval("AllinoneSync.syncNow()");
    assert(syncB2.ok, "手机同步删除");
    const bHasB = await B.eval(`(() => {
      const state = JSON.parse(localStorage.getItem('serene-personal-workspace-v1'));
      return state.projects.some(x => x.id === 'sync-test-b');
    })()`);
    assert(!bHasB, "手机上的项目 B 已被删除");

    const serverCheck = await B.eval("fetch('/api/sync/' + AllinoneCrypto.syncStorageId(AllinoneSync.getConfig().code)).then(r => r.json()).then(r => typeof r.payload)");
    assert(serverCheck === "string", "服务器只收到加密 payload");
    assert(A.errors.length === 0, "电脑页面无脚本异常");
    assert(B.errors.length === 0, "手机页面无脚本异常");

    const serverFile = await fetch(`http://127.0.0.1:8788/api/sync/${await B.eval("AllinoneCrypto.syncStorageId(AllinoneSync.getConfig().code)")}`).then((r) => r.json());
    assert(serverFile.payload && !serverFile.payload.includes("同步测试项目"), "密文中看不到明文");

    console.log("\nALL OK");
  } finally {
    await A.close();
    await B.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
