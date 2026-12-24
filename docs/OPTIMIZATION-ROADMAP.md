# `dsh-channel-octo` 全面 100× 架构、性能与体验优化路线图（v1.6 → v2.0）

> 本文档基于对 `dsh-channel-octo`（`v1.5.1`）全部 `91` 个源码文件（约 `20,000` 行）和本机 `@deepseek-ai/dsh@0.3.0-rc.4` 的实测审计编写。
> 硬性边界：**保持 DSH 原生体验，绝不重做官方仓库**（`octo-server`、`octo-cli`、`octo-channel-gateway`、`octo-runtime`）。

---

## 一、现状盘点（已完成的基座）

- `v1.0.x`：DAG 零循环依赖架构、WAF 403 弹性降级、上下文预算与冻结快照、8 个安全斜杠命令、频道差异化覆写、主动推送桥接、Doctor 只读体检、待核对队列、DSH `0.3.x` 双代鉴权。
- `v1.4.0`：彻底移除多余的 `octo-text` Agent 预设，直接复用 DSH 原生默认预设；兼容 DSH `0.3.x` 对象型 `plan-review` / `approval` 提问协议、原生 `/compact`、宿主 STT 回退、`AccountTelemetry` 内存遥测、4 Tab 单层 Web UI。
- `v1.5.0`–`v1.5.1`：官方 GitHub 一键安装并校验 `octo-cli`（修复 `octo-cli version` JSON 探测与 Windows PATH 注入）、SQLite `WAL + NORMAL + LRU 语句缓存`（全量 `2,068` 项测试耗时从 `38.2s` 降至 **`16.9s`**）、SSE `/events` 实时推送 + `ETag/304`、`ui-kit.js` / `io-utils.js` 公共层、频道场景模板。
- `v1.6.0`：**全新独立 Octo 工作台（`studio-view.js`）+ 左侧栏原生入口**（注册 DSH `0.3.x` `sidebar.panellist` / `sidebar.panellist.trailing` / `main` 插槽，兼容 `0.2.x` 设置入口与底栏快捷按钮）；小白友好 3 步上手清单、KPI 卡片、可视化单选规则卡片（零黑话）；`ui-kit.js` 共享设计系统重构 `eco-view` / `ops-view` / `overrides-view` / `proactive-view`；`ecoCliStatus()` 60s 内存缓存 + GitHub 新版检测（`GET /eco/check-update`）+ 多工作区批量同步 `AGENTS.md`；Doctor 新增第 8 项 `eco_cli` 只读体检。
- `v1.7.0`：**模块化瘦身与基准门禁**（抽离纯叶子 `src/card-schema.js` 供 `octo-cards.js` 与 `display-card.js` 共享；重构 `src/web.js` 声明式 `guardedGets` 路由表与统一 `replyError`；新增 `scripts/bench.mjs` / `npm run bench` 性能基准脚本）。
- `v1.8.0`：**自动化与富媒体闭环**（新增纯叶子 `src/eco-cards.js` 将 `octo-cli` JSON 结果自动转换为脱敏 DISPLAY 卡片；新增 `src/handoff-summary.js` 支持 `/new` 前可选交接摘要且严格脱敏；`src/outbound-text.js` 新增 `composeRichMediaPlan` 智能图文混排决策）。
- `v1.9.0`：**实时群聊/子区发现与配置页 100× 重设计**（新增 `OctoClient.listJoinedChannels()` 与 `GET /accounts/:id/channels` 实时拉取 Bot 已加入群聊与子区名称并带 30s 缓存；全面重做 `overrides-view.js` 支持添加/编辑多个群定制 + 搜索筛选点击选择 + 真实模型/预设下拉 + 保存并继续添加；`account-editor.js` 新增 3 步添加向导条并收敛重复面板；`account-view.js` 升级Bot卡片化列表；`proactive-view.js` 支持一键拉取 Bot 群聊）。
- `v2.0.0`：**日常效率与 DSH 0.3.x 契约收官**（确认并固化进度卡文案 `running: '正在处理'`；工作台新增「最近活跃会话」一键跳转对话与「聊天快捷命令速查」一键复制；`client.js` 注入 `openSession`；新增 `test/v20-host-contract.test.js` 固化 DSH `0.3.x` 核心契约快照）。

---

## 二、目标架构图

