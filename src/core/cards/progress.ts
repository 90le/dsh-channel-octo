/**
 * Pure progress card frame builder, concise label table, and SHA-256 frame deduplicator.
 * Zero timers, zero Node.js I/O imports.
 * Never exposes internal host names ("DSH") or raw chain-of-thought text.
 */
import type { ProgressDetail, ProgressExpansion } from '../../contracts/index.ts'
import { redactSecrets } from '../text/redact.ts'
import {
  buildAdaptiveCard,
  CARD_VERSION_1_5,
  column,
  columnSet,
  container,
  frameFingerprint,
  image,
  textBlock,
  toggleVisibilityAction,
  type CardElement,
  type CardFrame,
  type CardVisibilityTarget,
  type ResolvedCardMode,
} from './ast.ts'

export type ProgressPhase = 'queued' | 'running' | 'background' | 'responding' | 'delivering'
export type ProgressOutcome = 'completed' | 'stopped' | 'error'
export type ProgressActualState = ProgressPhase | ProgressOutcome | 'thinking' | 'tool' | 'question' | 'approval'

export const PROGRESS_LABELS: Readonly<Record<ProgressActualState, string>> = Object.freeze({
  queued: '已收到，正在排队处理',
  running: '正在处理',
  thinking: '正在深度思考',
  background: '等待子任务完成',
  responding: '正在生成回复',
  delivering: '正在发送回复与交付文件',
  tool: '正在执行工具',
  question: '等待你的回答',
  approval: '等待你批准这次操作',
  completed: '回复已发送',
  stopped: '回复发送待确认',
  error: '本次回复未完成',
})

const WIRE_STATES: Readonly<Record<ProgressActualState, string>> = Object.freeze({
  queued: 'reasoning',
  running: 'reasoning',
  thinking: 'reasoning',
  background: 'reasoning',
  responding: 'answering',
  delivering: 'answering',
  tool: 'reasoning',
  question: 'reasoning',
  approval: 'reasoning',
  completed: 'completed',
  stopped: 'stopped',
  error: 'error',
})

const OUTCOMES: ReadonlySet<string> = new Set(['completed', 'stopped', 'error'])
const MAX_TIMELINE_ROWS = 10

export const PROGRESS_TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  ['web_fetch', '读取网页'],
  ['web_search', '搜索网页'],
  ['web_search_deepseek', '搜索网页'],
  ['pwsh', '运行命令'],
  ['shell', '运行命令'],
  ['bash', '运行命令'],
  ['exec', '运行命令'],
  ['terminal', '运行终端命令'],
  ['exec_command', '运行命令'],
  ['read', '读取文件'],
  ['read_file', '读取文件'],
  ['fs_read', '读取文件'],
  ['write', '写入文件'],
  ['write_file', '写入文件'],
  ['fs_write', '写入文件'],
  ['edit', '修改文件'],
  ['edit_file', '修改文件'],
  ['apply_patch', '修改文件'],
  ['str_replace_editor', '编辑文件'],
  ['fs_search', '搜索文件'],
  ['grep_search', '检索内容'],
  ['find_by_name', '查找文件'],
  ['list_dir', '浏览目录'],
  ['todo_write', '更新任务清单'],
  ['subagent_spawn', '启动子任务'],
  ['schedule', '设置定时任务'],
  ['skill', '加载技能'],
  ['present', '准备交付文件'],
  ['ask_user_question', '向你提问'],
  ['octo_inspect', '检查频道状态'],
  ['octo_members', '查询群成员'],
  ['octo_groups_list', '读取当前群信息'],
  ['octo_groups_info', '读取群信息'],
  ['octo_groups_members', '查询群成员'],
  ['octo_groups_create', '创建群聊'],
  ['octo_groups_rules_read', '读取群规则'],
  ['octo_groups_rules_edit', '更新群规则'],
  ['octo_rules_read', '读取群规则'],
  ['octo_rules_edit', '更新群规则'],
  ['octo_threads_list', '查询子区'],
  ['octo_threads_info', '读取子区信息'],
  ['octo_threads_members', '查询子区成员'],
  ['octo_threads_create', '创建子区'],
  ['octo_threads_rules_read', '读取子区规则'],
  ['octo_threads_rules_edit', '更新子区规则'],
  ['octo_messages_read', '读取消息'],
  ['octo_messages_recent', '读取近期消息'],
  ['octo_messages_search', '搜索消息'],
  ['octo_messages_search_files', '搜索文件消息'],
  ['octo_messages_search_media', '搜索图片与视频'],
  ['octo_messages_search_all', '综合搜索消息'],
  ['octo_messages_search_around', '查看上下文消息'],
  ['octo_messages_search_authorized', '跨群搜索消息'],
  ['octo_messages_search_authorized_files', '跨群搜索文件'],
  ['octo_messages_search_authorized_groups', '跨群检索会话'],
  ['octo_messages_user_info', '查询成员资料'],
  ['octo_messages_users_batch', '批量查询成员资料'],
  ['octo_messages_send_target', '向其他会话发送消息'],
  ['octo_messages_send_target_file', '向其他会话发送文件'],
  ['octo_messages_send_target_card', '向其他会话发送卡片'],
  ['octo_messages_send_richtext', '发送图文消息'],
  ['octo_messages_edit_richtext', '更新图文消息'],
  ['octo_messages_edit_display_card', '更新展示卡片'],
  ['octo_cards_registry_list', '查询可用卡片模板'],
  ['octo_cards_registry_send', '发送卡片'],
  ['octo_cards_registry_edit', '更新卡片'],
  ['octo_display_card', '发送展示卡片'],
  ['octo_voice_transcribe', '转写语音'],
  ['compact', '压缩会话上下文'],
])

