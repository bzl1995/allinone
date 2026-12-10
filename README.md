# allinone · 个人工作台

把 `daoyi2026/kinetic-life-os` 原样跑在自己的电脑上：静态 PWA + 一个零依赖 Node 服务（静态托管 + 端到端加密同步）。电脑和同一 Wi-Fi 下的手机都能打开，共用一份数据。

## 启动

```bash
cd G:/cc_project/apps/allinone
node server.mjs
```

- 电脑：<http://localhost:8788>
- 手机：与电脑连同一个 Wi-Fi，打开启动日志里打印的地址，例如 <http://192.168.1.191:8788>
- 端口可用 `PORT=8790 node server.mjs` 修改；同步数据默认写到 `.data/sync`，可用 `DATA_DIR=...` 修改。

手机打不开时：确认两台设备在同一网段；Windows 防火墙放行 Node 的入站连接（专用网络）；公司/酒店 Wi-Fi 常开启客户端隔离，需要换网络或用手机热点。

首次使用如被防火墙拦截，可在管理员 PowerShell 执行：

```powershell
New-NetFirewallRule -DisplayName "allinone 8788" -Direction Inbound -Protocol TCP -LocalPort 8788 -Action Allow -Profile Private
```

已知限制：手机通过 `http://192.168.x.x:8788` 访问属于非安全上下文，浏览器不注册 Service Worker，因此**不能离线使用**，也不能“安装”为离线 PWA；数据记录和同步功能不受影响。电脑用 `localhost` 访问时不受此限制。

注意：浏览器记录按“地址”隔离。电脑换网络导致局域网 IP 变化时，本机 localStorage 会是新的一份，请用同步码重新加入（或固定电脑局域网 IP）。

## 多端同步（端到端加密）

在「设置与备份 → 多端同步」里：

1. 电脑点「生成并开启同步」，得到 12 位同步码（如 `7K2M-9QXD-4VBH`）。
2. 手机点「加入」，输入同步码。手机会以云端数据替换本机现有记录（建议先在旧设备导出 JSON 备份）。
3. 之后两端每 60 秒自动合并一次，也可以点「立即同步」。合并粒度是「每条记录 / 每天 / 每个标量」，删除也会同步。

同步码就是密码：服务器只保存 AES-256-GCM 密文，忘记同步码无法解密云端数据，也无法找回。密钥只在浏览器里用 PBKDF2-SHA256 派生；服务端不接触明文。导出 JSON 不包含同步码和密钥。

### 换用远端同步服务（可选）

同步面板底部的「同步服务器地址」决定密文存到哪里：

- 留空 → 同源 `/api/sync`，即本地 `server.mjs`（电脑开着才可用）；
- 填自建地址 → 例如部署在 Cloudflare Workers 的版本，手机在 4G 下也能同步，电脑关机不影响。

只填域名即可，程序自动补 `/api/sync`；地址只存在本机 localStorage（键 `allinone.sync.endpoint.v1`），不会写进导出备份。Worker 端代码与部署步骤见 [`sync-worker/`](sync-worker/README.md)。

## AI 目标拆解

AI 拆解有两种接法，App 里点「AI 拆分 → 服务设置」切换：

- **本机服务（默认）**：地址留空，走同源 `/api/ai`，由 `server.mjs` 读 `.data/ai-config.json` 里的接口地址、API Key 和模型名。只有开着本机服务时可用。
- **远端 Worker**：填 Cloudflare Worker 地址和访问口令，手机在 4G 下也能用，电脑关机不影响。模型 Key 只放在 Worker Secret；配置方式见 [`sync-worker/README.md`](sync-worker/README.md)。地址和口令只存在当前浏览器（`allinone.ai.endpoint.v1` / `allinone.ai.token.v1`），不进同步数据和导出备份。

本机配置时：

- **接口地址**：填到 `/v1` 即可（如 `https://example.com/v1`），服务端会自动补 `/chat/completions`；地址本身以 `/chat/completions` 结尾时直接使用。
- **模型名称**：如 `gpt-4o-mini`、`deepseek-chat` 等中转支持的模型名。
- **API Key**：只写入本机服务器 `.data/ai-config.json`，不会下发到浏览器，也不会进入导出备份。

配置好后，首页「进度概览」或「项目推进」页点「AI 拆分」：

