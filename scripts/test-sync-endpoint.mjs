#!/usr/bin/env node
/**
 * 验证同步服务器地址设置：面板渲染 → 保存 → 持久化 → 归一化（自动补 /api/sync）
 * 用法：node scripts/test-sync-endpoint.mjs [http://127.0.0.1:8788/]
 * 依赖本机 Chrome；使用临时 profile，不影响真实 localStorage。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = process.argv[2] || "http://127.0.0.1:8788/";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const port = 9341;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "allinone-sync-test-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✔" : "✘"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
}

try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break;
    } catch {}
    await sleep(200);
  }
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result || m.error);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const mid = ++id;
      pending.set(mid, res);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r?.result?.value;
  };

  await send("Page.enable");
  await send("Page.navigate", { url: base });
  await sleep(2500);
  await evaluate("location.hash='#settings'");
  await sleep(1200);

  const hasPanel = await evaluate("!!document.getElementById('syncPanel')");
  check("同步面板渲染", hasPanel === true);
  const hasInput = await evaluate("!!document.getElementById('syncEndpointInput')");
  check("同步服务器地址输入框存在", hasInput === true);
  const defaultHint = await evaluate("document.querySelector('#syncPanel .sync-note code')?.textContent || ''");
  check("默认走同源 /api/sync", defaultHint.trim() === "/api/sync", defaultHint);

  await evaluate(`(() => {
    const input = document.getElementById('syncEndpointInput');
    input.value = 'https://demo-sync.example.workers.dev/';
    document.querySelector('[data-sync-action="save-endpoint"]').click();
  })()`);
  await sleep(800);

  const stored = await evaluate("localStorage.getItem('allinone.sync.endpoint.v1')");
  check("地址已保存", stored === "https://demo-sync.example.workers.dev/", String(stored));
  const hint = await evaluate("document.querySelector('#syncPanel .sync-note code')?.textContent || ''");
  check("自动补 /api/sync 后缀", hint === "https://demo-sync.example.workers.dev/api/sync", hint);

  await send("Page.reload");
  await sleep(2500);
  await evaluate("location.hash='#settings'");
  await sleep(1200);
  const reloaded = await evaluate("document.getElementById('syncEndpointInput')?.value");
  check("刷新后保留", reloaded === "https://demo-sync.example.workers.dev/", String(reloaded));

  await evaluate(`(() => {
    document.getElementById('syncEndpointInput').value = '';
    document.querySelector('[data-sync-action="save-endpoint"]').click();
  })()`);
  await sleep(600);
  const cleared = await evaluate("localStorage.getItem('allinone.sync.endpoint.v1')");
  check("留空即恢复同源", cleared === null, String(cleared));

  ws.close();
} finally {
  chrome.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  } catch {
    /* Chrome 退出时仍占用临时 profile，忽略即可 */
  }
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
