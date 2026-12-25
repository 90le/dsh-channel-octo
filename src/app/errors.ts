/**
 * Typed application-layer error mapped directly to canonical API error codes.
 */
import { API_ERROR_STATUS, type ApiErrorCode } from '../contracts/index.ts'

export class AppError extends Error {
  readonly code: ApiErrorCode
  readonly status: number

  constructor(code: ApiErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'AppError'
    this.code = code
    this.status = API_ERROR_STATUS[code]
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError
}

export function errorCodeOf(error: unknown, fallback: ApiErrorCode = 'invalid_account'): ApiErrorCode {
  if (error instanceof AppError) return error.code
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && Object.hasOwn(API_ERROR_STATUS, code)) {
      return code as ApiErrorCode
    }
  }
  return fallback
}
