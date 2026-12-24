import { HEADERS, JSON_HEADERS, Notice, makeTr } from './ui-kit.js'

const REPO = 'https://github.com/Mininglamp-OSS/octo-cli'
const MANUAL = {
  npm: 'npm install -g @mininglamp-oss/octo-cli',
  pnpm: 'pnpm add -g @mininglamp-oss/octo-cli',
  bun: 'bun install -g @mininglamp-oss/octo-cli',
  go: 'go install github.com/Mininglamp-OSS/octo-cli/cmd/octo-cli@latest',
}

const dict = {
  title: ['Octo CLI 工具', 'Octo CLI'],
  subtitle: ['安装后，你的 DSH 机器人就能读写 Octo 文档、网盘、Loop 任务和邮件。', 'Once installed, your DSH bot can use Octo Docs, Drive, Loop tasks and Mail.'],
  installed: ['已安装', 'Installed'],
  missing: ['尚未安装', 'Not installed'],
  installBtn: ['一键从 GitHub 安装', 'Install from GitHub'],
  updateBtn: ['检查并更新', 'Check for updates'],
  installing: ['正在从 GitHub 下载并校验官方程序，约需几秒…', 'Downloading and verifying official release from GitHub…'],
  recheck: ['重新检测', 'Re-check'],
  checking: ['检测中…', 'Checking…'],
  installOk: ['Octo CLI 已安装并验证通过，可以直接使用。', 'Octo CLI installed and verified.'],
  applyTitle: ['给机器人启用', 'Enable for your bot'],
  applyHint: ['自动把使用说明写入当前选中 Bot 的工作区 AGENTS.md（不会覆盖你原有内容）。', 'Adds usage guidance to the selected bot’s workspace AGENTS.md without overwriting your text.'],
  applyBtn: ['一键写入当前 Bot 工作区', 'Enable in selected bot workspace'],
  applying: ['写入中…', 'Applying…'],
  applyOk: ['已写入工作区 AGENTS.md，机器人下次对话即可生效。', 'Saved to workspace AGENTS.md.'],
  capsTitle: ['安装后能做什么', 'What it unlocks'],
  manualTitle: ['手动安装命令（npm / pnpm / Go / GitHub 下载）', 'Manual install commands'],
  advancedTitle: ['高级：自定义并复制说明文件（SKILL.md / AGENTS.md）', 'Advanced: Custom workspace snippets'],
  copy: ['复制', 'Copy'],
  copied: ['已复制', 'Copied'],
  copyFail: ['请手动选中复制。', 'Please copy manually.'],
  generate: ['生成说明', 'Generate'],
  err_install: ['自动安装失败，请展开下方「手动安装命令」或检查网络后重试。', 'Auto-install failed. Expand manual commands below or retry.'],
  err_status: ['检测失败，请重试。', 'Check failed. Please retry.'],
  err_apply: ['写入工作区失败，请先在「机器人与规则」中添加并选择 Bot。', 'Failed to apply. Add and select a bot first.'],
  err_checksum: ['校验官方文件哈希失败，已中止安装以确保安全。', 'Checksum verification failed; installation aborted.'],
  err_platform: ['当前系统暂不支持一键安装，请使用下方手动命令。', 'One-click install is unavailable for this platform.'],
  managedTag: ['由插件托管', 'Managed by plugin'],
  systemTag: ['系统已安装', 'System PATH'],
}

const css = `
.dsho-eco { display:grid; gap:12px; min-width:0; }
.dsho-eco details > summary { cursor:pointer; font-size:13px; font-weight:560; }
.dsho-eco pre { margin:6px 0 0; padding:10px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:8px; background:var(--dsho-row,#f3f5f8); font-size:12px; overflow-x:auto; }
.dsho-eco-caps { display:flex; flex-wrap:wrap; gap:6px; margin:0; padding:0; list-style:none; }
.dsho-eco-caps li { padding:4px 9px; border-radius:7px; background:var(--dsho-row,#f3f5f8); font-size:12px; }
.dsho-eco textarea { box-sizing:border-box; width:100%; min-height:160px; padding:10px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:8px; background:var(--dsho-row,#f3f5f8); color:inherit; font-family:ui-monospace,Consolas,monospace; font-size:12px; }
`

