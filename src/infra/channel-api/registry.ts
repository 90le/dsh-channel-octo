/**
 * Declarative operation descriptor registry (`defineOp`) and uniform composable
 * middleware pipeline:
 *   revokedCheck -> botKindCheck -> schemaValidate -> scopeResolve -> liveAccessCheck -> handler -> receiptAudit
 */
import { SchemaValidationError } from '../../contracts/index.ts'
import {
  ChannelApiError,
  fail,
  type ChannelApiRuntime,
  type ChannelServices,
  type OpAuditReceipt,
  type OpDefinition,
  type OpRoute,
  type OpScope,
  type ResolvedAccess,
} from './types.ts'

export type ErasedOpDefinition = OpDefinition<unknown, unknown>

export function defineOp<TInput = Record<string, unknown>, TOutput = unknown>(
  def: OpDefinition<TInput, TOutput>,
): ErasedOpDefinition {
  return Object.freeze({
    ...def,
    available: def.available !== false,
    botKinds: Object.freeze([...def.botKinds]),
  }) as unknown as ErasedOpDefinition
}

export interface PipelineRequest {
  readonly services: ChannelServices
  readonly definition: OpDefinition<unknown, unknown>
  readonly route: OpRoute
  readonly sender: string
  readonly rawArgs: unknown
  readonly signal: AbortSignal
  readonly runtime: ChannelApiRuntime | undefined
  readonly onAudit?: (receipt: OpAuditReceipt) => void
}

export interface PipelineState {
  readonly services: ChannelServices
  readonly definition: OpDefinition<unknown, unknown>
  readonly route: OpRoute
  readonly sender: string
  readonly signal: AbortSignal
  readonly runtime: ChannelApiRuntime | undefined
  args: unknown
  scope: OpScope | undefined
  access: ResolvedAccess
}

export type Middleware = (state: PipelineState, next: () => Promise<unknown>) => Promise<unknown>

/**
 * 1. revokedCheck: fail closed if the account configuration changed or signal aborted.
 */
const revokedCheck: Middleware = async (state, next) => {
  if (state.services.isRevoked()) fail('account_configuration_changed')
  if (state.signal.aborted) fail('aborted')
  return next()
}

/**
 * 2. botKindCheck: enforce strict User Bot vs App Bot isolation + availability + file/host capability checks.
 */
const botKindCheck: Middleware = async (state, next) => {
  const { definition, services } = state
  if (!definition.botKinds.includes(services.config.botKind)) fail('api_unsupported')
  if (definition.available === false) fail(definition.unavailableReason ?? 'unsupported_bot_endpoint')
  if (definition.requiresFiles && !services.config.allowFiles) fail('files_disabled')
  return next()
}

/**
 * 3. schemaValidate: validate raw input against declarative contract schema.
 */
const schemaValidate: Middleware = async (state, next) => {
  const schema = state.definition.input
  if (!schema) return next()
  const result = schema.safeParse(state.args)
  if (!result.ok) {
    if (result.error instanceof SchemaValidationError) {
      throw new ChannelApiError('invalid_arguments', `${result.error.code}${result.error.path ? ` (${result.error.path})` : ''}`)
    }
    fail('invalid_arguments')
  }
  state.args = result.value
  return next()
}

/**
 * 4. scopeResolve: resolve route scope & enforce scope requirement (dm / group / group_or_thread / owner_dm).
 */
const scopeResolve: Middleware = async (state, next) => {
  const { definition, services, route, sender } = state
  const scope = services.resolveScope(route)
  state.scope = scope
  if (definition.privateOnly && scope.route.channel_type !== 1 && !(scope.group && definition.sharedTopicSend && typeof state.runtime?.authorizeSharedSend === 'function')) {
    fail(definition.name.startsWith('messages.search_authorized') ? 'private_search_required' : 'private_operation_required')
  }
  if (definition.scope === 'dm' && scope.route.channel_type !== 1) fail('private_operation_required')
  if (definition.scope === 'owner_dm') services.requireOwnerDM(scope, sender)
  if (definition.ownerOnly) services.requireOwner(sender)
  if (definition.scope === 'group' && !scope.group) fail('group_required')
  if (definition.scope === 'group_or_thread' && !scope.group) fail('group_required')
  return next()
}

