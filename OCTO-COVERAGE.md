# Octo IM 能力核对与完整交付方案

核对日期：2026-11-10，目标版本 0.24.0。服务端有接口、机器人有权限、客户端能渲染、插件实际跑通是四种不同证据。通话、文档评论、Loop 后台任务和用户代发是不同权限面。

## v1.0.0 模块化与运维能力补充

v1.0.0 在保留全部原有 Bot 权限边界和向后兼容导出门面的基础上，新增并整合以下能力：

- **DAG 零循环架构**：`src/channel-api.js`（→ `src/channel-api/{index,shared,groups,threads,messages,webhooks,cards,voice}.js`）、`src/worker.js`（→ `src/worker/{index,inbound,execution,delivery,commands,recovery}.js`）与 `src/store.js`（→ `src/store/{index,schema,jobs,conversations,recovery,proactive}.js`）全部拆分并由 `test/architecture-dag.test.js` 验证零循环依赖。
- **弹性进度与上下文预算**：WAF 403 自动降级、工具标签与脱敏摘要、重复帧去重；`buildTurnSnapshot` 按优先级对 `soul`/`groupHistory`/`attachmentPreview` 做 UTF-8 字节预算裁剪并冻结快照。
- **控制命令与可选覆盖**：实时 `/status`、`/rules`、`/tools`、`/model [arg]`；`channelOverrides`（严格钳制不越权 + 会话键隔离）与默认关闭的 `autoTranscribeVoice`（仅 User Bot + `allowFiles`）。
- **版本化迁移与运维接口**：`src/migrations.js`（`schema_version` / `migration_history`）、`doctor`、`review-queue`（dismiss/archive/requeue）、`proactive-push`（实时准入检查）、`eco-cli` 工作台（不暴露凭据）以及 4 秒优雅关闭（`CLOSE_DEADLINE_MS = 4000`）。

## 尚未覆盖的操作与已知限制

0.24 包含 66 项 User Bot 渠道操作，App Bot 私聊可用其中 15 项。展示卡、获准音频的转写、同步与持久表单及条件启用的代发另行挂载；每轮实际可用工具受 Bot 类型、频道、宿主工具范围和操作权限约束。[工具注册表](src/channel-api.js)、[真实客户端验收](IM-CONNECT-PARITY.md)。

0.24 用既有接口补充了两项：`group.mention_preference` 读当前群（子区读父群）的服务端免 @ 偏好，并区分本地强制 @ 与跟随 Octo；`messages.send_richtext` 通过 `sendMessage` 发送原生 type 14，要求明确请求、当前会话实时准入和宿主工具权限。图片只接收明确提供的合规 HTTPS 链接与尺寸，并受附件开关限制；工作区文件继续走原生交付。传输层的 Bot 注册、心跳、ACK、签名上传凭据不作为模型工具暴露。

| 项目 | 当前边界 |
| --- | --- |
| 子区改名、手动取消归档、清空规则 | 官方 Bot 路由目前没有这些操作。子区规则可替换，Bot 的 PUT 拒绝空白；清空使用 Octo 客户端的用户 DELETE。取消归档与按版本清空规则有独立上游候选补丁，尚未进入正式 Octo。Bot 退出子区已实现，但共享服务禁止创建者退出自己的子区。 |
| 消息表情反应、置顶、删除／撤回、读取卡片修订历史 | 审阅的服务端路由要求用户会话，插件不借用用户登录态。Bot 编辑自己的消息、标记已读和清理合规展示卡修订已实现。 |
| Registry 卡片 | 支持发现、发送和编辑当前部署公布的 octo/v1 展示模板，版本、状态与写入权限均实时核对；不开放任意模板、交互模板或由进度流程管理的推理卡。正式 Bot 当前只公布推理进度模板。 |
| 原生正文流 | 当前仍用动态进度卡及最终正文。Bot API 有流编号字段，但没有为 Bot 开放创建、增量追加、结束和回读的完整契约；不能把进度卡或 Markdown 分段算成原生正文流。 |
| 代用户发送、全局发现 | 代发实现为服务端契约已验证且有精确目标白名单时才挂载的工具，需要活跃授权和用户在原私聊卡片确认；正式账号未开启。发现工具仅限 Bot 已验证空间与加入的群、子区元数据；授权检索须指定目标，不提供无范围的全局扫描。 |
| 共享群回合跨区投递、聊天中创建／轮换 Webhook | 获准工具的用户可直接投递文字、文件或展示卡到同父群的另一活跃子区，双方成员身份和频道配置须匹配。Bot 所有者可在当前群或子区明确 @ 并用 `/webhook create 名称` 或 `/webhook rotate ID` 发起申请；有权限的 DSH 管理员在账号设置核对确认，密钥只在一次性界面显示。 |
| Bot 间自动协作 | 可明确原生提及经过核验的指定成员；是否触发对方由对方 Bot 决定，不保证形成自动协作循环。群广播只通知人类。 |
| App Bot 与历史恢复 | App 仍是授权私聊。未知归档子区、App 未知离线会话、服务端已丢失或过期消息没有全量恢复保证。 |
| Octo 凭据导出、文档和任务域 | OpenClaw 的 `write-secret` 会把第三方密钥写入宿主文件，文档和外部任务回合也使用独立授权；这些没有作为 IM 聊天工具开放。 |

群实测报告的两次 `search_around` 错误并不说明接口整体不可用。0.21 修复了个别相邻消息对操作者不可见时导致整个窗口失败的情况；锚点本身不可见仍拒绝，结果不会越权补齐。待正式环境使用当前子区或群内可见消息的精确 ID 复验。

