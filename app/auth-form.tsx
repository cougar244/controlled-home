'use client'

import { useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { LoaderCircle } from 'lucide-react'

type AuthMode = 'login' | 'signup'

function getAuthRedirectUrl() {
  const developmentRedirect = process.env.NEXT_PUBLIC_DEV_SUPABASE_REDIRECT_URL
  if (process.env.NODE_ENV !== 'production' && developmentRedirect) {
    return developmentRedirect
  }

  return new URL('/auth/callback', window.location.origin).toString()
}

function authErrorMessage(error: unknown, mode: AuthMode) {
  const { code, status } = (error ?? {}) as { code?: string; status?: number }

  if (code === 'email_not_confirmed') {
    return 'Bitte bestätige zuerst deine E-Mail-Adresse. Den Link findest du in deinem Postfach.'
  }
  if (status === 429 || code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit') {
    return 'Zu viele Versuche. Bitte warte kurz und versuche es erneut.'
  }
  if (code === 'invalid_credentials') {
    return 'E-Mail-Adresse oder Passwort stimmt nicht.'
  }
  if (mode === 'signup' && code === 'weak_password') {
    return 'Bitte wähle ein stärkeres Passwort.'
  }
  if (mode === 'signup' && code === 'email_address_invalid') {
    return 'Bitte gib eine gültige E-Mail-Adresse ein.'
  }
  if (mode === 'signup' && code === 'email_address_not_authorized') {
    return 'An diese Adresse kann derzeit keine Bestätigungs-E-Mail gesendet werden.'
  }
  if (mode === 'signup' && (code === 'user_already_exists' || code === 'email_exists')) {
    return 'Diese E-Mail-Adresse ist bereits registriert. Melde dich an oder setze das Passwort zurück.'
  }
  return 'Die Anmeldung ist gerade nicht möglich. Bitte versuche es später erneut.'
}

export function AuthForm({ authError = false }: { authError?: boolean }) {
  const router = useRouter()
  const [mode, setMode] = useState<AuthMode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState(authError ? 'Die Anmeldung wurde nicht abgeschlossen. Bitte versuche es erneut.' : '')
  const [noticeType, setNoticeType] = useState<'error' | 'success'>(authError ? 'error' : 'success')

  function changeMode(nextMode: AuthMode) {
    setMode(nextMode)
    setNotice('')
  }

  async function signInWithGoogle() {
    setBusy(true)
    setNotice('')
    try {
      const supabase = createClient()
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: getAuthRedirectUrl(),
        },
      })
      if (error) throw error
    } catch {
      setNoticeType('error')
      setNotice('Google-Anmeldung gerade nicht verfügbar. Bitte versuche es erneut.')
      setBusy(false)
    }
  }

  async function handleEmailAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (mode === 'signup' && password !== confirmPassword) {
      setNoticeType('error')
      setNotice('Die Passwörter stimmen nicht überein.')
      return
    }

    setBusy(true)
    setNotice('')
    const supabase = createClient()

    try {
      if (mode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({ email, password })
        if (error) {
          setNoticeType('error')
          setNotice(authErrorMessage(error, mode))
          return
        }
        router.replace('/')
        router.refresh()
        return
      }

      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: getAuthRedirectUrl(),
        },
      })
      if (error) {
        setNoticeType('error')
        setNotice(authErrorMessage(error, mode))
        return
      }
      if (data.session) {
        router.replace('/')
        router.refresh()
        return
      }

      setNoticeType('success')
      setNotice('Wenn die Adresse verwendet werden kann, erhältst du eine E-Mail mit dem Bestätigungslink.')
      setPassword('')
      setConfirmPassword('')
    } catch {
      setNoticeType('error')
      setNotice('Die Anmeldung ist gerade nicht möglich. Bitte versuche es später erneut.')
    } finally {
      setBusy(false)
    }
  }

  const signingUp = mode === 'signup'

  return (
    <section className="auth-card" aria-labelledby="auth-title">
      <div className="auth-mark" aria-hidden="true">CH</div>
      <p className="eyebrow">SICHERER GERÄTEÜBERBLICK</p>
      <h1 id="auth-title">Willkommen bei<br /><span>Controlled Home.</span></h1>
      <p className="auth-copy">Melde dich an, um deine Geräte sicher zu verwalten.</p>
      <button className="google-button" disabled={busy} onClick={signInWithGoogle} type="button">
        {busy ? <LoaderCircle className="spin" size={18} aria-hidden="true" /> : <span className="google-mark" aria-hidden="true">G</span>}
        <span>{busy ? 'Weiter zu Google …' : 'Mit Google fortfahren'}</span>
      </button>
      <div className="auth-divider"><span>oder mit E-Mail</span></div>
      <form className="auth-form" onSubmit={handleEmailAuth}>
        <label className="auth-label" htmlFor="auth-email">E-Mail-Adresse</label>
        <input
          className="auth-input"
          id="auth-email"
          name="email"
          type="email"
          autoComplete="email"
          autoCapitalize="none"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <label className="auth-label" htmlFor="auth-password">Passwort</label>
        <input
          className="auth-input"
          id="auth-password"
          name="password"
          type="password"
          autoComplete={signingUp ? 'new-password' : 'current-password'}
          minLength={signingUp ? 8 : undefined}
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {signingUp && <>
          <label className="auth-label" htmlFor="auth-confirm-password">Passwort wiederholen</label>
          <input
            className="auth-input"
            id="auth-confirm-password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            minLength={8}
            required
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
          />
        </>}
        <button className="auth-submit" type="submit" disabled={busy}>
          {busy ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : null}
          {busy ? 'Einen Moment …' : signingUp ? 'Konto erstellen' : 'Mit E-Mail anmelden'}
        </button>
      </form>
      {notice && <p role="status" aria-live="polite" className={`auth-message ${noticeType === 'success' ? 'auth-message-success' : ''}`}>{notice}</p>}
      <p className="auth-switch">
        {signingUp ? 'Du hast schon ein Konto?' : 'Noch kein Konto?'}{' '}
        <button type="button" disabled={busy} onClick={() => changeMode(signingUp ? 'login' : 'signup')}>
          {signingUp ? 'Anmelden' : 'Konto erstellen'}
        </button>
      </p>
      <p className="auth-footnote">Deine Geräte bleiben privat und sind nur für dein Konto sichtbar.</p>
    </section>
  )
}
