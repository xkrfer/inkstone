import type { Context } from 'hono'
import type { ApiErrorCode } from '@shared/types'

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500 | 502 | 503,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }

  static badRequest(message: string, details?: unknown) {
    return new ApiError(400, 'bad_request', message, details)
  }
  static unauthenticated(message = "Please sign in first") {
    return new ApiError(401, 'unauthenticated', message)
  }
  static forbidden(message = 'Permission denied') {
    return new ApiError(403, 'forbidden', message)
  }
  static notFound(message = 'Content not found', details?: unknown) {
    return new ApiError(404, 'not_found', message, details)
  }
  static conflict(message: string, details?: unknown) {
    return new ApiError(409, 'conflict', message, details)
  }
  static tooLarge(message: string) {
    return new ApiError(413, 'payload_too_large', message)
  }
}

export function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof ApiError) {
    return c.json(
      { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
      err.status,
    )
  }
  console.error('[inkstone] Unhandled error:', JSON.stringify({
    method: c.req.method,
    path: c.req.path,
    rayId: c.req.header('CF-Ray'),
    error: serializeError(err),
  }))

  return c.json({ error: { code: 'internal', message: "Internal server error" } }, 500)
}

function serializeError(error: unknown, seen = new Set<unknown>(), depth = 0): unknown {
  if (depth >= 5) return '[Cause depth limit]'
  if (error === null || typeof error !== 'object') {
    return { message: String(error) }
  }
  if (seen.has(error)) return '[Circular cause]'
  seen.add(error)

  const value = error as { name?: unknown; message?: unknown; stack?: unknown; cause?: unknown }
  return {
    name: typeof value.name === 'string' ? value.name : 'UnknownError',
    message: typeof value.message === 'string' ? value.message : 'Non-Error object thrown',
    stack: typeof value.stack === 'string' ? value.stack : undefined,
    cause: value.cause === undefined ? undefined : serializeError(value.cause, seen, depth + 1),
  }
}