```mermaid
flowchart LR
  subgraph Host["DSH Web Host (0.3.x)"]
    UI["4-Tab Plain-Chinese UI<br/>(ui-kit.js + SSE EventSource)"]
    API["Declarative Web Gateway<br/>(auth + CSRF + ETag/304 + SSE)"]
    DSH["DSH Native Core<br/>(agents / presets / compaction / questions / stt)"]
  end

  subgraph Plugin["dsh-channel-octo Runtime"]
    ACC["Accounts Coordinator<br/>(cached overview + pub/sub)"]
    WRK["Parallel Worker Engine<br/>(1-8 lanes + TTL caches)"]
    STR["SQLite WAL Store<br/>(LRU stmt cache + atomic backup)"]
    TEL["Telemetry & Doctor<br/>(ring buffer + zero secrets)"]
    ECO["Eco CLI Manager<br/>(GitHub SHA-256 install + PATH)"]
  end

  subgraph Octo["Octo Platform (Official)"]
    IM["Octo IM REST + WuKong WS"]
    CLI["octo-cli (Docs / Drive / Loop / Mail / HTML / Marketplace)"]
  end

  UI <-->|SSE + HTTP 304| API
  API <--> ACC
  ACC <--> WRK
  WRK <--> DSH
  WRK <--> STR
  WRK <--> TEL
  WRK <--> IM
  ACC <--> ECO
  ECO -->|execFile no-shell| CLI
```

---

## 三、五大核心优化支柱（v1.6 → v2.0）

### 支柱 1：无损瘦身 40%–50%（消灭重复胶水代码，保持 100% 功能与安全不变量）

当前体量基线：`src/` 共 **91 个文件、~20,000 行、~1.1 MB**。目标是压到 **~10,500–12,000 行**，做到改一处生效全局：

| 层级 | 当前主要大文件 | 优化动作 | 预计减量 |
|---|---|---|---|
| **Web UI 层** | `client.js` (1,131)、`account-editor.js` (558)、`account-view.js` (464)、`webhook-view.js` (267)、`workspace-instructions-view.js` (106) | 全面迁移至 `src/ui-kit.js`（统一表格、弹窗、表单、样式变量、异步加载 hook `useAsync`），合并 `client.js` 内重复 CSS 与旧兼容性分支。 | **-1,500 ~ -2,000 行 (-50%)** |
| **控制面路由层** | `web.js` (411)、`accounts.js` (1,323) | 将 `web.js` 改造成声明式路由表（`[{ method, pattern, auth, handler }]`），把 `accounts.js` 拆分为 `accounts/registry.js` + `accounts/ops.js` 并清除已废弃的 `assistants` 双轨写路径（保留只读兼容迁移）。 | **-700 ~ -1,000 行 (-40%)** |
| **卡片与协议层** | `display-card.js` (467)、`registry-cards.js` (454)、`octo-cards.js` (270)、`channel-api/*` (1,600+) | 抽离共享的 `card-schema.js`（AdaptiveCard 元素构造函数 + 字节裁剪器 + 受管标题校验器），消除 3 套卡片模块间的重复构造逻辑。 | **-1,200 ~ -1,600 行 (-35%)** |
| **数据与运维层** | `migrations.js` (377)、`proactive-push.js` (355)、`review-queue.js` (302)、`doctor.js` (203)、`channel-overrides.js` (275) | 全面复用 `src/io-utils.js`（原子写、私有 JSON 读取、对象/字符串校验），合并重复的参数校验器与脱敏规则。 | **-600 ~ -800 行 (-35%)** |
| **核心安全状态机** | `approval.js`、`wukong.js`、`store/recovery.js`、`obo-send.js`、`run-continuations.js` | **冻结不激进重构**，仅补注释与单测，确保零回归、零重复发送、零越权。 | 0（保稳定） |

---

### 支柱 2：端到端 10×–100× 性能引擎

| 瓶颈环节 | 现状 | 目标方案 | 预期收益 |
|---|---|---|---|
| **HTTP/WS 连接复用** | 每次 Octo REST / 媒体请求依赖默认 fetch | 引入共享 Keep-Alive 连接池 + 统一指数退避与 `Retry-After` 熔断器 | REST 建连耗时降 **60%–80%** |
| **入站消息 → 首字延迟（TTFT）** | `rules` / `channelContext` / `materializeInput` 仍含部分串行等待 | 全链路 `Promise.allSettled` 并行 + `rules` 短 TTL（10s）缓存（规则编辑时失效）+ `card/profile` 缓存（5m，403/WAF 时立即刷新） | 群聊 TTFT 再降 **150–400ms** |
| **SQLite 写入吞吐** | 已完成 `WAL` + `NORMAL` + LRU 语句缓存 | 将高频 `inbox_seen` / `message_event_acks` / `navigation_names` 改为微批事务（25ms / 50 条合并提交） | 突发放洪场景写入吞吐再提 **10×** |
| **Web UI 首屏与渲染** | 单文件 `client.js` 80KB，列表全量重绘 | 拆分懒加载子模块 + 会话列表虚拟滚动 + `useMemo` 细粒度订阅 | 大群（500+ 会话）首屏渲染 **< 50ms** |
| **二进制探测缓存** | 每次点开「生态与服务」重新执行 `octo-cli version` | 在 `Accounts` 内存中缓存 60s（点击「重新检测」或「安装/更新」时强刷） | 页面切换 **0ms** 瞬开 |

