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

export function StatCard(React, { label, value, sub, tone, onClick }) {
  const h = React.createElement
  const cls = 'dsho-kpi' + (tone ? ' dsho-kpi-' + tone : '') + (onClick ? ' dsho-kpi-clickable' : '')
  const inner = [
    h('span', { key: 'label', className: 'dsho-kpi-label' }, label),
    h('strong', { key: 'value', className: 'dsho-kpi-value' }, value),
    sub != null && sub !== '' && h('span', { key: 'sub', className: 'dsho-kpi-sub' }, sub),
  ]
  if (onClick) {
    return h('button', { type: 'button', className: cls, onClick }, ...inner)
  }
  return h('div', { className: cls }, ...inner)
}

export function SectionHeader(React, { title, subtitle, action }) {
  const h = React.createElement
  return h('div', { className: 'dsho-section-head' },
    h('div', null,
      h('h3', null, title),
      subtitle && h('p', { className: 'dsho-muted' }, subtitle)),
    action || null)
}

export function ChoiceCards(React, { value, onChange, disabled = false, options = [], name }) {
  const h = React.createElement
  return h('div', { className: 'dsho-choice-grid', role: 'radiogroup', 'aria-label': name || undefined },
    ...options.map(opt => {
      const active = value === opt.value
      const isDisabled = disabled || opt.disabled
      return h('button', {
        key: String(opt.value),
        type: 'button',
        role: 'radio',
        'aria-checked': active,
        disabled: isDisabled,
        className: 'dsho-choice' + (active ? ' is-active' : ''),
        onClick: () => { if (!isDisabled) onChange(opt.value) },
      },
      h('span', { className: 'dsho-choice-head' },
        h('span', { className: 'dsho-choice-dot', 'aria-hidden': true }),
        h('strong', null, opt.title)),
      opt.desc && h('span', { className: 'dsho-choice-desc' }, opt.desc))
    }))
}

export function StepItem(React, { index, done, title, desc, action }) {
  const h = React.createElement
  return h('div', { className: 'dsho-step' + (done ? ' is-done' : '') },
    h('span', { className: 'dsho-step-num', 'aria-hidden': true }, done ? '✓' : String(index)),
    h('div', { className: 'dsho-step-body' },
      h('strong', null, title),
      desc && h('p', { className: 'dsho-muted' }, desc)),
    action && h('div', { className: 'dsho-step-action' }, action))
}

