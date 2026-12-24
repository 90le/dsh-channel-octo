// Both settings entry points edit the same two files. Each save is explicit
// and independent of profile settings and of the other file.
export function createWorkspaceInstructionEditor(React, { Button }) {
  const { createElement: h, useEffect, useId, useRef, useState } = React
  const headers = { 'x-dsh-octo-client': '1' }
  const names = ['AGENTS.md', 'SOUL.md']
  return function WorkspaceInstructions({ lang, request, accountId, assistantId, cwd, disabled }) {
    const zh = lang === 'zh'
    const tr = (cn, en) => zh ? cn : en
    const prefix = useId(), live = useRef(null)
    const [data, setData] = useState(null), [draft, setDraft] = useState({})
    const [busy, setBusy] = useState(''), [notice, setNotice] = useState(null)
    const url = accountId
      ? '/accounts/' + accountId + '/instructions'
      : '/assistants/' + assistantId + '/instructions'
    const hasTarget = Boolean(accountId || assistantId)
    const load = async (controller, name) => {
      setBusy('load'); setNotice(null)
      try {
        const result = await request(url, { headers, signal: controller.signal })
        if (controller.signal.aborted) return
        if (result.cwd !== cwd) throw new Error('instruction_changed')
        if (name) {
          setData(current => ({ ...current, files: { ...current.files, [name]: result.files[name] } }))
          setDraft(current => ({ ...current, [name]: result.files[name]?.text ?? '' }))
        } else {
          setData(result)
          setDraft(Object.fromEntries(names.map(key => [key, result.files[key]?.text ?? ''])))
        }
      } catch (error) {
        if (!controller.signal.aborted) setNotice({ error: true, text: error?.message === 'instruction_changed'
          ? tr('工作区已变更，请重新打开设置。', 'Workspace changed. Reopen settings.')
          : tr('无法读取工作区指令。', 'Could not read workspace instructions.') })
      } finally { if (!controller.signal.aborted) setBusy('') }
    }
    useEffect(() => {
      const controller = new AbortController()
      live.current = controller
      if (hasTarget && cwd && !disabled) void load(controller)
      return () => controller.abort()
    }, [accountId, assistantId, cwd, disabled])
    const save = async name => {
      const controller = live.current
      if (busy || !controller || controller.signal.aborted) return
      setBusy(name); setNotice(null)
      try {
        const saved = await request(url + '/' + name, { method: 'PUT', signal: controller.signal,
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd, revision: data.files[name].revision, text: draft[name] }) })
        if (controller.signal.aborted) return
        setData(current => ({ ...current, files: { ...current.files, [name]: saved } }))
        setDraft(current => ({ ...current, [name]: saved.text ?? '' }))
        setNotice({ text: name + tr(' 已保存到工作区。', ' saved to the workspace.') })
      } catch (error) {
        if (!controller.signal.aborted) setNotice({ error: true, text: error?.message === 'instruction_changed'
          ? tr('磁盘文件或工作区已变更。草稿已保留；请先备份草稿，再重新读取文件。', 'The file or workspace changed. Keep a copy of your draft before reloading.')
          : tr('未能保存。请检查工作区权限和文件格式。', 'Could not save. Check workspace access and file format.') })
      } finally { if (!controller.signal.aborted) setBusy('') }
    }
    const problems = {
      unsafe: tr('该路径不是可编辑的普通文件。', 'This path is not an editable regular file.'),
      'too-large': tr('文件超过 32 KiB，请在工作区编辑。', 'File exceeds 32 KiB. Edit it in the workspace.'),
      'invalid-text': tr('文件不是有效的 UTF-8 文本，请在工作区编辑。', 'File is not valid UTF-8 text. Edit it in the workspace.'),
      unavailable: tr('无法读取此文件。', 'This file could not be read.'),
    }
    return h('section', { className: 'dsho-account-section' },
      h('h3', null, tr('工作区指令', 'Workspace instructions')),
      !hasTarget || !cwd || disabled ? h('p', { className: 'dsho-muted' },
        tr('请先保存工作区设置，再编辑指令文件。', 'Save the workspace selection before editing its instruction files.'))
        : h(React.Fragment, null,
          h('p', { className: 'dsho-muted' }, tr('保存会直接写入：', 'Save writes directly to: '), h('code', null, cwd)),
          h('p', { className: 'dsho-muted' }, tr('共用此工作区的 Bot 会看到同一份文件。每个文件单独保存。',
            'Bots sharing this workspace see the same files. Save each file separately.')),
          !data && busy && h('p', { role: 'status' }, tr('正在读取文件…', 'Reading files…')),
          !data && !busy && notice && h(Button, { type: 'button', onClick: () => void load(live.current) }, tr('重试读取', 'Retry')),
          data && names.map(name => {
            const file = data.files[name], editable = !!file.revision
            const dirty = editable && draft[name] !== file.text
            const tooLarge = new TextEncoder().encode(draft[name] ?? '').length > 32768
            const id = prefix + name
            return h('div', { key: name, className: 'dsho-field' },
              h('label', { htmlFor: id }, name),
              h('p', { id: id + '-help', className: 'dsho-muted' }, name === 'AGENTS.md'
                ? tr('工作规范。由支持工作区指令的 DSH 预设加载（如标准模式）；Octo 不重复加载。',
                  'Work rules. Loaded by DSH presets with workspace instructions, such as Standard.')
                : tr('角色和表达方式。Octo 在每项新任务开始时读取。', 'Role and tone. Octo reads this file when a new task starts.')),
              editable ? h('textarea', { id, rows: 5, value: draft[name] ?? '', disabled: !!busy,
                'aria-describedby': id + '-help', placeholder: file.state === 'missing' ? tr('尚未创建', 'File does not exist yet') : '',
                onChange: event => setDraft(current => ({ ...current, [name]: event.target.value })) })
                : h('p', { role: 'status' }, problems[file.state] ?? problems.unavailable),
              tooLarge && h('p', { role: 'alert' }, tr('最多 32 KiB。', 'Maximum: 32 KiB.')),
              h('div', { className: 'dsho-tools' },
                editable && h(Button, { type: 'button', variant: 'outline',
                  disabled: !!busy || tooLarge || (!dirty && file.state !== 'missing'), onClick: () => void save(name) },
                  file.state === 'missing' ? tr('创建文件', 'Create file') : tr('保存文件', 'Save file')),
                h(Button, { type: 'button', variant: 'outline', disabled: !!busy, onClick: () => void load(live.current, name) },
                  dirty ? tr('舍弃草稿并重读', 'Discard draft and reload') : tr('重新读取', 'Reload'))),
              file.legacy && h('details', { className: 'dsho-account-help' },
                h('summary', null, tr('旧版附加指令（已归档）', 'Previous instructions (archived)')),
                h('p', { className: 'dsho-muted' }, tr('旧内容已保留。可手动复制需要的段落到工作区文件。',
                  'Previous text is preserved. Copy any portions you want into the workspace file.')),
                h('textarea', { readOnly: true, rows: 4, value: file.legacy, 'aria-label': name + tr(' 旧版指令', ' archived instructions') })))
          })),
      notice && h('p', { className: notice.error ? 'dsho-alert' : 'dsho-account-success', role: notice.error ? 'alert' : 'status' }, notice.text))
  }
}
