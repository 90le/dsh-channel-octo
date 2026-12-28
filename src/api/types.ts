/**
 * Strictly typed contracts for the v3 HTTP + Delta SSE gateway layer.
 * Uses only src/contracts/ DTOs so src/api compiles independently of src/app.
 */
import type {
  AccountCreateInput,
  AccountOptionsResponse,
  AccountRulesUpdate,
  AccountUpdateInput,
  ChannelListResponse,
  DoctorReport,
  EcoCliStatus,
  EcoUpdateCheck,
  HostPeer,
  OverridesResponse,
  OverviewResponse,
  ProactivePushRequest,
  ProactivePushResult,
  ProactiveRoute,
  ProactiveRoutesResponse,
  ReviewListResponse,
  ReviewListOptions,
  SaveOverrideInput,
  ServerEndpointInput,
  SseEvent,
  TelemetrySnapshot,
  UpgradeCheckResponse,
  WorkspaceInstructionsResponse,
} from '../contracts/index.ts'

export type MaybePromise<T> = T | Promise<T>

export interface HttpRequestLike {
  readonly method?: string
  readonly url?: string
  readonly headers?: Record<string, string | string[] | undefined>
  readonly socket?: { readonly encrypted?: boolean }
  readonly destroyed?: boolean
  iterator?: (opts?: { destroyOnReturn?: boolean }) => AsyncIterable<Uint8Array | string>
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>
  resume?: () => void
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface HttpResponseLike {
  readonly writableEnded?: boolean
  readonly destroyed?: boolean
  writeHead(statusCode: number, headers?: Record<string, string>): unknown
  write(chunk: string | Uint8Array): unknown
  end(chunk?: string | Uint8Array): unknown
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export type ProactiveRouteMutationInput =
  | ProactiveRoute
  | { readonly route: ProactiveRoute }
  | { readonly remove: true; readonly routeId: string }

export interface WorkspaceInstructionSaveInput {
  readonly text: string
  readonly version: string
}

export interface WorkspaceInstructionSaveResult {
  readonly version: string
  readonly bytes: number
  readonly exists: boolean
}

export interface EcoApplyWorkspaceResult {
  readonly results: Array<{ readonly accountId: string; readonly ok: boolean; readonly error?: string }>
}

export interface EcoSkillSnippetResult {
  readonly kind: 'skill' | 'agents'
  readonly snippet: string
}

export interface VerifyTokenResponse {
  readonly ok?: boolean
  readonly botUid?: string
  readonly spaceId?: string | null
  readonly botKind?: 'user' | 'app'
  readonly label?: string
  readonly ownerUid?: string
  readonly error?: string
}

/**
 * Decoupled application controller interface implemented by BotSupervisor / app composition root.
 * Optional operations degrade cleanly with canonical 503 API errors when absent.
 */
export interface OctoAppController {
  readonly overviewVersion?: number
  reconcileSessions?(): MaybePromise<void>
  refreshNavigation?(): MaybePromise<void>
  overview(): MaybePromise<OverviewResponse>
  subscribeEvents?(listener: (event: SseEvent) => void, interested?: () => boolean): () => void
  options(): MaybePromise<AccountOptionsResponse>
  saveServer(input: ServerEndpointInput): MaybePromise<unknown>
  verify(token: string, accountId?: string): MaybePromise<VerifyTokenResponse>
  save(accountId: string | undefined, input: AccountCreateInput | AccountUpdateInput): MaybePromise<unknown>
  setEnabled(accountId: string, input: { readonly enabled: boolean; readonly revision: string }): MaybePromise<unknown>
  saveRules(accountId: string, input: AccountRulesUpdate): MaybePromise<unknown>
  reconnect(accountId: string, input: { readonly revision: string }): MaybePromise<unknown>
  remove(accountId: string, input: { readonly revision: string }): MaybePromise<unknown>
  diagnose(accountId: string): MaybePromise<unknown>
  updateBotCommands(accountId: string, input: { readonly action: 'publish' | 'clear'; readonly revision: string }): MaybePromise<unknown>
  accountWorkspaceInstructions?(accountId: string): MaybePromise<WorkspaceInstructionsResponse>
  saveAccountWorkspaceInstruction?(
    accountId: string,
    file: 'AGENTS.md' | 'SOUL.md',
    input: WorkspaceInstructionSaveInput,
  ): MaybePromise<WorkspaceInstructionSaveResult>
  listOverrides?(accountId: string): MaybePromise<OverridesResponse>
  saveOverride?(accountId: string, input: SaveOverrideInput): MaybePromise<OverridesResponse>
  listChannels?(accountId: string, opts?: { readonly refresh?: boolean; readonly signal?: AbortSignal }): MaybePromise<ChannelListResponse>
  listProactiveRoutes?(accountId: string): MaybePromise<ProactiveRoutesResponse>
  saveProactiveRoute?(accountId: string, input: ProactiveRouteMutationInput): MaybePromise<ProactiveRoutesResponse>
  proactivePush?(accountId: string, input: ProactivePushRequest): MaybePromise<ProactivePushResult>
  telemetry?(accountId: string): MaybePromise<TelemetrySnapshot>
  doctor?(accountId: string): MaybePromise<DoctorReport>
  listReviews?(accountId: string, options?: ReviewListOptions): MaybePromise<ReviewListResponse>
  disposeReview?(accountId: string, seq: number, action: 'archive' | 'dismiss' | 'requeue'): MaybePromise<unknown>
  ecoCliStatus?(opts?: { readonly refresh?: boolean }): MaybePromise<EcoCliStatus>
  checkEcoCliUpdate?(): MaybePromise<EcoUpdateCheck>
  installEcoCli?(): MaybePromise<EcoCliStatus>
  applyEcoToWorkspaces?(accountIds: string[]): MaybePromise<EcoApplyWorkspaceResult>
  ecoSkillSnippet?(
    accountId: string | undefined,
    kind: 'skill' | 'agents',
    opts?: { readonly includeDomains?: string[] },
  ): MaybePromise<EcoSkillSnippetResult | string>
  exportConfig?(): MaybePromise<unknown>
  importConfig?(payload: unknown): MaybePromise<unknown>
  upgradeCheck?(accountId: string | undefined, opts?: { readonly backup?: boolean }): MaybePromise<UpgradeCheckResponse>
}

export interface StudioAssetBundle {
  readonly js: string
  readonly css: string
}

export type StudioAssetLoader = () => MaybePromise<StudioAssetBundle | null>

export interface RegisterWebOptions {
  readonly assetLoader?: StudioAssetLoader
  readonly heartbeatMs?: number
  readonly basePath?: string
  readonly clientDir?: string
}

export type GatewayHandler = (
  req: HttpRequestLike,
  res: HttpResponseLike,
  peer?: HostPeer,
) => Promise<void>
