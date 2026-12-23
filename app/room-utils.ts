type RpcError = { code?: string; message?: string } | null

export const ROOM_STORAGE_KEY = 'controlled_home_room_code'
export const ROOM_EVENT = 'controlled-home-room'

export function rpcErrorMessage(error: RpcError): string {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`
  if (text.includes('PGRST202') || text.includes('Could not find the function')) {
    return 'Die Raum-Funktionen fehlen in der Datenbank. Bitte die Dateien supabase/migrations/202612210001_rooms_and_commands.sql und 202612210002_room_device_manage.sql im Supabase-SQL-Editor ausführen.'
  }
  if (text.includes('invalid_room_code')) return 'Diesen Raum-Code gibt es nicht. Prüfe den Code auf Schreibfehler.'
  if (text.includes('device_not_found')) return 'Der Computer ist nicht mehr in diesem Raum.'
  if (text.includes('invalid_pairing_code')) return 'Der Pairing-Code ist ungültig oder abgelaufen. Klicke auf „Gerät hinzufügen“ für einen neuen Code.'
  if (text.includes('empty_device_name')) return 'Bitte gib einen Namen für den Computer ein.'
  if (text.includes('invalid_platform')) return 'Diese Plattform wird nicht unterstützt.'
  if (text.includes('too_many_commands')) return 'Zu viele offene Befehle. Bitte warte kurz.'
  return 'Die Aktion ist gerade nicht möglich. Bitte versuche es erneut.'
}

export function formatRoomCode(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 32)
  return clean.replace(/(.{4})/g, '$1-').replace(/-$/, '')
}

export function formatPairingCode(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 8)
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean
}

export function platformLabel(platform: string | null | undefined): string {
  const value = (platform ?? '').toLowerCase()
  if (value === 'windows') return 'Windows'
  if (value === 'linux') return 'Linux'
  if (value === 'macos') return 'macOS'
  if (value === 'other') return 'Andere'
  return 'Unbekannt'
}
