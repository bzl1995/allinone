# AI 目标 / 项目 / 任务拆分：GitHub 调研

调研日期：2026-12-07

## 结论

1. GitHub 上没有可直接复用的成熟方案：相关仓库多为 0–3 星的个人 Demo（`cgdjustin1/Goal-breakdown-AI`、`imcmurray/obsidian-microquest`、`renzoventura/breakdown`），做法都是「LLM 接口 + 结构化 JSON + 预览确认」，没有值得整体引入的库。
2. `llm+task+decomposition` 的高星结果（如 `spec_driven_develop`、`loom`）面向代码任务编排，不适用于生活目标；可借鉴的是「先拆阶段、再拆可执行单元、每项带完成标准」的提示结构。
3. 因此本功能自研：服务端调用 OpenAI 兼容接口，产出「目标 → 阶段里程碑 → 项目 → 本周任务」草稿，前端只做预览和勾选应用，AI 不直接写库，密钥只留在服务端。
