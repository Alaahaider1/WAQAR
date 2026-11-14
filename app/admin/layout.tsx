/**
 * Admin Layout — Server Component wrapper.
 *
 * Reads the authenticated user from the Supabase session and passes
 * it to the AdminShell client component. The auth guard here is a
 * defence-in-depth check — the proxy already redirects unauthenticated
 * requests before they reach this component.
 */

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { createServerClient } from '@/src/lib/supabase/server';
import { AdminShell } from './AdminShell';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const isProductsPage = (await headers()).get('x-waqar-admin-products-timing') === '1';
  const supabase = await createServerClient();
  // eslint-disable-next-line react-hooks/purity -- intentional server-side request timing
  const authStartedAt = performance.now();
  const { data: { user } } = await supabase.auth.getUser();
  if (isProductsPage) {
    // eslint-disable-next-line react-hooks/purity -- intentional server-side request timing
    console.info('[admin-products-timing]', JSON.stringify({ stage: 'layout-auth', durationMs: Math.round(performance.now() - authStartedAt) }));
  }

  // Defence-in-depth: proxy should have already redirected, but guard here too
  if (!user) {
    redirect('/login?redirectTo=/admin');
  }

  const role = (user.app_metadata?.role as string | undefined) ?? 'customer';
  if (role !== 'admin' && role !== 'super_admin') {
    redirect('/?error=unauthorized');
  }

  // Fetch real profile data for the sidebar
  // eslint-disable-next-line react-hooks/purity -- intentional server-side request timing
  const profileStartedAt = performance.now();
  const { data: profile } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', user.id)
    .single();
  if (isProductsPage) {
    // eslint-disable-next-line react-hooks/purity -- intentional server-side request timing
    console.info('[admin-products-timing]', JSON.stringify({ stage: 'layout-profile-query', durationMs: Math.round(performance.now() - profileStartedAt) }));
  }

  const displayName = profile?.full_name || user.email?.split('@')[0] || 'Admin';
  const displayEmail = profile?.email || user.email || '';
  const initials = displayName
    .split(' ')
    .map((w: string) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 2);

  return (
    <AdminShell
      user={{ displayName, displayEmail, initials, role }}
    >
      {children}
    </AdminShell>
  );
}
