// Public presentation metadata only. This is a bounded best-effort scrubber,
// not a secret detector: never feed it commands, arbitrary args or tool output.
const INPUT_LIMIT = 16_384
const TEXT_LIMIT = 400
const MAX_CALLS = 256
const shells = new Set(['bash', 'pwsh', 'exec'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const idOK = value => typeof value === 'string' && /^[\w:./-]{1,256}$/.test(value)

export function progressToolName(value) {
  if (typeof value !== 'string' || !/^[\w.-]{1,96}$/.test(value)) return '未提供工具名称'
  return safeProgressText(value, 96).replaceAll('＿', '_')
}

export function safeProgressText(text, max = TEXT_LIMIT) {
  if (typeof text !== 'string') return ''
  const limit = Number.isSafeInteger(max) ? Math.max(0, Math.min(max, 2000)) : TEXT_LIMIT
  if (!limit) return ''
  let value = text.slice(0, INPUT_LIMIT)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[已隐藏密钥]')
    .replace(/(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\1|$)/g, ' ')
    .replace(/[`~]{3,}[^\n]*/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [已隐藏凭据]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|(?:bf_|app_)[A-Za-z0-9_-]+|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[已隐藏凭据]')
    .replace(/\b((?:[\w-]*(?:api[_-]?key|token|secret|password|passwd|credential|authorization)[\w-]*))\s*["']?\s*[:=]\s*(?:"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s,;]+)/gi, '$1=[已隐藏凭据]')
    .replace(/\b(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|mailto:|javascript:|data:|www\.)[^\s<>）)\]]+/gi, '[已隐藏链接]')
    .replace(/(?:\b[A-Za-z]:[\\/]|\\\\|\/(?:home|root|Users|etc|var|tmp|private|run|mnt|opt|srv|workspace)\/)[^\s<>"'|]*|~[\\/][^\s<>"'|]*/g, '[已隐藏私有路径]')
    .replace(/(^|\n)\s*(?:[-+=]+|\d+[.)])\s+/g, '$1')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    // Full-width punctuation keeps labels readable without creating Markdown,
    // HTML, links or escapes that a downstream card validator could interpret.
    .replace(/[\\`*_{}\[\]()<>#!|~&]/g, char => String.fromCharCode(char.charCodeAt(0) + 0xfee0))
    .replace(/\s+/g, ' ').trim()
  if (text.length > INPUT_LIMIT || value.length > limit) {
    const suffix = '…（已截断）'
    value = limit < suffix.length ? '…'.repeat(limit) : value.slice(0, limit - suffix.length).trimEnd() + suffix
  }
  return value
}

function parsed(value) {
  if (typeof value !== 'string' || value.length > INPUT_LIMIT) return undefined
  try { const result = JSON.parse(value); return record(result) ? result : undefined } catch { return undefined }
}

const operations = new Map([
  ['read', '读取文件'], ['read_file', '读取文件'], ['read_image', '读取图片'],
  ['write', '写入文件'], ['write_file', '写入文件'], ['edit', '编辑文件'],
  ['edit_file', '编辑文件'], ['apply_patch', '修改文件'], ['delete', '删除文件'],
  ['list', '列出文件'], ['ls', '列出文件'], ['glob', '查找文件'], ['grep', '搜索文件'],
])
function titleFor(name, args) {
  if (!args) return ''
  const description = safeProgressText(args.description, 160)
  if (description || shells.has(name)) return description
  const title = safeProgressText(args.title, 160)
  if (title) return title
  for (const key of ['file_path', 'filePath', 'path', 'filename']) {
    const path = args[key]
    if (typeof path !== 'string' || path.length > 4096 || /[\r\n\0]/.test(path)) continue
    const base = path.split(/[\\/]/).at(-1)
    if (!base || base === '.' || base === '..' || /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa)|credentials(?:\..*)?)$/i.test(base)) continue
    return safeProgressText(`${operations.get(name) ?? name} · ${base}`, 160)
  }
  return ''
}

const statuses = new Map([
  ['completed', '已完成'], ['failed', '失败'], ['unknown', '未确认'], ['skipped', '已跳过'],
  ['pending', '等待中'], ['running', '进行中'], ['cancelled', '已取消'], ['success', '成功'], ['ok', '正常'], ['error', '错误'],
])
const countLabels = new Map([
  ['count', '返回数量'], ['total', '总数'], ['matched', '匹配数量'], ['updated', '更新数量'],
  ['created', '创建数量'], ['deleted', '删除数量'], ['succeeded', '成功数量'], ['failed', '失败数量'],
])
const sensitiveFilename = /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa)|credentials(?:\..*)?|.*\.(?:pem|key))$/i
const absolutePath = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])/
function safeFilename(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value)) return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (absolutePath.test(trimmed)) {
    const base = trimmed.split(/[\\/]/).at(-1)
    if (!base || base === '.' || base === '..' || sensitiveFilename.test(base)) return ''
    return safeProgressText(base, 80)
  }
  const normalized = trimmed.replaceAll('\\', '/').replace(/^\.\//, '')
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '..' || part === '.')) return ''
  const base = parts.at(-1)
  if (!base || sensitiveFilename.test(base)) return ''
  return safeProgressText(normalized, 80)
}
function safeHttpStatus(value) {
  for (const key of ['statusCode', 'httpStatus', 'http_status']) {
    const code = value[key]
    if (Number.isInteger(code) && code >= 100 && code <= 599) return code
  }
  return undefined
}
function structuredSummary(value) {
  if (!record(value)) return ''
  const fields = []
  if (typeof value.status === 'string' && statuses.has(value.status)) fields.push(`状态：${statuses.get(value.status)}`)
  const http = safeHttpStatus(value)
  if (http !== undefined) fields.push(`HTTP ${http}`)
  for (const [key, label] of countLabels) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) fields.push(`${label}：${value[key]}`)
  }
  for (const key of ['results', 'items', 'sources']) {
    if (Array.isArray(value[key])) fields.push(`返回数量：${value[key].length}`)
  }
  return fields.join('；')
}