export interface ProgressTimelineEntry {
  readonly toolName: string
  readonly label?: string
  readonly target?: string
  readonly status: 'active' | 'done' | 'failed'
  readonly durationMs?: number
}

export interface ProgressActionItem {
  readonly tool: string
  readonly detail: string
  readonly statusGlyph: '✓' | '!' | '●'
  readonly statusTone: 'Good' | 'Attention' | 'Accent'
}

export interface ProgressPhaseGroup {
  readonly id?: string
  readonly thought: string
  readonly summary?: string
  readonly status?: string
  readonly tone?: 'Default' | 'Accent' | 'Good' | 'Warning' | 'Attention'
  readonly kind?: 'note' | 'group'
  readonly actions: readonly ProgressActionItem[]
}

export interface ProgressTiming {
  readonly waitMs: number
  readonly executionMs: number
  readonly ttftMs?: number
  readonly step?: number
}

export interface ProgressFrameInput {
  readonly timing?: ProgressTiming
  readonly previous?: readonly ProgressTiming[]
  readonly pending?: number
  readonly mode: ResolvedCardMode
  readonly reasoningId: string
  readonly phase: ProgressPhase | ProgressOutcome
  readonly seconds: number
  readonly detailLevel?: ProgressDetail
  readonly step?: number
  readonly thinkingSeconds?: number
  readonly thinkingChars?: number
  readonly outputChars?: number
  readonly ttftMs?: number
  readonly calls?: number
  readonly files?: number
  readonly activeTools?: number
  readonly activeToolLabel?: string
  readonly activeToolTarget?: string
  readonly toolTimeline?: readonly ProgressTimelineEntry[]
  readonly deliverableNames?: readonly string[]
  readonly backgroundNote?: string
  readonly waiting?: boolean
  readonly approval?: boolean
  readonly detail?: string
  readonly notice?: string
  readonly interrupted?: boolean
  readonly expansion?: ProgressExpansion
  readonly groups?: readonly ProgressPhaseGroup[]
}

export interface ProgressTemplateFrame {
  readonly template_ref: { readonly id: string; readonly version: string }
  readonly state: string
  readonly data: {
    readonly reasoningId: string
    readonly state: string
    readonly title: string
    readonly statusLabel: string
    readonly statusTone: string
    readonly timerText: string
    readonly traceExpanded: boolean
    readonly traceCollapsed: boolean
    readonly collapsedSummary: string
    readonly progressText: string
    readonly phases: readonly {
      readonly thought: string
      readonly actions: readonly ProgressActionItem[]
    }[]
    readonly errorTitle?: string
    readonly errorMessage?: string
  }
}

export type RenderedProgressFrame = CardFrame | ProgressTemplateFrame

export function formatDurationZh(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const days = Math.floor(safe / 86_400)
  const hours = Math.floor(safe / 3_600) % 24
  const minutes = Math.floor(safe / 60) % 60
  const rest = safe % 60
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  if (minutes > 0) return `${minutes} 分 ${rest} 秒`
  return `${rest} 秒`
}

function formatCompactMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return formatDurationZh(ms / 1000)
}

function formatCharCount(count: number): string {
  const safe = Math.max(0, Math.floor(count))
  return safe.toLocaleString('en-US')
}

