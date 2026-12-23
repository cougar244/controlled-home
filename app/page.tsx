import { createClient } from '@/lib/supabase/server'
import { AuthForm } from './auth-form'
import { Dashboard } from './dashboard'

export default async function Page({ searchParams }: { searchParams: Promise<{ auth?: string }> }) {
  const params = await searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return <main className="auth-shell"><AuthForm authError={params.auth === 'error'} /></main>

  const { data: devices, error } = await supabase
    .from('devices')
    .select('id, display_name, hostname, platform, os_version, agent_version, last_seen_at, created_at')
    .order('last_seen_at', { ascending: false, nullsFirst: false })

  return <Dashboard email={user.email ?? ''} devices={devices ?? []} dataUnavailable={Boolean(error)} />
}