来源：[Bot 子区路由](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/bot_api.go#L426-L444)、[子区规则写入](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/threads.go#L303-L352)、[消息用户路由](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/message/api.go#L361-L414)、[锚点查询](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/messages_search/search_around.go#L31-L145)。

## 官方源码分工与 octo-cli 对照

| 官方来源 | 用于核对 |
| --- | --- |
| [OpenClaw 渠道](https://github.com/Mininglamp-OSS/openclaw-channel-octo/tree/3cdb7e794ba40ae617fb0215177d1493dd26460a)、[Gateway](https://github.com/Mininglamp-OSS/octo-channel-gateway/tree/a6e661b9c81826b56e79c333949bb1e470dd4d17) | 进度卡、频道绑定、附件、群规则与消息回复；宿主事件输出不等于 Octo Bot 有原生正文流。 |
| [Runtime](https://github.com/Mininglamp-OSS/octo-runtime/tree/7892ebdf2ed9b1fa859bd51f15da6d7f03c247e2)、[Adapters](https://github.com/Mininglamp-OSS/octo-adapters/tree/a187f0f425926e1d7b92176b1f259a958115a798)、[Lib](https://github.com/Mininglamp-OSS/octo-lib/tree/233dd6fcdda60ccf347811d1e7a069f1e9703bf8) | 宿主事件、渠道 DTO、会话与旧协议辅助方法。以当前服务端路由、身份与部署能力为准；旧机器人应用密钥和内部 IM 接口不能拿来替代 Bot Token。 |
| [octo-cli 的命令规格](https://github.com/Mininglamp-OSS/octo-cli/tree/fa07e9150ec75d542546006921611144b7268f3b/internal/registry/specs)、[凭据类型](https://github.com/Mininglamp-OSS/octo-cli/blob/fa07e9150ec75d542546006921611144b7268f3b/internal/credential/token.go) | `message/group/thread/bot/file/event` 规格分别列出 10/9/8/6/4/2 项，仍走 Bot 路由。文件签名凭据与事件 ACK 供传输层使用，不向模型披露；`message search groups` 是显式目标的授权检索。Drive、Docs、HTML、Loop、Mail 等有独立身份和授权，不等同 IM 工具。 |
| [Octo Server](https://github.com/Mininglamp-OSS/octo-server/tree/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api)、[Octo Web](https://github.com/Mininglamp-OSS/octo-web/tree/7ace0e96df36a2c03657178564c182fc23af6e25) | 服务端验证路由和权限，客户端验证渲染和操作。只使用正式部署实际开放的能力。 |

本地 Graphify 图谱用于定位调用和比较桥接实现，包括上表及官方 Codex、Claude Code、Hermes、AgentScope 渠道与 Plugin Lib。图谱仅提取受版本控制的代码，结论以源码及验收为准。

0.23 再核对 [Octo Server 增量](https://github.com/Mininglamp-OSS/octo-server/compare/f984d40549f66d56b1e90a048d28315eb12c92df...c97b3ab922e90e450ea83d0b6852daf30b5f9559)：只修正原生子区归档版本冲突，没有新增 Bot 路由。根据 OpenClaw 的 group-info/group-members 补充两个现有接口工具：Bot 所有者的私聊可读取指定群资料和分页成员，前提是发起人当前为该群群主或管理员，Bot 同时在群，且符合账号频道和 Space 范围。

## 0.20 免 @ 群与子区的目录恢复

User Bot 使用 WebSocket、跟随 Octo 免 @ 规则且允许群/子区时，同一 worker 分页读取固定空间内的 Bot 群目录和活跃子区。无需另行关注子区；官方订阅来自父群成员关系。目录只提供候选地址，实际消息仍读取当前历史，再逐条检查触发规则、发送者与工具权限。App Bot、事件模式和强制 @ 模式不启用该目录流程。

首次实际启动记录独立时间界限；已有频道的起点与进度不改。此后发现的未知频道从序号起点分页检查现存历史，只接纳启用后的消息，不假设时间戳随序号单调递增。若实时消息先登记了新频道，再发现目录，则补扫其缺失前缀，保留原已登记区间的语义。页请求等待期间若起点改变，旧进度不得覆盖新进度。目录及分页位置持久保存，各群轮流推进；单群失败不阻塞其他群。账号页提示目录初始化或失败。

新增目录范围读历史前检查当前免 @ 偏好、Bot 所在空间、正常群状态、官方子区接口核验的有效父群成员关系，以及子区当前状态。恢复任务持久记录来源及时间边界，执行和交付前重新核验，包括明确点名的消息与当前人类成员；附加历史/引用不重新注入被排除的旧正文。真实实时消息或合格事件建立的已接收区间独立处理：关闭免 @ 时不读取其前方尚未授权的目录范围，仍允许后续明确 @ 按原规则处理。

历史接口不提供历史权限快照，当前检查与服务端变更也不是原子事务。目录列表每分钟检查；失败页保留分页位置与重试时间，遵循服务端 Retry-After，其他群可继续推进。最多接受 1000 个群，超限明确失败，不静默截断。初次全历史检查按既有分页预算推进，大群可能需要较长时间。

未在目录发现前已归档的子区、App 普通私聊、已删除/超保留期历史及超出重叠窗口的迟发布仍不保证恢复。启用前消息不自动执行，同秒时间边界、时钟偏差及目录分页期间的变化仍有局限。目录没有服务端原子水位，不承诺全量无损离线同步。正式环境只读核验已登记测试群的历史分页，确认当前接口的起始序号包含、结束序号不包含与升序行为；该证据不等于子区、所有版本或长期保留证明。

来源：[官方群目录](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/groups.go)、[官方子区入口](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/threads.go)。发布验证单独记录于方案文档。

## 0.19 离线未知频道发现

官方普通事件包含 User Bot 私聊及群/子区明确点名；私聊会省略频道字段，由事件入口规范成发送者私聊。它不是免 @ 的全消息队列；App Bot 的读取过滤也不能证明存在普通私聊生产路径。0.19 只为 User Bot WebSocket 开启发现，App 保留原有卡片读取。

首次实际启动恢复时持久记录本机时间；建库、停用账号和旧 HTTP 模式不提前启用。旧积压首次扫描不执行，后续事件与历史每行都要求秒级消息时间晚于该界限，缺失或明显未来时间拒绝；重启保留界限。该策略要求服务器与主机时钟一致，同秒边界可能保守丢弃，事件接口没有原子的服务端时间水位可消除歧义。

事件 ID 先分配后入队，较小 ID 可以迟到。使用不等待的 20 条分页，初始化最多 20 页；其扫描基线不是业务准入界限，之后仍按启用时间过滤全部旧内容。每次回查完成 60 秒后，从零读取当时固定的已扫区间，与新消息前扫交替，每次各一页；非空页间隔至少 250ms。持续有新消息不再要求队列先变空，两个方向都能推进；超出处理速率或积压极多仍可能无法及时追平。只对持久任务、历史记录或发现责任确认，普通 ACK 独立退避，不拖住后续发现；不确认外部 typed 事件。发现记录不含原正文，恢复失败不会改为执行事件旧正文。既有提问和插话保持实时入口归属。

官方队列默认过期配置为 7 天，但普通入队刷新整个 key，并非逐事件固定保留；部署可修改，其他消费者确认也会移除线索。群目录和活跃子区能提供候选却没有离线起点，Bot 也没有全量好友/会话同步接口。未知免 @ 群/子区、App 普通 DM、未入队/过期/丢失事件仍为明确缺口。来源：[事件 DTO 与游标](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/events.go)、[普通事件生产](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/robot/event.go)、[官方实时入口](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/channel.ts)。

## 0.18 跨回合表单

`octo_form_publish` 发布后即返回，`octo_form_manage` 查询状态或取消未提交的表单；不挂起原回合，也不是工具审批。保存原 Bot、API、频道、指定填写人、消息/nonce、原生会话、配置摘要和期限。确认投递的绑定与原任务消息回执原子落库；提交时校验当前权限、好友/成员及原会话，再原子登记单次消费、待执行任务和 ACK 义务。原会话成为历史后可精确续接，不替换当前新聊天；删除或归档时停止。权限/模型/工作区变化不放宽旧表单的执行条件。

取消、过期、无效输入和权限失效是持久终态。迟到或重复的已知合法回调只记录回执；取消与提交竞争由事务判定，不借失败重发业务。卡片回写移除全部提交按钮；回写失败保留待更新状态并延后重试，不撤销已接收的任务，也不让不可更新卡片饿死其他回执。未确认的发卡不自动重发，SQLite 与 Octo 的外部发送无法成为同一事务，不声称端到端恰好一次。

默认模型跟随值和原会话实际模型分别保存摘要，在提交、执行和加载原会话后复核；会话在检查后被删除也不转去新聊天。最后一张卡关闭后仍每 30 秒检查迟到回调，范围为本地保留的 30 天内绑定，不提高官方事件保留保证。已提交任务若因重启进入待核查，回执明确说明不会自动重跑；普通等待卡不会因此变成跨回合任务。

官方固定提交的 OpenClaw 使用 24 小时内存卡片→会话映射，Gateway 的交互属于当前运行；不能把它们的事件游标当作表单重启恢复。服务端按消息/动作/操作者去重，改填同一按钮可能只返回 replay；因此无效提交退役并提示重新请求表单，不假装原卡可纠正重投。[OpenClaw 会话映射](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/card-session.ts)、[服务端动作去重](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/message/card_action_claims.go)。

默认 24 小时、15 分钟至 7 天为本地期限，不是 Bot API 的消息 TTL。Octo 队列保留取决于部署配置及 Redis 可用性；没有已经核验的永久回调保证。每账号最多 50 张、每会话最多 10 张待提交表单；需要真实交互卡，不提供跨回合文字答案猜测。已提交任务不可用 cancel 撤销，卡片修订清理也不是取消接口。

发布前完整回归 1513 项通过，无跳过。Debian 同版本原生 DSH 的 User Bot、App Bot 和两次进程启动共用同一状态目录的异步表单场景通过；表单首回合完成、进程退出后再提交，精确恢复原会话，实际调用写文件/展示，确认字节、完整说明及最终回复。非法回调不消费、重复回调不多执行。以上使用合成 Octo/模型，正式客户端未据此计为验收完成。

## 0.15 交付时设置生效

普通最终回复与指定目标投递使用一致的检查时点：最终文字、文件上传、图文发布、展示卡，以及进度卡创建/更新/终态都复核当前准入。新生成的回复保存配置摘要，绑定 Bot、Space、已验证所有者、工作区、模型/预设会话配置及本条消息的有效工具权限；文件另绑定存储来源和大小政策。重启后不把缺少原配置记录的旧待发回复当作当前配置下生成，改为待核对。已确认发送的回执保留，权限变化后停止余下内容，不自动重发。

账号名称、发送方式及与当前消息无关的名单修改不改变交付身份。交付无法核验时保留 DSH 中的执行记录；客户端复核不能撤销已完成的写操作，也不能替代 Octo 服务端发布时的权限检查。进度卡无法继续验证准入时停止后续更新，不为提示状态绕过撤权。

## 第三方私聊与 App Bot 核对

0.16 已接入 User Bot 向明确指定的第三方私聊发送文字、文件/图片及展示卡。名称查询限定固定 Space，分页候选分别验证精确人类身份；查询不授予发送权。发起人遵循现有账号 DSH 工具范围，发送前重查原会话、当前人类/Bot/目标身份。参数在等待前复制，不接受代发字段或原始卡片；私聊不附群提及及空引用。实际发送接口检查好友关系；文件上传完成不等于对方收到，说明发送不明也不重发文件。`messages/sync` 会读取消息，因此不用于第三方目标的发送预检。[发送检查](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/send.go#L160)、[同步接口](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/sync.go#L70)。

0.17 实现独立 App Bot 私聊模式。使用官方注册验证已发布应用的 Bot 与所有者，绑定 API + Bot + 空 Space；注册响应不提供应用 scope/space，不能虚构固定空间。普通消息用 WebSocket，交互卡回调用事件队列及持久 ACK。账号面板区分两种身份，保留 DSH 权限与工具范围。[注册实现](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/register.go#L435)。

App 每次准入先核对活跃人类及好友，再读取触发消息的官方单条私聊接口；该路由执行应用空间约束，sync 好友检查本身不足以证明空间准入。提问文字答案和插话先持久化、后授权，卡片回调绑定原 Bot/对端/操作者/消息/nonce；发布和工具操作再次检查。当前私聊查询也重新读取消息，不能仅信 sync 的记录。[空间检查](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/authtree_guard.go#L64)、[单条消息](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/message/api_message_get.go#L197)。

App 可用 11 项：inspect、messages.recent/read/user_info/users_batch/notify/mark_read/edit/edit_richtext/edit_display_card/clear_card_revisions；另有展示卡、表单、原生问答、文件和进度。修订清理仍要求已验证所有者明确确认。拒绝群/子区、空间成员搜索、跨会话发送、授权搜索及语音接口；不调用只支持 User Bot 的成员身份端点。原生命令菜单接口只更新 robot 表，App 可能得到未实际保存的成功响应，因此界面隐藏且后端明确拒绝；本地斜杠命令不受影响。[菜单存储](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/db.go#L209)。

以上为固定提交源码及合成回归验证，尚未用正式 App Bot 凭据注册或发送真实消息。正式客户端显示、当前部署的空间撤权行为须独立验收。

## 能力矩阵

| 范围 | 官方接口与限制 | 本项目状态 |
| --- | --- | --- |
| 私聊、群聊、话题 | 私聊类型 1；群聊 2；话题 5，地址形如 `父群____话题短 ID`。App Bot 只能私聊并满足好友/空间策略；User Bot 仍须有目标群和话题的访问权限。 | 文本三种地址已实现并离线验证。可选用户白名单或 Octo 好友/成员准入；可选明确 @ 或跟随 Octo 免 @ 开关。 |
| 群主区与子区规则 | `GET/PUT /v1/bot/groups/{group}/md` 与 `GET/PUT /v1/bot/groups/{group}/threads/{short}/md`。未设置规则返回 HTTP 200、空正文；不是 HTTP 404。 | 主区读取群规则，子区默认独立，可继承父群。工具支持写规则，实时核对请求者管理角色，服务端另核对 Bot 的 `bot_admin` 授权。模拟接口覆盖写入/清空/拒绝，未对正式群执行写测试。 |
| 文本 1、富文本 14、合并转发 11 | 富文本标准出站段为文字与带尺寸的图片；官方客户端单凭 `reply` 字段就渲染引用框，缺作者和摘要时形成空条。 | 文字双向；混合内容按顺序送给 DSH，兼容可识别的附件段；有界展开转发内容。私聊普通回复省略引用，群回复只发完整引用。格式化说明用文字消息保留，分段不切开代码或链接。 |
| 文件 8 | 签名上传与发布消息是两步；下载可能跳到独立存储域。 | 双向附件；普通文件用原生文件消息；已确认的字节与消息回执分开检查。对无法确认是否送达的消息不自动重发。 |
| 媒体 2、3、4、5 | 图片、GIF、语音、视频各有独立类型，模型能力独立于传输。 | 入站作为附件；模型支持时走 DSH 图像入口。出站原生富文本组合文字和有尺寸的图片；缺尺寸或服务明确不接受组合时改用原生消息。语音可用专用工具按需转写，视频不自动转录。 |
| 位置 6、名片 7、系统消息 | 位置和名片与交互卡不同；系统、撤回与通话等通知使用不同语义。 | 位置和名片只做摘要；未知消息和系统事件不触发模型。 |
| 回复进度卡 | `GET /v1/bot/card/profile` 返回部署版本、Bot 生效策略与 Registry 模板。类型 17 使用 Registry 模板或 octo/v1 展示卡。 | 按生效配置选择推理过程模板或展示卡；按序更新阶段、步骤、工具执行结果、等待回答、文件数量、耗时和终态。不输出原始推理或工具参数。另支持结构化展示卡工具，正式客户端需单独验收。 |
| 交互卡 | octo/v2 的提交产生 `card_action` 事件；能力受 Bot 策略和部署限制。 | 支持受限选择及工具范围内的 Agent 提问；逐题回执、完整答案进入 DSH，卡片不可用时可回复序号或文字。回调绑定原频道、原提问用户和一次性标识；旧卡不触发新任务。 |
| 长轮询与长连接 | 事件 API 支持长轮询和 ACK；悟空 IM WebSocket 使用注册、加密握手、PING/PONG、接收确认。官方渠道把 WS 消息接收与 REST 回复分开。 | 支持 HTTP 事件或 WebSocket；免 @ 使用 WebSocket，仍以 REST 回发。0.10.0 从实际接收起点持久登记频道，重连/定时按序补读历史；临时消息先持久化再确认。真实加密线协议测试验证缺口先于新消息处理、去重。恢复边界见下文。 |

## 0.18.0 频道工具对照

实现位于 `src/channel-api.js`，User Bot 共 52 个可用操作，App Bot 为上述 11 项当前私聊操作，另有 `octo_display_card` 展示工具、本轮语音附件的 `octo_voice_transcribe` 和等待填写的 `octo_form`；0.18 另加 `octo_form_publish/manage` 跨回合表单工具。模型参数不能改变 Bot、Space 或当前会话；授权检索和指定目标发送有独立的目标授权，不接受模型指定授权身份。下表“实现”指源码、模拟接口及参数/权限测试；不表示已对正式群执行管理操作。

| 官方能力 | 插件操作及范围 | 验证/限制 |
| --- | --- | --- |
| 群信息、成员、名称解析 | `inspect`、`groups.list`、`members`、`targets.resolve` | 当前父群；名称不唯一时返回候选，不猜目标。 |
| 会话成员身份 | `messages.user_info/users_batch` | 字面 UID 先核验当前可见性，再查询；私聊仅对端与本 Bot，子区不扩大到整个父群；不返回头像 URL 或全局身份信息。 |
| Webhook 只读诊断 | `webhooks.list/deliveries` | 当前群/子区，实时请求者管理角色；投递记录另核对 Bot 为创建者或管理员。只输出固定元数据字段，不输出密钥、推送地址或请求正文。 |
| 空间成员搜索、创建群 | `space.members.search`、`groups.create` | 搜索固定 Space；创建仅允许已验证 Bot 所有者，逐个核对成员，不自动向新群发消息。 |
| 群成员管理与信息 | `members.add/remove`、`group.edit` | 实时管理角色；移除不能借普通成员请求提权，服务端负责 Bot 权限。 |
| 群与子区规则 | `rules.read/edit`、`thread.rules.read/edit` | 规则读取不授权写入；写入走独立端点，返回错误不伪装成功。 |
| 子区管理 | `threads.list/create`、`thread.read/members/join/leave/archive/delete` | 当前父群，子区会话限当前子区。创建/归档/删除校验管理权限与 Bot 实际权限。 |
| 消息历史、读取、搜索 | `messages.recent/read/search/search_files/search_media/search_all/search_around` | 当前地址、有界分页、发送者/时间筛选；搜索逐条重新核验原消息可见性，不自动读取所有群或其他私聊。服务器须开放搜索服务。 |
| 私聊授权跨频道检索 | `messages.search_authorized/search_authorized_files/search_authorized_groups` | 私聊且在 DSH 工具范围内；请求者必须为同 Space 的人类，目标限当前账号允许且 Bot 已加入的固定 Space 的 1–5 个群/精确子区。身份由私聊绑定，官方旧式全局 OBO 授权决定人类可见性。仅返回授权摘要，不以 Bot 身份补取正文；详情见下文。 |
| 指定目标查找和发送 | `messages.resolve_targets/send_target` | 私聊 DSH 工具范围内；名称候选逐项交叉核对固定 Space、频道名单及双方成员身份，只显示通过检查的实时名称。明确请求后向一个群/精确子区发送文字/Markdown和成员 @；广播需发起人管理角色。不设置 `on_behalf_of` 或空引用，不自动重试未知结果。账号重配撤销旧接口实例，异步核验期间不得继续旧操作。 |
| 指定群/子区文件与展示卡 | `messages.send_target_file/send_target_card` | 私聊 DSH 工具范围内、明确指定单个目标；文件额外要求附件开关和工作区相对路径，复用安全读取与存储来源校验。上传前后重查原会话与目标权限；说明全文独立发送，部分成功保留文件回执，不重发整个交付。图片原生发送；展示卡按 profile 降级，拒绝原始卡片及跨频道回调。模拟与原生宿主验证不代替正式客户端显示验收。 |
| 联系人查询及第三方私聊交付 | `messages.resolve_people`，以上三个 `send_target*` 的类型 1 目标 | 名称分页、重名候选、精确空间人类验证；不读取目标聊天历史，不设额外所有者限制，沿用账号工具范围。文字、文件/图片附完整说明及展示卡以 Bot 身份发送，服务端检查好友关系。不能从群会话调用，不提供群广播或交互回调。 |
| 原生提及与内容编辑 | `messages.notify/edit/edit_richtext/edit_display_card` | 提及核对成员；@所有人及群内编辑需本轮请求者为群主/管理员；仅编辑 Bot 自己的当前频道内容，拒绝接管进度/提问/v2/Registry 卡。 |
| 已读及在线维护 | `messages.mark_read`；收件后自动已读；连接后的 REST 心跳 | 接收确认、已读、WebSocket 保活和 Bot 心跳分别处理；提示性失败不使对话失败，也不重启连接。 |
| 语音校正上下文 | `voice.context.read/update/delete` | 仅所有者私聊；这是 Bot 个人语音校正上下文，不是自动转录或群通话控制。 |
| 语音转写 | `octo_voice_transcribe` | 仅本轮通过准入并已下载的音频附件，User Bot；固定 Octo 端点，保留原话或整理表达，不自动读取历史/磁盘文件。部署须开放语音服务。 |
| 结构化展示卡 | `octo_display_card` | 标题、文字、富文本、事实项、列、表格、链接、分组、折叠、复制；按当前 profile 协商，缺失元素保留文字。发送后仍须输出最终摘要。 |
| Agent 问答卡 | 原生 `ask_user_question` + 逐题回执 | DSH 工具范围内支持私聊/群聊/子区；答案回到原生等待，不生成另一条无关联任务。不是宿主权限审批的替代。 |
| DSH 工具权限审批 | 独立的原生 `approval/request` 桥接 | 从本次原生工具事件取得参数，绑定真实 callId/回合；支持单次批准/拒绝，等待不消耗执行时限。信息不完整、脱敏、权限撤回或混入 Web 回合均不批准。不是安装插件等其他审批的通用接管。 |
| 六类输入与多选 | `octo_form`；原生提问的文字/多选卡 | 文字、数字、日期、时间、开关、选择；8 字段/6 按钮，回到原回合并暂停执行计时。能力不足时提示文字填写；不确认未知投递。跨回合填写使用独立的 publish/manage 工具，不替换原生等待。 |
| Bot 原生命令菜单 | User Bot 账号设置的发布/清空菜单；App 明确不支持 | 固定五个已有命令；明确整体替换，不自动改写已有菜单。经模拟接口及 UI 回调验证，未替换正式 Bot 菜单。 |
| 尚无已核验 Bot 端点 | 子区改名、消息表情反应/置顶/删除 | 不挂载可执行工具，不假装调用成功；待官方端点/权限契约成立后接入。 |
| 有边界的离线发现 | 未登记频道的离线发现 | 0.19 支持保留事件中的 User 私聊及点名频道；0.20 增加免 @ 群/活跃子区目录。App 普通私聊、未知已归档子区及服务端已丢失历史仍不保证恢复，不能称为全量同步。 |
| Webhook 修改/删除/测试工具 | 当前群或精确子区的 PUT/DELETE、POST `/{id}/test` | 请求者必须是实时群主/管理员，Bot 必须是创建者或群管理员。可调整名称、启停、广播许可及定向名单；测试须明确请求，会真实发送固定文字和配置的定向提及，不是健康探测。没有自动重试。 |
| Webhook 管理界面 | 同一 Bot 管理路径的创建、`regenerate`、修改、删除、投递诊断、测试 | 登录的 DSH 管理员以 Bot 身份操作；空间、频道和服务端权限实时核验，操作前核对配置版本。一次性密钥及适配器 URL/示例仅返回当前管理请求，界面默认遮盖并按账号/频道切换清除，不进入模型工具或持久账号数据。 |
| 卡片修订清理 | POST `/v1/bot/message/card/revisions/clear` | 仅验证的 Bot 所有者明确请求，可清理本 Bot 当前会话的普通展示卡历史；群内还要求群管理权限。再次读取原始/有效卡片和权限，排除所有待交互及受管理卡片。只验证清理数量，保留当前卡片与审计墓碑；不自动重试。 |
| 错误诊断 | 官方 `{error:{code,http_status},status}`，部分实际 HTTP 为 400 | 有界读取并只识别核对过的错误码/状态组合，不反射原始消息或嵌套详情。语义限流不触发写操作重试；只有原有传输层实际 HTTP 429 保留既有重试约定。 |
| 进一步接口缺口 | 全局身份、无目标全局发现、用户代发、卡片修订读取 | 明确目标的授权检索及群/子区文字、文件、图片和展示卡发送已接入，但不由 Bot 群列表推导用户授权。卡片修订读取需要用户会话认证。现有操作不能称为整个 Bot API 全量覆盖。 |

0.13 的目标查找采用官方 `GET /v1/bot/resolve/targets`，其结果本身不限 Space，也不代表发起人有权限。插件只返回独立核验的群/子区名称；重复或非法地址拒绝，归档子区不作为发送目标。发送使用 `POST /v1/bot/sendMessage`；收到有效 64 位消息 ID 才确认，超时或无效回执不伪装失败后自动重发。最后一次成员检查排在元数据查询之后，配置更新撤销旧接口；客户端检查仍不能代替服务端原子授权。来源：[官方目标解析](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/resolve_targets.go)、[发送权限检查](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/send.go#L459)。

### 0.12 授权检索契约与验证边界

官方三个 `_search_global_*` 端点使用顶层 `on_behalf_of` 指定人类授权者。插件只由当前私聊身份构造该字段，模型不能传入身份、授权记录、原始游标或任意地址。现有旧式授权须启用全局搜索且未过期/撤销；策略式授权不适用于此搜索处理器。官方普通创建入口主要限 Bot 创建者，不能承诺所有好友都能自行建立此类授权。

每次检索先在同一端点验证“Bot 自代理”被明确拒绝；探测使用超过允许长度的无业务关键词，旧端点忽略身份时也不应执行内容搜索。只有明确的官方自代理拒绝码才继续，超时、普通 403、错误格式或接口缺失均停止，不回退为 Bot 全局搜索。此探测不能证明所有后端节点同版本，亦不能替代正式索引对隐藏、删除及清空历史的验收。

群目标在官方接口会包含其子区，插件只输出明确列出的地址；不会把子区命中扩大为父群全文查询。普通结果最多 10 条并截断摘要，文件仅返回元数据，群摘要最多 5 群、每群 3 个片段；不返回下载地址、原始富文本或未经可见性核对的聚合计数。消息综合搜索没有暴露会被官方快速路径忽略的类型筛选。

续页通过随机短期标识绑定账号实例、用户、查询、排序及目标，5 分钟有效，最多保存 64 个。每次续页重新核验权限，账号重配后失效；不持久化结果或服务端游标。群摘要端点没有同等续页能力，`more` 不代表完整群目录。服务端授权变更与已发出的索引查询不是原子事务，不承诺运行中撤权瞬时生效。

输出按完整 JSON 的 UTF-8 字节数限制在 63 KiB，为宿主封装留出余量；需要时进一步裁剪摘要并标记，不删消息标识或改变续页。工具返回前再核对本地配置、接口实例和当前准入，读取期间重配或撤销准入会丢弃结果。精确子区沿用独立名单规则，无需同时开放父群主区；父群仍须在固定 Space 的 Bot 群列表中。

本地及 Debian 同版本 DSH 隔离宿主已验证三类工具、续页及原有群问答/审批/文件流程。正式服务的三端点仅做无业务内容的自代理拒绝探测，均返回预期的 403；未用真实人类授权检索聊天内容。实际授权可用性及索引可见性仍待验收。来源：[官方搜索处理器](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/search_route.go)。

语音端点的 Bot 代理会原样转发 multipart 字段；实际 [octo-speech 转写处理器](https://github.com/Mininglamp-OSS/octo-speech/blob/cf4a4497cb9aa484e23a7c3d270d2e2ced407e83/internal/api/transcribe.go#L50) 要求 `audio`，不能依据代理单测中的 `file` 夹具构造请求。0.8.0 已按实际处理器发送，并验证字节、固定目的地、错误反馈和重复调用去重。

来源：[官方管理工具](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/agent-tools.ts)、[官方展示卡工具](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/card-display-tool.ts)、[Bot 路由](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/bot_api.go)。

## 群主区与子区规则

Octo Gateway 给子区提供父群与子区两份规则；OpenClaw 和 Codex 渠道默认给子区单独提供本区规则。插件采用后者作为默认，保留 `inherit-group` 配置实现前者。继承模式下，父群提供共用约定，子区规则覆盖冲突的约定；子区为空则仅父群规则有效。继承不等同于允许父群主区接收消息，两个频道的准入和会话仍独立。

规则在消息已通过发送者、频道与 @ 准入之后、每次模型执行之前读取。权限失败、HTTP 404、超时、非法版本、格式不符或超过每份 10 KiB 时，任务标记为 `review`（`rules_…`），不进入模型，也不自动回复。HTTP 200 的空正文是正常状态；空规则快照使旧版本不再作为现行规则。规则通知不触发模型；下一条正常消息读取时生效，不维持磁盘缓存。私聊、已经生成回复待投递的任务不会调用规则接口。

0.21 起，规则通过当前 Octo 回合的原生 DSH 系统提示附加段进入模型，正文按字面加入，不参与变量插值。极简预设无法使用这段扩展时，回退到本轮输入附加规则。规则变化会重开该模型请求系列，避免继续沿用旧系统段；子区继承和独立模式使用各自的 DSH 会话。规则正文不能授权工具、扩大权限或自动执行操作。Debian 隔离验收已检查实际序列化的系统段、更新、频道隔离与极简回退。

正式验收使用专用群和子区：放置两个不同的无敏感测试规则，验证主区只读父群、默认子区只读本区、继承模式以子区优先。编辑与清空后再发新消息确认生效；移除访问权限后检查模型不执行。再核对私聊和别的子区不受影响。两种官方实现：[Gateway](https://github.com/Mininglamp-OSS/octo-channel-gateway/blob/ec4ac3ed01a3385cf8077c6b3d02c8c7b9b17ad1/packages/gateway/src/transport/contexts.ts)、[OpenClaw](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/group-md.ts)。

## 近期聊天、引用和插话

- **并行与队列**：一个 Bot 最多同时处理配置的会话数（默认 4）。私聊按对端、群按主区、子区按独立地址调度；同一地址保持顺序。相同工具权限层的群消息共享 DSH 会话，拥有工作区工具权限的回合与普通回合分开。参考 [OpenClaw 会话队列](https://docs.openclaw.ai/concepts/queue) 与 [Octo 渠道路由](https://github.com/Mininglamp-OSS/openclaw-channel-octo/blob/3cdb7e794ba40ae617fb0215177d1493dd26460a/src/inbound.ts#L2410-L2419)。DSH 另外按实际操作者校验插话和停止。

- **群前文**：按照 [Gateway 历史补齐](https://github.com/Mininglamp-OSS/octo-channel-gateway/blob/ec4ac3ed01a3385cf8077c6b3d02c8c7b9b17ad1/packages/gateway/src/application/context-gap.ts) 与 [Octo Server 同步门禁](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/sync.go)，先通过频道与 @ 准入，再按触发消息的序号从当前地址读取前文。向 Octo 请求最多 20 条，最多给模型 12 条、每条 280 字；过滤重复、已明确撤回、其他地址以及触发点后的消息，不下载历史附件。子区即使继承父群规则，也只读取子区聊天。接口不可用或没有序号时仍可回答本条，但标注前文不可用。
- **引用**：优先使用当前消息携带的引用摘要；若只有消息 ID，只在当前地址的有限窗口内解析。找不到时仍保留引用关联，不猜测正文。私聊不读取群主区或子区，当前账户也不跨账号查询。
- **插话**：沿用 DSH 原生 steering。同一已准入频道中，本轮发起人的 WebSocket 普通文字可补入；只准入对话的用户也能补充，不因此获得 DSH 工具。文件准备阶段可合并说明，模型运行中交由 DSH 在下一可插话步骤处理。不同发起人按序排队；轮到下一人时，最多合并其后相邻的四条实时普通补充。不合并附件、引用、命令或历史恢复输入。
- **测试边界**：自动回归覆盖标准及异常载荷、混合富文本的降级、消息引用、投递结果不明、附件字节与插话的合并、群与子区的历史边界。隔离 DSH 验证使用本地模拟 Octo 和模型；生产 Octo 各客户端的渲染、实际群准入、存储域和供应商模型能力需在各自场景验收。

## 好友、成员与触发方式

默认保留原有配置。开放方式见 [README](README.md)。`senderPolicy: octo` 复用 Bot 普通私聊历史接口的好友与所有者门禁，只请求至多一条记录来判断权限，不将其内容交给模型；群和子区按父群名册确认普通成员。选择 `channelPolicy: joined` 时，还核对绑定 Space 的已加入普通群列表；子区需由 Octo 投递给 Bot。

免 @ 使用父群的 `mention_pref` 生效结果，和 Markdown 规则继承独立。群主/管理员关闭总开关时，Bot 所有者开启也不生效。明确 @ 不依赖免 @ 开关；其他机器人、身份未知、广播、@ 其他人及核验失败均不会通过免 @。权限判定发生在模型调用前；待核验消息短暂存放在私有收件库，拒绝或核验失败会清除任务正文。对关闭免 @ 或退出群后已排队的消息，处理时重新校验。

WebSocket 收件同步持久化后才确认，连接与模型执行分开。0.19 同一 User Bot worker 的事件读取同时负责本插件卡片及未知频道发现，不直接执行普通事件正文。频道历史恢复独立于 Bot 事件游标：从首次实际接收或合格离线事件的序号建立起点，重连前暂停该频道的待执行任务，按固定上界、每页最多 100 条、每轮最多 10 页补读，再按消息序号放行暂存消息。页内容和进度一起提交，重复 ID、已过滤记录和撤回内容不会再次执行；单个失败频道不阻止其他频道，账号页会提示恢复受阻。

在线每分钟检查一次已登记频道，并重读最多 128 个序号的重叠窗口以容纳延迟发布。0.19 已发现但尚未读到的消息另作持久责任，固定最早补读序号，缺失时保持该频道受阻；明确撤回或已处理才解除。发现更小序号时只能扩大带启用时间边界的恢复频道，历史页等待期间发生扩大则放弃旧进度。该窗口不是无损保证：没有事件线索的迟发布超出窗口、保留期外历史、未被发现的频道或启用前的聊天不自动恢复；不能从最新一页推断完整历史。已有工具运行不会被历史补读重新执行。暂存文字只有在实际到达时已绑定同一道待答题，才可回答该题；不能批准后来才出现的审批。原生回合、提问和审批在服务重启后按既有规则终止，旧等待卡不可恢复为新任务。

进一步源码核查：Bot 群目录和活跃子区分页可提供未登记频道候选，但不提供离线起始序号；私聊线索只能来自保留中的事件或不完整的搜索索引。`/v1/conversation/sync`、`/v1/sidebar/sync`、`/v1/friend/sync` 是用户登录态接口，不能使用 Bot token 替代。事件游标有延迟入队窗口，搜索也有类型、索引及分页上限，所以尚不承诺未知频道的无损恢复或自动执行升级前历史。来源：[官方事件游标说明](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/events.go#L199)、[用户会话路由](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/message/api_conversation.go#L112)。

验收时用未登记 UID 的两名群友，分别测明确 @、开启免 @、关闭免 @、机器人和非成员拒绝，以及私聊好友/非好友；正式客户端的离线长时验收另行记录。

## 实现顺序与验收

1. **频道路由与基础消息。** 先在专用 Bot 私聊跑两轮，再用指定测试群和话题检查准入与原地址回复。群/话题按地址独立续接，不可读到私聊；禁止处理广播放行、机器人自身消息或越权内容。其次规范化富文本、合并转发与引用，只读必要历史，并限制字符和附件数量。发送回执无消息 ID 时不视为成功；编辑、进度和 typing 做独立限流。
2. **文件字节和消息分开处理。** 入站解析文件路径或可信 CDN 记录；只在确认身份、频道和文件范围后下载，限制跳转域、DNS/IP、大小、时间、扩展名和 MIME，不把 Bot 令牌转发给存储域。随机落在每轮受限目录，支持取消、清理、文件名去路径和不执行附件。可读文本按策略提取；图片用 DSH 的原生附件接纳，其他格式明确降级。出站仅上传已授权的工作区产物，核查真实路径、软链接及文件上限；先获签名 PUT，严格匹配长度和签名头，再将稳定下载地址作为 type 8 或对应媒体类型发布。文件已上传但消息不明时分别记录，不能重复上传或把签名 URL 回发到聊天。验收包括实际上传和下载 SHA-256 一致、过大拒绝、越权 URL 阻断、取消后无残留。
3. **卡片由明确的意图生成。** 先查询当前 Bot 的 profile，根据元素、动作、模板和预算建卡；做最小展示卡、编辑回执和纯文本降级。交互卡保存 `Bot + 频道 + 消息 + card_seq + action_id + 授权用户 + 过期时间`，验证来源及字段类型；将合法的选择投给原会话、对重复点击只执行一次，已完成/过期动作不得重新触发。私聊、群、话题各测一次，覆盖 Web 与至少一个移动端。展示卡正常不能代替交互验收。
4. **完善连接可靠性。** 已实现已登记频道的有界历史恢复、卡片确认持久重试，0.19 补 User Bot 合格事件的未知频道发现；继续核对免 @ 与 App 未入队消息的发现以及正式环境长时观测，不声称解决服务端迟发布或历史丢失。不要用同一 Bot 启动两个独立消费者。
5. **上线与共存。** 同版本隔离 DSH + IM Connect 回归，分别验证原渠道实际收发和 Octo 轮次。验证配置关闭后恢复、状态升级和回退，保留单 Bot 状态库备份。正式环境只在业务许可范围使用，附件和模型请求需要分别核对数据处理权限。

判定标准：每项必须记录「源码支持、离线测试、正式环境收发、客户端验证」对应证据。能力查询返回 200 只算探测；仅在私聊、群聊、话题、附件和卡片各自验收通过后标记该项可用。

参考：[Octo Bot API 路由](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/bot_api.go)、[文件实现](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/file.go)、[卡片能力清单](https://github.com/Mininglamp-OSS/octo-server/blob/f984d40549f66d56b1e90a048d28315eb12c92df/modules/bot_api/card_profile.go)、[Gateway 频道路由](https://github.com/Mininglamp-OSS/octo-channel-gateway/blob/ec4ac3ed01a3385cf8077c6b3d02c8c7b9b17ad1/packages/gateway/src/transport/normalize.ts)、[悟空传输](https://github.com/Mininglamp-OSS/octo-channel-gateway/blob/ec4ac3ed01a3385cf8077c6b3d02c8c7b9b17ad1/packages/gateway/src/transport/wukong.ts)。
