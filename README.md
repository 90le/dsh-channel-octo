# DSH Channel Octo (`v1.0.0`)

将 **Octo IM** 原生接入 **DeepSeek Harness (DSH) Web**。直接使用 DSH 的模型、原生会话、工具与审批机制，支持私聊、群聊、子区、文件与语音、交互提问、跨回合表单、精细进度卡、运维体检与 `octo-cli` 生态工作台。

[稳定版下载](https://github.com/90le/dsh-channel-octo/releases/latest) · [English](README.en.md) · [架构文档](docs/ARCHITECTURE.md) · [能力清单](docs/CAPABILITIES.md) · [AGENTS.md](AGENTS.md)

## 快速开始

环境要求：Node.js **24 或 26**、DSH Web **0.2.1-rc.5 或更高版本**、可用的 DSH 模型与工作区、Octo Bot 令牌（群聊与子区需 User Bot `bf_`，App Bot `app_` 仅支持授权私聊）。

1. 安装插件：

   ```sh
   dsh plugin --profile web add /absolute/path/dsh-channel-octo-1.0.0.tgz
   # 或从 GitHub 安装
   dsh plugin --profile web add github:90le/dsh-channel-octo
   ```

2. 重启 DSH Web。新安装默认连接正式 Octo（`https://im.deepminer.com.cn/api`），自建部署可在「设置 → Octo 渠道 → Bot 账号 → Octo 服务端」填写 HTTPS API 地址并重启生效。
3. 在「Bot 账号 → 添加账号」验证令牌，配置工作区、模型、权限与私聊/群聊准入，保存并开启「接收消息」。
4. 侧栏打开「Octo」即可按 Bot、私聊、群主区、子区浏览与打开原生 DSH 会话（可与 IM Connect 并存）。

## v1.0.0 核心升级亮点

- **进度卡更稳更懂你**：遇 WAF 403 自动降级（精细卡 → 简洁卡 → 正在输入），不误报权限错、不中断回复；补齐 0.23/0.24 工具中文名；仅展示脱敏参数摘要（文件名/数量/状态码）；帧指纹去重减少限流。
- **实时斜杠命令控制台**：新增 `/rules`、`/tools`、`/model [名称]`，升级 `/status` 为实时诊断（连接、模型、队列、恢复/WAF 状态），保留 `/help`、`/new`、`/stop` 与绝对路径透传。
- **按群 / 子区差异化配置**：可为单个群/子区单独设置模型、推理强度、预设、`soul`、语音转写、进度卡模式与超时，且严格钳制不越过账号权限上限。
- **可选入站语音自动转写**：User Bot 开启 `allowFiles` 与 `autoTranscribeVoice` 后，语音自动转文字进入对话；失败优雅降级不阻塞。
- **统一上下文预算 & 冻结快照**：按优先级（规则 > 引用 > `SOUL.md` > 群前文 > 附件预览）裁剪上下文，单轮执行快照冻结防配置热改冲突。
- **内置运维体检 & 待核对队列**：账号设置新增只读 **Doctor 一键体检**（红/黄/绿报告与修复建议）与 **Review 待核对队列**（安全归档，仅允许明确未执行任务重新入队）；支持脱敏配置导出/导入、升级前空闲检查与原子备份。
- **受控主动推送桥**：支持显式登记目标频道的定时/事件推送，带频率上限、静默时段、幂等去重与发送前实时鉴权。
- **Octo CLI 生态工作台**：静态指南升级为只读 `octo-cli` 检测（零密钥读取）+ 7 大领域 `SKILL.md` / `AGENTS.md` 片段生成器，不重做官方后端。
- **模块化无环架构 & 4 秒优雅停机**：拆解 `channel-api`、`worker`、`store` 为 DAG 无环子模块（保留顶层兼容门面），引入统一 4 秒停机排空期限与 `v0.26.18 → v1.0.0` 自动迁移备份机制。

## 插件截图

以下为演示数据。点击截图查看原图。

| 功能 | 界面 |
| --- | --- |
| **Bot 账号**：分别管理每个 Bot 的连接、体检与收件开关。 | [![Octo Bot 账号列表](assets/octo-accounts.png)](assets/octo-accounts.png) |
| **专属助理**：按 Bot 配置工作区、模型、预设和权限。 | [![专属助理的工作区、模型和权限配置](assets/octo-assistant.png)](assets/octo-assistant.png) |
| **工作区指令**：查看和编辑实际的 `AGENTS.md` 与 `SOUL.md`。 | [![工作区指令编辑器](assets/octo-workspace.png)](assets/octo-workspace.png) |
| **回复进度**：执行中支持三种展开方式，结束后折叠。 | [![Octo 进度卡的展开方式和结束状态](assets/octo-progress.png)](assets/octo-progress.png) |

## 本地开发与验证

```sh
npm ci
node --test test/architecture-dag.test.js   # 验证零循环依赖
npm test                                    # 全量单元测试与集成测试
npm pack --dry-run                          # 校验发布包清单
```

## 文档导航

- [AGENTS.md](AGENTS.md) — 面向 AI Agent 与开发者的唯一工程入口
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 系统分层、子模块边界、SQLite 表与迁移机制
- [docs/DSH-HOST-CONTRACT.md](docs/DSH-HOST-CONTRACT.md) — DSH 宿主契约、`AGENTS.md`/`SOUL.md` 加载与会话隔离
- [docs/CAPABILITIES.md](docs/CAPABILITIES.md) — User Bot / App Bot 完整能力与服务端边界矩阵
- [docs/OCTO-ECOSYSTEM.md](docs/OCTO-ECOSYSTEM.md) — Octo 平台仓库地图与官方方案对比
- `.agent/rules/` 与 `.agent/skills/` — 工程守卫规则与开发/发布技能
