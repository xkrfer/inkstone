import { useRef, useState } from 'react'
import { Lock, Trash2 } from 'lucide-react'
import { isValidPin, LIMITS, PIN_MAX_LENGTH, PIN_MIN_LENGTH } from '@shared/constants'
import { Badge, Button } from '../../components/primitives'
import { Input, SettingRow } from '../../components/form'
import { api, ApiError } from '../../lib/api'
import { t } from '../../lib/i18n'
import { usePin } from '../../store/pin'
import { useSession } from '../../store/session'
import { useUi } from '../../store/ui'

type Mode = 'closed' | 'set' | 'remove'

export function PinSettings() {
  const user = useSession((state) => state.user)
  const setHasPin = useSession((state) => state.setHasPin)
  const resetPin = usePin((state) => state.reset)
  const toast = useUi((state) => state.toast)
  const [mode, setMode] = useState<Mode>('closed')
  const [currentPassword, setCurrentPassword] = useState('')
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)

  if (!user) return null
  const hasPin = user.hasPin

  const resetForm = (next: Mode = 'closed') => {
    setMode(next)
    setCurrentPassword('')
    setPin('')
    setConfirmPin('')
    setError(null)
  }

  const submitSet = async () => {
    if (busyRef.current) return
    setError(null)
    if (!currentPassword) return setError(t('settings.enter_your_current_password'))
    if (!isValidPin(pin)) {
      return setError(t('pin.validation_digits', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH }))
    }
    if (pin !== confirmPin) return setError(t('pin.mismatch'))
    busyRef.current = true
    setBusy(true)
    try {
      await api.auth.pin.set(currentPassword, pin)
      setHasPin(true)
      usePin.getState().markLockedUntil(null, 0)
      toast({
        title: hasPin ? t('pin.updated') : t('pin.set_success'),
        tone: 'success',
      })
      resetForm('closed')
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : t('settings.action_failed_try_again'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const submitRemove = async () => {
    if (busyRef.current) return
    setError(null)
    if (!currentPassword) return setError(t('settings.enter_your_current_password'))
    busyRef.current = true
    setBusy(true)
    try {
      await api.auth.pin.remove(currentPassword)
      setHasPin(false)
      resetPin()
      toast({
        title: t('pin.removed'),
        tone: 'success',
      })
      resetForm('closed')
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : t('settings.action_failed_try_again'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="rounded-[var(--r-lg)] border border-[var(--border-subtle)] bg-[var(--bg-base)]">
      <SettingRow
        className="px-4"
        title={t('pin.title')}
        description={t('pin.settings_description', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}
      >
        <div className="flex items-center gap-2">
          <Badge tone={hasPin ? 'accent' : 'neutral'}>
            {hasPin ? t('pin.status_set') : t('pin.status_unset')}
          </Badge>
          {hasPin && mode !== 'remove' && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 size={12} />}
              disabled={busy}
              onClick={() => resetForm('remove')}
            >
              {t('pin.remove')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon={<Lock size={12} />}
            disabled={busy}
            onClick={() => resetForm(mode === 'set' ? 'closed' : 'set')}
          >
            {mode === 'set'
              ? t('common.collapse')
              : hasPin
                ? t('pin.change')
                : t('pin.set_action')}
          </Button>
        </div>
      </SettingRow>

      {mode === 'set' && (
        <form
          className="space-y-2.5 border-t border-[var(--border-subtle)] px-4 py-3.5"
          onSubmit={(event) => {
            event.preventDefault()
            void submitSet()
          }}
        >
          <label className="block">
            <span className="mb-1 block text-[11.5px] text-[var(--text-tertiary)]">
              {t('settings.current_password')}
            </span>
            <Input
              type="password"
              value={currentPassword}
              maxLength={LIMITS.passwordMaxLength}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={busy}
              autoComplete="current-password"
            />
          </label>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-[11.5px] text-[var(--text-tertiary)]">
                {hasPin ? t('pin.new_pin') : t('pin.input_label')}
              </span>
              <Input
                type="password"
                inputMode="numeric"
                value={pin}
                maxLength={PIN_MAX_LENGTH}
                placeholder={t('pin.digits_placeholder', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}
                onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH))}
                disabled={busy}
                autoComplete="new-password"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-[11.5px] text-[var(--text-tertiary)]">
                {t('pin.confirm_pin')}
              </span>
              <Input
                type="password"
                inputMode="numeric"
                value={confirmPin}
                maxLength={PIN_MAX_LENGTH}
                placeholder={t('pin.digits_placeholder', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}
                onChange={(event) => setConfirmPin(event.target.value.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH))}
                disabled={busy}
                autoComplete="new-password"
              />
            </label>
          </div>
          {error && <p role="alert" className="text-[12px] text-[var(--danger)]">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => resetForm('closed')}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      )}

      {mode === 'remove' && (
        <form
          className="space-y-2.5 border-t border-[var(--border-subtle)] px-4 py-3.5"
          onSubmit={(event) => {
            event.preventDefault()
            void submitRemove()
          }}
        >
          <p className="text-[12px] text-[var(--text-secondary)]">
            {t('pin.remove_warning')}
          </p>
          <label className="block">
            <span className="mb-1 block text-[11.5px] text-[var(--text-tertiary)]">
              {t('settings.current_password')}
            </span>
            <Input
              type="password"
              value={currentPassword}
              maxLength={LIMITS.passwordMaxLength}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={busy}
              autoComplete="current-password"
              autoFocus
            />
          </label>
          {error && <p role="alert" className="text-[12px] text-[var(--danger)]">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => resetForm('closed')}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="danger" size="sm" loading={busy}>
              {t('pin.confirm_remove')}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
