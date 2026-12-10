import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidPin, PIN_COOLDOWN_MS, PIN_MAX_ATTEMPTS } from '@shared/constants'
import {
  assertFolderUnlocked,
  assertNoteUnlocked,
  assertPinConfigured,
  clearSessionPinUnlocks,
  getPinStatus,
  removeUserPin,
  setUserPin,
  validateNewPin,
  verifyAndUnlockWithPin,
} from '../src/worker/lib/pin'
import { ApiError } from '../src/worker/lib/errors'

let sqlite: DatabaseSync
let db: D1Database
const userId = '01j00000000000000000000001'
const sessionId = 'session-1'
const folderRootId = '01j00000000000000000000010'
const folderChildId = '01j00000000000000000000011'
const noteInChildId = '01j00000000000000000000020'
const noteDirectLockedId = '01j00000000000000000000021'

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      pin_hash TEXT
    );
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      parent_id TEXT,
      is_locked INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER
    );
    CREATE TABLE pin_attempts (
      user_id TEXT PRIMARY KEY,
      fails INTEGER NOT NULL DEFAULT 0,
      last_fail_at INTEGER NOT NULL,
      locked_until INTEGER
    );
    CREATE TABLE pin_unlocks (
      session_id TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, target_type, target_id)
    );
  `)
  sqlite.prepare(`INSERT INTO users (id, password_hash, pin_hash) VALUES (?, ?, NULL)`)
    .run(userId, 'password-hash')
  sqlite.prepare(`INSERT INTO folders (id, user_id, parent_id, is_locked, deleted_at) VALUES (?, ?, NULL, 1, NULL)`)
    .run(folderRootId, userId)
  sqlite.prepare(`INSERT INTO folders (id, user_id, parent_id, is_locked, deleted_at) VALUES (?, ?, ?, 0, NULL)`)
    .run(folderChildId, userId, folderRootId)

  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => /\?\d+/.test(sql)
        ? [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
        : values
      const prepared = {
        bind(...bound: unknown[]) {
          values = bound
          return prepared
        },
        async first() {
          return statement.get(...args() as never[]) ?? null
        },
        async all() {
          return { results: statement.all(...args() as never[]) }
        },
        async run() {
          return { meta: { changes: Number(statement.run(...args() as never[]).changes) } }
        },
      }
      return prepared
    },
    async batch(statements: D1PreparedStatement[]) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  } as unknown as D1Database
})

afterEach(() => {
  sqlite.close()
  vi.unstubAllGlobals()
})

describe('PIN format validation', () => {
  it('accepts 4 to 12 digit numeric PINs only', () => {
    expect(isValidPin('1234')).toBe(true)
    expect(isValidPin('000000')).toBe(true)
    expect(isValidPin('123456789012')).toBe(true)
    expect(isValidPin('123')).toBe(false)
    expect(isValidPin('1234567890123')).toBe(false)
    expect(isValidPin('12ab')).toBe(false)
    expect(isValidPin('12 34')).toBe(false)
    expect(validateNewPin('123')).not.toBeNull()
    expect(validateNewPin('1234')).toBeNull()
  })
})

describe('PIN lock enforcement and 1-hour cooldown', () => {
  it('requires a PIN to be configured before locking or viewing locked items', async () => {
    await expect(assertPinConfigured(db, userId)).rejects.toMatchObject({
      status: 403,
      code: 'pin_not_set',
    })
    await expect(
      assertNoteUnlocked(db, userId, sessionId, {
        id: noteDirectLockedId,
        isLocked: true,
        folderId: null,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'pin_not_set',
    })
    await expect(assertFolderUnlocked(db, userId, sessionId, folderChildId)).rejects.toMatchObject({
      status: 403,
      code: 'pin_not_set',
    })
  })

  it('triggers a 1-hour cooldown after 3 failed attempts and resets after cooldown expires', async () => {
    await setUserPin(db, userId, '246810')
    const t0 = 1_700_000_000_000

    await expect(
      verifyAndUnlockWithPin(db, userId, sessionId, '0000', { type: 'note', id: noteDirectLockedId }, t0),
    ).rejects.toMatchObject({
      status: 401,
      code: 'invalid_pin',
      details: { failedAttempts: 1, remainingAttempts: 2, maxAttempts: PIN_MAX_ATTEMPTS },
    })

    await expect(
      verifyAndUnlockWithPin(db, userId, sessionId, '1111', { type: 'note', id: noteDirectLockedId }, t0 + 1000),
    ).rejects.toMatchObject({
      status: 401,
      code: 'invalid_pin',
      details: { failedAttempts: 2, remainingAttempts: 1, maxAttempts: PIN_MAX_ATTEMPTS },
    })

    await expect(
      verifyAndUnlockWithPin(db, userId, sessionId, '2222', { type: 'note', id: noteDirectLockedId }, t0 + 2000),
    ).rejects.toMatchObject({
      status: 429,
      code: 'pin_locked',
      details: { lockedUntil: t0 + 2000 + PIN_COOLDOWN_MS, remainingAttempts: 0 },
    })

    const lockedStatus = await getPinStatus(db, userId, t0 + 5000)
    expect(lockedStatus.hasPin).toBe(true)
    expect(lockedStatus.lockedUntil).toBe(t0 + 2000 + PIN_COOLDOWN_MS)
    expect(lockedStatus.failedAttempts).toBe(3)

    await expect(
      verifyAndUnlockWithPin(db, userId, sessionId, '246810', { type: 'note', id: noteDirectLockedId }, t0 + 5000),
    ).rejects.toMatchObject({
      status: 429,
      code: 'pin_locked',
    })

    const afterCooldown = t0 + 2000 + PIN_COOLDOWN_MS + 1
    const unlocked = await verifyAndUnlockWithPin(
      db,
      userId,
      sessionId,
      '246810',
      { type: 'note', id: noteDirectLockedId },
      afterCooldown,
    )
    expect(unlocked.unlocked).toBe(true)
    const statusAfter = await getPinStatus(db, userId, afterCooldown)
    expect(statusAfter.lockedUntil).toBeNull()
    expect(statusAfter.failedAttempts).toBe(0)
  })

  it('unlocks locked folders with inheritance and re-locks cleanly', async () => {
    await setUserPin(db, userId, '135790')

    await expect(assertFolderUnlocked(db, userId, sessionId, folderChildId)).rejects.toBeInstanceOf(ApiError)
    await expect(
      assertNoteUnlocked(db, userId, sessionId, {
        id: noteInChildId,
        isLocked: false,
        folderId: folderChildId,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'item_locked' })

    await verifyAndUnlockWithPin(db, userId, sessionId, '135790', { type: 'folder', id: folderChildId })

    await expect(assertFolderUnlocked(db, userId, sessionId, folderChildId)).resolves.toBeUndefined()
    await expect(
      assertNoteUnlocked(db, userId, sessionId, {
        id: noteInChildId,
        isLocked: false,
        folderId: folderChildId,
      }),
    ).resolves.toBeUndefined()

    await clearSessionPinUnlocks(db, sessionId)
    await expect(assertFolderUnlocked(db, userId, sessionId, folderChildId)).rejects.toMatchObject({
      status: 403,
      code: 'item_locked',
    })

    await removeUserPin(db, userId)
    await expect(assertFolderUnlocked(db, userId, sessionId, folderChildId)).rejects.toMatchObject({
      status: 403,
      code: 'pin_not_set',
    })
  })
})