1. 填写目标、领域、期望完成日期、每周可投入小时数和补充信息。
2. 点「下一步」，服务端先返回 2–4 个会改变拆解方案的问题（验收标准、已有基础、硬性截止等）；逐条回答或留空，也可以跳过追问直接拆。
3. 服务端结合回答返回「目标复述 → 假设 / 风险 → 项目 → 计划 → 任务」结构化草稿。
4. 预览里逐个勾选计划和任务，选择挂到新年度目标、现有目标或不建目标，点「应用到工作台」才写入。

数据结构固定为四层：**一个目标对应一个项目，一个项目下分多个计划，计划下是具体日期的任务**。计划进度和项目进度按任务勾选自动计算；在项目卡片里可以手动新增或删除计划，删除计划和项目时任务会保留在当天待办里。

AI 只生成草稿，不会直接改数据；输出有数量上限和长度限制，接口超时 90 秒。未配置时弹窗会直接给出「服务设置」。如果中转不支持 `response_format: json_object`，服务端会自动去掉该参数重试一次。

注意：本机 `server.mjs` 的 `/api/ai/*` 没有账号鉴权，按“本机 / 可信局域网、单用户”设计。不要把 8788 端口暴露到公网；在公共 Wi-Fi 上建议关闭服务或改用手机热点。远端 Worker 的 `/api/ai/*` 必须带 `x-ai-token`，口令就是 Worker 里的 `AI_TOKEN`。

## 数据放在哪

- 浏览器 localStorage 键：`serene-personal-workspace-v1`（工作台记录，仅本机）
- 同步配置：`allinone.sync.v1`；合并账本：`allinone.sync.ledger.v1`
- 服务端密文：`G:/cc_project/apps/allinone/.data/sync/<32位id>.json`
- AI 配置（含密钥）：`G:/cc_project/apps/allinone/.data/ai-config.json`；不要把 `.data` 目录发给别人

迁移设备除了同步码，也可以随时用「导出备份 / 导入备份」走 JSON。

## 验证

```bash
node scripts/test-sync.mjs     # 起两个隔离的 Chrome，模拟电脑和手机，验证创建/加入/双向合并/删除/密文
node scripts/test-ai.mjs       # 本地假上游 + 浏览器，验证配置、拆解、预览、勾选应用
```

需要本机安装 Chrome；可用 `CHROME_PATH` 指定路径。截图脚本：`node scripts/shot.mjs <url> <out.png> [宽] [高] [滚动到选择器] [先点击的选择器]`。两个测试脚本都会清理自己写入的 `.data` 配置。

## 说明

- 上游项目：<https://github.com/daoyi2026/kinetic-life-os>，GPL-3.0；本目录保留其 LICENSE 与 PRIVACY。
- 仅在本机 / 自己的服务器使用，单用户；不接第三方云同步，不做多租户。
- 上游 README 原文保留在下方，功能说明以上游为准。

---

<p align="center">
  <img src="assets/social-preview.jpg" alt="Kinetic Life OS — a local-first personal workbench" width="100%">
</p>

<h1 align="center">Kinetic Life OS</h1>

<p align="center">
  <strong>把自己作为项目，但不把生活变成 KPI。</strong><br>
  A calm, local-first personal workbench that turns everyday actions into a visible trajectory.
</p>

<p align="center">
  <a href="https://daoyi2026.github.io/kinetic-life-os/"><strong>立即体验 / Try the live PWA</strong></a>
  ·
  <a href="#安装为-pwa--install-as-a-pwa">安装到设备 / Install</a>
  ·
  <a href="PRIVACY.md">数据与隐私 / Privacy</a>
  ·
  <a href="LICENSE">GPL-3.0 License</a>
</p>

<p align="center">
  <sub>无需账号 · 无后端 · 无自动云同步 · 支持 JSON 备份<br>No account · No backend · No automatic cloud sync · JSON backup</sub>
</p>

当前版本：v1.4.4<br>
Current release: v1.4.4

## 为什么是 Kinetic Life OS / Why Kinetic Life OS

生活常常被拆散在待办、备忘录、项目文档和表格里。Kinetic Life OS 用日期把项目、日常行动、训练和灵感重新连接起来，让今天完成的一件小事，慢慢成为之后可以回看的生活轨迹。

Life is often fragmented across task lists, notes, project docs, and spreadsheets. Kinetic Life OS reconnects projects, everyday actions, workouts, and ideas through time—without turning personal life into a noisy productivity dashboard.

