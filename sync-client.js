/* allinone 同步客户端：同步码 + PBKDF2 + AES-GCM，服务器只存密文。
   合并粒度：每条记录（目标/项目/里程碑/事件/训练/体重/每日记录）按时间戳取新，
   删除通过墓碑同步；标量配置整体取新。 */
(() => {
  "use strict";

  const STORE = "serene-personal-workspace-v1";
  const RESET_MARKER = `${STORE}:cleared`;
  const CFG_KEY = "allinone.sync.v1";
  const LEDGER_KEY = "allinone.sync.ledger.v1";
  const ENDPOINT_KEY = "allinone.sync.endpoint.v1";
  // 部署在 GitHub Pages 时没有同源后端，默认指向 Cloudflare Worker，手机端无需手动填地址。
  const DEFAULT_REMOTE = "https://allinone-sync.bzl1995.workers.dev/api/sync";
  const AUTO_INTERVAL = 60_000;

  const COLLECTIONS = [
    "goals",
    "priorities",
    "projects",
    "plans",
    "milestones",
    "events",
    "routineItems",
    "workoutPlanChanges",
    "reminders",
    "supplementaryTraining",
  ];
  const IGNORED = new Set(["version", "_sync", "days"]);

  let syncing = false;
  let timer = null;
  let changeTimer = null;
  let status = { state: "idle", at: 0, message: "" };

  const cryptoApi = window.AllinoneCrypto;
  if (!cryptoApi) return;

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function rawEndpoint() {
    try {
      return localStorage.getItem(ENDPOINT_KEY) || "";
    } catch {
      return "";
    }
  }

  // 留空时走同源 /api/sync（本地 server.mjs）；填了地址则走远端（如 Cloudflare Worker）。
  // 允许只填域名，自动补 /api/sync 后缀。
  function syncBase() {
    const raw = rawEndpoint().trim();
    // 静态部署（GitHub Pages）没有 /api 后端，留空时用默认远端 Worker
    if (!raw) return /\.github\.io$/i.test(location.hostname) ? DEFAULT_REMOTE : "/api/sync";
    const base = raw.replace(/\/+$/, "");
    return /\/api\/sync$/.test(base) ? base : `${base}/api/sync`;
  }

  function setEndpoint(value) {
    const next = (value || "").trim();
    try {
      if (!next) localStorage.removeItem(ENDPOINT_KEY);
      else localStorage.setItem(ENDPOINT_KEY, next);
    } catch {
      /* 存储不可用时忽略，退回同源 */
    }
  }

  function getConfig() {
    const cfg = readJson(CFG_KEY, null);
    if (!cfg || !cfg.code) return null;
    const code = cryptoApi.normalizeCode(cfg.code);
    if (code.length < 8) return null;
    return { ...cfg, code, auto: cfg.auto !== false };
  }

  function saveConfig(cfg) {
    if (!cfg) localStorage.removeItem(CFG_KEY);
    else localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  }

  function getLedger() {
    return readJson(LEDGER_KEY, {});
  }

  function saveLedger(ledger) {
    try {
      localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
    } catch {
      /* 存储满了也不影响主流程 */
    }
  }

  function stable(value) {
    if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
    }
    if (value === undefined) return "null";
    return JSON.stringify(value);
  }

  function hashOf(value) {
    return cryptoApi.hashText(stable(value));
  }

  function itemKey(collection, item) {
    const id = item && (item.id !== undefined ? item.id : item.date);
    if (id === undefined || id === null) return null;
    return collection + ":" + id;
  }

  // 打开 App 时会为今天创建一条空记录。空记录不应带新时间戳上传，否则会把
  // 另一台设备当天已有的待办覆盖成空。只判断“完全空白”的默认值。
  function isEmptyDay(value) {
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value.tasks) && value.tasks.length) return false;
    const textFields = ["notes", "inspiration", "inspirationEn", "mood", "energy", "calories", "food"];
    if (textFields.some((key) => String(value[key] || "").trim())) return false;
    if (Number(value.water) > 0) return false;
    if (value.fitness === true) return false;
    if (value.workoutPlan && typeof value.workoutPlan === "object") return false;
    const routines = value.routines && typeof value.routines === "object" ? value.routines : {};
    if (Object.values(routines).some((flag) => flag === true)) return false;
    return true;
  }

  // 一天一条记录整体按时间取新；但空记录不能压过有内容的一天，
  // 否则只是打开一下 App 就会把另一台设备的待办“同步没了”。
  function pickDay(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (!a.d && !b.d) {
      const aEmpty = isEmptyDay(a.v);
      const bEmpty = isEmptyDay(b.v);
      if (aEmpty !== bEmpty) return aEmpty ? b : a;
    }
    return pick(a, b);
  }

  function collectItems(state) {
    const rec = {};
    for (const name of COLLECTIONS) {
      const list = Array.isArray(state[name]) ? state[name] : [];
      for (const item of list) {
        const key = itemKey(name, item);
        if (key) rec[key] = { collection: name, id: String(item.id !== undefined ? item.id : item.date), value: item };
      }
    }
    const weight = Array.isArray(state.weightHistory) ? state.weightHistory : [];
    for (const item of weight) {
      const key = itemKey("weightHistory", item);
      if (key) rec[key] = { collection: "weightHistory", id: String(item.date), value: item };
    }
    const days = {};
    if (state.days && typeof state.days === "object") {
      for (const date of Object.keys(state.days)) {
        days[date] = { collection: "days", id: date, value: state.days[date] };
      }
    }
    const scalars = {};
    for (const key of Object.keys(state)) {
      if (IGNORED.has(key) || COLLECTIONS.includes(key) || key === "weightHistory") continue;
      scalars[key] = state[key];
    }
    return { rec, days, scalars };
  }

  function buildLocal() {
    let state = null;
    try {
      state = JSON.parse(localStorage.getItem(STORE) || "null");
    } catch {
      state = null;
    }
    if (!state || typeof state !== "object") state = {};
    const now = Date.now();
    const ledger = getLedger();
    const nextLedger = {};
    const wire = { v: 1, savedAt: now, rec: {}, days: {}, scalars: {} };
    const { rec, days, scalars } = collectItems(state);

    function put(bucket, key, entry, value, stamp) {
      const h = hashOf(value);
      const prev = ledger[key];
      // 之前删除过、现在又出现，视为一次新的本地修改
      const prevStamp = prev && !prev.d && prev.h === h ? prev.t : 0;
      const t = stamp !== undefined ? stamp : prevStamp || now;
      if (entry.deleted) {
        wire[bucket][key] = { t, d: 1 };
        nextLedger[key] = { t, d: 1, h: "" };
      } else {
        wire[bucket][key] = { t, v: value };
        nextLedger[key] = { t, h };
      }
    }

    for (const key of Object.keys(rec)) put("rec", key, rec[key], rec[key].value);
    for (const date of Object.keys(days)) {
      // 空白的当天记录固定为 t=0：只用于占位，永远让有内容的那一端获胜
      put("days", "days:" + date, days[date], days[date].value, isEmptyDay(days[date].value) ? 0 : undefined);
    }
    for (const key of Object.keys(scalars)) put("scalars", "scalar:" + key, {}, scalars[key]);

    // 墓碑：账本里有、现在没有的记录
    for (const key of Object.keys(ledger)) {
      const prev = ledger[key];
      if (!prev || prev.d) {
        if (prev && prev.d) nextLedger[key] = prev;
        continue;
      }
      const bucket = key.startsWith("days:") ? "days" : key.startsWith("scalar:") ? "scalars" : "rec";
      if (!wire[bucket][key]) {
        wire[bucket][key] = { t: now, d: 1 };
        nextLedger[key] = { t: now, d: 1, h: "" };
      }
    }

    saveLedger(nextLedger);
    return { state, wire };
  }

  function pick(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (a.t > b.t) return a;
    if (b.t > a.t) return b;
    if (a.d && b.d) return a;
    if (a.d !== b.d) return a.d ? b : a;
    if (hashOf(a.v) === hashOf(b.v)) return a;
    return hashOf(a.v) > hashOf(b.v) ? a : b;
  }

  function merge(localWire, remoteWire) {
    const out = { v: 1, savedAt: Date.now(), rec: {}, days: {}, scalars: {} };
    for (const bucket of ["rec", "days", "scalars"]) {
      const a = localWire?.[bucket] || {};
      const b = remoteWire?.[bucket] || {};
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of keys) out[bucket][key] = bucket === "days" ? pickDay(a[key], b[key]) : pick(a[key], b[key]);
    }
    return out;
  }

  function wireToState(baseState, wire, options = {}) {
    const replace = options.replace === true;
    const state = JSON.parse(JSON.stringify(baseState || {}));
    if (replace) {
      state.days = {};
      for (const key of Object.keys(state)) {
        if (IGNORED.has(key) || COLLECTIONS.includes(key) || key === "weightHistory") continue;
        delete state[key];
      }
    }
    const byCollection = {};
    const deletedRecs = new Set();
    for (const key of Object.keys(wire.rec || {})) {
      const entry = wire.rec[key];
      if (!entry) continue;
      if (entry.d) {
        deletedRecs.add(key);
        continue;
      }
      const name = key.split(":")[0];
      (byCollection[name] ||= []).push({ key, entry });
    }
    for (const name of [...COLLECTIONS, "weightHistory"]) {
      const merged = byCollection[name] || [];
      const current = Array.isArray(state[name]) ? state[name] : [];
      const map = new Map(merged.map((x) => [x.key, x.entry]));
      const seen = new Set();
      const list = [];
      for (const item of current) {
        const key = itemKey(name, item);
        if (!key) continue;
        if (!map.has(key)) {
          // 合并时保留本机独有记录；加入同步码时整体以云端为准；云端墓碑则删除
          if (!replace && !deletedRecs.has(key)) list.push(item);
          continue;
        }
        seen.add(key);
        const entry = map.get(key);
        if (entry.d) continue;
        list.push(entry.v);
      }
      const rest = merged
        .filter((x) => !seen.has(x.key) && !x.entry.d)
        .sort((x, y) => (x.entry.t || 0) - (y.entry.t || 0));
      for (const x of rest) list.push(x.entry.v);
      if (name === "weightHistory") list.sort((x, y) => String(x.date || "").localeCompare(String(y.date || "")));
      state[name] = list;
    }
    state.days = state.days && typeof state.days === "object" ? state.days : {};
    for (const key of Object.keys(wire.days || {})) {
      const entry = wire.days[key];
      const date = key.startsWith("days:") ? key.slice(5) : key;
      if (!entry) continue;
      if (entry.d) delete state.days[date];
      else state.days[date] = entry.v;
    }
    for (const key of Object.keys(wire.scalars || {})) {
      const name = key.slice("scalar:".length);
      // 旧版本客户端会把 plans 当标量上传，这里以记录集合为准，避免整表覆盖
      if (name === "plans") continue;
      const entry = wire.scalars[key];
      if (!entry) continue;
      if (entry.d) delete state[name];
      else state[name] = entry.v;
    }
    return state;
  }

  function applyState(nextState) {
    const text = JSON.stringify(nextState);
    localStorage.removeItem(RESET_MARKER);
    localStorage.setItem(STORE, text);
    if (window.__kineticWorkbench?.applyState) {
      window.__kineticWorkbench.applyState(nextState);
    } else {
      location.reload();
    }
  }

  function sameWire(a, b) {
    return stable(a) === stable(b);
  }

  function storageId(code) {
    return cryptoApi.syncStorageId(code);
  }

  // 网络差时 fetch 可能长时间挂起，不设超时会让 syncing 一直为真，后续同步全被跳过
  function fetchWithTimeout(url, options, timeoutMs = 25000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
  }

  async function fetchRemote(code) {
    let res;
    try {
      res = await fetchWithTimeout(`${syncBase()}/${storageId(code)}`, { cache: "no-store" });
    } catch (err) {
      throw new Error(err?.name === "AbortError" ? "同步请求超时，请检查网络或同步服务地址" : "无法连接同步服务，请检查地址或网络");
    }
    if (!res.ok) throw new Error(`读取同步数据失败（${res.status}）`);
    return res.json();
  }

  async function putRemote(code, baseRev, payload) {
    let res;
    try {
      res = await fetchWithTimeout(`${syncBase()}/${storageId(code)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRev, payload }),
      });
    } catch (err) {
      throw new Error(err?.name === "AbortError" ? "同步请求超时，请检查网络或同步服务地址" : "无法连接同步服务，请检查地址或网络");
    }
    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      const err = new Error("版本冲突");
      err.conflictRev = Number(data.rev || 0);
      throw err;
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `写入同步数据失败（${res.status}）`);
    }
    return res.json();
  }

  async function doSync() {
    const cfg = getConfig();
    if (!cfg || syncing) return { ok: false, message: "未开启同步" };
    syncing = true;
    setStatus({ state: "syncing", at: status.at, message: "正在同步…" });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const local = buildLocal();
        const remote = await fetchRemote(cfg.code);
        const remoteWire = remote?.payload ? cryptoApi.decryptJson(cfg.code, remote.payload) : null;
        const merged = remoteWire ? merge(local.wire, remoteWire) : local.wire;
        if (!remoteWire || !sameWire(merged, remoteWire)) {
          const payload = cryptoApi.encryptJson(cfg.code, merged);
          try {
            await putRemote(cfg.code, remote?.rev ?? 0, payload);
          } catch (err) {
            if (err.conflictRev !== undefined && attempt === 0) continue;
            throw err;
          }
        }
        const nextState = wireToState(local.state, merged);
        if (stable(nextState) !== stable(local.state)) applyState(nextState);
        // 合并后的时间戳记为“已同步”，避免下次重复判为本地修改
        const ledger = {};
        for (const bucket of ["rec", "days", "scalars"]) {
          for (const key of Object.keys(merged[bucket] || {})) {
            const entry = merged[bucket][key];
            ledger[key] = entry.d ? { t: entry.t, d: 1, h: "" } : { t: entry.t, h: hashOf(entry.v) };
          }
        }
        saveLedger(ledger);
        break;
      }
      const now = Date.now();
      saveConfig({ ...cfg, lastSyncAt: now });
      setStatus({ state: "ok", at: now, message: "已同步" });
      return { ok: true, message: "已同步" };
    } catch (err) {
      setStatus({ state: "error", at: status.at, message: err?.message || "同步失败" });
      return { ok: false, message: err?.message || "同步失败" };
    } finally {
      syncing = false;
      renderPanel();
    }
  }

  async function enableNew() {
    const code = cryptoApi.randomSyncCode();
    saveConfig({ code: cryptoApi.normalizeCode(code), auto: true });
    localStorage.removeItem(LEDGER_KEY);
    const result = await doSync();
    renderPanel();
    return result;
  }

  async function joinWithCode(input) {
    const code = cryptoApi.normalizeCode(input);
    if (code.length < 8) return { ok: false, message: "同步码至少需要 8 位" };
    try {
      setStatus({ state: "syncing", at: 0, message: "正在读取另一台设备的数据…" });
      renderPanel();
      const remote = await fetchRemote(code);
      if (!remote?.payload) return { ok: false, message: "这个同步码还没有数据，请先在其他设备上生成并同步" };
      const wire = cryptoApi.decryptJson(code, remote.payload);
      if (!wire || wire.v !== 1) return { ok: false, message: "同步数据格式不支持" };
      let localState = {};
      try {
        localState = JSON.parse(localStorage.getItem(STORE) || "{}") || {};
      } catch {
        localState = {};
      }
      const nextState = wireToState(localState, wire, { replace: true });
      applyState(nextState);
      const ledger = {};
      for (const bucket of ["rec", "days", "scalars"]) {
        for (const key of Object.keys(wire[bucket] || {})) {
          const entry = wire[bucket][key];
          ledger[key] = entry.d ? { t: entry.t, d: 1, h: "" } : { t: entry.t, h: hashOf(entry.v) };
        }
      }
      saveLedger(ledger);
      saveConfig({ code, auto: true, lastSyncAt: Date.now() });
      setStatus({ state: "ok", at: Date.now(), message: "已加入，数据已同步到本机" });
      renderPanel();
      return { ok: true, message: "已加入" };
    } catch (err) {
      const message = /decrypt|解密|格式/.test(String(err?.message)) ? "同步码不对，或数据已损坏" : err?.message || "加入失败";
      setStatus({ state: "error", at: status.at, message });
      renderPanel();
      return { ok: false, message };
    }
  }

  function disableSync() {
    saveConfig(null);
    if (timer) clearInterval(timer);
    timer = null;
    setStatus({ state: "idle", at: 0, message: "已关闭同步（本机数据保留）" });
    renderPanel();
  }

  function setStatus(next) {
    status = next;
    renderStatusOnly();
  }

  function fmtTime(value) {
    if (!value) return "还没有同步过";
    try {
      return new Date(value).toLocaleString("zh-CN", { hour12: false });
    } catch {
      return "";
    }
  }

  function toast(text, ok = true) {
    if (window.__kineticWorkbench?.notify) {
      window.__kineticWorkbench.notify(text);
      return;
    }
    const el = document.createElement("div");
    el.className = "toast show";
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  function esc(text) {
    return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function renderStatusOnly() {
    const box = document.getElementById("syncStatus");
    if (box) {
      const cls = status.state === "error" ? "danger" : status.state === "ok" ? "ok" : "";
      box.className = "sync-status " + cls;
      box.textContent = `${status.message || ""}${status.at ? " · " + fmtTime(status.at) : ""}`;
    }
    const busy = document.querySelectorAll("[data-sync-action]");
    busy.forEach((el) => {
      if (el.dataset.syncAction === "now") el.disabled = syncing;
    });
  }

  function endpointRow() {
    const current = syncBase();
    const placeholder = /\.github\.io$/i.test(location.hostname)
      ? "同步服务器地址（留空则用默认云端）"
      : "同步服务器地址（留空则用本机 /api/sync）";
    return `
          <div class="sync-row">
            <input id="syncEndpointInput" class="sync-input" type="text" inputmode="url" autocomplete="off"
              placeholder="${placeholder}" aria-label="同步服务器地址" value="${esc(rawEndpoint())}" />
            <button class="btn secondary" type="button" data-sync-action="save-endpoint">保存地址</button>
          </div>
          <p class="sync-note">当前使用：<code>${esc(current)}</code>。手机打开静态版时留空即可用默认云端同步；本机调试可填入自己的同步服务地址。</p>`;
  }

  function renderPanel() {
    const panel = document.getElementById("syncPanel");
    if (!panel) return;
    const cfg = getConfig();
    if (!cfg) {
      panel.innerHTML = `
        <h3>多端同步（端到端加密）</h3>
        <p>用一个同步码把电脑和手机连起来。服务器只保存加密后的密文，同步码就是密码。</p>
        <div class="sync-setup">
          <div class="sync-row">
            <button class="btn green" type="button" data-sync-action="create">生成并开启同步</button>
            <span class="sync-hint">会生成一个 12 位同步码，在另一台设备输入即可。</span>
          </div>
          <div class="sync-row">
            <input id="syncCodeInput" class="sync-input" type="text" inputmode="text" autocomplete="off"
              placeholder="输入同步码，例如 7K2M-9QXD-4VBH" aria-label="输入同步码" />
            <button class="btn secondary" type="button" data-sync-action="join">加入</button>
          </div>
          <p class="sync-note">同步码就是密码：服务器只保存加密后的密文，忘记同步码将无法解密云端数据。加入会替换本机现有记录，建议先导出备份。</p>
          ${endpointRow()}
        </div>`;
    } else {
      panel.innerHTML = `
        <h3>多端同步（端到端加密）</h3>
        <p>用一个同步码把电脑和手机连起来。服务器只保存加密后的密文，同步码就是密码。</p>
        <div class="sync-setup">
          <div class="sync-code-line"><span>同步码</span><button class="sync-code" type="button" data-sync-action="copy" title="点击复制">${esc(
            cfg.code.replace(/(.{4})(?=.)/g, "$1-"),
          )}</button></div>
          <div class="sync-row">
            <button class="btn green" type="button" data-sync-action="now">立即同步</button>
            <button class="btn secondary" type="button" data-sync-action="toggle-auto">${cfg.auto ? "自动同步：开" : "自动同步：关"}</button>
            <button class="btn danger" type="button" data-sync-action="disable">关闭同步</button>
          </div>
          <div id="syncStatus" class="sync-status"></div>
          <p class="sync-note">服务器只保存密文；改动后约 1 秒自动同步，平时每 60 秒也会合并一次。同步码等于密码，不要发给别人。</p>
          ${endpointRow()}
        </div>`;
    }
    renderStatusOnly();
  }

  function syncTick() {
    const cfg = getConfig();
    if (cfg?.auto && !document.hidden) doSync();
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(syncTick, AUTO_INTERVAL);
  }

  document.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-sync-action]");
    if (!btn) return;
    const action = btn.dataset.syncAction;
    if (action === "create") {
      if (!window.confirm("生成后会立刻把这台设备的数据加密上传（服务器只存密文）。继续？")) return;
      const result = await enableNew();
      toast(result.message, result.ok);
    } else if (action === "join") {
      const input = document.getElementById("syncCodeInput");
      const code = input?.value || "";
      if (!code.trim()) return;
      if (!window.confirm("加入会用另一台设备的数据替换本机现有记录（本机原有记录将被覆盖）。建议先导出备份。继续？")) return;
      const result = await joinWithCode(code);
      toast(result.message, result.ok);
    } else if (action === "now") {
      const result = await doSync();
      toast(result.message, result.ok);
    } else if (action === "toggle-auto") {
      const cfg = getConfig();
      if (!cfg) return;
      saveConfig({ ...cfg, auto: !cfg.auto });
      renderPanel();
    } else if (action === "disable") {
      if (window.confirm("关闭后本机数据保留，但不再和其他设备同步。")) disableSync();
    } else if (action === "save-endpoint") {
      const input = document.getElementById("syncEndpointInput");
      setEndpoint(input?.value || "");
      renderPanel();
      toast("同步服务器已更新：" + syncBase());
    } else if (action === "copy") {
      const cfg = getConfig();
      if (cfg) {
        const text = cfg.code.replace(/(.{4})(?=.)/g, "$1-");
        try {
          await navigator.clipboard.writeText(text);
          toast("同步码已复制");
        } catch {
          toast("复制失败，请手动抄下：" + text);
        }
      }
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      // 离开页面/锁屏前尽量把本地改动推上去，避免要等下次打开才同步
      const cfg = getConfig();
      if (cfg?.auto) doSync();
      return;
    }
    syncTick();
  });
  window.addEventListener("online", syncTick);

  // 本地记录一有改动就尽快同步，不必等 60 秒轮询
  const rawSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    rawSetItem.call(this, key, value);
    if (key !== STORE || syncing) return;
    const cfg = getConfig();
    if (!cfg?.auto) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      if (!document.hidden) doSync();
    }, 800);
  };

  function boot() {
    renderPanel();
    schedule();
    const cfg = getConfig();
    if (cfg) setTimeout(syncTick, 4000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.AllinoneSync = { syncNow: doSync, getConfig, renderPanel };
})();