export const UI_KIT_STYLES = `
.dsho-studio {
  --dsho-edge:var(--dsw-alias-border-l3, color-mix(in srgb,currentColor 14%,transparent));
  --dsho-soft:var(--dsw-alias-bg-layer-2, Canvas);
  --dsho-surface:var(--dsw-alias-bg-layer-1, Canvas);
  --dsho-muted:var(--dsw-alias-text-l2, color-mix(in srgb,currentColor 68%,transparent));
  --dsho-row:color-mix(in srgb,currentColor 5%,transparent);
  --dsho-accent:var(--dsw-alias-brand-primary, #3471d4);
  --dsho-good:var(--dsw-alias-text-success, #27764f);
  --dsho-warn:var(--dsw-alias-text-warning, #a05a15);
  --dsho-bad:var(--dsw-alias-text-error, #b13c39);
  box-sizing:border-box; height:100%; overflow-y:auto; overscroll-behavior-y:contain;
  padding:24px clamp(18px, 4vw, 44px) 56px; color:inherit; font:inherit;
}
.dsho-studio-inner { max-width:1040px; margin:0 auto; display:grid; gap:20px; min-width:0; }
.dsho-studio-hero {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:14px;
  padding:18px 22px; border:1px solid var(--dsho-edge); border-radius:16px;
  background:linear-gradient(135deg, color-mix(in srgb,var(--dsho-accent) 7%,var(--dsho-surface)), var(--dsho-surface));
}
.dsho-studio-brand { display:flex; align-items:center; gap:14px; min-width:0; }
.dsho-studio-logo {
  display:grid; place-items:center; width:44px; height:44px; flex:none; border-radius:13px;
  background:var(--dsho-accent); color:#fff; font-weight:700; font-size:20px;
  box-shadow:0 6px 18px color-mix(in srgb,var(--dsho-accent) 28%,transparent);
}
.dsho-studio-brand h1 { margin:0; font-size:22px; line-height:1.25; font-weight:700; }
.dsho-studio-brand p { margin:3px 0 0; font-size:13px; color:var(--dsho-muted); }
.dsho-studio-hero-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsho-studio-nav {
  display:flex; align-items:center; gap:4px; overflow-x:auto; padding:4px;
  border:1px solid var(--dsho-edge); border-radius:12px; background:var(--dsho-row);
}
.dsho-studio-nav button {
  appearance:none; border:0; background:transparent; color:var(--dsho-muted);
  font:inherit; font-size:13px; font-weight:550; padding:8px 14px; border-radius:9px;
  cursor:pointer; white-space:nowrap; transition:background .15s, color .15s, box-shadow .15s;
}
.dsho-studio-nav button:hover { color:inherit; background:color-mix(in srgb,currentColor 6%,transparent); }
.dsho-studio-nav button[aria-selected="true"] {
  background:var(--dsho-surface); color:inherit; font-weight:650;
  box-shadow:0 1px 4px rgba(0,0,0,.08), 0 0 0 1px var(--dsho-edge);
}
.dsho-studio-nav button:focus-visible { outline:2px solid var(--dsho-accent); outline-offset:1px; }
.dsho-section-head { display:flex; align-items:flex-start; justify-content:space-between; flex-wrap:wrap; gap:10px; }
.dsho-section-head h3 { margin:0; font-size:15px; font-weight:650; }
.dsho-section-head p { margin:3px 0 0; }
.dsho-kpi-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(195px,100%), 1fr)); gap:12px; }
.dsho-kpi {
  display:grid; gap:6px; text-align:start; padding:16px 18px;
  border:1px solid var(--dsho-edge); border-radius:14px; background:var(--dsho-surface);
  color:inherit; font:inherit; min-width:0;
}
.dsho-kpi-clickable { cursor:pointer; transition:border-color .15s, transform .15s; }
.dsho-kpi-clickable:hover { border-color:var(--dsho-accent); transform:translateY(-1px); }
.dsho-kpi-label { font-size:12px; color:var(--dsho-muted); font-weight:500; }
.dsho-kpi-value { font-size:26px; line-height:1.15; font-weight:700; letter-spacing:-.02em; }
.dsho-kpi-sub { font-size:12px; color:var(--dsho-muted); }
.dsho-kpi-good .dsho-kpi-value { color:var(--dsho-good); }
.dsho-kpi-warn .dsho-kpi-value { color:var(--dsho-warn); }
.dsho-kpi-bad .dsho-kpi-value { color:var(--dsho-bad); }
.dsho-step-list { display:grid; gap:8px; }
.dsho-step {
  display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:12px;
  padding:12px 14px; border:1px solid var(--dsho-edge); border-radius:12px; background:var(--dsho-surface);
}
.dsho-step.is-done { background:color-mix(in srgb,var(--dsho-good) 6%,var(--dsho-surface)); }
.dsho-step-num {
  display:grid; place-items:center; width:28px; height:28px; border-radius:50%;
  background:var(--dsho-row); color:var(--dsho-muted); font-size:13px; font-weight:700; flex:none;
}
.dsho-step.is-done .dsho-step-num { background:var(--dsho-good); color:#fff; }
.dsho-step-body { display:grid; gap:2px; min-width:0; }
.dsho-step-body strong { font-size:13px; font-weight:620; }
.dsho-step-action { flex:none; }
.dsho-choice-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(210px,100%), 1fr)); gap:8px; }
.dsho-choice {
  display:grid; gap:4px; align-content:start; text-align:start; padding:12px 14px;
  border:1px solid var(--dsho-edge); border-radius:11px; background:var(--dsho-surface);
  color:inherit; font:inherit; cursor:pointer; transition:border-color .15s, background .15s;
}
.dsho-choice:hover:not(:disabled) { background:var(--dsho-row); }
.dsho-choice.is-active {
  border-color:var(--dsho-accent);
  background:color-mix(in srgb,var(--dsho-accent) 8%,var(--dsho-surface));
  box-shadow:0 0 0 1px var(--dsho-accent);
}
.dsho-choice:disabled { opacity:.55; cursor:not-allowed; }
.dsho-choice-head { display:flex; align-items:center; gap:8px; font-size:13px; }
.dsho-choice-dot {
  width:14px; height:14px; border-radius:50%; flex:none;
  border:2px solid var(--dsho-edge); box-sizing:border-box;
}
.dsho-choice.is-active .dsho-choice-dot {
  border-color:var(--dsho-accent);
  background:radial-gradient(circle, var(--dsho-accent) 45%, transparent 50%);
}
.dsho-choice-desc { font-size:12px; color:var(--dsho-muted); line-height:1.45; padding-inline-start:22px; }
.dsho-cap-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(190px,100%), 1fr)); gap:8px; }
.dsho-cap-card {
  display:grid; gap:4px; padding:11px 13px; border:1px solid var(--dsho-edge);
  border-radius:10px; background:var(--dsho-row); min-width:0;
}
.dsho-cap-card strong { font-size:13px; font-weight:620; }
.dsho-cap-card span { font-size:12px; color:var(--dsho-muted); line-height:1.45; }
.dsho-check-list { display:grid; gap:6px; margin:0; padding:0; list-style:none; }
.dsho-check-row {
  display:flex; align-items:center; gap:10px; padding:8px 11px; border-radius:9px;
  background:var(--dsho-row); font-size:13px; cursor:pointer;
}
.dsho-check-row input { width:16px; height:16px; accent-color:var(--dsho-accent); margin:0; }
.dsho-pill {
  display:inline-flex; align-items:center; gap:5px; padding:2px 9px; border-radius:999px;
  background:var(--dsho-row); color:var(--dsho-muted); font-size:11px; font-weight:550; white-space:nowrap;
}
.dsho-pill-good { color:var(--dsho-good); background:color-mix(in srgb,var(--dsho-good) 12%,transparent); }
.dsho-pill-warn { color:var(--dsho-warn); background:color-mix(in srgb,var(--dsho-warn) 12%,transparent); }
.dsho-pill-bad { color:var(--dsho-bad); background:color-mix(in srgb,var(--dsho-bad) 12%,transparent); }
.dsho-tip-box {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;
  padding:12px 16px; border-radius:12px; font-size:13px; line-height:1.5;
  background:color-mix(in srgb,var(--dsho-accent) 7%,transparent);
  border:1px solid color-mix(in srgb,var(--dsho-accent) 22%,transparent);
}
.dsho-quick-actions { display:flex; flex-wrap:wrap; gap:8px; }
.dsho-picker-bar { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsho-picker-list {
  display:grid; grid-template-columns:repeat(auto-fill, minmax(min(220px,100%), 1fr));
  gap:8px; max-height:220px; overflow-y:auto; padding:2px;
}
.dsho-picker-item {
  display:grid; gap:3px; text-align:start; padding:10px 12px;
  border:1px solid var(--dsho-edge); border-radius:10px;
  background:var(--dsho-surface); color:inherit; font:inherit; cursor:pointer;
  transition:border-color .15s, background .15s; min-width:0;
}
.dsho-picker-item:hover { background:var(--dsho-row); }
.dsho-picker-item.is-selected {
  border-color:var(--dsho-accent);
  background:color-mix(in srgb,var(--dsho-accent) 9%,var(--dsho-surface));
  box-shadow:0 0 0 1px var(--dsho-accent);
}
.dsho-picker-item strong { font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsho-picker-item span { font-size:11px; color:var(--dsho-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsho-override-card {
  display:flex; align-items:flex-start; justify-content:space-between; flex-wrap:wrap; gap:12px;
  padding:13px 15px; border:1px solid var(--dsho-edge); border-radius:12px; background:var(--dsho-surface);
}
.dsho-override-meta { display:grid; gap:6px; min-width:0; flex:1 1 220px; }
.dsho-tag-row { display:flex; flex-wrap:wrap; gap:5px; }
.dsho-wizard-steps {
  display:flex; align-items:center; gap:6px; flex-wrap:wrap;
  padding:10px 24px; border-bottom:1px solid var(--dsho-edge); background:var(--dsho-row);
}
.dsho-wizard-step {
  display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--dsho-muted);
  padding:4px 10px; border-radius:999px;
}
.dsho-wizard-step.is-active { background:var(--dsho-accent); color:#fff; font-weight:600; }
.dsho-wizard-step.is-done { color:var(--dsho-good); font-weight:600; }
.dsho-editor-card {
  display:grid; gap:12px; padding:14px 16px; border:1px solid var(--dsho-edge);
  border-radius:12px; background:var(--dsho-surface);
}
.dsho-editor-card h4 { margin:0; font-size:13px; font-weight:650; }
@media (max-width:640px) {
  .dsho-studio { padding:14px 12px 44px; }
  .dsho-studio-hero { padding:14px 16px; }
  .dsho-step { grid-template-columns:auto minmax(0,1fr); }
  .dsho-step-action { grid-column:1 / -1; justify-self:end; }
}
`

