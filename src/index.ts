/**
 * dsh-channel-octo v3.0 Cordis plugin entry.
 * Wires BotSupervisor (application layer) + registerWeb (HTTP & Delta SSE gateway)
 * on DSH Web >= 0.3.0 (including 0.4.x+) with CLOSE_DEADLINE_MS = 4000 shutdown.
 */
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  API_ERROR_STATUS,
  CLOSE_DEADLINE_MS,
  OFFICIAL_OCTO_API,
  type DshRuntimeServices,
} from './contracts/index.ts'
import { registerWeb, type RegisterWebOptions } from './api/index.ts'
import { BotSupervisor, type BotSupervisorOptions } from './app/index.ts'
import { probeHostCapabilities } from './infra/dsh/index.ts'

export const name = 'dsh-channel-octo'
export const inject = [
  'agents',
  'agentDefaultModel',
  'agentPresets',
  'sessions',
  'tools',
  'systemPrompt',
] as const

export const V3_CONTRACT_VERSION = '3.0.0'

export {
  API_ERROR_STATUS,
  CLOSE_DEADLINE_MS,
  OFFICIAL_OCTO_API,
  BotSupervisor,
  registerWeb,
  probeHostCapabilities,
}

export interface PluginSettings {
  readonly stateDir?: string
  readonly dataDir?: string
  readonly binDir?: string
  readonly backupDir?: string
  readonly uiVersion?: string
  readonly canManage?: boolean
  readonly disableRealtime?: boolean
  readonly fetchImpl?: typeof fetch
  readonly credentials?: BotSupervisorOptions['credentials']
  readonly createDshHost?: BotSupervisorOptions['createDshHost']
  readonly createRuntimeDb?: BotSupervisorOptions['createRuntimeDb']
  readonly web?: RegisterWebOptions
}

export function resolvePluginDataDir(settings: PluginSettings = {}, env: NodeJS.ProcessEnv = process.env): string {
  const configured = settings.dataDir ?? settings.stateDir
  if (configured) return configured
  return join(env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'dsh-channel-octo')
}

export function apply(ctx: DshRuntimeServices, settings: PluginSettings = {}): void {
  const dataDir = resolvePluginDataDir(settings)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })

  const logger = ctx.logger(name)
  const supervisor = new BotSupervisor({
    dataDir,
    ctx,
    ...(settings.credentials ? { credentials: settings.credentials } : {}),
    ...(settings.binDir ? { binDir: settings.binDir } : {}),
    ...(settings.backupDir ? { backupDir: settings.backupDir } : {}),
    ...(settings.uiVersion ? { uiVersion: settings.uiVersion } : {}),
    ...(settings.canManage !== undefined ? { canManage: settings.canManage } : {}),
    ...(settings.disableRealtime !== undefined ? { disableRealtime: settings.disableRealtime } : {}),
    ...(settings.fetchImpl ? { fetchImpl: settings.fetchImpl } : {}),
    ...(settings.createDshHost ? { createDshHost: settings.createDshHost } : {}),
    ...(settings.createRuntimeDb ? { createRuntimeDb: settings.createRuntimeDb } : {}),
    log: (event) => logger.info(event),
  })

  // The host also emits this on ordinary disposal; BotSupervisor verifies session ownership.
  ctx.on('api-session/removed', (sessionId) => {
    if (typeof sessionId === 'string') {
      void supervisor.nativeSessionRemoved(sessionId).catch(() => {})
    }
  })

  ctx.inject?.(['webServer'], (web) => {
    if (typeof web.effect === 'function') {
      web.effect(() => registerWeb(web, supervisor, settings.web), 'dsh-channel-octo.web')
      return undefined
    }
    return registerWeb(web, supervisor, settings.web)
  })

  ctx.effect?.(() => {
    const boot = supervisor.start()
    return async () => {
      await boot.catch(() => {})
      await supervisor.stop(CLOSE_DEADLINE_MS)
    }
  }, 'dsh-channel-octo.accounts')
}
