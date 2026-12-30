import { expect, it, vi } from 'vitest'
import type { Env } from '../src/worker/env'
import worker from '../src/worker/index'

const tasks = vi.hoisted(() => ({
  runScheduledBackups: vi.fn(),
  runAttachmentCleanup: vi.fn(),
  purgeExpiredMcpOperations: vi.fn(),
  purgeExpiredOperationalData: vi.fn(),
  purgeRevokedMcpApiKeys: vi.fn(),
  drainAiIndexQueue: vi.fn(),
  drainAllFtsQueues: vi.fn(),
}))
const purgeExpiredData = vi.hoisted(() => vi.fn())

vi.mock('../src/worker/backup/scheduler', () => tasks)
vi.mock('../src/worker/attachments/cleanup', () => tasks)
vi.mock('../src/worker/mcp/operations', () => tasks)
vi.mock('../src/worker/lib/maintenance', () => tasks)
vi.mock('../src/worker/mcp/api-keys', () => tasks)
vi.mock('../src/worker/mcp/ai-search', () => tasks)
vi.mock('../src/worker/db/fts', () => tasks)
vi.mock('../src/worker/db/schema', () => ({ initializeDatabase: vi.fn() }))
vi.mock('../src/worker/mcp/oauth', () => ({ providerForScheduled: () => ({ purgeExpiredData }) }))
vi.mock('../src/worker/realtime/sync-hub', () => ({ SyncHub: class {} }))
vi.mock('../src/worker/durable/credential-vault', () => ({ CredentialVault: class {} }))

it('purges OAuth data every six hours while running all other tasks on every cron tick', async () => {
  const env = { DB: {} } as Env
  const purgeTimes: string[] = []
  for (let hour = 0; hour < 24; hour++) {
    for (const minute of [0, 15, 45]) {
      const scheduledTime = Date.UTC(2026, 0, 1, hour, minute)
      const cron = minute === 0 ? '0 * * * *' : '15,45 * * * *'
      purgeExpiredData.mockImplementation(() => {
        purgeTimes.push(new Date(scheduledTime).toISOString().slice(11, 16))
      })
      const pending: Promise<unknown>[] = []
      const ctx = { waitUntil: (task: Promise<unknown>) => { pending.push(task) } } as ExecutionContext
      await worker.scheduled({ scheduledTime, cron, noRetry() {} }, env, ctx)
      await Promise.all(pending)
    }
  }

  expect(purgeTimes).toEqual(['00:00', '06:00', '12:00', '18:00'])
  expect(purgeExpiredData).toHaveBeenCalledWith(env, { batchSize: 100 })
  for (const task of Object.values(tasks)) expect(task).toHaveBeenCalledTimes(72)
})
