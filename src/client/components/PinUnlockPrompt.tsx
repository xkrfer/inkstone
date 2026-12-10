import { useEffect, useRef, useState } from 'react'
import { Lock, Settings, ShieldAlert } from 'lucide-react'
import { isValidPin, PIN_MAX_LENGTH, PIN_MIN_LENGTH } from '@shared/constants'
import { Button } from './primitives'
import { Input } from './form'
import { ApiError } from '../lib/api'
import { t } from '../lib/i18n'
import { useNotes } from '../store/notes'
import { usePin } from '../store/pin'
import { useSession } from '../store/session'
import { useUi } from '../store/ui'

interface PinUnlockPromptProps {
  targetType: 'note' | 'folder'
  targetId: string
  title: string
  onUnlocked?: () => void
}

export function PinUnlockPrompt({
  targetType,
  targetId,
  title,
  onUnlocked,
}: PinUnlockPromptProps) {
  const hasPin = useSession((state) => state.user?.hasPin ?? false)
  const folders = useNotes((state) => state.folders)
  const lockedUntil = usePin((state) => state.lockedUntil)
  const unlock = usePin((state) => state.unlock)
  const syncStatus = usePin((state) => state.syncStatus)
  const openPanel = useUi((state) => state.openPanel)
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const busyRef = useRef(false)

  useEffect(() => {
    setPin('')
    setError(null)
    void syncStatus()
  }, [targetType, targetId, syncStatus])

  const inCooldown = lockedUntil !== null && lockedUntil > now
  useEffect(() => {
    if (!inCooldown) return
    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (lockedUntil && current >= lockedUntil) {
        usePin.getState().markLockedUntil(null, 0)
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [inCooldown, lockedUntil])

  const remainingCooldown = inCooldown && lockedUntil
    ? formatCooldown(Math.max(1, Math.ceil((lockedUntil - now) / 1000)))
    : null

  const submit = async () => {
    if (busyRef.current || inCooldown) return
    setError(null)
    if (!isValidPin(pin)) {
      setError(t('pin.validation_digits', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH }))
      return
    }
    busyRef.current = true
    setBusy(true)
    try {
      await unlock(pin, targetType, targetId, folders)
      setPin('')
      onUnlocked?.()
    } catch (caught) {
      if (caught instanceof ApiError) {
        const details = caught.details as { remainingAttempts?: unknown } | undefined
        if (caught.code === 'invalid_pin' && typeof details?.remainingAttempts === 'number') {
          setError(t('pin.incorrect_remaining', { count: details.remainingAttempts }))
        } else if (caught.code === 'pin_locked') {
          setError(t('pin.cooldown_active_short'))
        } else {
          setError(caught.message)
        }
      } else {
        setError(t('settings.action_failed_try_again'))
      }
      setPin('')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
      <div className="w-full max-w-[340px] rounded-[var(--r-xl)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-sm)]">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent)]">
          {inCooldown ? <ShieldAlert size={20} /> : <Lock size={20} />}
        </div>
        <h2 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
          {title}
        </h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {!hasPin
            ? t('pin.must_set_to_view')
            : inCooldown
              ? t('pin.cooldown_description', { time: remainingCooldown ?? '' })
              : targetType === 'folder'
                ? t('pin.enter_to_unlock_folder')
                : t('pin.enter_to_unlock_note')}
        </p>

        {!hasPin ? (
          <div className="mt-4">
            <Button
              variant="primary"
              size="sm"
              icon={<Settings size={13} />}
              onClick={() => openPanel('settings')}
            >
              {t('pin.go_to_account_settings')}
            </Button>
          </div>
        ) : (
          <form
            className="mt-4 space-y-2.5"
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <Input
              type="password"
              inputMode="numeric"
              value={pin}
              maxLength={PIN_MAX_LENGTH}
              placeholder={t('pin.digits_placeholder', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}
              onChange={(event) => {
                setPin(event.target.value.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH))
                setError(null)
              }}
              disabled={busy || inCooldown}
              autoFocus={!inCooldown}
              className="text-center tracking-[0.25em]"
            />
            {error && <p role="alert" className="text-[12px] text-[var(--danger)]">{error}</p>}
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={busy}
              disabled={inCooldown || pin.length < PIN_MIN_LENGTH}
              className="w-full"
            >
              {inCooldown
                ? t('pin.cooldown_button', { time: remainingCooldown ?? '' })
                : t('pin.unlock_action')}
            </Button>
          </form>
        )}
      </div>
    </div>
  )
}

function formatCooldown(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}
