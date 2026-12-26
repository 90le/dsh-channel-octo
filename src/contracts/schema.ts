/**
 * Zero-dependency runtime schema validator with exact TypeScript type inference.
 * Portable across Node.js and browser bundles (zero external/built-in imports).
 */

export class SchemaValidationError extends Error {
  readonly code: string
  readonly path: string

  constructor(code: string, path: string, message?: string) {
    super(message ?? `${code} at ${path || '<root>'}`)
    this.name = 'SchemaValidationError'
    this.code = code
    this.path = path
  }
}

export type SafeParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SchemaValidationError }

export interface Schema<T> {
  readonly _type?: T
  readonly jsonSchema?: Record<string, unknown>
  readonly isOptional?: boolean
  validate(input: unknown, path: string): T
  parse(input: unknown): T
  safeParse(input: unknown): SafeParseResult<T>
}

export type Infer<S> = S extends Schema<infer T> ? T : never

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function makeSchema<T>(
  validate: (input: unknown, path: string) => T,
  meta?: { readonly jsonSchema?: Record<string, unknown>; readonly isOptional?: boolean },
): Schema<T> {
  return {
    ...(meta?.jsonSchema !== undefined ? { jsonSchema: meta.jsonSchema } : {}),
    ...(meta?.isOptional ? { isOptional: true } : {}),
    validate,
    parse(input: unknown): T {
      return validate(input, '')
    },
    safeParse(input: unknown): SafeParseResult<T> {
      try {
        return { ok: true, value: validate(input, '') }
      } catch (error) {
        if (error instanceof SchemaValidationError) {
          return { ok: false, error }
        }
        return {
          ok: false,
          error: new SchemaValidationError('invalid_schema_input', '', error instanceof Error ? error.message : String(error)),
        }
      }
    },
  }
}

