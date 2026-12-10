import { create } from 'zustand'
import type { Folder, NoteSummary } from '@shared/types'
import { api, ApiError } from '../lib/api'

interface PinState {
  unlockedNotes: Record<string, number>
  unlockedFolders: Record<string, number>
  lockedUntil: number | null
  failedAttempts: number
  syncStatus: () => Promise<void>
  unlock: (pin: string, targetType: 'note' | 'folder', targetId: string, folders?: Folder[]) => Promise<void>
  relock: (targetType?: 'note' | 'folder', targetId?: string) => Promise<void>
  markLockedUntil: (lockedUntil: number | null, failedAttempts?: number) => void
  reset: () => void
}

export function lockedFolderAncestors(folders: Folder[], folderId: string | null): string[] {
  if (!folderId) return []
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const locked: string[] = []
  const visited = new Set<string>()
  let cursor: string | null = folderId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const folder = byId.get(cursor)
    if (!folder) break
    if (folder.isLocked) locked.push(folder.id)
    cursor = folder.parentId
  }
  return locked
}

export function isFolderEffectivelyLocked(folders: Folder[], folderId: string | null): boolean {
  return lockedFolderAncestors(folders, folderId).length > 0
}

export function isNoteEffectivelyLocked(
  note: Pick<NoteSummary, 'isLocked' | 'folderId'>,
  folders: Folder[],
): boolean {
  return Boolean(note.isLocked) || isFolderEffectivelyLocked(folders, note.folderId)
}

export function isFolderCurrentlyLocked(
  folders: Folder[],
  folderId: string | null,
  unlockedFolders: Record<string, number>,
  now = Date.now(),
): boolean {
  const lockedIds = lockedFolderAncestors(folders, folderId)
  if (!lockedIds.length) return false
  return !lockedIds.every((id) => (unlockedFolders[id] ?? 0) > now)
}

export function isNoteCurrentlyLocked(
  note: Pick<NoteSummary, 'id' | 'isLocked' | 'folderId'>,
  folders: Folder[],
  unlockedNotes: Record<string, number>,
  unlockedFolders: Record<string, number>,
  now = Date.now(),
): boolean {
  const lockedFolderIds = lockedFolderAncestors(folders, note.folderId)
  if (!note.isLocked && !lockedFolderIds.length) return false
  if ((unlockedNotes[note.id] ?? 0) > now) return false
  if (!note.isLocked && lockedFolderIds.length > 0) {
    return !lockedFolderIds.every((id) => (unlockedFolders[id] ?? 0) > now)
  }
  return true
}

export const usePin = create<PinState>((set) => ({
  unlockedNotes: {},
  unlockedFolders: {},
  lockedUntil: null,
  failedAttempts: 0,

  async syncStatus() {
    try {
      const status = await api.auth.pin.status()
      set({
        lockedUntil: status.lockedUntil,
        failedAttempts: status.failedAttempts,
      })
    } catch {
    }
  },

  async unlock(pin, targetType, targetId, folders = []) {
    try {
      const result = await api.auth.pin.verify(pin, targetType, targetId)
      set((state) => {
        if (targetType === 'folder') {
          const nextFolders = { ...state.unlockedFolders, [targetId]: result.expiresAt }
          for (const ancestorId of lockedFolderAncestors(folders, targetId)) {
            nextFolders[ancestorId] = result.expiresAt
          }
          return {
            unlockedFolders: nextFolders,
            lockedUntil: null,
            failedAttempts: 0,
          }
        }
        return {
          unlockedNotes: { ...state.unlockedNotes, [targetId]: result.expiresAt },
          lockedUntil: null,
          failedAttempts: 0,
        }
      })
    } catch (error) {
      if (error instanceof ApiError && error.details && typeof error.details === 'object') {
        const details = error.details as {
          lockedUntil?: unknown
          failedAttempts?: unknown
        }
        set((state) => ({
          lockedUntil: typeof details.lockedUntil === 'number' ? details.lockedUntil : state.lockedUntil,
          failedAttempts: typeof details.failedAttempts === 'number' ? details.failedAttempts : state.failedAttempts,
        }))
      }
      throw error
    }
  },

  async relock(targetType, targetId) {
    await api.auth.pin.lock(targetType, targetId).catch(() => {})
    set((state) => {
      if (!targetType || !targetId) {
        return { unlockedNotes: {}, unlockedFolders: {} }
      }
      if (targetType === 'folder') {
        const nextFolders = { ...state.unlockedFolders }
        delete nextFolders[targetId]
        return { unlockedFolders: nextFolders }
      }
      const nextNotes = { ...state.unlockedNotes }
      delete nextNotes[targetId]
      return { unlockedNotes: nextNotes }
    })
  },

  markLockedUntil(lockedUntil, failedAttempts) {
    set((state) => ({
      lockedUntil,
      failedAttempts: failedAttempts ?? state.failedAttempts,
    }))
  },

  reset() {
    set({
      unlockedNotes: {},
      unlockedFolders: {},
      lockedUntil: null,
      failedAttempts: 0,
    })
  },
}))
