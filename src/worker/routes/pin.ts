import { Hono } from 'hono'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { isValidId } from '../lib/id'
import { commitChange } from '../lib/notify'
import {
  clearSessionPinUnlocks,
  getPinStatus,
  removeUserPin,
  setUserPin,
  verifyAndUnlockWithPin,
  type PinTargetType,
} from '../lib/pin'
import { requireCurrentPassword } from '../lib/reauth'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { requireAuth } from '../middleware/auth'

export const pinRoutes = new Hono<AppBindings>()

pinRoutes.use('*', requireAuth)

pinRoutes.get('/', async (c) => {
  const status = await getPinStatus(c.env.DB, c.get('userId'))
  return c.json(status)
})

pinRoutes.post('/', async (c) => {
  const userId = c.get('userId')
  const body = await readJson<{ currentPassword?: unknown; pin?: unknown }>(c, JSON_BODY_LIMITS.small)
  await requireCurrentPassword(c.env.DB, userId, body.currentPassword)
  await setUserPin(c.env.DB, userId, typeof body.pin === 'string' ? body.pin : '')
  await commitChange(c, 'profile', userId, 'upsert')
  return c.json(await getPinStatus(c.env.DB, userId))
})

pinRoutes.delete('/', async (c) => {
  const userId = c.get('userId')
  const body = await readJson<{ currentPassword?: unknown }>(c, JSON_BODY_LIMITS.small)
  await requireCurrentPassword(c.env.DB, userId, body.currentPassword)
  await removeUserPin(c.env.DB, userId)
  await commitChange(c, 'profile', userId, 'upsert')
  return c.json(await getPinStatus(c.env.DB, userId))
})

pinRoutes.post('/verify', async (c) => {
  const userId = c.get('userId')
  const sessionId = c.get('sessionId')
  const body = await readJson<{
    pin?: unknown
    targetType?: unknown
    targetId?: unknown
  }>(c, JSON_BODY_LIMITS.small)

  let target: { type: PinTargetType; id: string } | undefined
  if (body.targetType !== undefined || body.targetId !== undefined) {
    if (body.targetType !== 'note' && body.targetType !== 'folder') {
      throw ApiError.badRequest('targetType must be note or folder')
    }
    if (typeof body.targetId !== 'string' || !isValidId(body.targetId)) {
      throw ApiError.badRequest('targetId must be a valid id')
    }
    target = { type: body.targetType, id: body.targetId }
  }

  const result = await verifyAndUnlockWithPin(c.env.DB, userId, sessionId, body.pin, target)
  return c.json(result)
})

pinRoutes.post('/lock', async (c) => {
  const sessionId = c.get('sessionId')
  const body = await readJson<{
    targetType?: unknown
    targetId?: unknown
  }>(c, JSON_BODY_LIMITS.small).catch(() => ({} as { targetType?: unknown; targetId?: unknown }))

  let target: { type: PinTargetType; id: string } | undefined
  if (body.targetType !== undefined || body.targetId !== undefined) {
    if (body.targetType !== 'note' && body.targetType !== 'folder') {
      throw ApiError.badRequest('targetType must be note or folder')
    }
    if (typeof body.targetId !== 'string' || !isValidId(body.targetId)) {
      throw ApiError.badRequest('targetId must be a valid id')
    }
    target = { type: body.targetType, id: body.targetId }
  }

  await clearSessionPinUnlocks(c.env.DB, sessionId, target)
  return c.json({ ok: true })
})