function joinPath(base: string, key: string | number): string {
  if (typeof key === 'number') return `${base}[${key}]`
  return base ? `${base}.${key}` : key
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export interface StringOptions {
  readonly min?: number
  readonly max?: number
  readonly pattern?: RegExp
  readonly trim?: boolean
  readonly noControlChars?: boolean
  readonly refine?: (value: string) => boolean
  readonly message?: string
}

export interface NumberOptions {
  readonly min?: number
  readonly max?: number
  readonly finite?: boolean
}

export interface ArrayOptions {
  readonly min?: number
  readonly max?: number
}

export interface RecordOptions {
  readonly maxEntries?: number
}

export interface ObjectOptions {
  readonly strict?: boolean
}

type Shape = Record<string, Schema<unknown>>

type OptionalKeys<S extends Shape> = {
  [K in keyof S]: undefined extends Infer<S[K]> ? K : never
}[keyof S]

type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>

type InferObject<S extends Shape> = {
  [K in RequiredKeys<S>]: Infer<S[K]>
} & {
  [K in OptionalKeys<S>]?: Infer<S[K]>
}

export const s = {
  string(opts: StringOptions = {}): Schema<string> {
    return makeSchema<string>((input, path) => {
      if (typeof input !== 'string') throw new SchemaValidationError('expected_string', path)
      const value = opts.trim ? input.trim() : input
      if (opts.min !== undefined && value.length < opts.min) {
        throw new SchemaValidationError('string_too_short', path, opts.message)
      }
      if (opts.max !== undefined && value.length > opts.max) {
        throw new SchemaValidationError('string_too_long', path, opts.message)
      }
      if (opts.noControlChars && /[\x00-\x1f\x7f]/.test(value)) {
        throw new SchemaValidationError('control_chars_forbidden', path, opts.message)
      }
      if (opts.pattern && !opts.pattern.test(value)) {
        throw new SchemaValidationError('pattern_mismatch', path, opts.message)
      }
      if (opts.refine && !opts.refine(value)) {
        throw new SchemaValidationError('refinement_failed', path, opts.message)
      }
      return value
    }, {
      jsonSchema: {
        type: 'string',
        ...(opts.min !== undefined ? { minLength: opts.min } : {}),
        ...(opts.max !== undefined ? { maxLength: opts.max } : {}),
        ...(opts.pattern ? { pattern: opts.pattern.source } : {}),
      },
    })
  },

  number(opts: NumberOptions = {}): Schema<number> {
    return makeSchema<number>((input, path) => {
      if (typeof input !== 'number' || Number.isNaN(input)) {
        throw new SchemaValidationError('expected_number', path)
      }
      if (opts.finite !== false && !Number.isFinite(input)) {
        throw new SchemaValidationError('expected_finite_number', path)
      }
      if (opts.min !== undefined && input < opts.min) {
        throw new SchemaValidationError('number_too_small', path)
      }
      if (opts.max !== undefined && input > opts.max) {
        throw new SchemaValidationError('number_too_large', path)
      }
      return input
    }, {
      jsonSchema: {
        type: 'number',
        ...(opts.min !== undefined ? { minimum: opts.min } : {}),
        ...(opts.max !== undefined ? { maximum: opts.max } : {}),
      },
    })
  },

  integer(opts: Omit<NumberOptions, 'finite'> = {}): Schema<number> {
    return makeSchema<number>((input, path) => {
      if (typeof input !== 'number' || !Number.isSafeInteger(input)) {
        throw new SchemaValidationError('expected_integer', path)
      }
      if (opts.min !== undefined && input < opts.min) {
        throw new SchemaValidationError('number_too_small', path)
      }
      if (opts.max !== undefined && input > opts.max) {
        throw new SchemaValidationError('number_too_large', path)
      }
      return input
    }, {
      jsonSchema: {
        type: 'integer',
        ...(opts.min !== undefined ? { minimum: opts.min } : {}),
        ...(opts.max !== undefined ? { maximum: opts.max } : {}),
      },
    })
  },

  boolean(): Schema<boolean> {
    return makeSchema<boolean>((input, path) => {
      if (typeof input !== 'boolean') throw new SchemaValidationError('expected_boolean', path)
      return input
    }, { jsonSchema: { type: 'boolean' } })
  },

  literal<const T extends string | number | boolean | null>(expected: T): Schema<T> {
    return makeSchema<T>((input, path) => {
      if (input !== expected) {
        throw new SchemaValidationError('literal_mismatch', path, `expected ${String(expected)}`)
      }
      return expected
    }, { jsonSchema: { const: expected } })
  },

  enum<const T extends readonly [string | number, ...(string | number)[]]>(values: T): Schema<T[number]> {
    const allowed = new Set<string | number>(values)
    return makeSchema<T[number]>((input, path) => {
      if ((typeof input !== 'string' && typeof input !== 'number') || !allowed.has(input)) {
        throw new SchemaValidationError('invalid_enum_value', path)
      }
      return input as T[number]
    }, { jsonSchema: { enum: [...values] } })
  },

  array<T>(item: Schema<T>, opts: ArrayOptions = {}): Schema<T[]> {
    return makeSchema<T[]>((input, path) => {
      if (!Array.isArray(input)) throw new SchemaValidationError('expected_array', path)
      if (opts.min !== undefined && input.length < opts.min) {
        throw new SchemaValidationError('array_too_short', path)
      }
      if (opts.max !== undefined && input.length > opts.max) {
        throw new SchemaValidationError('array_too_long', path)
      }
      return input.map((entry, idx) => item.validate(entry, joinPath(path, idx)))
    }, {
      jsonSchema: {
        type: 'array',
        ...(item.jsonSchema !== undefined ? { items: item.jsonSchema } : {}),
        ...(opts.min !== undefined ? { minItems: opts.min } : {}),
        ...(opts.max !== undefined ? { maxItems: opts.max } : {}),
      },
    })
  },

  record<K extends string, V>(
    keySchema: Schema<K>,
    valueSchema: Schema<V>,
    opts: RecordOptions = {},
  ): Schema<Record<K, V>> {
    return makeSchema<Record<K, V>>((input, path) => {
      if (!isPlainObject(input)) throw new SchemaValidationError('expected_object', path)
      const keys = Reflect.ownKeys(input)
      if (opts.maxEntries !== undefined && keys.length > opts.maxEntries) {
        throw new SchemaValidationError('record_too_large', path)
      }
      const out = Object.create(null) as Record<K, V>
      for (const rawKey of keys) {
        if (typeof rawKey !== 'string') throw new SchemaValidationError('invalid_key', path)
        if (FORBIDDEN_KEYS.has(rawKey)) {
          throw new SchemaValidationError('forbidden_key', joinPath(path, rawKey))
        }
        const key = keySchema.validate(rawKey, joinPath(path, rawKey))
        const desc = Object.getOwnPropertyDescriptor(input, rawKey)
        if (!desc || !Object.hasOwn(desc, 'value')) {
          throw new SchemaValidationError('invalid_property_descriptor', joinPath(path, rawKey))
        }
        out[key] = valueSchema.validate(desc.value, joinPath(path, rawKey))
      }
      return out
    }, {
      jsonSchema: {
        type: 'object',
        additionalProperties: valueSchema.jsonSchema ?? true,
      },
    })
  },

  object<S extends Shape>(shape: S, opts: ObjectOptions = {}): Schema<InferObject<S>> {
    const strict = opts.strict !== false
    const allowedKeys = Object.keys(shape)
    const allowedSet = new Set(allowedKeys)
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const key of allowedKeys) {
      const fieldSchema = shape[key]!
      properties[key] = fieldSchema.jsonSchema ?? {}
      if (!fieldSchema.isOptional) required.push(key)
    }
    return makeSchema<InferObject<S>>((input, path) => {
      if (!isPlainObject(input)) throw new SchemaValidationError('expected_object', path)
      const ownKeys = Reflect.ownKeys(input)
      for (const rawKey of ownKeys) {
        if (typeof rawKey !== 'string') throw new SchemaValidationError('invalid_key', path)
        if (FORBIDDEN_KEYS.has(rawKey)) {
          throw new SchemaValidationError('forbidden_key', joinPath(path, rawKey))
        }
        if (strict && !allowedSet.has(rawKey)) {
          throw new SchemaValidationError('unknown_key', joinPath(path, rawKey))
        }
      }
      const out: Record<string, unknown> = {}
      for (const key of allowedKeys) {
        const desc = Object.getOwnPropertyDescriptor(input, key)
        const fieldSchema = shape[key]!
        const value = desc && Object.hasOwn(desc, 'value') ? desc.value : undefined
        const parsed = fieldSchema.validate(value, joinPath(path, key))
        if (parsed !== undefined) {
          out[key] = parsed
        }
      }
      return out as InferObject<S>
    }, {
      jsonSchema: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: !strict,
      },
    })
  },

  optional<T>(inner: Schema<T>): Schema<T | undefined> {
    return makeSchema<T | undefined>((input, path) => {
      if (input === undefined) return undefined
      return inner.validate(input, path)
    }, { jsonSchema: inner.jsonSchema, isOptional: true })
  },

  nullable<T>(inner: Schema<T>): Schema<T | null> {
    return makeSchema<T | null>((input, path) => {
      if (input === null) return null
      return inner.validate(input, path)
    }, {
      jsonSchema: inner.jsonSchema
        ? { anyOf: [inner.jsonSchema, { type: 'null' }] }
        : { type: 'null' },
    })
  },

  union<const U extends readonly [Schema<unknown>, Schema<unknown>, ...Schema<unknown>[]]>(
    variants: U,
  ): Schema<Infer<U[number]>> {
    return makeSchema<Infer<U[number]>>((input, path) => {
      let lastError: SchemaValidationError | undefined
      for (const variant of variants) {
        try {
          return variant.validate(input, path) as Infer<U[number]>
        } catch (error) {
          if (error instanceof SchemaValidationError) lastError = error
          else throw error
        }
      }
      throw new SchemaValidationError('union_mismatch', path, lastError?.message)
    }, {
      jsonSchema: {
        anyOf: variants.map((v) => v.jsonSchema ?? {}),
      },
    })
  },

  unknown(): Schema<unknown> {
    return makeSchema<unknown>((input) => input, { jsonSchema: {} })
  },
}