export function safeProgressText(value: unknown, maxLen = 160): string {
  if (typeof value !== 'string') return ''
  const redacted = redactSecrets(value)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!redacted) return ''
  const chars = Array.from(redacted)
  return chars.length <= maxLen ? redacted : chars.slice(0, maxLen).join('') + '…'
}

export function progressToolLabel(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) return '执行工具'
  return PROGRESS_TOOL_LABELS.get(name) ?? safeProgressText(name, 48)
}

export function makeProgressAction(
  tool: string,
  detail: string,
  status: 'active' | 'done' | 'failed' = 'active',
): ProgressActionItem {
  return {
    tool,
    detail,
    statusGlyph: status === 'done' ? '✓' : status === 'failed' ? '!' : '●',
    statusTone: status === 'done' ? 'Good' : status === 'failed' ? 'Attention' : 'Accent',
  }
}

const visibility = (elementId: string, isVisible: boolean): CardVisibilityTarget => ({ elementId, isVisible })
const disclosureTargets = (id: string, expanded: boolean): CardVisibilityTarget[] => [
  visibility(`${id}_details`, expanded),
  visibility(`${id}_open`, !expanded),
  visibility(`${id}_close`, expanded),
]

// The two glyphs are invariant across turns. Per-card state stays local.
const chevronUrls = ['m6 9l6 6l6-6', 'm18 15l-6-6l-6 6'].map(path => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><path fill="none" stroke="#a1a6ab" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${path}"/></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
})

function chevronControls(
  id: string,
  label: string,
  targets: (expanded: boolean) => CardVisibilityTarget[],
  double = false,
  initiallyExpanded = false,
): CardElement[] {
  return [false, true].map((expanded) => {
    const title = (expanded ? '收起' : '展开') + label
    const icon = image(chevronUrls[expanded ? 1 : 0]!, {
      altText: title,
      size: 'Small',
      width: '14px',
      height: double ? '8px' : '14px',
      spacing: 'None',
    })
    const action = toggleVisibilityAction(title, targets(!expanded))
    if (double) {
      return container([icon, icon], {
        id: `${id}${expanded ? '_close' : '_open'}`,
        isVisible: expanded === initiallyExpanded,
        spacing: 'None',
        selectAction: action,
      })
    }
    return {
      ...icon,
      id: `${id}${expanded ? '_close' : '_open'}`,
      isVisible: expanded === initiallyExpanded,
      selectAction: action,
    }
  })
}

