import {
  isValidPin,
  PIN_COOLDOWN_MS,
  PIN_MAX_ATTEMPTS,
  PIN_MAX_LENGTH,
  PIN_MIN_LENGTH,
  PIN_UNLOCK_TTL_MS,
} from '@shared/constants'
import type { PinStatus, PinVerifyResult } from '@shared/types'
import { ApiError } from './errors'
import { dummyVerify, hashPassword, isPasswordHash, verifyPassword } from './password'

export type PinTargetType = 'note' | 'folder'

export interface FolderLockNode {
  id: string
  parentId: string | null
  isLocked: boolean
}

export interface UnlockedTargets {
  notes: Set<string>
  folders: Set<string>
}

interface PinAttemptRow {
  fails: number
  last_fail_at: number
  locked_until: number | null
}

export function validateNewPin(pin: unknown): string | null {
  if (!isValidPin(pin)) {
    return `PIN must be ${PIN_MIN_LENGTH}-${PIN_MAX_LENGTH} digits`
  }
  return null
}

export async function getUserPinHash(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT pin_hash FROM users WHERE id = ?1`)
    .bind(userId)
    .first<{ pin_hash: string | null }>()
  return row?.pin_hash ?? null
}

export async function getPinStatus(db: D1Database, userId: string, now = Date.now()): Promise<PinStatus> {
  const [userRow, attemptRow] = await Promise.all([
    db.prepare(`SELECT pin_hash FROM users WHERE id = ?1`).bind(userId).first<{ pin_hash: string | null }>(),
    db.prepare(`SELECT fails, last_fail_at, locked_until FROM pin_attempts WHERE user_id = ?1`)
      .bind(userId)
      .first<PinAttemptRow>(),
  ])
  const hasPin = Boolean(userRow?.pin_hash)
  if (!attemptRow) {
    return {
      hasPin,
      lockedUntil: null,
      failedAttempts: 0,
      maxAttempts: PIN_MAX_ATTEMPTS,
      cooldownMs: PIN_COOLDOWN_MS,
    }
  }
  const activeLock = attemptRow.locked_until !== null && attemptRow.locked_until > now
  const expiredLock = attemptRow.locked_until !== null && attemptRow.locked_until <= now
  return {
    hasPin,
    lockedUntil: activeLock ? attemptRow.locked_until : null,
    failedAttempts: activeLock ? attemptRow.fails : expiredLock ? 0 : attemptRow.fails,
    maxAttempts: PIN_MAX_ATTEMPTS,
    cooldownMs: PIN_COOLDOWN_MS,
  }
}

export async function setUserPin(db: D1Database, userId: string, pin: string): Promise<void> {
  const invalid = validateNewPin(pin)
  if (invalid) throw new ApiError(400, 'invalid_pin', invalid)
  const hash = await hashPassword(pin)
  await db.batch([
    db.prepare(`UPDATE users SET pin_hash = ?1 WHERE id = ?2`).bind(hash, userId),
    db.prepare(`DELETE FROM pin_attempts WHERE user_id = ?1`).bind(userId),
  ])
}

export async function removeUserPin(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE users SET pin_hash = NULL WHERE id = ?1`).bind(userId),
    db.prepare(`DELETE FROM pin_attempts WHERE user_id = ?1`).bind(userId),
    db.prepare(`DELETE FROM pin_unlocks WHERE user_id = ?1`).bind(userId),
  ])
}