/**
 * 5. liveAccessCheck: live uncached verification for mutating ops, file ops, and strict reads.
 */
const liveAccessCheck: Middleware = async (state, next) => {
  const { definition, services, sender, signal } = state
  const scope = state.scope!
  // Handler-specific verification never overrides the account sender policy.
  if (services.config.senderPolicy === 'allowlist' && !services.config.allowed.has(sender)) fail('requester_not_allowed')
  if (definition.skipDefaultAccess) {
    state.access = {}
    return next()
  }
  // Shared-topic send resolves authorization against the destination topic inside its handler.
  if (scope.group && definition.sharedTopicSend && typeof state.runtime?.authorizeSharedSend === 'function') {
    state.access = {}
    return next()
  }
  const strictRead = Boolean(definition.strictRead || definition.mutating)
  state.access = await services.access(scope, sender, definition.mutating, signal, strictRead)
  return next()
}

const DEFAULT_MIDDLEWARES: readonly Middleware[] = [
  revokedCheck,
  botKindCheck,
  schemaValidate,
  scopeResolve,
  liveAccessCheck,
]

export class OperationRegistry {
  readonly #ops = new Map<string, OpDefinition<unknown, unknown>>()

  register<TInput, TOutput>(op: OpDefinition<TInput, TOutput>): this {
    if (this.#ops.has(op.name)) {
      throw new Error(`duplicate_operation:${op.name}`)
    }
    this.#ops.set(op.name, op as OpDefinition<unknown, unknown>)
    return this
  }

  registerAll(ops: readonly ErasedOpDefinition[]): this {
    for (const op of ops) this.register(op)
    return this
  }

  get(name: string): OpDefinition<unknown, unknown> | undefined {
    return this.#ops.get(name)
  }

  list(): readonly OpDefinition<unknown, unknown>[] {
    return [...this.#ops.values()]
  }

  names(): readonly string[] {
    return [...this.#ops.keys()]
  }

  /**
   * Execute the uniform middleware pipeline with trailing receiptAudit.
   */
  async execute(req: PipelineRequest): Promise<unknown> {
    const started = Date.now()
    const state: PipelineState = {
      services: req.services,
      definition: req.definition,
      route: req.route,
      sender: req.sender,
      signal: req.signal,
      runtime: req.runtime,
      args: req.rawArgs,
      scope: undefined,
      access: {},
    }

    const invokeHandler = (): Promise<unknown> =>
      req.definition.handler({
        services: state.services,
        route: state.route,
        scope: state.scope!,
        sender: state.sender,
        args: state.args,
        access: state.access,
        signal: state.signal,
        runtime: state.runtime,
        operation: req.definition.name,
      })

    let idx = 0
    const next = (): Promise<unknown> => {
      const mw = DEFAULT_MIDDLEWARES[idx++]
      if (!mw) return invokeHandler()
      return mw(state, next)
    }

    try {
      const output = await next()
      req.onAudit?.({
        operation: req.definition.name,
        botKind: req.services.config.botKind,
        channelType: req.route.channel_type,
        mutating: req.definition.mutating,
        ok: true,
        durationMs: Math.max(0, Date.now() - started),
        ts: Date.now(),
      })
      return output
    } catch (error) {
      const code = error instanceof ChannelApiError
        ? error.code
        : error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : 'operation_failed'
      req.onAudit?.({
        operation: req.definition.name,
        botKind: req.services.config.botKind,
        channelType: req.route.channel_type,
        mutating: req.definition.mutating,
        ok: false,
        code,
        durationMs: Math.max(0, Date.now() - started),
        ts: Date.now(),
      })
      throw error
    }
  }
}
