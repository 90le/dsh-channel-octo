/**
 * Application service for Octo Eco CLI orchestration (status, updates, install,
 * batch AGENTS.md workspace sync, and skill snippet generation).
 */
import type { EcoCliStatus, EcoUpdateCheck } from '../contracts/index.ts'
import {
  applyEcoToWorkspace,
  checkOctoCliUpdate,
  detectOctoCli,
  generateEcoSkillSnippet,
  installOctoCli,
  type DetectOctoCliStatus,
  type ExecFn,
  type SnippetOptions,
} from '../infra/eco/index.ts'
import type { RegistryDb } from '../infra/sqlite/index.ts'
import { AppError, errorCodeOf } from './errors.ts'

export interface EcoServiceOptions {
  readonly binDir?: string
  readonly registry?: RegistryDb
  readonly resolveCwd?: (accountId: string) => string | null
  readonly fetchImpl?: typeof fetch
  readonly exec?: ExecFn
}

export interface BatchApplyEcoResult {
  readonly results: Array<{ accountId: string; ok: boolean; error?: string }>
}

function toEcoCliStatusDto(status: DetectOctoCliStatus): EcoCliStatus {
  return {
    available: status.available,
    version: status.version,
    binaryPath: status.binaryPath,
    managed: status.managed,
    domains: status.domains.map((domain) => ({
      id: domain.id,
      name: domain.name,
      labelZh: domain.labelZh,
    })),
  }
}

export class EcoService {
  readonly #binDir: string | undefined
  readonly #registry: RegistryDb | undefined
  readonly #resolveCwd: ((accountId: string) => string | null) | undefined
  readonly #fetchImpl: typeof fetch | undefined
  readonly #exec: ExecFn | undefined

  constructor(options: EcoServiceOptions = {}) {
    this.#binDir = options.binDir
    this.#registry = options.registry
    this.#resolveCwd = options.resolveCwd
    this.#fetchImpl = options.fetchImpl
    this.#exec = options.exec
  }

  ecoCliStatus(options: { readonly refresh?: boolean; readonly bypassCache?: boolean } = {}): EcoCliStatus {
    const raw = detectOctoCli({
      ...(this.#binDir ? { binDir: this.#binDir } : {}),
      ...(this.#exec ? { exec: this.#exec } : {}),
      bypassCache: options.refresh === true || options.bypassCache === true,
    })
    return toEcoCliStatusDto(raw)
  }

  async checkEcoCliUpdate(options: { readonly signal?: AbortSignal } = {}): Promise<EcoUpdateCheck> {
    const current = this.ecoCliStatus()
    try {
      const result = await checkOctoCliUpdate({
        currentVersion: current.version,
        ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      return {
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        updateAvailable: result.updateAvailable,
      }
    } catch (error) {
      throw new AppError(errorCodeOf(error, 'eco_unavailable'))
    }
  }

  async installEcoCli(options: { readonly signal?: AbortSignal } = {}): Promise<EcoCliStatus> {
    if (!this.#binDir) {
      throw new AppError('invalid_bin_dir', 'managed bin directory not configured')
    }
    try {
      const result = await installOctoCli({
        binDir: this.#binDir,
        ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
        ...(this.#exec ? { exec: this.#exec } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      return toEcoCliStatusDto(result)
    } catch (error) {
      throw new AppError(errorCodeOf(error, 'eco_unavailable'))
    }
  }

  applyEcoToWorkspaces(
    accountIds: string | readonly string[],
    statusOverride?: SnippetOptions,
  ): BatchApplyEcoResult {
    const ids = Array.isArray(accountIds) ? accountIds : [accountIds]
    const detected = statusOverride ?? this.ecoCliStatus()
    const results: Array<{ accountId: string; ok: boolean; error?: string }> = []

    for (const accountId of ids) {
      const cwd = this.#resolveCwd
        ? this.#resolveCwd(accountId)
        : (this.#registry?.getAccount(accountId)?.account.cwd ?? null)
      if (!cwd) {
        results.push({ accountId, ok: false, error: 'account_not_found' })
        continue
      }
      try {
        applyEcoToWorkspace(cwd, detected)
        results.push({ accountId, ok: true })
      } catch (error) {
        const code = error instanceof Error ? error.message : 'instruction_unavailable'
        results.push({ accountId, ok: false, error: code })
      }
    }

    return { results }
  }

  ecoSkillSnippet(options: SnippetOptions = {}): string {
    const status = options.available !== undefined || options.version !== undefined
      ? options
      : this.ecoCliStatus()
    return generateEcoSkillSnippet(status)
  }
}
