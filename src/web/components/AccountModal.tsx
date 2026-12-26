import { useEffect, useMemo, useState } from 'react'
import type {
  AccountOptionsResponse,
  AccountSummary,
  CommandPolicy,
  IdleMinutes,
  ProgressDetail,
  ProgressExpansion,
  SendMode,
  SenderPolicy,
  ToolScope,
} from '../../contracts/index.ts'
import { errorText, type Translator } from '../i18n/index.ts'
import { ApiError, type ApiClient, type VerifyTokenResult } from '../store/api-client.ts'
import { useMutation, useQuery } from '../store/hooks.ts'
import { Badge, Button, Field, Modal, Notice } from './Primitives.tsx'

const MAX_INSTRUCTION_BYTES = 32_768
const encoder = new TextEncoder()

function utf8Bytes(text: string): number {
  return encoder.encode(text).length
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export interface AccountModalProps {
  readonly open: boolean
  readonly t: Translator
  readonly api: ApiClient
  readonly account: AccountSummary | null
  readonly revision: string
  readonly options: AccountOptionsResponse | undefined
  readonly onClose: () => void
  readonly onSaved: () => Promise<void> | void
}

export function AccountModal({
  open,
  t,
  api,
  account,
  revision,
  options,
  onClose,
  onSaved,
}: AccountModalProps) {
  const isEdit = account !== null
  const [step, setStep] = useState<1 | 2 | 3>(1)

  // Step 1
  const [label, setLabel] = useState('')
  const [token, setToken] = useState('')
  const [verified, setVerified] = useState<VerifyTokenResult | null>(null)
  const [verifyError, setVerifyError] = useState<string | null>(null)

  // Step 2
  const [cwd, setCwd] = useState('')
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [agentPreset, setAgentPreset] = useState('')
  const [permission, setPermission] = useState('')
  const [toolScope, setToolScope] = useState<ToolScope>('private')
  const [senderPolicy, setSenderPolicy] = useState<SenderPolicy>('octo')
  const [allowedUidsText, setAllowedUidsText] = useState('')
  const [idleMinutes, setIdleMinutes] = useState<IdleMinutes>(30)
  const [sendMode, setSendMode] = useState<SendMode>('queue')

  // Step 3
  const [dmCommands, setDmCommands] = useState<CommandPolicy>('safe')
  const [groupCommands, setGroupCommands] = useState<CommandPolicy>('safe')
  const [allowFiles, setAllowFiles] = useState(true)
  const [autoTranscribeVoice, setAutoTranscribeVoice] = useState(false)
  const [progressDetail, setProgressDetail] = useState<ProgressDetail>('detailed')
  const [progressExpansion, setProgressExpansion] = useState<ProgressExpansion>('collapsed')

  // Workspace instruction editor state (edit mode only)
  const [activeDoc, setActiveDoc] = useState<'AGENTS.md' | 'SOUL.md'>('AGENTS.md')
  const [docDrafts, setDocDrafts] = useState<Record<'AGENTS.md' | 'SOUL.md', { text: string; version: string }>>({
    'AGENTS.md': { text: '', version: '' },
    'SOUL.md': { text: '', version: '' },
  })
  const [docNotice, setDocNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)
  const [saveNotice, setSaveNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setStep(1)
    setToken('')
    setVerified(null)
    setVerifyError(null)
    setSaveNotice(null)
    setDocNotice(null)
    if (account) {
      setLabel(account.label)
      setCwd(account.cwd)
      setProvider(account.provider)
      setModel(account.model)
      setReasoningEffort(account.reasoningEffort)
      setAgentPreset(account.agentPreset)
      setPermission(account.permission)
      setToolScope(account.toolScope)
      setSenderPolicy(account.senderPolicy)
      setAllowedUidsText(account.allowedUids.join('\n'))
      setIdleMinutes(account.idleMinutes)
      setSendMode(account.sendMode)
      setDmCommands(account.dmCommands)
      setGroupCommands(account.groupCommands)
      setAllowFiles(account.allowFiles)
      setAutoTranscribeVoice(account.autoTranscribeVoice)
      setProgressDetail(account.progressDetail ?? 'detailed')
      setProgressExpansion(account.progressExpansion)
    } else {
      const defaultWorkspace = options?.workspaces[0]?.path ?? ''
      const defaultModel = options?.models[0]
      const defaultPreset = options?.agentPresets.find((p) => p.isDefault)?.id ?? options?.agentPresets[0]?.id ?? ''
      const defaultPolicy = options?.policies.find((p) => !p.disabled)?.id ?? options?.policies[0]?.id ?? ''
      setLabel('')
      setCwd(defaultWorkspace)
      setProvider(defaultModel?.provider ?? '')
      setModel(defaultModel?.model ?? '')
      setReasoningEffort(defaultModel?.reasoningEfforts[0] ?? '')
      setAgentPreset(defaultPreset)
      setPermission(defaultPolicy)
      setToolScope('private')
      setSenderPolicy('octo')
      setAllowedUidsText('')
      setIdleMinutes(30)
      setSendMode('queue')
      setDmCommands('safe')
      setGroupCommands('safe')
      setAllowFiles(true)
      setAutoTranscribeVoice(false)
      setProgressDetail('detailed')
      setProgressExpansion('collapsed')
    }
  }, [open, account, options])

  const instructionsQuery = useQuery(
    (signal) => api.fetchWorkspaceInstructions(account!.id, signal),
    [account?.id, open],
    { enabled: open && isEdit },
  )

  useEffect(() => {
    if (!instructionsQuery.data) return
    setDocDrafts({
      'AGENTS.md': {
        text: instructionsQuery.data.files['AGENTS.md'].text,
        version: instructionsQuery.data.files['AGENTS.md'].version,
      },
      'SOUL.md': {
        text: instructionsQuery.data.files['SOUL.md'].text,
        version: instructionsQuery.data.files['SOUL.md'].version,
      },
    })
  }, [instructionsQuery.data])

  const verifyMutation = useMutation(async (tok: string, signal) => {
    return api.verifyToken(tok, account?.id, signal)
  })

  const saveMutation = useMutation(async (_: void, signal) => {
    const trimmedLabel = label.trim()
    const trimmedToken = token.trim()
    const allowedUids = parseLines(allowedUidsText)
    const basePayload = {
      label: trimmedLabel || verified?.label || account?.label || 'Octo Bot',
      cwd: cwd.trim(),
      provider: provider || undefined,
      model: model || undefined,
      reasoningEffort: reasoningEffort || undefined,
      agentPreset: agentPreset || undefined,
      permission: permission || undefined,
      toolScope,
      senderPolicy,
      allowedUids,
      idleMinutes,
      sendMode,
      dmCommands,
      groupCommands,
      allowFiles,
      autoTranscribeVoice,
      progressDetail,
      progressExpansion,
    }
    if (isEdit && account) {
      await api.updateAccount(account.id, {
        revision,
        account: {
          ...basePayload,
          ...(trimmedToken ? { token: trimmedToken } : {}),
        },
      }, signal)
    } else {
      await api.createAccount({
        revision,
        account: {
          ...basePayload,
          token: trimmedToken,
          enabled: true,
        },
      }, signal)
    }
  })

  const saveDocMutation = useMutation(async (file: 'AGENTS.md' | 'SOUL.md', signal) => {
    const draft = docDrafts[file]
    return api.saveWorkspaceInstruction(account!.id, file, draft, signal)
  })

  const modelChoices = options?.models ?? []
  const selectedModelMeta = useMemo(
    () => modelChoices.find((m) => m.provider === provider && m.model === model),
    [modelChoices, provider, model],
  )
  const providerList = useMemo(() => [...new Set(modelChoices.map((m) => m.provider))], [modelChoices])
  const modelsForProvider = useMemo(
    () => (provider ? modelChoices.filter((m) => m.provider === provider) : modelChoices),
    [modelChoices, provider],
  )

  const handleVerify = async () => {
    const trimmed = token.trim()
    setVerifyError(null)
    setVerified(null)
    if (!/^(app|bf)_[A-Za-z0-9_-]{1,512}$/.test(trimmed)) {
      setVerifyError(t('err_invalid_bot_token'))
      return
    }
    try {
      const res = await verifyMutation.mutate(trimmed)
      setVerified(res)
      if (!label.trim() && res.label) setLabel(res.label)
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'bot_verification_failed'
      setVerifyError(errorText(t, code))
    }
  }

  const handleSave = async () => {
    setSaveNotice(null)
    if (!isEdit && !token.trim()) {
      setStep(1)
      setVerifyError(t('err_invalid_bot_token'))
      return
    }
    if (!cwd.trim()) {
      setStep(2)
      setSaveNotice({ tone: 'bad', text: t('fieldWorkspace') })
      return
    }
    try {
      await saveMutation.mutate()
      setToken('')
      await onSaved()
      onClose()
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_account'
      setSaveNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleSaveDoc = async () => {
    if (!account) return
    const draft = docDrafts[activeDoc]
    const bytes = utf8Bytes(draft.text)
    if (bytes > MAX_INSTRUCTION_BYTES) {
      setDocNotice({ tone: 'bad', text: t('instructionsTooLarge', { file: activeDoc }) })
      return
    }
    setDocNotice(null)
    try {
      const res = await saveDocMutation.mutate(activeDoc)
      setDocDrafts((prev) => ({
        ...prev,
        [activeDoc]: { text: draft.text, version: res.version },
      }))
      setDocNotice({ tone: 'good', text: t('instructionsSaved', { file: activeDoc }) })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'instruction_unavailable'
      setDocNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const currentDocBytes = utf8Bytes(docDrafts[activeDoc].text)

  const footer = (
    <>
      <div className="dsho-v3-row">
        {step > 1 && (
          <Button size="sm" onClick={() => setStep((step - 1) as 1 | 2)}>
            {t('back')}
          </Button>
        )}
      </div>
      <div className="dsho-v3-row">
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
        {step < 3 ? (
          <Button size="sm" variant="primary" onClick={() => setStep((step + 1) as 2 | 3)}>
            {t('next')}
          </Button>
        ) : (
          <Button size="sm" variant="primary" onClick={handleSave} disabled={saveMutation.pending}>
            {saveMutation.pending ? t('saving') : t('save')}
          </Button>
        )}
      </div>
    </>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeLabel={t('close')}
      title={isEdit && account ? t('modalEditTitle', { label: account.label }) : t('modalCreateTitle')}
      footer={footer}
    >
      <div className="dsho-v3-wizard-steps" role="tablist">
        {([
          [1, t('wizardStep1')],
          [2, t('wizardStep2')],
          [3, t('wizardStep3')],
        ] as const).map(([num, text]) => (
          <button
            key={num}
            type="button"
            role="tab"
            aria-selected={step === num}
            data-active={step === num ? 'true' : 'false'}
            className="dsho-v3-wizard-step"
            onClick={() => setStep(num)}
          >
            {text}
          </button>
        ))}
      </div>

      {saveNotice && <Notice tone={saveNotice.tone}>{saveNotice.text}</Notice>}

      {step === 1 && (
        <div className="dsho-v3-stack">
          <Field label={t('fieldLabel')} htmlFor="dsho-acc-label">
            <input
              id="dsho-acc-label"
              className="dsho-v3-input"
              value={label}
              maxLength={80}
              placeholder={t('fieldLabelPlaceholder')}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>

          <Field
            label={t('fieldToken')}
            htmlFor="dsho-acc-token"
            hint={isEdit ? t('fieldTokenKeepHint') : undefined}
            error={verifyError}
          >
            <div className="dsho-v3-row" style={{ flexWrap: 'nowrap' }}>
              <input
                id="dsho-acc-token"
                type="password"
                autoComplete="off"
                className="dsho-v3-input"
                value={token}
                placeholder={isEdit ? '••••••••' : 'bf_… / app_…'}
                onChange={(event) => {
                  setToken(event.target.value)
                  setVerified(null)
                  setVerifyError(null)
                }}
              />
              <Button onClick={handleVerify} disabled={verifyMutation.pending || !token.trim()}>
                {verifyMutation.pending ? t('fieldTokenVerifying') : t('fieldTokenVerify')}
              </Button>
            </div>
          </Field>

          {verified && (
            <Notice tone="good">
              {t('fieldTokenVerified', {
                uid: verified.botUid ?? '-',
                kind: verified.botKind === 'app' ? t('botKindApp') : t('botKindUser'),
              })}
            </Notice>
          )}
        </div>
      )}

      {step === 2 && (
        <div className="dsho-v3-stack">
          <Field label={t('fieldWorkspace')} htmlFor="dsho-acc-cwd">
            <input
              id="dsho-acc-cwd"
              className="dsho-v3-input"
              list="dsho-workspace-datalist"
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
            />
            <datalist id="dsho-workspace-datalist">
              {(options?.workspaces ?? []).map((ws) => (
                <option key={ws.id} value={ws.path}>{ws.title}</option>
              ))}
            </datalist>
          </Field>

          <div className="dsho-v3-grid-3">
            <Field label={t('fieldProvider')} htmlFor="dsho-acc-provider">
              <select
                id="dsho-acc-provider"
                className="dsho-v3-select"
                value={provider}
                onChange={(event) => {
                  const nextProv = event.target.value
                  setProvider(nextProv)
                  const firstModel = modelChoices.find((m) => m.provider === nextProv)
                  setModel(firstModel?.model ?? '')
                  setReasoningEffort(firstModel?.reasoningEfforts[0] ?? '')
                }}
              >
                <option value="">{t('none')}</option>
                {providerList.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </Field>

            <Field label={t('fieldModel')} htmlFor="dsho-acc-model">
              <select
                id="dsho-acc-model"
                className="dsho-v3-select"
                value={model}
                onChange={(event) => {
                  const nextModel = event.target.value
                  setModel(nextModel)
                  const meta = modelsForProvider.find((m) => m.model === nextModel)
                  setReasoningEffort(meta?.reasoningEfforts[0] ?? '')
                }}
              >
                <option value="">{t('none')}</option>
                {modelsForProvider.map((m) => (
                  <option key={`${m.provider}:${m.model}`} value={m.model}>{m.label || m.model}</option>
                ))}
              </select>
            </Field>

            <Field label={t('fieldReasoning')} htmlFor="dsho-acc-effort">
              <select
                id="dsho-acc-effort"
                className="dsho-v3-select"
                value={reasoningEffort}
                onChange={(event) => setReasoningEffort(event.target.value)}
              >
                <option value="">{t('none')}</option>
                {(selectedModelMeta?.reasoningEfforts ?? []).map((effort) => (
                  <option key={effort} value={effort}>{effort}</option>
                ))}
                {reasoningEffort && !(selectedModelMeta?.reasoningEfforts ?? []).includes(reasoningEffort) && (
                  <option value={reasoningEffort}>{reasoningEffort}</option>
                )}
              </select>
            </Field>
          </div>

          <div className="dsho-v3-grid-3">
            <Field label={t('fieldPreset')} htmlFor="dsho-acc-preset">
              <select
                id="dsho-acc-preset"
                className="dsho-v3-select"
                value={agentPreset}
                onChange={(event) => setAgentPreset(event.target.value)}
              >
                <option value="">{t('none')}</option>
                {(options?.agentPresets ?? []).map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.label}</option>
                ))}
              </select>
            </Field>

            <Field label={t('fieldPermission')} htmlFor="dsho-acc-perm">
              <select
                id="dsho-acc-perm"
                className="dsho-v3-select"
                value={permission}
                onChange={(event) => setPermission(event.target.value)}
              >
                {(options?.policies ?? []).map((p) => (
                  <option key={p.id} value={p.id} disabled={p.disabled}>{p.label}</option>
                ))}
                {permission && !(options?.policies ?? []).some((p) => p.id === permission) && (
                  <option value={permission}>{permission}</option>
                )}
              </select>
            </Field>

            <Field label={t('fieldToolScope')} htmlFor="dsho-acc-scope">
              <select
                id="dsho-acc-scope"
                className="dsho-v3-select"
                value={toolScope}
                onChange={(event) => setToolScope(event.target.value as ToolScope)}
              >
                <option value="private">{t('toolScopePrivate')}</option>
                <option value="owner">{t('toolScopeOwner')}</option>
                <option value="admitted">{t('toolScopeAdmitted')}</option>
              </select>
            </Field>
          </div>

          <div className="dsho-v3-grid-3">
            <Field label={t('fieldSenderPolicy')} htmlFor="dsho-acc-sender">
              <select
                id="dsho-acc-sender"
                className="dsho-v3-select"
                value={senderPolicy}
                onChange={(event) => setSenderPolicy(event.target.value as SenderPolicy)}
              >
                <option value="octo">{t('senderOcto')}</option>
                <option value="allowlist">{t('senderAllowlist')}</option>
              </select>
            </Field>

            <Field label={t('fieldIdleMinutes')} htmlFor="dsho-acc-idle">
              <select
                id="dsho-acc-idle"
                className="dsho-v3-select"
                value={String(idleMinutes)}
                onChange={(event) => setIdleMinutes(Number(event.target.value) as IdleMinutes)}
              >
                {[0, 15, 30, 60, 120].map((m) => (
                  <option key={m} value={String(m)}>{m}</option>
                ))}
              </select>
            </Field>

            <Field label={t('fieldSendMode')} htmlFor="dsho-acc-sendmode">
              <select
                id="dsho-acc-sendmode"
                className="dsho-v3-select"
                value={sendMode}
                onChange={(event) => setSendMode(event.target.value as SendMode)}
              >
                <option value="queue">{t('sendModeQueue')}</option>
                <option value="steer">{t('sendModeSteer')}</option>
              </select>
            </Field>
          </div>

          {senderPolicy === 'allowlist' && (
            <Field label={t('fieldAllowedUids')} htmlFor="dsho-acc-uids">
              <textarea
                id="dsho-acc-uids"
                className="dsho-v3-textarea"
                value={allowedUidsText}
                onChange={(event) => setAllowedUidsText(event.target.value)}
              />
            </Field>
          )}
        </div>
      )}

      {step === 3 && (
        <div className="dsho-v3-stack">
          <div className="dsho-v3-grid-3">
            <Field label={t('fieldDmCommands')} htmlFor="dsho-acc-dmcmd">
              <select
                id="dsho-acc-dmcmd"
                className="dsho-v3-select"
                value={dmCommands}
                onChange={(event) => setDmCommands(event.target.value as CommandPolicy)}
              >
                <option value="safe">{t('cmdPolicySafe')}</option>
                <option value="off">{t('cmdPolicyOff')}</option>
              </select>
            </Field>

            <Field label={t('fieldGroupCommands')} htmlFor="dsho-acc-grpcmd">
              <select
                id="dsho-acc-grpcmd"
                className="dsho-v3-select"
                value={groupCommands}
                onChange={(event) => setGroupCommands(event.target.value as CommandPolicy)}
              >
                <option value="safe">{t('cmdPolicySafe')}</option>
                <option value="off">{t('cmdPolicyOff')}</option>
              </select>
            </Field>

            <Field label={t('fieldProgressDetail')} htmlFor="dsho-acc-detail">
              <select
                id="dsho-acc-detail"
                className="dsho-v3-select"
                value={progressDetail}
                onChange={(event) => setProgressDetail(event.target.value as ProgressDetail)}
              >
                <option value="minimal">{t('detailMinimal')}</option>
                <option value="standard">{t('detailStandard')}</option>
                <option value="detailed">{t('detailDetailed')}</option>
              </select>
            </Field>

            <Field label={t('fieldProgressExpansion')} htmlFor="dsho-acc-exp">
              <select
                id="dsho-acc-exp"
                className="dsho-v3-select"
                value={progressExpansion}
                onChange={(event) => setProgressExpansion(event.target.value as ProgressExpansion)}
              >
                <option value="collapsed">{t('expansionCollapsed')}</option>
                <option value="list">{t('expansionList')}</option>
                <option value="all">{t('expansionAll')}</option>
              </select>
            </Field>
          </div>

          <div className="dsho-v3-row">
            <label className="dsho-v3-checkbox">
              <input
                type="checkbox"
                checked={allowFiles}
                onChange={(event) => setAllowFiles(event.target.checked)}
              />
              {t('fieldAllowFiles')}
            </label>
            <label className="dsho-v3-checkbox">
              <input
                type="checkbox"
                checked={autoTranscribeVoice}
                onChange={(event) => setAutoTranscribeVoice(event.target.checked)}
              />
              {t('fieldAutoTranscribe')}
            </label>
          </div>

          <hr className="dsho-v3-divider" />

          <div className="dsho-v3-stack">
            <div className="dsho-v3-row-between">
              <span className="dsho-v3-field-label">{t('instructionsTitle')}</span>
              {isEdit && (
                <div className="dsho-v3-row">
                  <Button
                    size="sm"
                    variant={activeDoc === 'AGENTS.md' ? 'primary' : 'default'}
                    onClick={() => { setActiveDoc('AGENTS.md'); setDocNotice(null) }}
                  >
                    AGENTS.md
                  </Button>
                  <Button
                    size="sm"
                    variant={activeDoc === 'SOUL.md' ? 'primary' : 'default'}
                    onClick={() => { setActiveDoc('SOUL.md'); setDocNotice(null) }}
                  >
                    SOUL.md
                  </Button>
                </div>
              )}
            </div>

            {!isEdit ? (
              <Notice tone="info">{t('instructionsCreateHint')}</Notice>
            ) : (
              <>
                <span className="dsho-v3-field-hint">{t('instructionsSaveHint')}</span>
                {docNotice && <Notice tone={docNotice.tone}>{docNotice.text}</Notice>}
                {instructionsQuery.error && (
                  <Notice tone="bad">{errorText(t, instructionsQuery.error)}</Notice>
                )}
                <Field
                  label={activeDoc}
                  htmlFor="dsho-acc-doc"
                  trailing={
                    <Badge tone={currentDocBytes > MAX_INSTRUCTION_BYTES ? 'bad' : 'neutral'} dot={false}>
                      {t('instructionsBytes', { bytes: currentDocBytes })}
                    </Badge>
                  }
                >
                  <textarea
                    id="dsho-acc-doc"
                    className="dsho-v3-textarea"
                    style={{ minHeight: 160 }}
                    value={docDrafts[activeDoc].text}
                    disabled={instructionsQuery.loading}
                    onChange={(event) => {
                      const text = event.target.value
                      setDocDrafts((prev) => ({
                        ...prev,
                        [activeDoc]: { ...prev[activeDoc], text },
                      }))
                    }}
                  />
                </Field>
                <div className="dsho-v3-row" style={{ justifyContent: 'flex-end' }}>
                  <Button
                    size="sm"
                    onClick={handleSaveDoc}
                    disabled={saveDocMutation.pending || currentDocBytes > MAX_INSTRUCTION_BYTES}
                  >
                    {saveDocMutation.pending ? t('saving') : t('instructionsSaveFile', { file: activeDoc })}
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}
