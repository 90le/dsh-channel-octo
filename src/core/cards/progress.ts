/**
 * Pure progress card frame builder, concise label table, and SHA-256 frame deduplicator.
 * Zero timers, zero Node.js I/O imports.
 */
import type { ProgressExpansion } from '../../contracts/index.ts'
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
export type ProgressActualState = ProgressPhase | ProgressOutcome | 'tool' | 'question' | 'approval'

export const PROGRESS_LABELS: Readonly<Record<ProgressActualState, string>> = Object.freeze({
  queued: '已收到，等待 DSH 开始处理',
  running: '正在处理',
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

export const PROGRESS_TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  ['web_fetch', '读取网页'],
  ['web_search', '搜索网页'],
  ['pwsh', '运行工作区命令'],
  ['shell', '运行工作区命令'],
  ['bash', '运行工作区命令'],
  ['exec', '运行工作区命令'],
  ['read', '读取文件'],
  ['write', '写入文件'],
  ['edit', '修改文件'],
  ['apply_patch', '修改文件'],
  ['present', '准备交付文件'],
  ['read_file', '读取文件'],
  ['write_file', '写入文件'],
  ['exec_command', '运行工作区命令'],
  ['ask_user_question', '向你提问'],
  ['octo_inspect', '检查频道状态'],
  ['octo_members', '查询群成员'],
  ['octo_groups_list', '读取当前群信息'],
  ['octo_groups_create', '创建群聊'],
  ['octo_rules_read', '读取群规则'],
  ['octo_rules_edit', '更新群规则'],
  ['octo_threads_list', '查询子区'],
  ['octo_threads_create', '创建子区'],
  ['octo_messages_read', '读取消息'],
  ['octo_messages_recent', '读取近期消息'],
  ['octo_messages_search', '搜索消息'],
  ['octo_display_card', '发送展示卡片'],
  ['octo_voice_transcribe', '转写语音'],
  ['compact', '压缩会话上下文'],
])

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

export interface ProgressFrameInput {
  readonly mode: ResolvedCardMode
  readonly reasoningId: string
  readonly phase: ProgressPhase | ProgressOutcome
  readonly seconds: number
  readonly calls?: number
  readonly files?: number
  readonly activeTools?: number
  readonly activeToolLabel?: string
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

function chevronControls(
  id: string,
  label: string,
  targets: (expanded: boolean) => CardVisibilityTarget[],
  double = false,
  initiallyExpanded = false,
): CardElement[] {
  return [false, true].map((expanded) => {
    const title = (expanded ? '收起' : '展开') + label
    const path = expanded ? 'm18 15l-6-6l-6 6' : 'm6 9l6 6l6-6'
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><path fill="none" stroke="#a1a6ab" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${path}"/></svg>`
    const icon = image(`data:image/svg+xml,${encodeURIComponent(svg)}`, {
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
  tone: 'Accent' | 'Good' | 'Warning' | 'Attention',
  phases: readonly ProgressPhaseGroup[],
  note: string,
  expansion: ProgressExpansion,
): CardElement[] {
  const outerExpanded = expansion !== 'collapsed'
  const childrenExpanded = expansion === 'all'
  const groups = phases.map((group) => ({
    ...group,
    id: group.id ?? `dsh_progress_${group.thought === '工具执行' ? 'tools' : group.thought === '文件交付' ? 'files' : 'session'}`,
  }))
  const outer = 'dsh_progress'
  const all = 'dsh_progress_all'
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
                  ...(group.summary ? [textBlock(group.summary, { isSubtle: true })] : []),
                  container(
                    group.actions.map((item, idx) =>
                      columnSet(
                        [
                          column('16px', []),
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
            ...(note ? [textBlock(note, { isSubtle: true })] : []),
          ],
          { id: `${outer}_details`, isVisible: outerExpanded, separator: true, spacing: 'Small' },
        ),
      ],
      { style: 'emphasis', bleed: true, spacing: 'None' },
    ),
  ]
}

export function renderProgressFrame(input: ProgressFrameInput): RenderedProgressFrame {
  const terminal = OUTCOMES.has(input.phase)
  const expansion: ProgressExpansion = terminal ? 'collapsed' : (input.expansion ?? 'collapsed')
  const actual: ProgressActualState = !terminal && input.approval
    ? 'approval'
    : !terminal && input.waiting
      ? 'question'
      : !terminal && input.phase !== 'delivering' && (input.activeTools ?? 0) > 0
        ? 'tool'
        : input.phase

  const label = input.interrupted ? '任务已停止' : PROGRESS_LABELS[actual]
  const state = WIRE_STATES[actual]
  const elapsed = `已用时 ${formatDurationZh(input.seconds)}`
  const calls = input.calls ?? 0
  const files = input.files ?? 0
  const summary = [
    elapsed,
    calls > 0 ? `${calls} 次工具` : '',
    files > 0 ? `已发 ${files} 个文件` : '',
  ].filter(Boolean).join(' · ')

  const rawDetail = input.phase !== 'completed' ? safeProgressText(input.detail, 160) : ''
  const detailText = rawDetail === label ? '' : rawDetail
  const noticeText = safeProgressText(input.notice, 160)
  const note = [noticeText, detailText].filter(Boolean).join(' · ')

  const phases: ProgressPhaseGroup[] = [...(input.groups ?? [])]
  if (files > 0) {
    phases.push({
      id: 'dsh_progress_files',
      thought: '文件交付',
      status: '已完成',
      actions: [makeProgressAction('Octo 附件', `已发送 ${files} 个文件`, 'done')],
    })
  }
  if (phases.length === 0) {
    phases.push({
      id: 'dsh_progress_session',
      thought: '处理状态',
      actions: [makeProgressAction('DSH', label)],
    })
  }

  const tone: 'Accent' | 'Good' | 'Warning' | 'Attention' =
    state === 'error' ? 'Attention' : state === 'completed' ? 'Good' : state === 'stopped' ? 'Warning' : 'Accent'
  const status = actual === 'tool' && input.activeToolLabel
    ? `正在${safeProgressText(input.activeToolLabel, 48)}`
    : label
  const plain = `${status} · ${summary}${note ? ` · ${note}` : ''}`

  if (input.mode === 'compact' || input.mode === 'display') {
    const body: CardElement[] = input.mode === 'compact'
      ? buildCompactBody(status, summary, tone, phases, note, expansion)
      : [
          textBlock('回复进度', { weight: 'Bolder' }),
          textBlock(status, { color: tone }),
          textBlock(summary, { isSubtle: true, size: 'Small' }),
          ...phases.flatMap((group) => [
            textBlock(group.thought, { weight: 'Bolder' }),
            ...(group.summary ? [textBlock(group.summary)] : []),
            ...group.actions.map((a) => textBlock(`${a.statusGlyph} ${a.tool}：${a.detail}`)),
          ]),
          ...(note ? [textBlock(note)] : []),
        ]
    return buildAdaptiveCard({ version: CARD_VERSION_1_5, body, plain })
  }

  const expanded = expansion !== 'collapsed'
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