- **一条可以回看的轨迹 / One visible trajectory**：从今天要做的事，到长期项目、训练和突然出现的灵感，都能在日历中重新相遇。<br>
  Daily tasks, long-term projects, workouts, and ideas come back together in the calendar.
- **数据默认留在本地 / Local by default**：记录保存在当前浏览器，不需要注册，也不会自动上传到云端。<br>
  Records stay in the current browser. No sign-up or automatic cloud upload is required.
- **温和而不是催促 / Gentle, not demanding**：关注变化、复盘和长期方向，而不是用更多红点与数字制造压力。<br>
  The system supports reflection and long-term direction instead of adding more pressure.
- **打开即可体验 / Ready to try**：使用虚构演示数据直接体验，也可以清空后从自己的第一条记录开始。<br>
  Explore with fictional demo data, or clear it and begin with your own first record.

## 当前工作台 / Current workspace

### 总览 / Overview

查看完成概览、今天要做、近期重点、年度目标和日历。首页的“微风指南”内容会每小时随机轮换一次，提示语缓慢淡入淡出；近期重点和年度目标可以直接编辑，并与其他页面联动。

Review completion status, today's tasks, current priorities, annual goals, and the calendar in one place. The overview's Breeze guide rotates to a random entry every hour with a slow fade transition. Priorities and annual goals can be edited directly and stay linked to the rest of the workspace.

### 项目推进 / Project progress

创建和管理长期项目，设置状态、领域、完成进度、回顾日期和下一步行动。项目总进度会实时汇总，项目卡片保留推进历史，也支持按状态和领域筛选。

Create and manage long-term projects with status, area, progress, review dates, and next actions. The project overview updates from the project cards, while each project keeps its own update history and can be filtered by status or area.

### 健身计划 / Fitness plan

按每周 3 次力量训练、2 次有氧训练的节奏安排运动。训练日历、每日训练、早晚维护项目和专项训练都可以按日期查看或更新，并记录完成情况。

Plan three strength sessions and two cardio sessions each week. Browse the training calendar, daily workout plan, morning and evening routines, and supplemental exercises by date, then mark completion as you go.

### 日常提醒 / Daily reminders

在一个页面里处理当天待办、长期待办、重要日期和今日灵感。重要日期支持每周、每月和每年重复；长期事项可以编辑、完成和归档。

Manage daily tasks, long-term tasks, important dates, and today's inspiration in one place. Important dates can repeat weekly, monthly, or yearly; long-term items can be edited, completed, and archived.

### 日历看板 / Calendar dashboard

选择任意日期，集中查看当天计划、训练、项目推进和灵感记录。日历页也可以补记当天事项。

Select any date to review plans, workouts, project updates, and inspiration together. You can also add tasks from the calendar view.

### 行则将至 / Inspiration trail

把每天留下的灵感看成一条慢慢形成的轨迹。灵感网格支持年份和月份筛选、两档格子大小切换；点击绿色格子可以打开当天的记录，展开后可以滚动查看完整记录和相关统计。

The Inspiration trail turns daily ideas into a slowly forming visual path. Filter by year or month, switch between two grid sizes, click a green cell to open that day's record, and expand the panel to browse the full record list and metrics.

## 设计与数据原则 / Design and data principles

- **本地优先 / Local-first**：不需要账号、后端或云端同步，记录默认保存在当前浏览器。<br>
  No account, backend, or cloud sync is required; records stay in the current browser by default.
- **中英文界面 / Bilingual interface**：界面可以切换中文和英文；用户自己输入的项目、待办和灵感不会被自动翻译。<br>
  The interface switches between Chinese and English; user-entered projects, tasks, and inspirations are not machine-translated.
- **轻量复盘 / Gentle review**：用日期把行动、运动、项目和灵感重新连起来，既能看今天，也能回看一段时间后的变化。<br>
  Dates connect actions, workouts, projects, and ideas so you can focus on today while still seeing change over time.
- **手动掌控 / User-controlled data**：支持 JSON 导出和导入，也可以清除当前设备记录。<br>
  JSON export/import is available, and current-device records can be cleared from Settings & backup.

## 推荐使用路径 / Suggested flow

1. 从“总览”查看今天的重点、待办和当前进度。<br>
   Start with Overview to see today's priorities, tasks, and current progress.
2. 在“项目推进”里建立项目，写下状态、进度和下一步。<br>
   Create projects in Project progress and define their status, progress, and next action.
3. 在“日常提醒”里记录今天要做的事、长期事项和突然出现的灵感。<br>
   Use Daily reminders for today's tasks, long-term items, and ideas that appear during the day.