function buildCompactBody(
  status: string,
  summary: string,
  badgeText: string,
  tone: 'Accent' | 'Good' | 'Warning' | 'Attention',
  phases: readonly ProgressPhaseGroup[],
  note: string,
  expansion: ProgressExpansion,
  minimal: boolean,
): CardElement[] {
  if (minimal) {
    return [
      container(
        [
          columnSet([
            column('auto', [textBlock('回复进度', { weight: 'Bolder', size: 'Medium', spacing: 'None' })]),
            column('stretch', []),
            ...(badgeText ? [column('auto', [textBlock(badgeText, { color: tone, isSubtle: true, size: 'Small', spacing: 'None' })])] : []),
          ]),
          textBlock(status, { color: tone, spacing: 'Small' }),
          textBlock(summary, { isSubtle: true, size: 'Small', spacing: 'None' }),
          ...(note ? [textBlock(note, { isSubtle: true, size: 'Small', spacing: 'Small' })] : []),
        ],
        { style: 'emphasis', bleed: true, spacing: 'None' },
      ),
    ]
  }

  const outerExpanded = expansion !== 'collapsed'
  const childrenExpanded = expansion === 'all'
  const groups = phases.map((group) => ({
    ...group,
    id:
      group.id
      ?? `octo_progress_${
        group.thought === '工具执行' || group.thought === '执行轨迹'
          ? 'tools'
          : group.thought === '文件交付'
            ? 'files'
            : group.thought === '实时动态'
              ? 'live'
              : 'session'
      }`,
  }))
  // Card-local IDs recur in every toggle target. Keep them short on the wire.
  const outer = 'p'
  const all = 'pa'
  const allTargets = (expanded: boolean): CardVisibilityTarget[] => [
    ...[outer, ...groups.map((g) => g.id)].flatMap((id) => disclosureTargets(id, expanded)),
    visibility(`${all}_open`, !expanded),
    visibility(`${all}_close`, expanded),
  ]

  return [
    container(
      [
        columnSet([
          column('auto', [textBlock('回复进度', { weight: 'Bolder', size: 'Medium', spacing: 'None' })]),
          column('auto', chevronControls(outer, '详情', (expanded) => disclosureTargets(outer, expanded), false, outerExpanded)),
          column('stretch', []),
          ...(badgeText
            ? [column('auto', [textBlock(badgeText, { color: tone, isSubtle: true, size: 'Small', spacing: 'None' })])]
            : []),
          column('auto', chevronControls(all, '全部详情', allTargets, true, childrenExpanded)),
        ]),
        textBlock(status, { color: tone, spacing: 'None' }),
        textBlock(summary, { isSubtle: true, size: 'Small' }),
        container(
          [
            ...groups.map((group) =>
              container(
                [
                  columnSet([
                    column('stretch', [
                      textBlock(group.thought, {
                        spacing: 'None',
                        weight: group.kind === 'note' ? 'Default' : 'Bolder',
                        size: group.kind === 'note' ? 'Small' : 'Default',
                        isSubtle: group.kind === 'note',
                      }),
                    ]),
                    ...(group.status
                      ? [
                          column('auto', [
                            textBlock(group.status, {
                              color: group.tone ?? 'Default',
                              isSubtle: true,
                              spacing: 'None',
                              size: 'Small',
                            }),
                          ]),
                        ]
                      : []),
                    column(
                      'auto',
                      chevronControls(group.id, group.thought, (expanded) => disclosureTargets(group.id, expanded), false, childrenExpanded),
                    ),
                  ]),
                  ...(group.summary ? [textBlock(group.summary, { isSubtle: true, size: 'Small' })] : []),
                  container(
                    group.actions.map((item, idx) =>
                      columnSet(
                        [
                          column('16px', [textBlock(item.statusGlyph, { color: item.statusTone, size: 'Small', spacing: 'None' })]),
                          column('stretch', [textBlock(item.detail, { isSubtle: true, size: 'Small', spacing: 'None' })]),
                        ],
                        idx === 0 ? 'None' : 'Small',
                      ),
                    ),
                    { id: `${group.id}_details`, isVisible: childrenExpanded, spacing: 'Small' },
                  ),
                ],
                { spacing: 'Medium' },
              ),
            ),
            ...(note ? [textBlock(note, { isSubtle: true, size: 'Small' })] : []),
          ],
          { id: `${outer}_details`, isVisible: outerExpanded, separator: true, spacing: 'Small' },
        ),
      ],
      { style: 'emphasis', bleed: true, spacing: 'None' },
    ),
  ]
}

function buildTimelineActions(
  timeline: readonly ProgressTimelineEntry[],
  includeTarget: boolean,
): { actions: ProgressActionItem[]; omitted: number; activeCount: number; failedCount: number } {
  const activeCount = timeline.filter((t) => t.status === 'active').length
  const failedCount = timeline.filter((t) => t.status === 'failed').length
  const omitted = Math.max(0, timeline.length - MAX_TIMELINE_ROWS)
  const slice = omitted > 0 ? timeline.slice(-MAX_TIMELINE_ROWS) : timeline
  const actions: ProgressActionItem[] = []
  if (omitted > 0) {
    actions.push(makeProgressAction('历史记录', `另有 ${omitted} 条更早记录`, 'done'))
  }
  for (const item of slice) {
    const label = item.label || progressToolLabel(item.toolName)
    const target = includeTarget && item.target ? ` · ${safeProgressText(item.target, 48)}` : ''
    const dur = item.durationMs !== undefined ? ` (${formatCompactMs(item.durationMs)})` : ''
    actions.push(makeProgressAction(label, `${label}${target}${dur}`, item.status))
  }
  return { actions, omitted, activeCount, failedCount }
}

function timingSummary(timing: ProgressTiming): string {
  const { waitMs, executionMs } = timing
  return `排队 ${formatCompactMs(waitMs)} · 执行 ${formatCompactMs(executionMs)} · 总计 ${formatCompactMs(waitMs + executionMs)}`
}

