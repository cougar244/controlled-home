'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Check, Copy, Cpu, KeyRound, LoaderCircle, Monitor, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { DeviceFormModal, PairingCodeModal, type DeviceFormValues } from './room-device-dialogs'
import { platformLabel, ROOM_EVENT, ROOM_STORAGE_KEY, rpcErrorMessage } from './room-utils'

type RoomDevice = {
  id: string
  name: string
  hostname: string
  platform: string
  os_version: string | null
  agent_version: string | null
  last_seen_at: string | null
  online: boolean
  created_at: string
}

function relativeTime(iso: string | null): string {
  if (!iso) return 'Noch nie verbunden'
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diff < 60) return 'Gerade eben'
  if (diff < 3600) return `Vor ${Math.floor(diff / 60)} Min.`
  if (diff < 86400) return `Vor ${Math.floor(diff / 3600)} Std.`
  return new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function DeviceManager({ onOpenFunctions }: { onOpenFunctions: () => void }) {
  const [ready, setReady] = useState(false)
  const [roomCode, setRoomCode] = useState<string | null>(null)
  const [devices, setDevices] = useState<RoomDevice[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [noticeKind, setNoticeKind] = useState<'error' | 'ok'>('ok')
  const [addOpen, setAddOpen] = useState(false)
  const [editingDevice, setEditingDevice] = useState<RoomDevice | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [copied, setCopied] = useState(false)
  const knownIdsRef = useRef<Set<string>>(new Set())

  const syncRoom = useCallback(() => {
    try {
      setRoomCode(window.localStorage.getItem(ROOM_STORAGE_KEY))
    } catch {
      setRoomCode(null)
    }
  }, [])

  useEffect(() => {
    syncRoom()
    setReady(true)
    window.addEventListener(ROOM_EVENT, syncRoom)
    window.addEventListener('storage', syncRoom)
    return () => {
      window.removeEventListener(ROOM_EVENT, syncRoom)
      window.removeEventListener('storage', syncRoom)
    }
  }, [syncRoom])

  const load = useCallback(async () => {
    if (!roomCode) {
      setDevices([])
      return
    }
    try {
      const { data, error: loadError } = await createClient().rpc('room_list_devices', { p_code: roomCode })
      if (loadError) {
        setError(rpcErrorMessage(loadError))
        setDevices([])
        return
      }
      setDevices(Array.isArray(data?.devices) ? (data.devices as RoomDevice[]) : [])
      setError('')
    } catch {
      setError('Keine Verbindung zum Server. Bitte Internetverbindung prüfen.')
    }
  }, [roomCode])

  useEffect(() => {
    if (!roomCode) return
    void load()
    const timer = window.setInterval(() => { void load() }, 3000)
    return () => window.clearInterval(timer)
  }, [roomCode, load])

  useEffect(() => {
    if (!addOpen) return
    const added = devices.find((device) => !knownIdsRef.current.has(device.id))
    if (!added) return
    setAddOpen(false)
    setNoticeKind('ok')
    setNotice(`Computer „${added.name}“ wurde mit der Website verbunden und ist jetzt im Raum.`)
  }, [devices, addOpen])

  async function refreshNow() {
    setRefreshing(true)
    await load()
    window.setTimeout(() => setRefreshing(false), 600)
  }

  async function copyRoomCode() {
    if (!roomCode) return
    try {
      await navigator.clipboard.writeText(roomCode)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  function openAdd() {
    knownIdsRef.current = new Set(devices.map((device) => device.id))
    setAddOpen(true)
  }

  async function saveEdit(values: DeviceFormValues): Promise<string | null> {
    if (!roomCode || !editingDevice) return 'Kein Computer ausgewählt.'
    try {
      const { error: saveError } = await createClient().rpc('room_update_device', {
        p_code: roomCode,
        p_device_id: editingDevice.id,
        p_name: values.name,
        p_hostname: values.hostname,
        p_platform: values.platform,
      })
      if (saveError) return rpcErrorMessage(saveError)
      setEditingDevice(null)
      setNoticeKind('ok')
      setNotice('Computer wurde gespeichert.')
      await load()
      return null
    } catch {
      return 'Der Computer konnte nicht gespeichert werden. Bitte versuche es erneut.'
    }
  }

  async function deleteDevice(device: RoomDevice) {
    if (!roomCode) return
    if (!window.confirm(`Computer „${device.name}“ aus dem Raum entfernen?`)) return
    try {
      const { error: deleteError } = await createClient().rpc('room_delete_device', {
        p_code: roomCode,
        p_device_id: device.id,
      })
      if (deleteError) {
        setNoticeKind('error')
        setNotice(rpcErrorMessage(deleteError))
        return
      }
      setNoticeKind('ok')
      setNotice('Computer wurde entfernt.')
      await load()
    } catch {
      setNoticeKind('error')
      setNotice('Der Computer konnte nicht entfernt werden. Bitte versuche es erneut.')
    }
  }

  return (
    <>
      <div className="welcome-row">
        <div>
          <p className="eyebrow">GERÄTE</p>
          <h1>Deine Computer.</h1>
          <p className="subheading">Computer mit Pairing-Code hinzufügen, bearbeiten und entfernen.</p>
        </div>
        <div className="room-device-actions">
          <button type="button" className="secondary-button" onClick={() => { void refreshNow() }} disabled={!roomCode || refreshing}>
            <RefreshCw size={14} className={refreshing ? 'spin' : ''} /> Aktualisieren
          </button>
          <button type="button" className="primary-button add-device" onClick={openAdd} disabled={!roomCode}>
            <Plus size={17} /> Gerät hinzufügen
          </button>
        </div>
      </div>
      {notice && <div className={`room-notice room-notice-wide ${noticeKind === 'ok' ? 'room-notice-ok' : 'room-notice-error'}`} role={noticeKind === 'ok' ? 'status' : 'alert'}>{notice}</div>}
      {error && <div className="room-notice room-notice-error room-notice-wide" role="alert">{error}</div>}
      {!ready ? (
        <div className="panel room-embed-loading"><LoaderCircle className="spin" size={22} /></div>
      ) : !roomCode ? (
        <div className="panel">
          <div className="empty-state">
            <div className="empty-illustration"><Monitor size={28} /><span><Plus size={15} /></span></div>
            <h3>Noch kein Raum</h3>
            <p>Öffne „Funktionen“, erstelle einen Raum oder tritt einem Raum bei. Danach kannst du hier Computer mit ihrem Pairing-Code hinzufügen, bearbeiten und entfernen.</p>
            <button type="button" className="secondary-button" onClick={onOpenFunctions}><KeyRound size={16} /> Raum öffnen</button>
          </div>
        </div>
      ) : (
        <>
          <div className="panel device-room-bar">
            <div className="device-room-code">
              <KeyRound size={14} />
              <span>RAUM-CODE</span>
              <strong>{roomCode}</strong>
            </div>
            <div className="room-device-actions">
              <button type="button" className="secondary-button" onClick={() => { void copyRoomCode() }}>
                {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Kopiert' : 'Code kopieren'}
              </button>
              <button type="button" className="secondary-button" onClick={onOpenFunctions}><KeyRound size={14} /> Befehle &amp; Steuerung</button>
            </div>
          </div>
          {devices.length === 0 ? (
            <div className="panel">
              <div className="empty-state">
                <div className="empty-illustration"><Monitor size={28} /><span><Plus size={15} /></span></div>
                <h3>Noch keine Computer</h3>
                <p>Klicke auf „Gerät hinzufügen“, starte den Agenten auf dem Computer und gib dort den angezeigten Pairing-Code ein.</p>
                <button type="button" className="secondary-button" onClick={openAdd}><Plus size={16} /> Gerät hinzufügen</button>
              </div>
            </div>
          ) : (
            <div className="device-cards">
              {devices.map((device) => {
                const online = device.online
                return (
                  <article className="device-card" key={device.id}>
                    <div className="device-card-head">
                      <div className="device-icon">{device.platform === 'windows' ? <Monitor size={19} /> : <Cpu size={19} />}</div>
                      <div className="device-info"><strong>{device.name}</strong><span>{device.hostname || 'Kein Hostname'}</span></div>
                      <span className={`status-label ${online ? 'status-online' : 'status-offline'}`}><i />{online ? 'Online' : 'Offline'}</span>
                    </div>
                    <div className="device-meta">
                      <div className="meta-box"><span>Plattform</span><strong>{platformLabel(device.platform)}</strong></div>
                      <div className="meta-box"><span>System</span><strong>{device.os_version || 'Unbekannt'}</strong></div>
                      <div className="meta-box"><span>Agent</span><strong>{device.agent_version || 'Unbekannt'}</strong></div>
                      <div className="meta-box"><span>Zuletzt gesehen</span><strong>{relativeTime(device.last_seen_at)}</strong></div>
                      <div className="meta-box"><span>Hinzugefügt</span><strong>{formatDateTime(device.created_at)}</strong></div>
                    </div>
                    <div className="device-card-actions">
                      <button type="button" className="secondary-button" onClick={() => setEditingDevice(device)}>
                        <Pencil size={14} /> Bearbeiten
                      </button>
                      <button type="button" className="secondary-button danger-button" onClick={() => { void deleteDevice(device) }}>
                        <Trash2 size={14} /> Entfernen
                      </button>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </>
      )}
      {addOpen && roomCode && (
        <PairingCodeModal
          roomCode={roomCode}
          onClose={() => setAddOpen(false)}
        />
      )}
      {editingDevice && (
        <DeviceFormModal
          key={editingDevice.id}
          eyebrow="GERÄT BEARBEITEN"
          title="Computer bearbeiten"
          description="Ändere den Namen, Hostname oder die Plattform dieses Computers."
          submitLabel="Speichern"
          initialName={editingDevice.name}
          initialHostname={editingDevice.hostname}
          initialPlatform={editingDevice.platform}
          onSubmit={saveEdit}
          onClose={() => setEditingDevice(null)}
        />
      )}
    </>
  )
}
