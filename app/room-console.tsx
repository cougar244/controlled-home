'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createClient } from '@/lib/supabase/client'
import {
  Activity, Check, ChevronLeft, Clock, Command, Copy, Cpu, File, Folder, FolderOpen,
  KeyRound, LoaderCircle, Monitor, Pencil, Play, Plus, RefreshCw, Send, ShieldCheck, Terminal,
  Trash2, Wifi, WifiOff, X,
} from 'lucide-react'
import { DeviceFormModal, PairingCodeModal, type DeviceFormValues } from './room-device-dialogs'
import { formatRoomCode, ROOM_EVENT, ROOM_STORAGE_KEY, rpcErrorMessage } from './room-utils'

const POLL_MS = 2500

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

type CommandKind = 'shell' | 'run_file' | 'list_dir'
type CommandStatus = 'pending' | 'running' | 'done' | 'failed' | 'expired'

type RoomCommand = {
  id: string
  kind: CommandKind
  payload: { command?: string; cwd?: string; shell?: string; path?: string; args?: string }
  status: CommandStatus
  output: string | null
  exit_code: number | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

type DirEntry = { name: string; path: string; is_dir: boolean; size: number | null; runnable: boolean }
type DirListing = { path: string; parent: string | null; entries: DirEntry[]; truncated?: boolean }

function relativeTime(iso: string | null): string {
  if (!iso) return 'noch nie'
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diff < 5) return 'gerade eben'
  if (diff < 60) return `vor ${diff} Sek.`
  if (diff < 3600) return `vor ${Math.floor(diff / 60)} Min.`
  if (diff < 86400) return `vor ${Math.floor(diff / 3600)} Std.`
  return new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function clockTime(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function formatSize(size: number | null): string {
  if (size == null) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

function statusLabel(status: CommandStatus): string {
  if (status === 'pending') return 'Wartet'
  if (status === 'running') return 'Läuft'
  if (status === 'done') return 'Fertig'
  if (status === 'failed') return 'Fehler'
  return 'Abgelaufen'
}

function commandSummary(command: RoomCommand): string {
  if (command.kind === 'shell') return command.payload.command ?? ''
  if (command.kind === 'run_file') return command.payload.path ?? ''
  return command.payload.path || 'Benutzerordner'
}

function commandTitle(command: RoomCommand): string {
  if (command.kind === 'shell') return 'Befehl'
  if (command.kind === 'run_file') return 'Datei ausführen'
  return 'Ordner'
}

export function RoomConsole({ embedded = false }: { embedded?: boolean }) {
  const [ready, setReady] = useState(false)
  const [roomCode, setRoomCode] = useState<string | null>(null)
  const [devices, setDevices] = useState<RoomDevice[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [commands, setCommands] = useState<RoomCommand[]>([])
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [noticeKind, setNoticeKind] = useState<'error' | 'ok'>('error')
  const [codeInput, setCodeInput] = useState('')
  const [creating, setCreating] = useState(false)
  const [joining, setJoining] = useState(false)
  const [sending, setSending] = useState(false)
  const [commandText, setCommandText] = useState('')
  const [shell, setShell] = useState('auto')
  const [cwd, setCwd] = useState('')
  const [folderInput, setFolderInput] = useState('')
  const [copied, setCopied] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [editingDevice, setEditingDevice] = useState<RoomDevice | null>(null)

  const roomRef = useRef<string | null>(null)
  const selectedRef = useRef<string | null>(null)
  const busyRef = useRef(false)
  const knownIdsRef = useRef<Set<string>>(new Set())

  const showMessage = useCallback((text: string, kind: 'error' | 'ok' = 'error') => {
    setNotice(text)
    setNoticeKind(kind)
  }, [])

  const applyRoom = useCallback((code: string | null) => {
    roomRef.current = code
    selectedRef.current = null
    setRoomCode(code)
    setDevices([])
    setCommands([])
    setSelectedId(null)
    setLoadError('')
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(ROOM_EVENT))
  }, [])

  useEffect(() => {
    let stored = window.localStorage.getItem(ROOM_STORAGE_KEY)
    try {
      const params = new URLSearchParams(window.location.search)
      const fromUrl = params.get('room')
      if (fromUrl) {
        const raw = fromUrl.toUpperCase().replace(/[^0-9A-Z]/g, '')
        if (raw.length >= 8) {
          stored = formatRoomCode(raw)
          window.localStorage.setItem(ROOM_STORAGE_KEY, stored)
          params.delete('room')
          const query = params.toString()
          window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`)
        }
      }
    } catch {
      // ignore URL errors and use the stored room
    }
    if (stored) {
      roomRef.current = stored
      setRoomCode(stored)
    }
    setReady(true)
  }, [])

  const load = useCallback(async (force = false) => {
    const code = roomRef.current
    if (!code) return
    if (busyRef.current && !force) return
    busyRef.current = true
    try {
      const supabase = createClient()
      const { data, error } = await supabase.rpc('room_list_devices', { p_code: code })
      if (error) {
        setLoadError(rpcErrorMessage(error))
        busyRef.current = false
        return
      }
      const list: RoomDevice[] = Array.isArray(data?.devices) ? (data.devices as RoomDevice[]) : []
      setDevices(list)
      setLoadError('')

      let nextSelected = selectedRef.current
      if (nextSelected && !list.some((device) => device.id === nextSelected)) nextSelected = null
      if (!nextSelected) nextSelected = list[0]?.id ?? null
      if (nextSelected !== selectedRef.current) {
        selectedRef.current = nextSelected
        setSelectedId(nextSelected)
      }

      if (nextSelected) {
        const { data: commandData, error: commandError } = await supabase.rpc('room_list_commands', {
          p_code: code,
          p_device_id: nextSelected,
          p_limit: 40,
        })
        if (commandError) {
          setLoadError(rpcErrorMessage(commandError))
        } else {
          setCommands(Array.isArray(commandData?.commands) ? (commandData.commands as RoomCommand[]) : [])
        }
      } else {
        setCommands([])
      }
    } catch {
      setLoadError('Keine Verbindung zum Server. Bitte Internetverbindung prüfen.')
    } finally {
      busyRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!roomCode) return
    void load()
    const timer = window.setInterval(() => { void load() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [roomCode, load])

  useEffect(() => {
    if (!addOpen) return
    const added = devices.find((device) => !knownIdsRef.current.has(device.id))
    if (!added) return
    setAddOpen(false)
    selectedRef.current = added.id
    setSelectedId(added.id)
    setCommands([])
    showMessage(`Computer „${added.name}“ wurde mit der Website verbunden und ist jetzt hier im Raum.`, 'ok')
    void load(true)
  }, [devices, addOpen, load, showMessage])

  function selectDevice(id: string) {
    selectedRef.current = id
    setSelectedId(id)
    setCommands([])
    void load()
  }

  async function createRoom() {
    setCreating(true)
    showMessage('', 'ok')
    try {
      const { data, error } = await createClient().rpc('create_room', { p_label: null })
      if (error) {
        showMessage(rpcErrorMessage(error))
        return
      }
      const code = String(data?.code ?? '')
      if (!code) {
        showMessage('Der Raum konnte nicht erstellt werden.')
        return
      }
      window.localStorage.setItem(ROOM_STORAGE_KEY, code)
      applyRoom(code)
      showMessage(`Neuer Raum erstellt. Gib diesen Code im Agenten ein: ${code}`, 'ok')
    } catch {
      showMessage('Der Raum konnte nicht erstellt werden. Bitte versuche es erneut.')
    } finally {
      setCreating(false)
    }
  }

  async function joinRoom(event?: FormEvent) {
    event?.preventDefault()
    const raw = codeInput.toUpperCase().replace(/[^0-9A-Z]/g, '')
    if (raw.length < 8) {
      showMessage('Bitte gib einen Raum-Code ein (z. B. ABCD-EFGH-JKLM).')
      return
    }
    const code = formatRoomCode(raw)
    setJoining(true)
    showMessage('', 'ok')
    try {
      const { error } = await createClient().rpc('room_list_devices', { p_code: code })
      if (error) {
        showMessage(rpcErrorMessage(error))
        return
      }
      window.localStorage.setItem(ROOM_STORAGE_KEY, code)
      setCodeInput('')
      applyRoom(code)
    } catch {
      showMessage('Keine Verbindung zum Server. Bitte Internetverbindung prüfen.')
    } finally {
      setJoining(false)
    }
  }

  function leaveRoom() {
    window.localStorage.removeItem(ROOM_STORAGE_KEY)
    applyRoom(null)
    showMessage('', 'ok')
  }

  async function refreshNow() {
    setRefreshing(true)
    await load(true)
    window.setTimeout(() => setRefreshing(false), 600)
  }

  async function copyCode() {
    if (!roomCode) return
    try {
      await navigator.clipboard.writeText(roomCode)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  async function sendCommand(kind: CommandKind, payload: Record<string, unknown>): Promise<boolean> {
    const code = roomRef.current
    const deviceId = selectedRef.current
    if (!code || !deviceId) return false
    setSending(true)
    try {
      const { error } = await createClient().rpc('room_create_command', {
        p_code: code,
        p_device_id: deviceId,
        p_kind: kind,
        p_payload: payload,
      })
      if (error) {
        showMessage(rpcErrorMessage(error))
        return false
      }
      showMessage('', 'ok')
      await load(true)
      return true
    } catch {
      showMessage('Der Befehl konnte nicht gesendet werden. Bitte erneut versuchen.')
      return false
    } finally {
      setSending(false)
    }
  }

  const selectedDevice = devices.find((device) => device.id === selectedId) ?? null
  const online = selectedDevice?.online ?? false

  async function submitShell(event: FormEvent) {
    event.preventDefault()
    const command = commandText.trim()
    if (!command || !online) return
    const ok = await sendCommand('shell', { command, cwd: cwd.trim(), shell })
    if (ok) setCommandText('')
  }

  async function listFolder(pathOverride?: string) {
    if (!online) return
    const target = pathOverride !== undefined ? pathOverride : folderInput.trim()
    await sendCommand('list_dir', { path: target })
  }

  async function runFile(path: string) {
    if (!online) return
    await sendCommand('run_file', { path, cwd: cwd.trim(), args: '' })
  }

  async function deleteDevice() {
    const code = roomRef.current
    const deviceId = selectedRef.current
    if (!code || !deviceId) return
    if (!window.confirm('Diesen Computer aus dem Raum entfernen? Der Agent muss danach mit einem neuen Pairing-Code verbunden werden.')) return
    try {
      const { error } = await createClient().rpc('room_delete_device', { p_code: code, p_device_id: deviceId })
      if (error) {
        showMessage(rpcErrorMessage(error))
        return
      }
      selectedRef.current = null
      setSelectedId(null)
      setCommands([])
      showMessage('Computer wurde entfernt.', 'ok')
      await load(true)
    } catch {
      showMessage('Der Computer konnte nicht entfernt werden. Bitte erneut versuchen.')
    }
  }

  function openAdd() {
    knownIdsRef.current = new Set(devices.map((device) => device.id))
    setAddOpen(true)
  }

  async function saveEdit(values: DeviceFormValues): Promise<string | null> {
    const code = roomRef.current
    const device = editingDevice
    if (!code || !device) return 'Kein Computer ausgewählt.'
    try {
      const { error } = await createClient().rpc('room_update_device', {
        p_code: code,
        p_device_id: device.id,
        p_name: values.name,
        p_hostname: values.hostname,
        p_platform: values.platform,
      })
      if (error) return rpcErrorMessage(error)
      setEditingDevice(null)
      showMessage('Computer wurde gespeichert.', 'ok')
      await load(true)
      return null
    } catch {
      return 'Der Computer konnte nicht gespeichert werden. Bitte versuche es erneut.'
    }
  }

  const latestListing = useMemo<DirListing | null>(() => {
    for (const command of commands) {
      if (command.kind === 'list_dir' && command.status === 'done' && command.output) {
        try {
          const parsed = JSON.parse(command.output) as DirListing
          if (parsed && Array.isArray(parsed.entries)) return parsed
        } catch {
          return null
        }
      }
    }
    return null
  }, [commands])

  const notices = (
    <>
      {notice && <div className={`room-notice room-notice-wide ${noticeKind === 'error' ? 'room-notice-error' : 'room-notice-ok'}`} role={noticeKind === 'error' ? 'alert' : 'status'}>{notice}</div>}
      {loadError && <div className="room-notice room-notice-error room-notice-wide" role="alert">{loadError}</div>}
    </>
  )

  const onboardingBody = (
    <>
      <p className="eyebrow">RAUMZUGANG</p>
      <h2 className="onboard-title">Verbinde deine Computer.</h2>
      <p className="onboard-copy">Erstelle einen Raum und füge deine Computer mit einem Pairing-Code hinzu. Starte den Agenten auf dem Computer und gib dort den Pairing-Code von der Website ein. Danach sendest du Befehle und startest Dateien in Ordnern.</p>
      {notice && (
        <p className={`room-notice ${noticeKind === 'error' ? 'room-notice-error' : 'room-notice-ok'}`} role={noticeKind === 'error' ? 'alert' : 'status'}>
          {notice}
        </p>
      )}
      <form className="onboard-form" onSubmit={joinRoom}>
        <label className="room-label" htmlFor="room-code">Raum-Code</label>
        <div className="onboard-row">
          <input
            id="room-code"
            className="room-input room-input-code"
            value={codeInput}
            onChange={(event) => setCodeInput(formatRoomCode(event.target.value))}
            placeholder="ABCD-EFGH-JKLM"
            autoComplete="off"
            spellCheck={false}
          />
          <button className="primary-button onboard-join" type="submit" disabled={joining}>
            {joining ? <LoaderCircle className="spin" size={15} /> : <KeyRound size={15} />} Beitreten
          </button>
        </div>
      </form>
      <div className="auth-divider"><span>oder</span></div>
      <button className="secondary-button onboard-create" type="button" onClick={createRoom} disabled={creating}>
        {creating ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />} Neuen Raum erstellen
      </button>
      <div className="onboard-steps">
        <strong>So geht es:</strong>
        <ol>
          <li>Raum erstellen oder einem Raum beitreten.</li>
          <li>Unter „Geräte“ oder hier auf <strong>„Gerät hinzufügen“</strong> klicken. Die Website zeigt einen Pairing-Code.</li>
          <li>Agent starten: <strong>ControlledHomeAgent.exe</strong> (Windows) oder <strong>python3 controlled_home_agent.py</strong> (Linux/Odroid, ohne Grafik mit <strong>--console</strong>).</li>
          <li>Im Agenten den Pairing-Code und einen Computernamen eingeben und auf <strong>„Computer verbinden“</strong> klicken. Der Computer erscheint dann hier und im Dashboard des Agenten.</li>
        </ol>
      </div>
    </>
  )

  if (!ready) {
    if (embedded) {
      return <div className="room-embed room-embed-loading"><LoaderCircle className="spin" size={22} /></div>
    }
    return (
      <main className="app-shell room-shell">
        <div className="onboard-wrap"><LoaderCircle className="spin" size={22} /></div>
      </main>
    )
  }

  if (!roomCode) {
    if (embedded) {
      return (
        <div className="room-embed">
          <div className="welcome-row">
            <div>
              <p className="eyebrow">FUNKTIONEN</p>
              <h1>Raumsteuerung.</h1>
              <p className="subheading">Verbinde Computer über einen Raum-Code und steuere sie mit Shell-Befehlen.</p>
            </div>
          </div>
          <section className="panel room-embed-onboard">{onboardingBody}</section>
        </div>
      )
    }
    return (
      <main className="app-shell room-shell">
        <div className="onboard-wrap">
          <section className="onboard-card">
            <div className="brand onboard-brand">
              <span className="brand-icon"><Command size={18} /></span>
              <span>controlled<span className="brand-light">home</span></span>
            </div>
            {onboardingBody}
          </section>
        </div>
      </main>
    )
  }

  const roomContent = (
    <>
      {notices}
      {!selectedDevice ? (
        <>
          <div className="welcome-row">
            <div>
              <p className="eyebrow">MEIN RAUM</p>
              <h1>Warte auf deine Computer.</h1>
              <p className="subheading">Füge einen Computer mit einem Pairing-Code hinzu. Der Raum-Code verbindet nur Website und Agent.</p>
            </div>
          </div>
          <div className="panel room-waiting">
            <p className="eyebrow">RAUM-CODE</p>
            <button type="button" className="room-code-big" onClick={() => { void copyCode() }} title="Code kopieren">
              {roomCode} {copied ? <Check size={18} /> : <Copy size={18} />}
            </button>
            <p className="room-hint">Jeder, der diesen Code kennt, kann Computer in diesem Raum steuern. Teile ihn nur mit Personen, denen du vertraust.</p>
            <div className="room-device-actions room-waiting-actions">
              <button type="button" className="primary-button" onClick={openAdd}>
                <Plus size={15} /> Gerät hinzufügen
              </button>
              <button type="button" className="secondary-button" onClick={() => { void copyCode() }}>
                {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Code kopiert' : 'Raum-Code kopieren'}
              </button>
            </div>
            <ol className="room-howto">
              <li>Klicke auf <strong>Gerät hinzufügen</strong>. Die Website zeigt einen Pairing-Code.</li>
              <li>Starte den Agenten auf dem Computer und gib dort den Pairing-Code sowie einen Namen ein.</li>
              <li>Klicke im Agenten auf <strong>Computer verbinden</strong>. Der Computer wird online und erscheint hier.</li>
            </ol>
          </div>
        </>
      ) : (
        <>
          <div className="welcome-row">
            <div>
              <p className="eyebrow">{online ? 'COMPUTER · ONLINE' : 'COMPUTER · OFFLINE'}</p>
              <h1>{selectedDevice.name}</h1>
              <p className="subheading">
                {selectedDevice.hostname} · {selectedDevice.platform}
                {selectedDevice.os_version ? ` · ${selectedDevice.os_version}` : ''}
                {selectedDevice.agent_version ? ` · Agent ${selectedDevice.agent_version}` : ''}
                {` · zuletzt gesehen ${relativeTime(selectedDevice.last_seen_at)}`}
              </p>
            </div>
            <div className="room-device-actions">
              <span className={`room-online ${online ? 'is-online' : ''}`}>
                {online ? <Wifi size={14} /> : <WifiOff size={14} />} {online ? 'Online' : 'Offline'}
              </span>
              <button type="button" className="secondary-button" onClick={() => setEditingDevice(selectedDevice)}>
                <Pencil size={14} /> Bearbeiten
              </button>
              <button type="button" className="secondary-button" onClick={() => { void deleteDevice() }}>
                <Trash2 size={14} /> Entfernen
              </button>
            </div>
          </div>
          {!online && (
            <div className="room-notice room-notice-warn room-notice-wide">
              Dieser Computer ist offline. Befehle werden erst ausgeführt, wenn der Agent wieder läuft. Starte den Agenten auf dem Computer.
            </div>
          )}
          <div className="room-actions-grid">
            <section className="panel">
              <div className="panel-heading">
                <div><p className="eyebrow">TERMINAL</p><h2>Befehl ausführen</h2></div>
                <Terminal size={17} />
              </div>
              <form className="term-form" onSubmit={submitShell}>
                <label className="room-label" htmlFor="cmd-text">Befehl</label>
                <textarea
                  id="cmd-text"
                  className="room-input room-textarea"
                  rows={3}
                  value={commandText}
                  onChange={(event) => setCommandText(event.target.value)}
                  placeholder="z. B. dir  oder  echo Hallo"
                  spellCheck={false}
                />
                <div className="term-row">
                  <div className="room-field">
                    <label className="room-label" htmlFor="cmd-shell">Shell</label>
                    <select id="cmd-shell" className="room-input room-select" value={shell} onChange={(event) => setShell(event.target.value)}>
                      <option value="auto">Automatisch</option>
                      <option value="cmd">CMD (Windows)</option>
                      <option value="powershell">PowerShell</option>
                      <option value="bash">Bash</option>
                    </select>
                  </div>
                  <div className="room-field room-field-grow">
                    <label className="room-label" htmlFor="cmd-cwd">Arbeitsordner (optional)</label>
                    <input
                      id="cmd-cwd"
                      className="room-input"
                      value={cwd}
                      onChange={(event) => setCwd(event.target.value)}
                      placeholder="z. B. C:\Users\Name\Projekte"
                      spellCheck={false}
                    />
                  </div>
                </div>
                <button className="primary-button term-submit" type="submit" disabled={sending || !online || !commandText.trim()}>
                  <Send size={15} /> {sending ? 'Sende …' : 'Ausführen'}
                </button>
              </form>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <div><p className="eyebrow">DATEIEN</p><h2>Ordner &amp; Dateien</h2></div>
                <FolderOpen size={17} />
              </div>
              <form
                className="term-form"
                onSubmit={(event) => { event.preventDefault(); void listFolder() }}
              >
                <label className="room-label" htmlFor="folder-input">Ordner auf dem Computer</label>
                <div className="onboard-row">
                  <input
                    id="folder-input"
                    className="room-input"
                    value={folderInput}
                    onChange={(event) => setFolderInput(event.target.value)}
                    placeholder="Leer = Benutzerordner"
                    spellCheck={false}
                  />
                  <button className="secondary-button" type="submit" disabled={sending || !online}>
                    <Folder size={14} /> Ordner anzeigen
                  </button>
                </div>
              </form>
              {latestListing ? (
                <div className="file-browser">
                  <div className="file-browser-head">
                    {latestListing.parent ? (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Übergeordneter Ordner"
                        onClick={() => { setFolderInput(latestListing.parent as string); void listFolder(latestListing.parent as string) }}
                      >
                        <ChevronLeft size={15} />
                      </button>
                    ) : (
                      <span className="icon-button" aria-hidden="true"><ChevronLeft size={15} /></span>
                    )}
                    <span className="file-path">{latestListing.path}</span>
                  </div>
                  {latestListing.entries.length === 0 ? (
                    <p className="room-hint">Dieser Ordner ist leer.</p>
                  ) : (
                    <div className="file-list">
                      {latestListing.entries.map((entry) => (
                        <div className="file-row" key={entry.path}>
                          {entry.is_dir ? <Folder size={15} /> : <File size={15} />}
                          {entry.is_dir ? (
                            <button
                              type="button"
                              className="file-name file-button"
                              onClick={() => { setFolderInput(entry.path); void listFolder(entry.path) }}
                            >
                              {entry.name}
                            </button>
                          ) : (
                            <span className="file-name">{entry.name}</span>
                          )}
                          <span className="file-size">{entry.is_dir ? 'Ordner' : formatSize(entry.size)}</span>
                          {entry.runnable && (
                            <button
                              type="button"
                              className="secondary-button file-run"
                              disabled={sending || !online}
                              onClick={() => { void runFile(entry.path) }}
                            >
                              <Play size={13} /> Ausführen
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {latestListing.truncated && <p className="room-hint">Nur die ersten 500 Einträge werden angezeigt.</p>}
                </div>
              ) : (
                <p className="room-hint">Klicke auf „Ordner anzeigen“, um Dateien und Unterordner zu sehen. Ausführbare Dateien (.exe, .bat, .cmd, .ps1, .py, .sh) kannst du direkt starten.</p>
              )}
            </section>
          </div>
          <section className="panel room-history">
            <div className="panel-heading">
              <div><p className="eyebrow">VERLAUF</p><h2>Befehle &amp; Ausgaben <span>{commands.length}</span></h2></div>
              <Activity size={17} />
            </div>
            {commands.length === 0 ? (
              <div className="empty-state">
                <div className="empty-illustration"><Clock size={24} /></div>
                <h3>Noch keine Befehle</h3>
                <p>Sende oben einen Befehl oder zeige einen Ordner an. Die Ausgabe erscheint hier.</p>
              </div>
            ) : (
              <div className="cmd-list">
                {commands.map((command) => (
                  <article className="cmd-item" key={command.id}>
                    <div className="cmd-head">
                      <span className={`cmd-status cmd-status-${command.status}`}>{statusLabel(command.status)}</span>
                      <strong>{commandTitle(command)}</strong>
                      <code className="cmd-summary">{commandSummary(command)}</code>
                      <span className="cmd-time"><Clock size={11} /> {clockTime(command.created_at)}</span>
                    </div>
                    {command.kind !== 'list_dir' && command.output && (
                      <pre className={`cmd-output ${command.exit_code ? 'cmd-output-error' : ''}`}>{command.output}</pre>
                    )}
                    {command.kind === 'list_dir' && command.status === 'failed' && command.output && (
                      <pre className="cmd-output cmd-output-error">{command.output}</pre>
                    )}
                    {command.kind === 'shell' && command.status !== 'pending' && command.status !== 'running' && command.exit_code !== null && (
                      <span className="cmd-exit">Exit-Code {command.exit_code}</span>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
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
      {addOpen && (
        <PairingCodeModal
          roomCode={roomCode}
          onClose={() => setAddOpen(false)}
        />
      )}
    </>
  )

  if (embedded) {
    return (
      <div className="room-embed">
        <div className="welcome-row">
          <div>
            <p className="eyebrow">FUNKTIONEN</p>
            <h1>Raum &amp; Befehle.</h1>
            <p className="subheading">Computer im Raum steuern, Shell-Befehle senden und Dateien ausführen.</p>
          </div>
          <div className="room-device-actions">
            <button type="button" className="secondary-button" onClick={() => { void copyCode() }}>
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Kopiert' : 'Code kopieren'}
            </button>
            <button type="button" className="secondary-button" onClick={() => { void refreshNow() }}>
              <RefreshCw size={14} className={refreshing ? 'spin' : ''} /> Aktualisieren
            </button>
            <button type="button" className="secondary-button" onClick={leaveRoom}>
              <X size={14} /> Raum verlassen
            </button>
          </div>
        </div>
        <div className="panel room-embed-bar">
          <div className="room-embed-code">
            <span className="room-label">RAUM-CODE</span>
            <span className="room-embed-code-value">{roomCode}</span>
          </div>
          <nav className="room-device-tabs" aria-label="Computer im Raum">
            {devices.map((device) => (
              <button
                type="button"
                key={device.id}
                className={`room-device-tab ${selectedId === device.id ? 'is-active' : ''}`}
                onClick={() => selectDevice(device.id)}
              >
                {device.platform === 'windows' ? <Monitor size={15} /> : <Cpu size={15} />}
                <span>{device.name}</span>
                <span className={`nav-dot ${device.online ? 'online' : ''}`} />
              </button>
            ))}
            {devices.length === 0 && <span className="room-hint">Noch keine Computer verbunden. Klicke auf „Gerät hinzufügen“ und gib den Pairing-Code im Agenten ein.</span>}
          </nav>
          <button type="button" className="secondary-button room-add-device" onClick={openAdd}>
            <Plus size={14} /> Gerät hinzufügen
          </button>
        </div>
        {roomContent}
      </div>
    )
  }

  return (
    <main className="app-shell room-shell">
      <aside className="sidebar room-sidebar">
        <div className="brand">
          <span className="brand-icon"><Command size={18} /></span>
          <span>controlled<span className="brand-light">home</span></span>
        </div>
        <div className="workspace-switch room-chip">
          <span className="workspace-avatar"><KeyRound size={15} /></span>
          <span className="workspace-text"><strong>Mein Raum</strong><small className="room-chip-code">{roomCode}</small></span>
          <button className="icon-button room-copy" type="button" onClick={copyCode} aria-label="Raum-Code kopieren" title="Raum-Code kopieren">
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
        <p className="nav-caption">COMPUTER{devices.length > 0 ? ` · ${devices.length}` : ''}</p>
        <nav aria-label="Computer" className="main-nav">
          {devices.map((device) => (
            <button
              type="button"
              key={device.id}
              className={`nav-link room-device-link ${selectedId === device.id ? 'nav-active' : ''}`}
              onClick={() => selectDevice(device.id)}
            >
              {device.platform === 'windows' ? <Monitor size={16} /> : <Cpu size={16} />}
              <span className="room-device-name">{device.name}</span>
              <span className={`nav-dot ${device.online ? 'online' : ''}`} />
            </button>
          ))}
          {devices.length === 0 && <p className="room-empty-nav">Noch keine Computer verbunden.</p>}
          <button type="button" className="nav-link room-device-link room-add-nav" onClick={openAdd}>
            <Plus size={16} />
            <span className="room-device-name">Gerät hinzufügen</span>
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="security-card"><ShieldCheck size={17} /><div><strong>Raum-Code = Zugang</strong><span>Nur wer den Code kennt, sieht diesen Raum.</span></div></div>
          <button className="profile-button" type="button" onClick={leaveRoom}>
            <span className="profile-avatar"><X size={15} /></span>
            <span className="profile-copy"><strong>Raum verlassen</strong><small>Code aus diesem Browser löschen</small></span>
          </button>
        </div>
      </aside>
      <section className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>Mein Raum</span><span className="crumb-slash">/</span><strong>{selectedDevice ? selectedDevice.name : 'Übersicht'}</strong></div>
          <div className="top-actions">
            <div className="server-pill"><span className="server-dot" /><span>Server verbunden</span></div>
            <button className="icon-button" type="button" aria-label="Aktualisieren" onClick={() => { void refreshNow() }}>
              <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
            </button>
          </div>
        </header>
        <div className="page-content">
          {roomContent}
          <footer className="page-footer">
            <span>Controlled Home <b>·</b> Raumsteuerung</span>
            <span><span className="footer-dot" /> Befehle laufen auf deinen Computern</span>
          </footer>
        </div>
      </section>
    </main>
  )
}