export function renderProgressFrame(input: ProgressFrameInput): RenderedProgressFrame {
  const terminal = OUTCOMES.has(input.phase)
  const detailLevel: ProgressDetail = input.detailLevel ?? 'detailed'
  const expansion: ProgressExpansion = terminal ? 'collapsed' : (input.expansion ?? 'collapsed')
  const thinkingChars = Math.max(0, Math.floor(input.thinkingChars ?? 0))
  const outputChars = Math.max(0, Math.floor(input.outputChars ?? 0))
  const step = typeof input.step === 'number' && input.step > 0 ? Math.floor(input.step) : 0
  const hasThinkingSignal = !terminal && thinkingChars > 0 && outputChars === 0 && (input.activeTools ?? 0) === 0 && input.phase !== 'delivering'

  const actual: ProgressActualState = !terminal && input.approval
    ? 'approval'
    : !terminal && input.waiting
      ? 'question'
      : !terminal && input.phase !== 'delivering' && (input.activeTools ?? 0) > 0
        ? 'tool'
        : hasThinkingSignal
          ? 'thinking'
          : input.phase

  const label = input.interrupted ? '任务已停止' : PROGRESS_LABELS[actual]
  const state = WIRE_STATES[actual]
  const elapsed = input.timing ? timingSummary(input.timing) : `已用时 ${formatDurationZh(input.seconds)}`
  const previous = input.previous ?? []
  const timeline = input.toolTimeline ?? []
  const calls = Math.max(input.calls ?? 0, timeline.length)
  const files = Math.max(input.files ?? 0, input.deliverableNames?.length ?? 0)

  const currentSummary = [
    previous.length ? `第 ${previous.length + 1} 条` : '',
    elapsed,
    !terminal && input.pending ? `排队中 ${input.pending >= 3 ? '至少 3' : input.pending} 条` : '',
    detailLevel === 'detailed' && input.ttftMs !== undefined && input.ttftMs > 0
      ? `首字 ${formatCompactMs(input.ttftMs)}`
      : '',
    detailLevel !== 'minimal' && step > 0 ? `第 ${step} 步` : '',
    calls > 0 ? `${calls} 次工具` : '',
    files > 0 ? `已发 ${files} 个文件` : '',
  ].filter(Boolean).join(' · ')

  const summary = previous.length ? [
    ...previous.map((timing, i) => [
      `第 ${i + 1} 条已完成`, timingSummary(timing),
      detailLevel === 'detailed' && timing.ttftMs ? `首字 ${formatCompactMs(timing.ttftMs)}` : '',
      detailLevel !== 'minimal' && timing.step ? `第 ${timing.step} 步` : '',
    ].filter(Boolean).join(' · ')),
    currentSummary,
  ].join('\n') : currentSummary

  const badgeText = terminal
    ? actual === 'completed'
      ? '已完成'
      : actual === 'stopped'
        ? '已中断'
        : '未完成'
    : detailLevel === 'minimal'
      ? ''
      : step > 0
        ? `第 ${step} 步`
        : actual === 'thinking'
          ? '思考中'
          : actual === 'responding'
            ? '输出中'
            : actual === 'tool'
              ? '执行中'
              : ''

  const rawDetail = input.phase !== 'completed' ? safeProgressText(input.detail, 160) : ''
  const detailText = rawDetail === label ? '' : rawDetail
  const noticeText = safeProgressText(input.notice, 160)
  const note = [noticeText, detailText].filter(Boolean).join(' · ')

  const phases: ProgressPhaseGroup[] = [...(input.groups ?? [])]

  if (detailLevel !== 'minimal') {
    if (detailLevel === 'detailed' && !terminal) {
      const liveActions: ProgressActionItem[] = []
      if (thinkingChars > 0) {
        const tSec = input.thinkingSeconds !== undefined ? `已思考 ${formatDurationZh(input.thinkingSeconds)}，` : ''
        liveActions.push(
          makeProgressAction(
            '深度思考',
            `深度思考：${tSec}${formatCharCount(thinkingChars)} 字符`,
            outputChars > 0 || (input.activeTools ?? 0) > 0 ? 'done' : 'active',
          ),
        )
      }
      if (outputChars > 0) {
        liveActions.push(
          makeProgressAction(
            '正在生成',
            `正在生成：已输出 ${formatCharCount(outputChars)} 字`,
            input.phase === 'delivering' ? 'done' : 'active',
          ),
        )
      }
      if (input.backgroundNote) {
        liveActions.push(makeProgressAction('后台任务', safeProgressText(input.backgroundNote, 96), 'active'))
      }
      if (liveActions.length > 0) {
        phases.push({
          id: 'pl',
          thought: '实时动态',
          status: actual === 'thinking' ? '思考中' : actual === 'responding' ? '输出中' : '进行中',
          tone: 'Accent',
          actions: liveActions,
        })
      }
    }

    if (timeline.length > 0) {
      const built = buildTimelineActions(timeline, detailLevel === 'detailed')
      const groupStatus = built.activeCount > 0
        ? `执行中 ${built.activeCount}/${timeline.length}`
        : built.failedCount > 0
          ? `异常 ${built.failedCount}/${timeline.length}`
          : `已完成 ${timeline.length}`
      phases.push({
          id: 'pt',
        thought: detailLevel === 'detailed' ? '工具执行' : '执行轨迹',
        status: groupStatus,
        tone: built.failedCount > 0 ? 'Attention' : built.activeCount > 0 ? 'Accent' : 'Good',
        actions: built.actions,
      })
    }

    if (files > 0) {
      const names = (input.deliverableNames ?? []).slice(0, 8).map((n) => safeProgressText(n, 64)).filter(Boolean)
      const fileActions = names.length > 0
        ? names.map((name) => makeProgressAction('交付文件', name, 'done'))
        : [makeProgressAction('附件', `已发送 ${files} 个文件`, 'done')]
      phases.push({
          id: 'pf',
        thought: '文件交付',
        status: `${files} 个`,
        tone: 'Good',
        actions: fileActions,
      })
    }

    if (phases.length === 0) {
      phases.push({
          id: 'ps',
        thought: '处理状态',
        actions: [makeProgressAction('状态', label, actual === 'completed' ? 'done' : actual === 'error' ? 'failed' : 'active')],
      })
    }
  }

  const tone: 'Accent' | 'Good' | 'Warning' | 'Attention' =
    state === 'error' ? 'Attention' : state === 'completed' ? 'Good' : state === 'stopped' ? 'Warning' : 'Accent'

  let status = label
  if (actual === 'tool' && input.activeToolLabel) {
    const toolText = safeProgressText(input.activeToolLabel, 48)
    const targetText = detailLevel === 'detailed' && input.activeToolTarget
      ? ` · ${safeProgressText(input.activeToolTarget, 48)}`
      : ''
    status = `正在${toolText}${targetText}`
  } else if (actual === 'responding' && detailLevel === 'detailed' && outputChars > 0) {
    status = `正在生成回复（已输出 ${formatCharCount(outputChars)} 字）`
  }

  const plain = `${status} · ${summary}${note ? ` · ${note}` : ''}`

  if (input.mode === 'compact' || input.mode === 'display') {
    const body: CardElement[] = input.mode === 'compact'
      ? buildCompactBody(status, summary, badgeText, tone, phases, note, expansion, detailLevel === 'minimal')
      : [
          textBlock('回复进度', { weight: 'Bolder' }),
          textBlock(status, { color: tone }),
          textBlock(summary, { isSubtle: true, size: 'Small' }),
          ...(detailLevel === 'minimal'
            ? []
            : phases.flatMap((group) => [
                textBlock(group.thought, { weight: 'Bolder' }),
                ...(group.summary ? [textBlock(group.summary)] : []),
                ...group.actions.map((a) => textBlock(`${a.statusGlyph} ${a.detail}`)),
              ])),
          ...(note ? [textBlock(note)] : []),
        ]
    return buildAdaptiveCard({ version: CARD_VERSION_1_5, body, plain })
  }

  const expanded = detailLevel !== 'minimal' && expansion !== 'collapsed'
  return {
    template_ref: input.mode,
    state,
    data: {
      reasoningId: input.reasoningId,
      state,
      title: '回复进度',
      statusLabel: status,
      statusTone: tone,
      timerText: elapsed,
      traceExpanded: expanded,
      traceCollapsed: !expanded,
      collapsedSummary: summary,
      progressText: note || (terminal ? summary : `${label} · ${summary}`),
      phases: phases.map((group) => ({
        thought: group.thought + (group.summary ? ` · ${group.summary}` : ''),
        actions: group.actions,
      })),
      ...(state === 'error' ? { errorTitle: '回复未完成', errorMessage: detailText || label } : {}),
    },
  }
}

export class ProgressFrameDeduper {
  #lastFingerprint: string | undefined

  get lastFingerprint(): string | undefined {
    return this.#lastFingerprint
  }

  evaluate<T extends RenderedProgressFrame>(frame: T): {
    readonly changed: boolean
    readonly fingerprint: string
    readonly frame: T
  } {
    const fingerprint = frameFingerprint(frame)
    const changed = fingerprint !== this.#lastFingerprint
    if (changed) this.#lastFingerprint = fingerprint
    return { changed, fingerprint, frame }
  }

  reset(): void {
    this.#lastFingerprint = undefined
  }
}