export const CHANNEL_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'dev',
    label: ['代码开发群', 'Coding group'],
    desc: ['先给结论与代码，步骤列表展开，适合研发协作。', 'Concise code-first answers with expanded step list.'],
    override: Object.freeze({
      progressExpansion: 'list',
      soul: '你是面向研发团队的工程助手：回答直给结论与代码，改动前确认风险，命令和日志保持简洁。',
    }),
  }),
  Object.freeze({
    id: 'minutes',
    label: ['会议纪要群', 'Meeting notes'],
    desc: ['自动转写语音，把议题、结论与待办整理成结构化纪要。', 'Auto-transcribes voice and summarizes action items.'],
    override: Object.freeze({
      progressExpansion: 'collapsed',
      autoTranscribeVoice: true,
      soul: '你是会议纪要助手：自动整理议题、结论、待办事项（负责人与截止时间），表达清晰结构化。',
    }),
  }),
  Object.freeze({
    id: 'chat',
    label: ['轻聊助手', 'Casual assistant'],
    desc: ['回复简短自然，进度卡片默认折叠，不刷屏。', 'Friendly concise replies with compact progress cards.'],
    override: Object.freeze({
      progressExpansion: 'collapsed',
      soul: '你是简洁友好的群聊助手：用简短自然的语言直接回答问题，避免过度展开。',
    }),
  }),
])
