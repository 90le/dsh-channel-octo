# DSH Channel Octo (`v3.4.1`)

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
   dsh plugin --profile web add /absolute/path/dsh-channel-octo-3.4.1.tgz
   # 或直接从 GitHub 安装
   dsh plugin --profile web add github:90le/dsh-channel-octo
   ```

2. 重启 DSH Web。
3. 在左侧栏打开 **「Octo 工作台」**（原生 `main` 插槽，零 DOM 劫持）：
   - 点击 **「+ 添加机器人」**，按 3 步向导完成：**1. 令牌校验 → 2. 工作区与权限 → 3. 指令与行为**。
   - 默认连接官方 Octo（`https://im.deepminer.com.cn/api`）；自建部署可在「全局管理 → 自建 Octo 服务端地址」填写 HTTPS API 地址并重启生效。

---

## v3.4.1 更新说明

- 恢复会话时核对显式选择的模型。Queue 私聊中明确要求不使用工具的写作和部分纯文本回复可省去工具定义。
- 私聊近期消息只补充当前会话可见历史中缺少或已变更的记录。支持原生批量替换的 DSH 可合并旧快照中的重复信息，保留原始事件。升级前请备份会话。
- 私聊权限读取和同卡终态编辑遇指定传输故障可重试一次。正文发送结果不明时仍需人工复核。私聊命令选项新增启用说明。

## v3.4.1 工作台

在左侧选择机器人。手机上点击当前机器人名称切换账号，底部导航提供总览、配置、推送和诊断。工作区路径、模型和权限等变更可能重新连接机器人，建议先确认任务已结束。

- 配置分为连接与身份、模型与工具、人员与群范围、回复与会话、频道专属规则和工作区指令。应用机器人仅支持授权私聊。
- 默认排队逐条回复。即时引导可在同一会话中用同一人的补充文本修正正在生成的回复。已执行的操作不会撤销，工具和共享会话有独立保护。详见 [能力说明](docs/CAPABILITIES.md)。
- 全局管理提供多机器人回复偏好比较与批量应用、CLI、脱敏配置迁移、升级检查与备份。请逐个核对目标。推送需要明确选择已启用的目标并二次确认。
- 升级前先检查空闲并备份。已有账号继续沿用各自配置。新建账号默认关闭文件和群命令。保留 DSH 原生会话、八项斜杠命令与不确定投递复核保护。

以下数据来自历史版本，不能代表当前模型或部署的实际延迟。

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
