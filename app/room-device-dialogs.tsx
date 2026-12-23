'use client'

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Check, Copy, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { rpcErrorMessage } from './room-utils'

export const DEVICE_PLATFORMS = [
  { value: 'windows', label: 'Windows' },
  { value: 'linux', label: 'Linux' },
  { value: 'macos', label: 'macOS' },
  { value: 'other', label: 'Andere' },
]

export type DeviceFormValues = { name: string; hostname: string; platform: string }

type PairingCodeModalProps = {
  roomCode: string
  onClose: () => void
}

export function PairingCodeModal({ roomCode, onClose }: PairingCodeModalProps) {
  const [code, setCode] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  const generate = useCallback(async () => {
    setLoading(true)
    setError('')
    setCopied(false)
    setCode('')
    try {
      const { data, error: createError } = await createClient().rpc('room_create_pairing_code', { p_code: roomCode })
      if (createError) {
        setError(rpcErrorMessage(createError))
        return
      }
      const value = typeof data?.code === 'string' ? (data.code as string) : ''
      if (!value) {
        setError('Der Pairing-Code konnte nicht erstellt werden.')
        return
      }
      setCode(value)
    } catch {
      setError('Keine Verbindung zum Server. Bitte Internetverbindung prüfen.')
    } finally {
      setLoading(false)
    }
  }, [roomCode])

  useEffect(() => {
    void generate()
  }, [generate])

  async function copyCode() {
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div
      className="room-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="room-modal-card" role="dialog" aria-modal="true" aria-label="Gerät hinzufügen">
        <button type="button" className="room-modal-close" aria-label="Schließen" onClick={onClose}>
          <X size={16} />
        </button>
        <p className="eyebrow">PAIRING-CODE</p>
        <h2>Gerät hinzufügen</h2>
        <p className="room-modal-copy">
          Gib diesen Code im Agenten auf dem Computer ein. Der Code ist 15 Minuten gültig, nur einmal verwendbar und gilt nur für den Raum <strong>{roomCode}</strong>.
        </p>
        {loading ? (
          <div className="pair-code pair-code-loading"><LoaderCircle className="spin" size={18} /> Code wird erstellt …</div>
        ) : error ? (
          <p className="pair-error" role="alert">{error}</p>
        ) : (
          <button type="button" className="pair-code" onClick={() => { void copyCode() }} title="Code kopieren">
            <span>{code}</span>
            <span className="pair-copy">{copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Kopiert' : 'Kopieren'}</span>
          </button>
        )}
        <ol className="room-howto">
          <li>Agent starten: <strong>ControlledHomeAgent.exe</strong> (Windows) oder <strong>python3 controlled_home_agent.py</strong> (Linux/Odroid, ohne Grafik mit <strong>--console</strong>).</li>
          <li>Im Agenten den Pairing-Code und einen Computernamen eingeben.</li>
          <li>Auf <strong>Computer verbinden</strong> klicken. Der Computer erscheint dann automatisch hier.</li>
        </ol>
        <div className="modal-actions">
          <button type="button" className="secondary-button" onClick={() => { void generate() }} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Neuer Code
          </button>
          <button type="button" className="primary-button" onClick={onClose}>Schließen</button>
        </div>
      </div>
    </div>
  )
}

type DeviceFormModalProps = {
  eyebrow: string
  title: string
  description?: ReactNode
  submitLabel: string
  initialName?: string
  initialHostname?: string
  initialPlatform?: string
  onSubmit: (values: DeviceFormValues) => Promise<string | null>
  onClose: () => void
}

export function DeviceFormModal({
  eyebrow,
  title,
  description,
  submitLabel,
  initialName = '',
  initialHostname = '',
  initialPlatform = 'windows',
  onSubmit,
  onClose,
}: DeviceFormModalProps) {
  const [name, setName] = useState(initialName)
  const [hostname, setHostname] = useState(initialHostname)
  const [platform, setPlatform] = useState(
    DEVICE_PLATFORMS.some((item) => item.value === initialPlatform) ? initialPlatform : 'other',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (!name.trim()) {
      setError('Bitte gib einen Namen für den Computer ein.')
      return
    }
    setBusy(true)
    setError('')
    const message = await onSubmit({ name: name.trim(), hostname: hostname.trim(), platform })
    setBusy(false)
    if (message) setError(message)
  }

  return (
    <div
      className="room-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <form className="room-modal-card" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <button type="button" className="room-modal-close" aria-label="Schließen" onClick={onClose} disabled={busy}>
          <X size={16} />
        </button>
        <p className="eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
        {description && <p className="room-modal-copy">{description}</p>}
        <div className="room-modal-form">
          <label className="room-field">
            <span className="room-label">Name des Computers</span>
            <input
              className="room-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="z. B. Wohnzimmer-PC"
              maxLength={80}
              autoFocus
            />
          </label>
          <label className="room-field">
            <span className="room-label">Hostname (optional)</span>
            <input
              className="room-input"
              value={hostname}
              onChange={(event) => setHostname(event.target.value)}
              placeholder="z. B. wohnzimmer-pc"
              maxLength={120}
              spellCheck={false}
            />
          </label>
          <label className="room-field">
            <span className="room-label">Plattform</span>
            <select
              className="room-input room-select"
              value={platform}
              onChange={(event) => setPlatform(event.target.value)}
            >
              {DEVICE_PLATFORMS.map((item) => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          </label>
        </div>
        {error && <p className="room-modal-error" role="alert">{error}</p>}
        <div className="room-modal-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>Abbrechen</button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy && <LoaderCircle className="spin" size={15} />}
            {busy ? 'Speichere …' : submitLabel}
          </button>
        </div>
      </form>
    </div>
  )
}
