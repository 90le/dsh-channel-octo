export const HEADERS = Object.freeze({ 'x-dsh-octo-client': '1' })
export const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json', 'x-dsh-octo-client': '1' })

export const makeTr = (dict, lang = 'zh') => key => {
  const entry = dict[key]
  return entry ? entry[lang === 'zh' ? 0 : 1] : key
}

export function Notice(React, notice) {
  if (!notice?.text) return null
  return React.createElement('p', {
    role: notice.error ? 'alert' : 'status',
    className: notice.error ? 'dsho-alert' : 'dsho-account-success',
  }, notice.text)
}

export function Field(React, label, control, note) {
  return React.createElement('div', { className: 'dsho-field' },
    React.createElement('label', null, label),
    control,
    note && React.createElement('p', { className: 'dsho-muted' }, note))
}

export const CHANNEL_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'dev',
    label: ['代码开发群', 'Coding group'],
    override: Object.freeze({
      progressExpansion: 'list',
      soul: '你是面向研发团队的工程助手：回答直给结论与代码，改动前确认风险，命令和日志保持简洁。',
    }),
  }),
  Object.freeze({
    id: 'minutes',
    label: ['会议纪要群', 'Meeting notes'],
    override: Object.freeze({
      progressExpansion: 'collapsed',
      autoTranscribeVoice: true,
      soul: '你是会议纪要助手：自动整理议题、结论、待办事项（负责人与截止时间），表达清晰结构化。',
    }),
  }),
  Object.freeze({
    id: 'chat',
    label: ['轻聊助手', 'Casual assistant'],
    override: Object.freeze({
      progressExpansion: 'collapsed',
      soul: '你是简洁友好的群聊助手：用简短自然的语言直接回答问题，避免过度展开。',
    }),
  }),
])