export async function verifyAndUnlockWithPin(
  db: D1Database,
  userId: string,
  sessionId: string,
  pin: unknown,
  target?: { type: PinTargetType; id: string },
  now = Date.now(),
): Promise<PinVerifyResult> {
  const pinHash = await getUserPinHash(db, userId)
  if (!pinHash || !isPasswordHash(pinHash)) {
    throw new ApiError(403, 'pin_not_set', 'Set a PIN in Account Settings first')
  }

  const attempt = await db
    .prepare(`SELECT fails, last_fail_at, locked_until FROM pin_attempts WHERE user_id = ?1`)
    .bind(userId)
    .first<PinAttemptRow>()

  if (attempt?.locked_until && attempt.locked_until > now) {
    const retryAfterSec = Math.max(1, Math.ceil((attempt.locked_until - now) / 1000))
    throw new ApiError(429, 'pin_locked', 'Too many failed PIN attempts. Try again later', {
      lockedUntil: attempt.locked_until,
      retryAfterSec,
      failedAttempts: attempt.fails,
      remainingAttempts: 0,
      maxAttempts: PIN_MAX_ATTEMPTS,
    })
  }

  let valid = false
  if (isValidPin(pin)) {
    valid = await verifyPassword(pin, pinHash)
  } else {
    await dummyVerify()
  }

  if (!valid) {
    const previousFails = attempt && (!attempt.locked_until || attempt.locked_until > now)
      ? attempt.fails
      : 0
    const nextFails = previousFails + 1
    const lockedUntil = nextFails >= PIN_MAX_ATTEMPTS ? now + PIN_COOLDOWN_MS : null

    await db
      .prepare(
        `INSERT INTO pin_attempts (user_id, fails, last_fail_at, locked_until)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(user_id) DO UPDATE SET
           fails = excluded.fails,
           last_fail_at = excluded.last_fail_at,
           locked_until = excluded.locked_until`,
      )
      .bind(userId, nextFails, now, lockedUntil)
      .run()

    if (lockedUntil !== null) {
      throw new ApiError(429, 'pin_locked', 'Too many failed PIN attempts. Try again in 1 hour', {
        lockedUntil,
        retryAfterSec: Math.ceil(PIN_COOLDOWN_MS / 1000),
        failedAttempts: nextFails,
        remainingAttempts: 0,
        maxAttempts: PIN_MAX_ATTEMPTS,
      })
    }

    throw new ApiError(401, 'invalid_pin', 'Incorrect PIN', {
      failedAttempts: nextFails,
      remainingAttempts: Math.max(0, PIN_MAX_ATTEMPTS - nextFails),
      maxAttempts: PIN_MAX_ATTEMPTS,
    })
  }

  const expiresAt = now + PIN_UNLOCK_TTL_MS
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM pin_attempts WHERE user_id = ?1`).bind(userId),
  ]

  if (target) {
    if (target.type === 'folder') {
      const folderMap = await loadFolderLockMap(db, userId)
      const folderIds = new Set<string>([target.id, ...lockedAncestorIds(folderMap, target.id)])
      for (const folderId of folderIds) {
        statements.push(
          db
            .prepare(
              `INSERT INTO pin_unlocks (session_id, target_type, target_id, user_id, expires_at)
               VALUES (?1, 'folder', ?2, ?3, ?4)
               ON CONFLICT(session_id, target_type, target_id) DO UPDATE SET expires_at = excluded.expires_at`,
            )
            .bind(sessionId, folderId, userId, expiresAt),
        )
      }
    } else {
      statements.push(
        db
          .prepare(
            `INSERT INTO pin_unlocks (session_id, target_type, target_id, user_id, expires_at)
             VALUES (?1, 'note', ?2, ?3, ?4)
             ON CONFLICT(session_id, target_type, target_id) DO UPDATE SET expires_at = excluded.expires_at`,
          )
          .bind(sessionId, target.id, userId, expiresAt),
      )
    }
  }

  await db.batch(statements)
  return { unlocked: true, expiresAt }
}

export async function clearSessionPinUnlocks(
  db: D1Database,
  sessionId: string,
  target?: { type: PinTargetType; id: string },
): Promise<void> {
  if (target) {
    await db
      .prepare(`DELETE FROM pin_unlocks WHERE session_id = ?1 AND target_type = ?2 AND target_id = ?3`)
      .bind(sessionId, target.type, target.id)
      .run()
    return
  }
  await db.prepare(`DELETE FROM pin_unlocks WHERE session_id = ?1`).bind(sessionId).run()
}

export async function loadFolderLockMap(
  db: D1Database,
  userId: string,
): Promise<Map<string, FolderLockNode>> {
  const { results } = await db
    .prepare(`SELECT id, parent_id, is_locked FROM folders WHERE user_id = ?1 AND deleted_at IS NULL`)
    .bind(userId)
    .all<{ id: string; parent_id: string | null; is_locked: number }>()
  const map = new Map<string, FolderLockNode>()
  for (const row of results) {
    map.set(row.id, {
      id: row.id,
      parentId: row.parent_id,
      isLocked: row.is_locked === 1,
    })
  }
  return map
}

export function lockedAncestorIds(
  folderMap: Map<string, FolderLockNode>,
  folderId: string | null,
): string[] {
  const ids: string[] = []
  const visited = new Set<string>()
  let cursor = folderId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const node = folderMap.get(cursor)
    if (!node) break
    if (node.isLocked) ids.push(node.id)
    cursor = node.parentId
  }
  return ids
}

export function isFolderEffectivelyLocked(
  folderMap: Map<string, FolderLockNode>,
  folderId: string | null,
): boolean {
  return lockedAncestorIds(folderMap, folderId).length > 0
}

export function isNoteEffectivelyLocked(
  note: { isLocked: boolean; folderId: string | null },
  folderMap: Map<string, FolderLockNode>,
): boolean {
  if (note.isLocked) return true
  return isFolderEffectivelyLocked(folderMap, note.folderId)
}

export async function loadUnlockedTargets(
  db: D1Database,
  sessionId: string,
  now = Date.now(),
): Promise<UnlockedTargets> {
  const { results } = await db
    .prepare(
      `SELECT target_type, target_id FROM pin_unlocks
        WHERE session_id = ?1 AND expires_at > ?2`,
    )
    .bind(sessionId, now)
    .all<{ target_type: PinTargetType; target_id: string }>()
  const notes = new Set<string>()
  const folders = new Set<string>()
  for (const row of results) {
    if (row.target_type === 'note') notes.add(row.target_id)
    else if (row.target_type === 'folder') folders.add(row.target_id)
  }
  return { notes, folders }
}

export function isFolderAccessAllowed(
  folderId: string,
  folderMap: Map<string, FolderLockNode>,
  unlocked: UnlockedTargets,
): boolean {
  const lockedIds = lockedAncestorIds(folderMap, folderId)
  if (!lockedIds.length) return true
  return lockedIds.every((id) => unlocked.folders.has(id))
}

export function isNoteAccessAllowed(
  note: { id: string; isLocked: boolean; folderId: string | null },
  folderMap: Map<string, FolderLockNode>,
  unlocked: UnlockedTargets,
): boolean {
  const lockedFolders = lockedAncestorIds(folderMap, note.folderId)
  if (!note.isLocked && !lockedFolders.length) return true
  if (unlocked.notes.has(note.id)) return true
  if (!note.isLocked && lockedFolders.length > 0) {
    return lockedFolders.every((id) => unlocked.folders.has(id))
  }
  return false
}

export async function assertPinConfigured(db: D1Database, userId: string): Promise<void> {
  const pinHash = await getUserPinHash(db, userId)
  if (!pinHash) {
    throw new ApiError(403, 'pin_not_set', 'Set a PIN in Account Settings first')
  }
}

export async function assertNoteUnlocked(
  db: D1Database,
  userId: string,
  sessionId: string,
  note: { id: string; isLocked: boolean; folderId: string | null },
): Promise<void> {
  const folderMap = await loadFolderLockMap(db, userId)
  if (!isNoteEffectivelyLocked(note, folderMap)) return
  const unlocked = await loadUnlockedTargets(db, sessionId)
  if (isNoteAccessAllowed(note, folderMap, unlocked)) return
  const status = await getPinStatus(db, userId)
  if (!status.hasPin) {
    throw new ApiError(403, 'pin_not_set', 'Set a PIN in Account Settings to view locked items')
  }
  throw new ApiError(403, 'item_locked', 'Enter your PIN to unlock this note', {
    targetType: 'note',
    targetId: note.id,
    lockedUntil: status.lockedUntil,
  })
}

export async function assertFolderUnlocked(
  db: D1Database,
  userId: string,
  sessionId: string,
  folderId: string,
): Promise<void> {
  const folderMap = await loadFolderLockMap(db, userId)
  if (!isFolderEffectivelyLocked(folderMap, folderId)) return
  const unlocked = await loadUnlockedTargets(db, sessionId)
  if (isFolderAccessAllowed(folderId, folderMap, unlocked)) return
  const status = await getPinStatus(db, userId)
  if (!status.hasPin) {
    throw new ApiError(403, 'pin_not_set', 'Set a PIN in Account Settings to view locked items')
  }
  throw new ApiError(403, 'item_locked', 'Enter your PIN to unlock this folder', {
    targetType: 'folder',
    targetId: folderId,
    lockedUntil: status.lockedUntil,
  })
}
