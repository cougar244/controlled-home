'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { Activity, ArrowDownLeft, ArrowUpRight, Check, ChevronDown, CircleHelp, Clock, Command, Cpu, KeyRound, LayoutDashboard, LogOut, Monitor, Moon, Plus, Radio, RefreshCw, Search, Settings2, ShieldCheck, Sun, Wifi, WifiOff } from 'lucide-react'
import { RoomConsole } from './room-console'
import { DeviceManager } from './device-manager'

type Device = { id: string; display_name: string | null; hostname: string | null; platform: string; os_version: string | null; agent_version: string | null; last_seen_at: string | null; paired_at?: string | null; created_at: string }
type Heartbeat = { id: number; device_id: string; received_at: string; agent_version: string | null }
type View = 'dashboard' | 'devices' | 'functions' | 'log' | 'settings'

const navItems: { id: View; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'devices', label: 'Geräte', icon: Monitor },
  { id: 'functions', label: 'Funktionen', icon: Command },
  { id: 'log', label: 'Protokoll', icon: Activity },
  { id: 'settings', label: 'Einstellungen', icon: Settings2 },
]

const pageTitles: Record<View, string> = {
  dashboard: 'Dashboard',
  devices: 'Geräte',
  functions: 'Funktionen',
  log: 'Protokoll',
  settings: 'Einstellungen',
}

function deviceLabel(device: Device) {
  return device.display_name || device.hostname || 'Unbenanntes Gerät'
}

function isOnline(device: Device, now: number) {
  return Boolean(device.last_seen_at && now - new Date(device.last_seen_at).getTime() < 90_000)
}

