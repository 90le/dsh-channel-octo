/**
 * Forward-compatible DSH Host capability contracts (>= 0.3.0, including 0.4.x+).
 * Uses runtime feature detection rather than hardcoded version caps.
 */

export interface HostCapabilities {
  readonly webServer: boolean
  readonly connectionAdmit: boolean
  readonly permissionPresets: boolean
  readonly userQuestions: boolean
  readonly compaction: boolean
  readonly speechToText: boolean
  readonly credentials: boolean
  readonly workspaceRegistry: boolean
  readonly subagents: boolean
  readonly jobs: boolean
  readonly llm: boolean
  readonly progressUpdates: boolean
}

export interface HostPrincipal {
  readonly kind?: string
  readonly id?: string
}

export interface HostPeer {
  readonly principal?: HostPrincipal
  readonly signal?: AbortSignal
}

export interface HostLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface DshRuntimeServices {
  get(name: string): unknown
  logger(name: string): HostLogger
  on(event: string, listener: (...args: unknown[]) => unknown, opts?: Record<string, unknown>): () => void
  inject?(services: readonly string[], callback: (ctx: DshRuntimeServices) => unknown): { dispose?(): unknown }
  effect?(fn: () => unknown, label?: string): void
  agents?: {
    get?(id: string): unknown
    list?(): unknown[]
    create(opts: Record<string, unknown>): Promise<{ agent: unknown; dispose(): Promise<void> }>
    resume(opts: Record<string, unknown>): Promise<{ agent: unknown; dispose(): Promise<void> }>
    isOwnedBy?(childId: string, parent: unknown): boolean
  }
  agentDefaultModel?: {
    currentSelection(): { provider?: string; model?: string; reasoningEffort?: string } | undefined
  }
  agentPresets?: {
    defaultId?: string
    mount(scoped: unknown, preset: string): Promise<void>
    composedPreset?(scoped: unknown): string | undefined
    list?(): Promise<Array<{ id?: string; name?: string; description?: string; order?: number; broken?: unknown }>>
    compositionInventory?(): Promise<Array<{ id?: string; presetId?: string; name?: string; label?: string; broken?: boolean; isDefault?: boolean }>>
  }
  sessions?: {
    flush(session: unknown): Promise<void>
  }
  tools?: {
    restrict?(rule: Record<string, unknown>): () => void
    guard?(fn: (exec: { name: string }) => string | undefined): () => void
    presentAs?(mode: string): () => void
  }
  systemPrompt?: {
    section?(spec: unknown): () => void
    context?(spec: unknown): () => void
  }
  webServer?: {
    protocol?: string
    register(spec: {
      kind: 'prefix'
      path: string
      handler: (req: unknown, res: unknown, peer?: HostPeer) => Promise<void> | void
    }): () => void
  }
}

export interface DshClientLocale {
  getSnapshot(): { active: string }
  subscribe(listener: () => void): () => void
}

export interface DshClientSessions {
  list: {
    getSnapshot(): { byId: Record<string, { title?: string; updatedAt?: number; retainedBy?: { mainView?: boolean } }>; ids: string[]; phase?: string }
    subscribe(listener: () => void): () => void
  }
  refresh(): Promise<void>
}

export interface DshClientWorkspaces {
  list?: {
    getSnapshot(): { items: Array<{ id?: string; workspaceId?: string; path?: string; sessionIds: string[] }>; archivedSessionIds?: string[]; pinnedSessionIds?: string[] }
    subscribe(listener: () => void): () => void
  }
}

export interface DshClientContext {
  locale: DshClientLocale
  sessions: DshClientSessions
  workspaces: DshClientWorkspaces
  uiWorkspace: { openSession(sessionId: string): void }
  slots: {
    inject(name: string, register: () => () => void): void
    register(meta: Record<string, unknown>, component: unknown): () => void
  }
  get?(name: string): unknown
}
