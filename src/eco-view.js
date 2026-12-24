const captions = {
  title: ['Octo CLI 生态工作台', 'Octo CLI ecosystem workbench'],
  subtitle: ['只读检测本机 octo-cli 可用性、版本与 7 大能力域（绝不读取或显示任何令牌或凭据），并生成工作区编排片段。', 'Read-only check for local octo-cli availability, version and 7 domains (never reads or displays tokens or credentials), plus workspace snippet generator.'],
  recheck: ['重新检测 CLI', 'Re-check CLI'],
  checking: ['正在检测 octo-cli…', 'Checking octo-cli…'],
  available: ['已就绪', 'Available'],
  unavailable: ['未检测到', 'Not detected'],
  command: ['命令', 'Command'],
  version: ['版本', 'Version'],
  unknownVersion: ['未知版本', 'Unknown'],
  readOnly: ['只读检测 · 零密钥', 'Read-only · Zero secrets'],
  domainsTitle: ['7 大生态能力域', '7 ecosystem domains'],
  snippetTitle: ['工作区编排片段生成器', 'Workspace snippet generator'],
  kindSkill: ['SKILL.md 片段', 'SKILL.md snippet'],
  kindAgents: ['AGENTS.md 片段', 'AGENTS.md snippet'],
  generate: ['生成片段', 'Generate snippet'],
  generating: ['正在生成…', 'Generating…'],
  copy: ['复制片段', 'Copy snippet'],
  copied: ['已复制', 'Copied'],
  copyFailed: ['无法自动复制，请在文本框中手动复制。', 'Could not copy automatically. Copy manually from the box below.'],
  failed: ['请求失败，请稍后重试。', 'Request failed. Please try again.'],
  noDomains: ['暂无能力域目录。', 'Domain catalog unavailable.'],
}

const styles = `
.dsho-eco { display:grid; gap:14px; min-width:0; }
.dsho-eco-card { display:grid; gap:10px; padding:14px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:12px; min-width:0; }
.dsho-eco-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px 12px; }
.dsho-eco-domains { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr)); gap:8px; }
.dsho-eco-domain { display:grid; gap:4px; padding:10px 12px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:8px; font-size:12px; min-width:0; }
.dsho-eco-domain strong { font-size:13px; }
.dsho-eco-checks { display:flex; flex-wrap:wrap; gap:6px 12px; font-size:12px; }
.dsho-eco-checks label { display:flex; align-items:center; gap:5px; cursor:pointer; }
.dsho-eco-snippet { box-sizing:border-box; width:100%; min-height:200px; padding:10px 12px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:8px; background:var(--dsho-row,#f3f5f8); color:inherit; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; line-height:1.5; resize:vertical; }
`