export function createEcoView(React, { Button }) {
  const { createElement: h, useEffect, useRef, useState } = React
  return function EcoView({ request, account, lang = 'zh' }) {
    const tr = makeTr(dict, lang)
    const alive = useRef(true)
    const [status, setStatus] = useState(null)
    const [busy, setBusy] = useState('')
    const [notice, setNotice] = useState(null)
    const [method, setMethod] = useState('npm')
    const [kind, setKind] = useState('skill')
    const [snippet, setSnippet] = useState('')

    const loadStatus = async () => {
      setBusy('check'); setNotice(null)
      try {
        const res = await request('/eco/cli-status', { method: 'GET', headers: HEADERS })
        if (alive.current) setStatus(res)
      } catch {
        if (alive.current) setNotice({ error: true, text: tr('err_status') })
      } finally { if (alive.current) setBusy('') }
    }
    useEffect(() => { alive.current = true; void loadStatus(); return () => { alive.current = false } }, [])

    const install = async () => {
      if (busy) return
      setBusy('install'); setNotice({ error: false, text: tr('installing') })
      try {
        const res = await request('/eco/install', { method: 'POST', headers: JSON_HEADERS, body: '{}' })
        if (!alive.current) return
        setStatus(res)
        setNotice({ error: false, text: `${tr('installOk')}${res?.version ? ` (v${res.version})` : ''}` })
      } catch (err) {
        if (!alive.current) return
        const code = err?.message
        const text = code === 'checksum_mismatch' ? tr('err_checksum')
          : code === 'unsupported_platform' ? tr('err_platform') : tr('err_install')
        setNotice({ error: true, text })
      } finally { if (alive.current) setBusy('') }
    }

    const applyWorkspace = async () => {
      if (busy || !account?.id) return
      setBusy('apply'); setNotice(null)
      try {
        await request('/eco/apply-workspace', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ accountId: account.id }) })
        if (alive.current) setNotice({ error: false, text: tr('applyOk') })
      } catch {
        if (alive.current) setNotice({ error: true, text: tr('err_apply') })
      } finally { if (alive.current) setBusy('') }
    }

    const generate = async () => {
      setBusy('gen'); setNotice(null)
      try {
        const res = await request('/eco/skill-snippet', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ kind }) })
        if (alive.current) setSnippet(typeof res?.snippet === 'string' ? res.snippet : '')
      } catch {
        if (alive.current) setNotice({ error: true, text: tr('err_status') })
      } finally { if (alive.current) setBusy('') }
    }

    const copy = async text => {
      try { await navigator.clipboard.writeText(text); setNotice({ error: false, text: tr('copied') }) }
      catch { setNotice({ error: true, text: tr('copyFail') }) }
    }

    const ok = status?.available === true
    const domains = Array.isArray(status?.domains) ? status.domains : []

    return h('section', { className: 'dsho-eco', 'aria-label': tr('title') },
      h('style', null, css),
      h('div', { className: 'dsho-card dsho-panel' },
        h('div', { className: 'dsho-head' },
          h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('subtitle'))),
          status && h('span', { className: 'dsho-badge ' + (ok ? 'dsho-good' : 'dsho-busy') },
            ok ? `${tr('installed')}${status.version ? ` · v${status.version}` : ''}` : tr('missing'))),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'button', variant: ok ? 'outline' : 'primary', size: 'sm', disabled: !!busy, onClick: install },
            busy === 'install' ? tr('installing') : ok ? tr('updateBtn') : tr('installBtn')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy, onClick: loadStatus },
            busy === 'check' ? tr('checking') : tr('recheck')),
          ok && h('span', { className: 'dsho-muted' }, status.managed ? tr('managedTag') : tr('systemTag'))),
        Notice(React, notice),
        domains.length > 0 && h('div', { className: 'dsho-panel' },
          h('span', { className: 'dsho-muted' }, tr('capsTitle')),
          h('ul', { className: 'dsho-eco-caps' }, ...domains.map(d =>
            h('li', { key: d.id }, lang === 'zh' ? (d.labelZh || d.name) : d.name))))),
      ok && account?.id && h('div', { className: 'dsho-card dsho-panel' },
        h('div', { className: 'dsho-head' },
          h('div', null, h('h3', null, tr('applyTitle')), h('p', { className: 'dsho-muted' }, tr('applyHint'))),
          h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: !!busy, onClick: applyWorkspace },
            busy === 'apply' ? tr('applying') : tr('applyBtn')))),
      h('details', { className: 'dsho-card' },
        h('summary', null, tr('manualTitle')),
        h('div', { className: 'dsho-panel', style: { marginTop: 10 } },
          h('div', { className: 'dsho-account-buttons' },
            ...Object.keys(MANUAL).map(m => h(Button, { key: m, type: 'button', size: 'sm', variant: method === m ? 'primary' : 'outline', onClick: () => setMethod(m) }, m)),
            h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => copy(MANUAL[method]) }, tr('copy')),
            h('a', { href: REPO + '/releases', target: '_blank', rel: 'noopener noreferrer', className: 'dsho-muted' }, 'GitHub Releases')),
          h('pre', null, h('code', null, MANUAL[method])))),
      h('details', { className: 'dsho-card' },
        h('summary', null, tr('advancedTitle')),
        h('div', { className: 'dsho-panel', style: { marginTop: 10 } },
          h('div', { className: 'dsho-account-buttons' },
            h(Button, { type: 'button', size: 'sm', variant: kind === 'skill' ? 'primary' : 'outline', onClick: () => setKind('skill') }, 'SKILL.md'),
            h(Button, { type: 'button', size: 'sm', variant: kind === 'agents' ? 'primary' : 'outline', onClick: () => setKind('agents') }, 'AGENTS.md'),
            h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: !!busy, onClick: generate }, tr('generate')),
            snippet && h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => copy(snippet) }, tr('copy'))),
          snippet && h('textarea', { readOnly: true, value: snippet }))))
  }
}