// Extracts only safe, non-sensitive parameter metadata (relative filename,
// result count, HTTP status). Never exposes raw commands, secrets, or contents.
export function safeParamSummary(value) {
  if (!record(value)) return ''
  const fields = []
  for (const key of ['file_path', 'filePath', 'path', 'filename']) {
    const name = safeFilename(value[key])
    if (name) { fields.push(`文件：${name}`); break }
  }
  const structured = structuredSummary(value)
  if (structured) fields.push(structured)
  return fields.join('；')
}

// Stable diagnoses only: never expose arbitrary error.code, name or reason.
const errorCauses = new Map([
  ['permission_denied', '权限不足'], ['api_permission_denied', 'Octo 拒绝访问'],
  ['tasktimeout', '任务超时'], ['task_timeout', '任务超时'], ['etimedout', '操作超时'],
  ['eacces', '访问被拒绝'], ['eperm', '操作不被允许'], ['enoent', '文件或路径不存在'],
  ['unknown_tool', '工具不可用'], ['invalid_args', '工具参数不符合要求'],
  ['invalid_tool_output', '工具返回格式不符合要求'], ['tool_activation_failed', '工具启用失败'],
  ['tool_executor_unavailable', '工具执行器不可用'], ['aborted', '工具执行已中止'],
  ['aborted_before_dispatch', '工具在执行前已中止'],
])
function errorSummary(error) {
  const code = typeof error?.code === 'string' && error.code.length <= 64 ? error.code.toLowerCase() : ''
  if (errorCauses.has(code)) return errorCauses.get(code)
  // Classify a bounded host error reason; never forward raw error text or output.
  const reason = typeof error?.reason === 'string' ? error.reason.slice(0, INPUT_LIMIT) : ''
  for (const [pattern, label] of [
    [/not configured|missing (?:provider|configuration|api.?key)|未配置/i, '服务配置缺失，暂时无法执行'],
    [/ECONNREFUSED|connection refused/i, '目标服务拒绝连接'],
    [/ENOTFOUND|EAI_AGAIN|dns.*fail/i, '无法解析目标服务地址'],
    [/ETIMEDOUT|timed? out|timeout|超时/i, '目标服务响应超时'],
    [/permission denied|access denied|权限不足/i, '当前权限不足'],
    [/rate limit|too many requests/i, '请求过于频繁，请稍后重试'],
    [/provider.*unavailable|service.*unavailable/i, '服务暂不可用'],
  ]) if (pattern.test(code + ' ' + reason)) return label
  return '未提供可识别的错误原因'
}