export function createEcoView(React, { Button }) {
  const { createElement: h, useEffect, useRef, useState } = React
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]

  return function EcoView({ request, lang = 'zh' }) {
    const tr = talk(lang)
    const alive = useRef(true)
    const [status, setStatus] = useState(null)
    const [checking, setChecking] = useState(false)
    const [statusError, setStatusError] = useState('')
    const [kind, setKind] = useState('skill')
    const [selected, setSelected] = useState([])
    const [snippet, setSnippet] = useState('')
    const [generating, setGenerating] = useState(false)
    const [snippetNotice, setSnippetNotice] = useState(null)

    const loadStatus = async () => {
      if (checking) return
      setChecking(true)
      setStatusError('')
      try {
        const result = await request('/eco/cli-status', {
          method: 'GET',
          headers: { 'x-dsh-octo-client': '1' },
        })
        if (!alive.current) return
        setStatus(result)
        if (Array.isArray(result?.domains) && selected.length === 0) {
          setSelected(result.domains.map(d => d.id))
        }
      } catch (err) {
        if (alive.current) setStatusError(tr('failed') + (err?.message ? ` (${err.message})` : ''))
      } finally {
        if (alive.current) setChecking(false)
      }
    }

    useEffect(() => {
      alive.current = true
      void loadStatus()
      return () => { alive.current = false }
    }, [])

    const toggleDomain = id => {
      setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
    }

    const generate = async () => {
      if (generating) return
      setGenerating(true)
      setSnippetNotice(null)
      try {
        const result = await request('/eco/skill-snippet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-dsh-octo-client': '1' },
          body: JSON.stringify({ kind, includeDomains: selected }),
        })
        if (alive.current) setSnippet(typeof result?.snippet === 'string' ? result.snippet : '')
      } catch (err) {
        if (alive.current) setSnippetNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally {
        if (alive.current) setGenerating(false)
      }
    }

    const copy = async () => {
      if (!snippet) return
      try {
        await navigator.clipboard.writeText(snippet)
        setSnippetNotice({ error: false, text: tr('copied') })
      } catch {
        setSnippetNotice({ error: true, text: tr('copyFailed') })
      }
    }

    const domains = Array.isArray(status?.domains) ? status.domains : []
    return h('section', { className: 'dsho-eco', 'aria-label': tr('title') },
      h('style', null, styles),
      h('div', { className: 'dsho-eco-card' },
        h('div', { className: 'dsho-eco-row' },
          h('strong', null, tr('title')),
          h('span', { className: 'dsho-badge' }, tr('readOnly'))),
        h('p', { className: 'dsho-muted' }, tr('subtitle')),
        h('div', { className: 'dsho-eco-row' },
          status && h('span', { className: 'dsho-badge ' + (status.available ? 'dsho-good' : 'dsho-busy') },
            tr(status.available ? 'available' : 'unavailable')),
          status?.command && h('span', { className: 'dsho-muted' }, `${tr('command')}: ${status.command}`),
          status && h('span', { className: 'dsho-muted' }, `${tr('version')}: ${status.version || tr('unknownVersion')}`),
          status?.reason && h('span', { className: 'dsho-muted' }, status.reason),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: checking, onClick: loadStatus },
            tr(checking ? 'checking' : 'recheck'))),
        statusError && h('p', { role: 'alert', className: 'dsho-alert' }, statusError)),
      h('div', { className: 'dsho-eco-card' },
        h('strong', null, tr('domainsTitle')),
        domains.length > 0
          ? h('ul', { className: 'dsho-eco-domains' }, ...domains.map(domain =>
            h('li', { key: domain.id, className: 'dsho-eco-domain' },
              h('strong', null, `${domain.name} (${domain.skill})`),
              Array.isArray(domain.capabilities) && h('span', { className: 'dsho-muted' }, domain.capabilities.join(' · ')),
              domain.sideEffectNote && h('span', { className: 'dsho-muted' }, domain.sideEffectNote))))
          : h('p', { className: 'dsho-muted' }, tr('noDomains'))),
      h('div', { className: 'dsho-eco-card' },
        h('strong', null, tr('snippetTitle')),
        h('div', { className: 'dsho-eco-row' },
          h(Button, { type: 'button', variant: kind === 'skill' ? 'primary' : 'outline', size: 'sm',
            'aria-pressed': kind === 'skill', onClick: () => setKind('skill') }, tr('kindSkill')),
          h(Button, { type: 'button', variant: kind === 'agents' ? 'primary' : 'outline', size: 'sm',
            'aria-pressed': kind === 'agents', onClick: () => setKind('agents') }, tr('kindAgents')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: generating, onClick: generate },
            tr(generating ? 'generating' : 'generate')),
          snippet && h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: copy }, tr('copy'))),
        domains.length > 0 && h('div', { className: 'dsho-eco-checks' }, ...domains.map(domain =>
          h('label', { key: domain.id },
            h('input', { type: 'checkbox', checked: selected.includes(domain.id), onChange: () => toggleDomain(domain.id) }),
            domain.name))),
        snippetNotice && h('p', { role: snippetNotice.error ? 'alert' : 'status', className: snippetNotice.error ? 'dsho-alert' : 'dsho-account-success' }, snippetNotice.text),
        snippet && h('textarea', { className: 'dsho-eco-snippet', readOnly: true, value: snippet, 'aria-label': tr('snippetTitle') })))
  }
}