4. 在“健身计划”里记录训练完成情况。<br>
   Record workout completion in Fitness plan.
5. 在“日历看板”和“行则将至”里回看某一天，或观察一段时间形成的轨迹。<br>
   Use Calendar dashboard and Inspiration trail to revisit a day or observe a longer pattern.
6. 定期在“设置与备份”里导出 JSON 文件。<br>
   Export a JSON backup regularly from Settings & backup.

## 安装为 PWA / Install as a PWA

Kinetic Life OS 是一个可安装的网页应用。打开部署后的 HTTPS 地址后，可以把它安装到桌面、Dock、开始菜单或手机主屏幕；安装后会以独立窗口打开，并在首次成功访问后使用缓存的应用壳启动。<br>
Kinetic Life OS is an installable web application. Open the deployed HTTPS URL to install it on your desktop, Dock, Start menu, or phone home screen. It opens in its own app window and can start from its cached application shell after the first successful visit.

### 安装步骤 / Installation steps

1. 在 GitHub 仓库右侧 About 区域点击产品链接。<br>
   Click the product link in the About section of the GitHub repository.

2. 进入产品页面后，点击浏览器地址栏右侧的安装图标，确认安装。<br>
   On the product page, click the install icon on the right side of the browser address bar and confirm the installation.

桌面端推荐使用最新版 Chrome 或 Edge；iPhone/iPad 使用 Safari 的“添加到主屏幕”；Android 使用 Chrome 的“安装应用”。<br>
The latest Chrome or Edge is recommended on desktop. On iPhone/iPad, use Safari's “Add to Home Screen”; on Android, use Chrome's “Install app”.

## 数据与隐私 / Data and privacy

用户输入的数据默认保存在当前浏览器的 `serene-personal-workspace-v1` 存储键中。应用没有账号系统、后端、分析服务或自动云端同步；安装 PWA 不会改变这一点，数据仍然属于当前浏览器配置文件。

User-entered data is stored in the current browser under the `serene-personal-workspace-v1` storage key by default. The app has no account system, backend, analytics service, or automatic cloud sync. Installing the PWA does not change this; data remains tied to the current browser profile.

首次打开时，应用会提供一组全方位但完全虚构的演示数据，覆盖研究方向、项目、产品、旅行、聚会、公益、博士申请示例、运动、爱好和摄影等场景；这些内容不对应任何真实个人、学校、导师、地点或申请记录。需要从空白状态开始时，可以在“设置与备份”中使用“清除当前设备记录”；重要内容请先导出 JSON 备份。

The first launch includes broad, fully fictional demo data covering research directions, projects, products, travel, gatherings, volunteering, a sample doctoral application, fitness, hobbies, and photography. It does not correspond to any real person, school, advisor, place, or application record. To start from an empty state, use “Clear current-device records” in Settings & backup. Export a JSON backup before clearing important content.

请不要在公开部署中输入密码、身份证件、支付信息、真实联系方式或其他高度敏感信息。<br>
Do not enter passwords, identity documents, payment data, real contact details, or other highly sensitive information into a public deployment.

完整说明请阅读 [隐私政策 / Privacy Policy](PRIVACY.md)。<br>
Read the full [Privacy Policy / 隐私政策](PRIVACY.md).

## 本地预览与部署 / Local preview and deployment

使用任意静态 Web 服务器提供仓库目录，并通过服务器地址打开 `index.html`；不建议直接使用 `file://`，因为浏览器对本地文件的存储和 Service Worker 行为可能不同。<br>
Serve the repository directory with any static web server and open `index.html` through the server URL. Direct `file://` usage is not recommended because browser storage and Service Worker behavior can vary.

仓库内置 GitHub Actions 工作流。每次推送到 `main` 分支后，GitHub Pages 会自动发布最新版本。<br>
The repository includes a GitHub Actions workflow. Every push to `main` automatically publishes the latest version to GitHub Pages.

## 许可证 / License

本项目采用 [GNU General Public License v3.0](LICENSE)。您可以在该许可证条款下使用、研究、修改和再分发代码；对外分发衍生版本时，需要继续以 GPL-3.0 提供相应源代码。<br>
This project is licensed under the [GNU General Public License v3.0](LICENSE). You may use, study, modify, and redistribute the code under its terms. Distributed derivative versions must remain available under GPL-3.0 with the corresponding source code.