function resultFor(data, name) {
  const message = record(data.message) ? data.message : {}
  // Preserve the host's failure semantics even for malformed error metadata.
  let failed = message.isError === true || !!data.error
  let summary = failed ? errorSummary(data.error) : ''
  const content = Array.isArray(message.content) ? message.content : []
  if (shells.has(name)) {
    // Official dsh-shell/render.ts contract: a newline and an exact terminal
    // marker. Read only the suffix, never publish stdout or the signal text.
    const last = content.at(-1)
    const tail = last?.type === 'text' && typeof last.text === 'string' ? last.text.slice(-256) : ''
    const exit = /\n\[exit code: (\d+)\]$/.exec(tail)
    const killed = /\n\[killed by signal: ([^\]\n]+)\]$/.test(tail)
    if (exit) {
      const code = Number(exit[1])
      failed ||= code !== 0
      if (Number.isSafeInteger(code)) summary = failed && code === 0 ? summary : `退出码：${code}`
      else summary = '退出码非零'
    } else if (killed) { failed = true; summary = '被信号终止' }
    // No marker is the upstream exit-0 convention, but do not announce success:
    // background/promoted results and malformed payloads are also marker-free.
  } else if (!failed) {
    summary = structuredSummary(data.meta)
    // DSH web tools publish these exact presentation metadata fields.
    if (name === 'web_fetch' && Number.isInteger(data.meta?.statusCode) && data.meta.statusCode >= 100 && data.meta.statusCode <= 599) {
      const code = data.meta.statusCode
      failed = code >= 400
      const cause = code === 401 || code === 403 ? '目标拒绝访问' : code === 404 ? '目标内容不存在'
        : code === 429 ? '请求频率受限' : code >= 500 ? '目标服务异常' : '网页请求未成功'
      summary = failed ? `${cause}（HTTP ${code}）` : `已收到网页响应（HTTP ${code}）`
    } else if (name === 'web_search' && Array.isArray(data.meta?.sources)) {
      summary = `返回 ${data.meta.sources.length} 条搜索来源`
    }
    if (!summary && content.length === 1 && content[0]?.type === 'text') summary = structuredSummary(parsed(content[0].text))
  }
  // Generated only from fixed labels, allowlisted codes and bounded integers.
  return { failed, ...(summary ? { summary } : {}) }
}

/** One instance per host turn, called only after session/turn ownership checks.
 * Stored metadata is bounded and contains no arguments, output or private text.
 * failed=false means no verified failure, not confirmation of task success.
 */
export function createProgressEvents() {
  const calls = new Map()
  return {
    clear() { calls.clear() },
    extract(event) {
      const data = event?.data
      if (!record(data)) return undefined
      if (event.type === 'step/start' || event.type === 'step/end') {
        if (!Number.isSafeInteger(data.step) || data.step < 0 || Object.is(data.step, -0)) return undefined
        return { kind: event.type === 'step/start' ? 'step' : 'step-end', step: data.step }
      }
      if (event.type === 'tool/call') {
        if (!idOK(data.callId) || typeof data.name !== 'string' || !/^[\w.-]{1,96}$/.test(data.name)
          || calls.has(data.callId) || calls.size >= MAX_CALLS) return undefined
        calls.set(data.callId, data.name)
        const title = titleFor(data.name, parsed(data.arguments))
        return { kind: 'tool-start', id: data.callId, name: data.name, ...(title ? { title } : {}) }
      }
      if (event.type === 'tool/result') {
        const id = data.message?.toolCallId
        if (!calls.has(id)) return undefined
        const name = calls.get(id)
        calls.delete(id)
        return { kind: 'tool-end', id, ...resultFor(data, name) }
      }
      if (event.type === 'plan/mode') {
        return { kind: 'note', text: data.active === true ? '已进入规划模式' : '已退出规划模式' }
      }
      if (event.type === 'compaction/start') {
        return { kind: 'note', text: '正在压缩会话上下文' }
      }
      if (event.type === 'compaction/end') {
        return { kind: 'note', text: '会话上下文压缩完成' }
      }
      if (event.type === 'assistant/message' && !data.interrupted && Array.isArray(data.message?.content)) {
        let text = ''
        for (const part of data.message.content.slice(0, 64)) {
          if (part?.type !== 'text' || typeof part.text !== 'string') continue
          text += part.text.slice(0, INPUT_LIMIT + 1) + '\n'
          if (text.length > INPUT_LIMIT) break
        }
        const line = text.split(/\r?\n/).map(v => v.trim()).find(v => v && !/^(?:[|]|```|~~~)/.test(v)) ?? ''
        const publicText = safeProgressText(line.replace(/^[#>*\s]+/, '').replace(/\*\*/g, ''), 120)
        // The renderer labels this as 过程说明; only public text blocks enter it.
        if (publicText) return { kind: 'note', text: publicText }
      }
      return undefined
    },
  }
}