---

### 支柱 3：聊天内体验跃迁（从「能聊天」到「真工作台」）

1. **斜杠命令全卡片化（User Bot）**
   - `/model`：弹出可点击的 Octo 交互卡片，点选即可切换当前频道模型/预设或「恢复默认」。
   - `/status`：结构化卡片展示健康状态、平均首字延迟、当前队列、卡片降级计数，附带「压缩上下文 / 重置会话」快捷按钮。
   - `/compact`：返回压缩前后 token/字符估算对比，直观感受瘦身效果。
2. **Eco-CLI 执行结果自动卡片化**
   - 当 Bot 通过 `octo-cli` 创建了 Docs / Drive / HTML Docs / Loop 任务时，自动把返回的结构化 JSON 转成干净的 Octo 展示卡（标题 + 关键状态 + 一键跳转链接）。
3. **跨群长会话智能交接**
   - 当会话触发 `/new` 或空闲自动轮转前，可选生成一段 3–5 行的「上轮交接摘要」注入新会话上下文，既清零 Token 膨胀又不丢关键决策。
4. **图文混排（type 14）智能排版**
   - 包含多图 + Markdown 的回复自动升级为 Octo 富文本消息，避免文字和图片被拆成多条散落消息。

---

### 支柱 4：Octo CLI 零门槛自动化工作流

1. **一键安装 → 自动完成可用性检查 + 认证向导**
   - 保持 `v1.5.1` 已打通的官方 GitHub SHA-256 校验安装，新增 **「一键检查新版本」**（对比当前版本与 GitHub `releases/latest` 的 `tag_name`，有新版才提示红点升级）。
   - 在 UI 中明确区分 **「程序已安装」** 与 **「CLI 已登录认证」** 两个状态，给出清晰的下一步大白话提示（零凭据落盘到插件）。
2. **一键管理多个工作区**
   - 在「生态与服务」中支持勾选多个 Bot 工作区，一次点击同步写入/更新 `AGENTS.md` 中的受管指引块。
3. **DSH 工具层自动暴露托管 `octo-cli` 路径**
   - 已在 `v1.5.1` 实现 `ensureBinInPath(binDir)`；后续进一步在子进程环境校验和 Doctor 体检中新增一项 **「Octo CLI 就绪检查」**（绿/黄/红）。

---

### 支柱 5：工程质量与宿主防回归体系

1. **真实 DSH `0.3.x` 协议契约快照测试**
   - 把 `agentPresets`、`connection.admit`、`userQuestions`、`compaction`、`speechToText` 的最小契约快照纳入 CI，宿主升级立刻报警。
2. **无头浏览器 E2E 冒烟（`smoke:web`）**
   - 在 CI 中拉起真实 DSH Web + `dsh-channel-octo`，自动打开 4 个 Tab 截图校验：零控制台报错、零白屏、零英文/黑话泄露、亮暗双色主题对比度正常。
3. **自动化性能基准（`scripts/bench.mjs`）**
   - 固化 SQLite 吞吐、SSE 延迟、`overview()` 缓存命中率、`textSegments` 分片耗时基准，防止后续迭代性能回退。

---

## 四、推荐分波次落地计划

| 版本 | 周期重点 | 核心交付物 |
|---|---|---|
| **`v1.6.0`（体验与速度跃迁）** | 立即见效 | `rules`/`card/profile` 短缓存、微批事务、Octo CLI 新版检测红点 + Doctor CLI 体检项、`/model` 与 `/status` 交互卡片化 |
| **`v1.7.0`（深度瘦身与模块化）** | 减重 40%+ | 声明式 `web.js` 路由表、统一 `card-schema.js`、拆分 `accounts/`、全 UI 迁移 `ui-kit.js`（清理 4,000+ 行重复代码） |
| **`v1.8.0`（自动化与富媒体）** | 协作闭环 | Eco-CLI 结果自动卡片化、`/new` 前智能交接摘要、图文混排 type 14 自动排版、多工作区一键同步指引 |
| **`v2.0.0`（企业级防回归）** | 长期演进 | 真实 DSH Web E2E CI 冒烟、性能基准门禁、完整双语与无障碍（a11y）验收 |
