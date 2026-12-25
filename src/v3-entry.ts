/**
 * Phase 0 v3.0 server entry stub.
 * Replaced by full v3.0 Cordis plugin wiring in Phase 3.
 */
import { OFFICIAL_OCTO_API, API_ERROR_STATUS, type HostCapabilities } from './contracts/index.ts'

export const V3_CONTRACT_VERSION = '3.0.0-alpha.0'
export { OFFICIAL_OCTO_API, API_ERROR_STATUS }

export function probeHostCapabilities(ctx: { get?: (name: string) => unknown }): HostCapabilities {
  const get = (name: string): unknown => ctx.get?.(name)
  const connection = get('connection') as { admit?: unknown } | undefined
  const compaction = get('compaction') as { compactManual?: unknown; compactIfNeeded?: unknown } | undefined
  const stt = (get('speechToText') ?? get('speech')) as { transcribe?: unknown; recognize?: unknown } | undefined
  return {
    webServer: Boolean(get('webServer')),
    connectionAdmit: typeof connection?.admit === 'function',
    permissionPresets: Boolean(get('permissionPresets')),
    userQuestions: Boolean(get('userQuestions')),
    compaction: typeof compaction?.compactManual === 'function' || typeof compaction?.compactIfNeeded === 'function',
    speechToText: typeof stt?.transcribe === 'function' || typeof stt?.recognize === 'function',
    credentials: Boolean(get('credentials')),
    workspaceRegistry: Boolean(get('workspaceRegistry')),
    subagents: Boolean(get('subagents')),
    jobs: Boolean(get('jobs')),
    llm: Boolean(get('llm')),
    progressUpdates: Boolean(get('progressUpdates')),
  }
}
