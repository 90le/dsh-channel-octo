# DSH Channel Octo (`v3.0.0`)

将 **Octo IM** 原生接入 **DeepSeek Harness (DSH) Web**（`>=0.3.0`，兼容 `0.4.x+`）。基于全栈 **Strict TypeScript + React TSX + esbuild** 彻底重写，运行时仅保留 **`mdast-util-from-markdown` + `ws`** 两个依赖（零新增运行时依赖），直接使用 DSH 的原生会话、模型、预设、工具、审批与压缩能力。

[下载最新版本](https://github.com/90le/dsh-channel-octo/releases/latest) · [English](README.en.md) · [架构文档](docs/ARCHITECTURE.md) · [能力清单](docs/CAPABILITIES.md) · [DSH 宿主契约](docs/DSH-HOST-CONTRACT.md) · [AGENTS.md](AGENTS.md)

---

## 快速开始

环境要求：
- **Node.js `24` 或 `26`**（依赖内置 `node:sqlite`）
- **DSH Web `>=0.3.0`**（无上限限制，已实测 `0.3.0-rc.4` 与 `0.4.0-alpha.1`）
- 可用的 DSH 模型与工作区
- Octo Bot 令牌（群聊与子区需 User Bot `bf_`；App Bot `app_` 仅支持授权私聊）

1. 安装插件：

   ```sh
   dsh plugin --profile web add /absolute/path/dsh-channel-octo-3.0.0.tgz
   # 或直接从 GitHub 安装
   dsh plugin --profile web add github:90le/dsh-channel-octo
   ```

2. 重启 DSH Web。
3. 在左侧栏打开 **「Octo 工作台」**（原生 `main` 插槽，零 DOM 劫持）：
   - 点击 **「+ 添加机器人」**，按 3 步向导完成：**1. 令牌校验 → 2. 工作区与权限 → 3. 指令与行为**。
   - 默认连接官方 Octo（`https://im.deepminer.com.cn/api`）；自建部署可在「运维与生态 → 自建 Octo 服务端地址」填写 HTTPS API 地址并重启生效。

---

## v3.0.0 核心亮点

- **全栈 Strict TS + 单一契约源 (`src/contracts/`)**：前后端共享零依赖类型推导 Schema，编译期消除跨层 DTO 漂移、越权字段与原型污染。
- **事件驱动并发调度（空闲 `0.0 SQL/s`）**：以 `LaneScheduler` 替代定时轮询，1–8 频道并发、同会话严格串行，入队到调度延迟 **`0.23ms`**（v2 为 `0–150ms`）。
- **Singleflight + 分级安全缓存**：账号级 `cardProfile`（5m）、`rules`（10s）、`members`（30s）共享缓存与 `Promise.all` 并行鉴权，单次群聊回合 REST 调用从 `30–60 次` 降至 **`3 次`**；入站首检、写工具与最终交付仍坚持实时 live 校验。
- **双层统一 SQLite（WAL）**：`registry.sqlite`（账号/配置/服务端/持久化 **`proactive_ledger` 限流与幂等账本**，重启不失效）+ 每 Bot 独立 `runtime.sqlite`（任务 `CHECK` 约束、频道覆写单一事实源、16ms 微批写入、原子 `VACUUM INTO` 备份）。
- **全新 4 视图 React TSX Octo 工作台**：
  - **总览**：真实 24h KPI（在线数、回复总数、并发中、TTFT/P95、待留意队列）、3 步快速上手、最近活跃会话一键直达、斜杠命令速查。
  - **机器人与规则**：Bot 启停/重连/命令菜单发布与清理、可视化规则卡片、支持实时拉取 Bot 群聊/子区的多群差异化覆写（严格钳制不越权）。
  - **主动推送**：持久化限流与静默时段路由、实时选群、一键测试推送。
  - **运维与生态**：`octo-cli` 探测/GitHub SHA-256 一键安装与更新/多工作区 `AGENTS.md` 同步、只读 **Doctor 体检**（真实 WAF/卡片状态）、**Review 待核对队列**（仅明确未执行任务可重新入队）、脱敏配置导入导出与升级前备份。
- **Delta SSE 实时同步 + 极简薄壳**：`dist/client/entry.js` 仅 **`15.88 KB`**（`studio.js` `119 KB` + `studio.css` `17 KB` 按需懒加载），移除全局 `MutationObserver`，通过 Delta SSE 局部刷新，支持 5,000+ 会话虚拟滚动。
- **安全与边界收口**：
  - 8 个安全斜杠命令：`/help`、`/status`、`/new`（**纯净开新会话，无交接摘要**）、`/stop`（插队取消）、`/compact`（调用 DSH 原生压缩）、`/rules`、`/tools`、`/model [arg]`。
  - WAF 403 弹性降级（`compact → display → typing`），官方 JSON 业务 403 严格 fail-closed。
  - 彻底移除旧版遗留：`0.2.x` 兼容层、`assistants` 双轨、Webhook 管理、OBO 代发、延迟表单、`handoff-summary`、`eco-cards`、`octo-text`。

---

## 实测对比（v2.0 基线 → v3.0.0）

| 指标 | v2.0 | v3.0.0 |
|---|---|---|
| 空闲 SQL 轮询 | `~6.7 SQL/s/Bot` + `2.0/s` 卡片轮询 | **`0.0 SQL/s`** |
| 入队 → 调度延迟 | `0–150ms` | **`0.23ms`** |
| 单群聊回合 REST 请求 | `30–60 次` | **`3 次`** |
| 首屏入口体积 | `client.js` `82.8 KB` | **`entry.js` `15.88 KB`** |
| npm 发布包 | `367.0 kB` / `109 文件` | **`238.2 kB` / `17 文件`** |

---

## 界面预览（DSH `0.4.0-alpha.1` 实拍）

| 视图 | 截图 |
| --- | --- |
| **总览**：实时同步状态灯、KPI 指标与 3 步快速上手。 | [![Octo 工作台总览](assets/v3-studio-overview.png)](assets/v3-studio-overview.png) |
| **机器人与规则**：管理已连接的 User Bot / App Bot 与频道规则。 | [![机器人与规则](assets/v3-studio-bots.png)](assets/v3-studio-bots.png) |
| **3 步添加向导**：令牌校验 → 工作区与权限 → 指令与行为。 | [![添加 Octo 机器人向导](assets/v3-studio-add-modal.png)](assets/v3-studio-add-modal.png) |
| **运维与生态**：Octo CLI 工具箱、备份导出、服务端地址。 | [![运维与生态](assets/v3-studio-ops.png)](assets/v3-studio-ops.png) |

---

## 本地开发与验证

```sh
npm ci
npm run typecheck     # Strict TypeScript 零错误检查
npm run build         # esbuild 构建 dist/{contracts,server,client}
npm run check:gates   # 0 循环依赖、0 分层违规、0 孤立模块
npm test              # 构建 + 全量单测、真 SQLite/HTTP 集成与安全不变量测试
npm run bench         # 性能基准对比
npm pack --dry-run    # 校验发布包清单
```

---

## 文档导航

- [AGENTS.md](AGENTS.md) — 面向 AI Agent 与开发者的唯一工程入口
- [docs/V3-HOST-CONTRACT.md](docs/V3-HOST-CONTRACT.md) — DSH `0.3.x` / `0.4.x+` 宿主契约与能力探测
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 分层架构、双层 SQLite Schema 与事件驱动引擎
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — DSH 宿主服务、工作区指令与回合隔离
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — User Bot / App Bot 能力矩阵与平台边界
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo 平台生态与集成策略