function relativeTime(value: string | null) {
  if (!value) return 'Noch nie verbunden'
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000))
  if (seconds < 60) return 'Gerade eben'
  if (seconds < 3600) return `Vor ${Math.floor(seconds / 60)} Min.`
  if (seconds < 86400) return `Vor ${Math.floor(seconds / 3600)} Std.`
  return new Date(value).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return '—'
  return new Date(value).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function Dashboard({ email, devices, heartbeats = [], dataUnavailable }: { email: string; devices: Device[]; heartbeats?: Heartbeat[]; dataUnavailable: boolean }) {
  const [dark, setDark] = useState(true)
  const [view, setView] = useState<View>('dashboard')
  const [query, setQuery] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [refreshing, setRefreshing] = useState(false)
  const router = useRouter()

  const activeDevices = devices.filter((device) => isOnline(device, now))
  const filteredDevices = devices.filter((device) => `${device.display_name ?? ''} ${device.hostname ?? ''} ${device.platform}`.toLowerCase().includes(query.toLowerCase()))
  const deviceById = new Map(devices.map((device) => [device.id, device]))
  const logEvents = [
    ...devices.flatMap((device) => (device.paired_at ?? device.created_at ? [{ key: `pair-${device.id}`, time: device.paired_at ?? device.created_at, kind: 'pair' as const, device: deviceLabel(device), detail: `Computer verbunden · ${device.platform}` }] : [])),
    ...heartbeats.map((beat) => ({ key: `beat-${beat.id}`, time: beat.received_at, kind: 'heartbeat' as const, device: deviceById.get(beat.device_id) ? deviceLabel(deviceById.get(beat.device_id) as Device) : 'Unbekanntes Gerät', detail: beat.agent_version ? `Heartbeat empfangen · Agent ${beat.agent_version}` : 'Heartbeat empfangen' })),
  ].sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime()).slice(0, 60)

  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 5_000)
    const poll = setInterval(() => router.refresh(), 15_000)
    return () => {
      clearInterval(clock)
      clearInterval(poll)
    }
  }, [router])

  async function signOut() {
    await createClient().auth.signOut()
    router.refresh()
  }

  function refreshDevices() {
    setRefreshing(true)
    router.refresh()
    setNow(Date.now())
    window.setTimeout(() => setRefreshing(false), 900)
  }

  return (
    <main className={`app-shell ${dark ? 'theme-dark' : 'theme-light'}`}>
      <aside className="sidebar">
        <button type="button" className="brand brand-button" onClick={() => setView('dashboard')}><span className="brand-icon"><Command size={19} /></span><span>controlled<span className="brand-light">home</span></span></button>
        <div className="workspace-switch"><span className="workspace-avatar">CH</span><span className="workspace-text"><strong>Mein Zuhause</strong><small>Persönlicher Bereich</small></span><ChevronDown size={15} /></div>
        <p className="nav-caption">ARBEITSBEREICH</p>
        <nav aria-label="Hauptnavigation" className="main-nav">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button type="button" key={id} onClick={() => setView(id)} aria-current={view === id ? 'page' : undefined} className={`nav-link ${view === id ? 'nav-active' : ''}`}>
              <Icon size={17} /><span>{label}</span>{id === 'devices' && devices.length > 0 && <span className="nav-count">{devices.length}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="security-card"><ShieldCheck size={17} /><div><strong>Privat & geschützt</strong><span>Nur du hast Zugriff</span></div><Check size={14} /></div>
          <button className="profile-button" onClick={signOut}><span className="profile-avatar">{email.slice(0, 1).toUpperCase()}</span><span className="profile-copy"><strong>{email}</strong><small>Persönliches Konto</small></span><LogOut size={16} className="profile-out" /></button>
        </div>
      </aside>
      <section className="main-area" id="overview">
        <header className="topbar">
          <div className="breadcrumb"><span>Mein Zuhause</span><span className="crumb-slash">/</span><strong>{pageTitles[view]}</strong></div>
          <div className="top-actions">
            <div className="server-pill"><span className="server-dot" /><span>Supabase verbunden</span></div>
            <button className="icon-button" aria-label={dark ? 'Helles Design aktivieren' : 'Dunkles Design aktivieren'} onClick={() => setDark(!dark)}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
            <button className="help-button" onClick={() => setView('functions')}><CircleHelp size={16} /><span>Hilfe</span></button>
          </div>
        </header>
        <div className="page-content">
          {view === 'dashboard' && (
            <>
              <div className="welcome-row"><div><p className="eyebrow">GERÄTEÜBERSICHT</p><h1>Alles im Blick.</h1><p className="subheading">Hier siehst du den aktuellen Status deiner Geräte.</p></div><button className="primary-button add-device" onClick={() => setView('functions')}><KeyRound size={17} /> Raum &amp; Befehle</button></div>
              {dataUnavailable && <div className="notice" role="status"><CircleHelp size={17} /><span>Die Gerätetabelle ist noch nicht verfügbar. Wende zuerst die enthaltene Supabase-Migration an, damit echte Gerätedaten angezeigt werden.</span></div>}
              <section className="metric-grid" aria-label="Geräteübersicht">
                <article className="metric-card"><div className="metric-top"><span>Alle Geräte</span><span className="metric-icon"><Monitor size={17} /></span></div><strong className="metric-number">{dataUnavailable ? '—' : devices.length.toString().padStart(2, '0')}</strong><div className="metric-foot"><span>Registrierte Geräte</span><span className="neutral-delta"><ArrowUpRight size={13} /> Gesamt</span></div></article>
                <article className="metric-card metric-featured"><div className="metric-top"><span>Aktiv</span><span className="metric-icon"><Wifi size={17} /></span></div><strong className="metric-number">{dataUnavailable ? '—' : activeDevices.length.toString().padStart(2, '0')}</strong><div className="metric-foot"><span>Zuletzt in den letzten 90 Sek.</span><span className="red-indicator"><span /> Live</span></div></article>
                <article className="metric-card"><div className="metric-top"><span>Inaktiv</span><span className="metric-icon"><WifiOff size={17} /></span></div><strong className="metric-number">{dataUnavailable ? '—' : (devices.length - activeDevices.length).toString().padStart(2, '0')}</strong><div className="metric-foot"><span>Warten auf Verbindung</span><span className="neutral-delta"><ArrowDownLeft size={13} /> Offline</span></div></article>
                <article className="metric-card"><div className="metric-top"><span>Verbindung</span><span className="metric-icon"><Radio size={17} /></span></div><strong className="metric-state">Aktiv</strong><div className="metric-foot"><span>Supabase-Heartbeat</span><span className="green-check"><Check size={13} /> Verbunden</span></div></article>
              </section>
              <section className="content-grid">
                <div className="panel device-panel" id="devices">
                  <div className="panel-heading"><div><p className="eyebrow">ÜBERSICHT</p><h2>Deine Geräte <span>{devices.length}</span></h2></div><button className="text-button" onClick={() => setView('devices')}>Alle Geräte <ArrowUpRight size={15} /></button></div>
                  <div className="device-toolbar"><div className="search-field"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Geräte durchsuchen" aria-label="Geräte durchsuchen" /></div><span className="sort-label">Zuletzt verbunden <ChevronDown size={14} /></span></div>
                  {devices.length === 0 ? (
                    <div className="empty-state"><div className="empty-illustration"><Monitor size={28} /><span><Plus size={15} /></span></div><h3>{dataUnavailable ? 'Verbindung vorbereiten' : 'Noch keine Geräte'}</h3><p>{dataUnavailable ? 'Sobald das Schema eingerichtet ist, erscheinen hier deine verbundenen Computer.' : 'Verbinde deinen ersten Computer, um seinen Online-Status hier zu sehen.'}</p><button className="secondary-button" onClick={() => setView('functions')}><KeyRound size={16} /> Raum öffnen</button></div>
                  ) : (
                    <div className="device-list">
                      {filteredDevices.map((device) => {
                        const online = isOnline(device, now)
                        return (
                          <article className="device-row" key={device.id}>
                            <div className="device-icon">{device.platform.toLowerCase().includes('windows') ? <Monitor size={19} /> : <Cpu size={19} />}</div>
                            <div className="device-info"><strong>{deviceLabel(device)}</strong><span>{device.platform}{device.os_version ? ` · ${device.os_version}` : ''}{device.agent_version ? ` · Agent ${device.agent_version}` : ''}</span></div>
                            <span className={`status-label ${online ? 'status-online' : 'status-offline'}`}><i />{online ? 'Online' : 'Offline'}</span>
                            <span className="device-last-seen" suppressHydrationWarning>{relativeTime(device.last_seen_at)}</span>
                          </article>
                        )
                      })}
                    </div>
                  )}
                  <div className="quick-actions">
                    <div className="quick-actions-heading"><h3>Schnellaktionen</h3><span>Direktzugriff</span></div>
                    <div className="quick-actions-row">
                      <button className="quick-action" onClick={() => setView('functions')}><span className="quick-action-icon"><KeyRound size={14} /></span><span><strong>Raum &amp; Befehle</strong><small>Raum-Code und Shell-Befehle</small></span></button>
                      <button className="quick-action" onClick={refreshDevices} disabled={refreshing}><span className="quick-action-icon"><RefreshCw size={14} className={refreshing ? 'spin' : ''} /></span><span><strong>Geräte aktualisieren</strong><small>Status neu laden</small></span></button>
                    </div>
                  </div>
                </div>
                <aside className="panel activity-panel">
                  <div className="panel-heading"><div><p className="eyebrow">LIVE-STATUS</p><h2>Verbindung</h2></div><span className="live-badge"><i /> VERBUNDEN</span></div>
                  <div className="connection-visual">
                    <div className="connection-node"><Monitor size={20} /><span>DEINE GERÄTE</span><strong>{activeDevices.length} online</strong></div>
                    <div className="connection-line"><i /><i /><i /><span>HTTPS</span></div>
                    <div className="connection-node server-node"><Radio size={20} /><span>SUPABASE</span><strong>Verbunden</strong></div>
                  </div>
                  <div className="activity-divider" />
                  <div className="recent-heading"><h3>Letzte Kontakte</h3><span>Heartbeat</span></div>
                  {devices.filter((device) => device.last_seen_at).slice(0, 4).length ? devices.filter((device) => device.last_seen_at).slice(0, 4).map((device) => (
                    <div className="activity-row" key={device.id}><span className="activity-avatar"><Monitor size={15} /></span><span className="activity-copy"><strong>{deviceLabel(device)}</strong><span>Heartbeat empfangen</span></span><time>{relativeTime(device.last_seen_at)}</time></div>
                  )) : <div className="activity-empty"><Activity size={18} /><span>Noch keine Geräteaktivität</span></div>}
                </aside>
              </section>
            </>
          )}

          {view === 'devices' && <DeviceManager onOpenFunctions={() => setView('functions')} />}

          {view === 'functions' && <RoomConsole embedded />}

          {view === 'log' && (
            <>
              <div className="welcome-row"><div><p className="eyebrow">PROTOKOLL</p><h1>Was passiert ist.</h1><p className="subheading">Verbindungen und Heartbeats deiner Geräte, neueste zuerst.</p></div><button className="secondary-button" onClick={refreshDevices} disabled={refreshing}><RefreshCw size={15} className={refreshing ? 'spin' : ''} /> Aktualisieren</button></div>
              <div className="panel log-panel">
                <div className="panel-heading"><div><p className="eyebrow">AKTIVITÄT</p><h2>Ereignisse <span>{logEvents.length}</span></h2></div><span className="live-badge"><i /> LIVE</span></div>
                {logEvents.length === 0 ? (
                  <div className="empty-state"><div className="empty-illustration"><Activity size={26} /></div><h3>Noch keine Ereignisse</h3><p>Sobald ein Gerät verbunden ist oder ein Heartbeat ankommt, erscheint es hier.</p></div>
                ) : (
                  <div className="log-list">
                    {logEvents.map((event) => (
                      <div className="log-row" key={event.key}>
                        <span className="activity-avatar">{event.kind === 'pair' ? <Plus size={14} /> : <Radio size={14} />}</span>
                        <span className="log-copy"><strong>{event.device}</strong><span>{event.detail}</span></span>
                        <time dateTime={event.time} title={formatDateTime(event.time)} suppressHydrationWarning><Clock size={11} /> {relativeTime(event.time)}<br />{formatDateTime(event.time)}</time>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {view === 'settings' && (
            <>
              <div className="welcome-row"><div><p className="eyebrow">EINSTELLUNGEN</p><h1>Alles nach deinem Wunsch.</h1><p className="subheading">Darstellung, Konto und Verbindung.</p></div></div>
              <div className="settings-grid">
                <section className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">DARSTELLUNG</p><h2>Design</h2></div><Sun size={17} /></div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Farbschema</strong><span>Wähle zwischen dunklem und hellem Design.</span></div>
                    <div className="segment">
                      <button type="button" className={dark ? 'active' : ''} onClick={() => setDark(true)}><Moon size={13} /> Dunkel</button>
                      <button type="button" className={!dark ? 'active' : ''} onClick={() => setDark(false)}><Sun size={13} /> Hell</button>
                    </div>
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">KONTO</p><h2>Anmeldung</h2></div><ShieldCheck size={17} /></div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>E-Mail</strong><span>{email}</span></div>
                  </div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Abmelden</strong><span>Beendet die Sitzung auf diesem Computer.</span></div>
                    <button type="button" className="secondary-button" onClick={signOut}><LogOut size={15} /> Abmelden</button>
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">VERBINDUNG</p><h2>Datenbank</h2></div><Radio size={17} /></div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Supabase</strong><span>Verbunden · Geräte und Heartbeats werden alle 15 Sekunden geladen.</span></div>
                    <span className="green-check"><Check size={14} /> Aktiv</span>
                  </div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Agent-Daten</strong><span>Der Agent speichert seine Einstellungen unter %APPDATA%\ControlledHome.</span></div>
                  </div>
                </section>
                <section className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">SICHERHEIT</p><h2>Zugriff</h2></div><ShieldCheck size={17} /></div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Nur du siehst deine Geräte</strong><span>Raum-Codes und Geräte-Token werden nur als Hash gespeichert. Wer den Raum-Code kennt, kann die Computer im Raum steuern.</span></div>
                  </div>
                  <div className="setting-row">
                    <div className="setting-copy"><strong>Raum-Code = Zugang</strong><span>Nur wer den Raum-Code kennt, sieht die Computer im Raum und kann Befehle senden.</span></div>
                  </div>
                </section>
              </div>
            </>
          )}

          <footer className="page-footer"><span>Controlled Home <b>·</b> {pageTitles[view]}</span><span><span className="footer-dot" /> Alle Daten werden verschlüsselt übertragen</span></footer>
        </div>
      </section>
    </main>
  )
}
