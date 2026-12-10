/* AI 目标拆解：OpenAI 兼容接口由服务端保存密钥并调用，前端只做预览和勾选应用。
   结构：一个目标 → 一个项目 → 多个计划 → 任务（按日期写入 days，task.planId 关联计划）。
   流程：输入目标 → 服务端先给 2–4 个澄清问题 → 用户回答/跳过 → 服务端返回结构化草稿 → 勾选应用。 */
(() => {
  "use strict";

  const STORE = "serene-personal-workspace-v1";
  let modal = null;
  let previewPlan = null;
  let previewMeta = null;
  let configStatus = null;

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

  const pad = (n) => String(n).padStart(2, "0");
  const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayKey = () => dateKey(new Date());
  const parseKey = (key) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || "");
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const addDays = (key, days) => {
    const d = parseKey(key) || new Date();
    d.setDate(d.getDate() + days);
    return dateKey(d);
  };
  const weekdayLabel = (key) => {
    const d = parseKey(key);
    return d ? "周" + "日一二三四五六"[d.getDay()] : "";
  };
  const mondayOf = (key) => {
    const d = parseKey(key) || new Date();
    const offset = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - offset);
    return dateKey(d);
  };
  const makeId = (prefix) => {
    if (window.crypto?.randomUUID) return `${prefix}-${window.crypto.randomUUID().slice(0, 8)}`;
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  };
  const notify = (message) => window.__kineticWorkbench?.notify?.(message) || console.log(message);

  function ensureDay(state, key) {
    if (!state.days[key]) {
      state.days[key] = {
        tasks: [],
        notes: "",
        inspiration: "",
        inspirationEn: "",
        mood: "",
        energy: "",
        calories: "",
        food: "",
        water: 0,
        fitness: false,
        workoutPlan: null,
        routines: { stand: false, jingang: false, longevity: false, back: false, face: false },
      };
    }
    const day = state.days[key];
    if (!Array.isArray(day.tasks)) day.tasks = [];
    return day;
  }

  const AI_ENDPOINT_KEY = "allinone.ai.endpoint.v1";
  const AI_TOKEN_KEY = "allinone.ai.token.v1";

  function aiEndpoint() {
    return (localStorage.getItem(AI_ENDPOINT_KEY) || "").trim().replace(/\/+$/, "");
  }
  function aiToken() {
    return localStorage.getItem(AI_TOKEN_KEY) || "";
  }
  function saveAiConfig(endpoint, token) {
    const clean = String(endpoint || "").trim().replace(/\/+$/, "");
    if (clean) localStorage.setItem(AI_ENDPOINT_KEY, clean);
    else localStorage.removeItem(AI_ENDPOINT_KEY);
    if (token) localStorage.setItem(AI_TOKEN_KEY, token);
    else localStorage.removeItem(AI_TOKEN_KEY);
  }

  async function api(path, options) {
    const headers = { "content-type": "application/json" };
    const token = aiToken();
    if (token) headers["x-ai-token"] = token;
    const base = aiEndpoint();
    const res = await fetch(base ? base + path : path, {
      headers,
      cache: "no-store",
      ...options,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* 非 JSON 响应按错误处理 */
    }
    if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`);
    return data;
  }

  async function loadStatus() {
    try {
      const data = await api("/api/ai/status");
      configStatus = { configured: Boolean(data?.configured), model: data?.model || "", error: "" };
    } catch (err) {
      configStatus = { configured: false, model: "", error: err?.message || "无法连接 AI 服务" };
    }
  }

  /* ---------- 拆解弹窗 ---------- */

  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    document.body.classList.remove("ai-modal-open");
    previewPlan = null;
    previewMeta = null;
  }

  function modalShell() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "ai-modal";
    modal.id = "aiPlanModal";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="ai-modal-backdrop" data-ai-action="close"></div>
      <div class="ai-modal-dialog" role="dialog" aria-modal="true" aria-labelledby="aiPlanTitle">
        <div class="ai-modal-head">
          <div><h2 id="aiPlanTitle">AI 拆解目标</h2><p>一个目标对应一个项目，项目下分阶段计划，计划再落到具体日期的任务。</p></div>
          <div class="ai-modal-head-actions">
            <button class="text-btn" type="button" data-ai-action="open-config">服务设置</button>
            <button class="ai-modal-close" type="button" data-ai-action="close" aria-label="关闭">×</button>
          </div>
        </div>
        <div class="ai-modal-body" id="aiPlanBody"></div>
      </div>`;
    document.body.appendChild(modal);
    return modal;
  }

  function formMarkup() {
    return `
      <div class="ai-plan-form">
        <label class="field"><span>目标（现在最想推进的一件事）*</span>
          <textarea class="textarea" id="aiGoalInput" rows="3" maxlength="500" placeholder="例如：三个月内完成一个可以上线的个人作品集网站"></textarea>
        </label>
        <div class="ai-form-grid">
          <label class="field"><span>领域</span><input class="input" id="aiAreaInput" maxlength="60" placeholder="例如 工作与成长 / 健康与体态" /></label>
          <label class="field"><span>期望完成日期（可选）</span><input class="input" id="aiDeadlineInput" type="date" /></label>
          <label class="field"><span>每周可投入（小时）</span><input class="input" id="aiHoursInput" type="number" min="1" max="80" step="1" value="5" /></label>
        </div>
        <label class="field"><span>补充信息（可选）</span>
          <textarea class="textarea" id="aiContextInput" rows="2" maxlength="1200" placeholder="已有基础、现实限制、必须避开的时间段…"></textarea>
        </label>
        <div class="ai-form-actions">
          <button class="btn green" type="button" data-ai-action="clarify">下一步：确认几个问题</button>
          <button class="btn secondary" type="button" data-ai-action="close">取消</button>
          <span class="ai-plan-status" id="aiPlanStatus" role="status"></span>
        </div>
        <p class="ai-plan-note">先让 AI 问 2–4 个会影响方案的问题，回答后再拆解；中间也可以跳过追问直接拆。AI 只生成草稿，点「应用」之前不会改动任何数据。</p>
      </div>`;
  }

  function configMarkup() {
    const endpoint = aiEndpoint();
    const error = configStatus?.error ? `<p class="ai-plan-muted">最近一次检测：${esc(configStatus.error)}</p>` : "";
    const state = configStatus?.configured
      ? `<p class="ai-plan-muted">已连接${configStatus.model ? `，模型 ${esc(configStatus.model)}` : ""}</p>`
      : "";
    return `
      <div class="ai-plan-empty ai-config-panel">
        <p>AI 拆解需要一个能调用模型的接口：可以填部署在 Cloudflare Worker 上的远端地址（手机、电脑都能用），也可以留空使用本机 server.mjs 的同源接口。</p>
        <label class="field"><span>AI 服务地址（留空 = 同源本机服务）</span>
          <input class="input" id="aiEndpointInput" maxlength="200" placeholder="https://allinone-sync.xxx.workers.dev" value="${esc(endpoint)}" />
        </label>
        <label class="field"><span>访问口令</span>
          <input class="input" id="aiTokenInput" type="password" maxlength="200" autocomplete="off" placeholder="Worker 里配置的 AI_TOKEN" />
        </label>
        ${state}${error}
        <div class="ai-form-actions">
          <button class="btn green" type="button" data-ai-action="save-ai-config">保存并检测</button>
          <button class="btn secondary" type="button" data-ai-action="close">关闭</button>
          <span class="ai-plan-status" id="aiPlanStatus" role="status"></span>
        </div>
        <p class="ai-plan-note">地址和口令只存在这台设备的浏览器里，不进入同步数据和导出备份。模型 API Key 只放在 Worker Secret 中，前端拿不到。</p>
      </div>`;
  }

  function showConfig() {
    document.getElementById("aiPlanBody").innerHTML = configMarkup();
  }

  async function saveConfigFromForm() {
    const endpoint = document.getElementById("aiEndpointInput")?.value || "";
    const token = document.getElementById("aiTokenInput")?.value || "";
    saveAiConfig(endpoint, token);
    setStatus("正在检测…");
    await loadStatus();
    if (configStatus?.configured) {
      openModal();
      notify("AI 服务已连接");
    } else {
      showConfig();
      setStatus(configStatus?.error || "服务未配置好，请检查地址和口令", "danger");
    }
  }

  function openModal() {
    modalShell();
    modal.hidden = false;
    document.body.classList.add("ai-modal-open");
    if (!configStatus?.configured) {
      showConfig();
      return;
    }
    const body = document.getElementById("aiPlanBody");
    previewPlan = null;
    previewMeta = null;
    body.innerHTML = formMarkup();
    setTimeout(() => document.getElementById("aiGoalInput")?.focus(), 30);
  }

  function setStatus(message, kind = "") {
    const node = document.getElementById("aiPlanStatus");
    if (!node) return;
    node.textContent = message;
    node.className = "ai-plan-status" + (kind ? " " + kind : "");
  }

  function readForm() {
    return {
      goal: document.getElementById("aiGoalInput")?.value.trim() || "",
      area: document.getElementById("aiAreaInput")?.value.trim() || "",
      deadline: document.getElementById("aiDeadlineInput")?.value || "",
      hoursPerWeek: Number(document.getElementById("aiHoursInput")?.value || 0),
      context: document.getElementById("aiContextInput")?.value.trim() || "",
    };
  }

  function fillForm(meta) {
    if (!meta) return;
    const values = {
      aiGoalInput: meta.goal || "",
      aiAreaInput: meta.area || "",
      aiDeadlineInput: meta.deadline || "",
      aiHoursInput: meta.hoursPerWeek ? String(meta.hoursPerWeek) : "",
      aiContextInput: meta.context || "",
    };
    Object.entries(values).forEach(([id, value]) => {
      const node = document.getElementById(id);
      if (node) node.value = value;
    });
  }

  function showForm() {
    document.getElementById("aiPlanBody").innerHTML = formMarkup();
    fillForm(previewMeta);
    setTimeout(() => document.getElementById("aiGoalInput")?.focus(), 30);
  }

  async function requestClarify() {
    const meta = readForm();
    if (meta.goal.length < 2) {
      setStatus("先写下目标", "danger");
      document.getElementById("aiGoalInput")?.focus();
      return;
    }
    const button = document.querySelector('[data-ai-action="clarify"]');
    if (button) button.disabled = true;
    setStatus("正在分析目标，准备几个问题…");
    try {
      const data = await api("/api/ai/clarify", {
        method: "POST",
        body: JSON.stringify(meta),
      });
      previewMeta = { ...meta, clarify: data.clarify, model: data.model };
      renderClarify(data.clarify);
    } catch (err) {
      setStatus(err.message, "danger");
      if (button) button.disabled = false;
    }
  }

  function renderClarify(clarify) {
    const questions = Array.isArray(clarify?.questions) ? clarify.questions : [];
    const rows = questions
      .map((item, index) => `
        <label class="field ai-clarify-question">
          <span>${index + 1}. ${esc(item.question)}</span>
          ${item.why ? `<small class="ai-hint">${esc(item.why)}</small>` : ""}
          <input class="input" data-ai-question="${index}" maxlength="300" placeholder="${esc(item.examples?.length ? "例如：" + item.examples.join(" / ") : "可以直接写一句回答，也可以留空")}" />
        </label>`)
      .join("");
    const assumptions = (clarify?.assumptions || []).length
      ? `<section class="ai-plan-section"><h3>AI 先假设了这些</h3><ul>${clarify.assumptions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>`
      : "";
    document.getElementById("aiPlanBody").innerHTML = `
      <div class="ai-plan-preview ai-clarify">
        ${clarify?.restatement ? `<div class="ai-plan-restate"><small>AI 的理解</small><p>${esc(clarify.restatement)}</p></div>` : ""}
        ${assumptions}
        <section class="ai-plan-section">
          <h3>回答后能拆得更准${questions.length ? `（${questions.length} 个问题，可留空）` : ""}</h3>
          ${rows || `<p class="ai-plan-muted">没有需要追问的，直接开始拆解即可。</p>`}
        </section>
        <div class="ai-form-actions">
          <button class="btn green" type="button" data-ai-action="generate">开始拆解</button>
          <button class="btn secondary" type="button" data-ai-action="generate-skip">跳过追问，直接拆</button>
          <button class="btn secondary" type="button" data-ai-action="back-form">返回修改</button>
          <span class="ai-plan-status" id="aiPlanStatus" role="status"></span>
        </div>
        <p class="ai-plan-note">留空的问题会由 AI 按假设处理；下面的内容仍会在应用前给你确认。</p>
      </div>`;
  }

  function collectAnswers() {
    return [...document.querySelectorAll("[data-ai-question]")]
      .map((input, index) => {
        const question = previewMeta?.clarify?.questions?.[index]?.question || "";
        return { question, answer: input.value.trim() };
      })
      .filter((item) => item.question && item.answer);
  }

  async function generate(skipAnswers = false) {
    const meta = previewMeta?.goal ? previewMeta : readForm();
    if (!meta.goal || meta.goal.length < 2) {
      setStatus("先写下目标", "danger");
      return;
    }
    const answers = skipAnswers ? [] : collectAnswers();
    const button = document.querySelector('[data-ai-action="generate"], [data-ai-action="generate-skip"]');
    if (button) button.disabled = true;
    setStatus("正在拆解，通常需要 10–60 秒…");
    try {
      const data = await api("/api/ai/plan", {
        method: "POST",
        body: JSON.stringify({
          goal: meta.goal,
          area: meta.area,
          deadline: meta.deadline,
          hoursPerWeek: meta.hoursPerWeek,
          context: meta.context,
          answers,
        }),
      });
      previewPlan = data.plan;
      previewMeta = { ...meta, answers, model: data.model };
      renderPreview();
    } catch (err) {
      setStatus(err.message, "danger");
      if (button) button.disabled = false;
    }
  }

  function taskDateFor(task, indexInWeek) {
    const today = todayKey();
    if (task.date && task.date >= today) return task.date;
    const weekStartRaw = addDays(mondayOf(today), (Math.max(1, task.week) - 1) * 7);
    const weekStart = weekStartRaw < today ? today : weekStartRaw;
    return addDays(weekStart, Math.min(indexInWeek, 6));
  }

  function renderPreview() {
    const plan = previewPlan;
    if (!plan) return;
    const state = window.__kineticWorkbench?.getState?.();
    const goals = Array.isArray(state?.goals) ? state.goals : [];
    const projects = Array.isArray(state?.projects) ? state.projects : [];
    const project = plan.project || {};
    const defaultGoalTitle = (plan.goalTitle || previewMeta?.goal || plan.project?.title || plan.restatement || "").slice(0, 40);
    const goalOptions = [
      `<option value="__new__" selected>新建年度目标（与这个项目一一对应）</option>`,
      ...goals.map((g) => `<option value="${esc(g.id)}">关联到：${esc(g.title)}</option>`),
      `<option value="__none__">不创建目标，只建项目和计划</option>`,
    ].join("");

    const planBlocks = (plan.plans || [])
      .map((item, planIndex) => {
        const tasks = Array.isArray(item.tasks) ? item.tasks : [];
        const range = [item.startDate, item.endDate].filter(Boolean).join(" – ");
        const rows = tasks
          .map((task, taskIndex) => {
            const date = taskDateFor(task, taskIndex);
            return `
              <label class="ai-plan-item ai-plan-task">
                <input type="checkbox" data-ai-kind="task" data-plan-index="${planIndex}" data-date="${esc(date)}" data-area="${esc(task.area || previewMeta?.area || "")}" data-text="${esc(task.text)}" checked />
                <span class="ai-plan-item-main">
                  <strong>${esc(task.text)}</strong>
                  <small>${esc(date.slice(5))} ${esc(weekdayLabel(date))}${task.estimateMinutes ? " · 约 " + task.estimateMinutes + " 分钟" : ""}${task.firstStep ? " · 第一步：" + esc(task.firstStep) : ""}</small>
                </span>
              </label>`;
          })
          .join("");
        return `<div class="ai-plan-block">
          <label class="ai-plan-block-head">
            <input type="checkbox" data-ai-kind="plan" data-index="${planIndex}" checked />
            <span class="ai-plan-item-main">
              <strong>${esc(item.title)}</strong>
              <small>${esc([range, item.objective, `${tasks.length} 项任务`].filter(Boolean).join(" · "))}</small>
            </span>
          </label>
          ${rows || `<p class="ai-plan-muted">这个计划没有任务</p>`}
        </div>`;
      })
      .join("");

    const listBlock = (title, content, emptyText) =>
      content ? `<section class="ai-plan-section"><h3>${title}</h3>${content}</section>` : `<section class="ai-plan-section"><h3>${title}</h3><p class="ai-plan-muted">${emptyText}</p></section>`;

    document.getElementById("aiPlanBody").innerHTML = `
      <div class="ai-plan-preview">
        <div class="ai-plan-restate"><small>AI 的理解</small><p>${esc(plan.restatement || previewMeta?.goal || "")}</p></div>
        ${plan.assumptions?.length ? `<section class="ai-plan-section"><h3>需要你确认的假设</h3><ul>${plan.assumptions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>` : ""}
        ${plan.risks?.length ? `<section class="ai-plan-section"><h3>可能的风险</h3><ul>${plan.risks.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>` : ""}
        <section class="ai-plan-section">
          <h3>目标</h3>
          <div class="ai-plan-goal-row">
            <select class="select" id="aiGoalTarget">${goalOptions}</select>
            <input class="input" id="aiGoalTitle" maxlength="40" value="${esc(defaultGoalTitle)}" aria-label="新年度目标名称" />
          </div>
          <p class="ai-plan-muted" id="aiGoalNotice"></p>
        </section>
        <section class="ai-plan-section">
          <h3>项目（一个目标只挂一个项目）</h3>
          <label class="field"><span>项目名称</span><input class="input" id="aiProjectTitle" maxlength="120" value="${esc(project.title || "")}" /></label>
          <label class="field"><span>项目描述</span><input class="input" id="aiProjectDescription" maxlength="260" value="${esc(project.description || "")}" /></label>
        </section>
        ${listBlock("计划与任务（任务写入对应日期）", planBlocks, "AI 没有给出计划，可以返回补充信息后重试")}
        <div class="ai-form-actions">
          <button class="btn green" type="button" data-ai-action="apply">应用到工作台</button>
          <button class="btn secondary" type="button" data-ai-action="back">返回修改</button>
          <button class="btn secondary" type="button" data-ai-action="close">取消</button>
          <span class="ai-plan-status" id="aiPlanStatus" role="status"></span>
        </div>
        <p class="ai-plan-note">只创建你勾选的内容。取消勾选一个计划，它下面的任务也会一起跳过。</p>
      </div>`;

    const target = document.getElementById("aiGoalTarget");
    const titleInput = document.getElementById("aiGoalTitle");
    const notice = document.getElementById("aiGoalNotice");
    const syncGoalUi = () => {
      if (!titleInput) return;
      const isNew = target?.value === "__new__";
      titleInput.hidden = !isNew;
      if (!notice) return;
      const linked = isNew ? [] : projects.filter((item) => item.goalId === target?.value && !item.completed);
      notice.textContent = target?.value === "__none__"
        ? "不会创建年度目标，项目会独立存在。"
        : linked.length
          ? `注意：这个目标已经有 ${linked.length} 个项目「${linked.map((item) => item.title).join("、")}」。当前结构约定一个目标只对应一个项目，建议改用新目标或先整理旧项目。`
          : "目标与项目会一一对应：项目进度汇总到目标。";
    };
    target?.addEventListener("change", syncGoalUi);
    syncGoalUi();
  }

  function applyPlan() {
    const workbench = window.__kineticWorkbench;
    if (!workbench?.getState || !workbench?.applyState || !previewPlan) return;
    const state = workbench.getState();
    const today = todayKey();
    const target = document.getElementById("aiGoalTarget")?.value || "__new__";
    const goalTitle = document.getElementById("aiGoalTitle")?.value.trim() || "";
    const projectTitle = document.getElementById("aiProjectTitle")?.value.trim() || "";
    const projectDescription = document.getElementById("aiProjectDescription")?.value.trim() || "";
    if (!projectTitle) {
      setStatus("项目需要一个名称", "danger");
      return;
    }

    let goalId = "";
    let createdGoal = false;
    if (target === "__new__") {
      if (!goalTitle) {
        setStatus("新目标需要一个名称", "danger");
        return;
      }
      goalId = makeId("goal");
      state.goals = Array.isArray(state.goals) ? state.goals : [];
      state.goals.push({ id: goalId, title: goalTitle.slice(0, 40), area: previewMeta?.area || "未分类", progress: 0 });
      createdGoal = true;
    } else if (target !== "__none__" && state.goals?.some((goal) => goal.id === target)) {
      goalId = target;
    }

    const aiProject = previewPlan.project || {};
    const projectId = makeId("project");
    state.projects = Array.isArray(state.projects) ? state.projects : [];
    state.projects.push({
      id: projectId,
      title: projectTitle.slice(0, 120),
      description: projectDescription.slice(0, 500),
      symbol: projectTitle.slice(0, 1),
      area: aiProject.area || previewMeta?.area || "未分类",
      status: "未开始",
      progress: 0,
      next: (aiProject.next || "").slice(0, 200),
      logs: [],
      createdAt: today,
      completed: false,
      goalId,
    });

    state.plans = Array.isArray(state.plans) ? state.plans : [];
    const planIdsByIndex = new Map();
    const planInputs = document.querySelectorAll('#aiPlanModal input[data-ai-kind="plan"]:checked');
    planInputs.forEach((input) => {
      const index = Number(input.dataset.index);
      const item = previewPlan.plans?.[index];
      if (!item) return;
      const planId = makeId("plan");
      state.plans.push({
        id: planId,
        projectId,
        goalId,
        title: String(item.title || "").slice(0, 80),
        objective: String(item.objective || "").slice(0, 300),
        startDate: /^\d{4}-\d{2}-\d{2}$/.test(item.startDate || "") ? item.startDate : "",
        endDate: /^\d{4}-\d{2}-\d{2}$/.test(item.endDate || "") ? item.endDate : "",
        status: "未开始",
        createdAt: today,
        completed: false,
        completedAt: "",
      });
      planIdsByIndex.set(String(index), planId);
    });

    let taskCount = 0;
    document.querySelectorAll('#aiPlanModal input[data-ai-kind="task"]:checked').forEach((input) => {
      const planId = planIdsByIndex.get(String(input.dataset.planIndex));
      if (!planId) return;
      const text = (input.dataset.text || "").trim();
      const date = /^\d{4}-\d{2}-\d{2}$/.test(input.dataset.date || "") ? input.dataset.date : today;
      if (!text) return;
      const day = ensureDay(state, date);
      if (day.tasks.some((task) => task.text === text)) return;
      day.tasks.push({ id: makeId("task"), text: text.slice(0, 160), done: false, area: input.dataset.area || previewMeta?.area || "", planId, projectId });
      taskCount++;
    });

    if (!createdGoal && !planIdsByIndex.size && !taskCount) {
      setStatus("还没有勾选任何内容", "danger");
      return;
    }

    workbench.applyState(state);
    const parts = [];
    if (createdGoal) parts.push("1 个年度目标");
    parts.push("1 个项目");
    if (planIdsByIndex.size) parts.push(`${planIdsByIndex.size} 个计划`);
    if (taskCount) parts.push(`${taskCount} 个任务`);
    closeModal();
    notify(`已创建 ${parts.join("、")}`);
    if (window.AllinoneSync?.getConfig?.()) {
      window.AllinoneSync.syncNow().catch(() => {});
    }
  }

  /* ---------- 事件 ---------- */

  document.addEventListener("click", async (event) => {
    const trigger = event.target.closest('[data-action="ai-plan"]');
    if (trigger) {
      event.preventDefault();
      openModal();
      return;
    }
    const button = event.target.closest("[data-ai-action]");
    if (!button) return;
    const action = button.dataset.aiAction;
    if (action === "close") closeModal();
    else if (action === "open-config") showConfig();
    else if (action === "save-ai-config") await saveConfigFromForm();
    else if (action === "clarify") await requestClarify();
    else if (action === "generate") await generate(false);
    else if (action === "generate-skip") await generate(true);
    else if (action === "apply") applyPlan();
    else if (action === "back-form") showForm();
    else if (action === "back") showForm();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modal && !modal.hidden) closeModal();
  });

  function boot() {
    loadStatus();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.AllinoneAI = { open: openModal, close: closeModal };
})();
