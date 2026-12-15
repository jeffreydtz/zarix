import { NextResponse } from 'next/server';
import { errorResponse, requireUser } from '@/lib/api-handler';
import { groupAuditEvents } from '@/lib/integrations/audit-history';
import { createServiceClientSync } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const RAW_LIMIT = 200;
const GROUPED_LIMIT = 50;

export async function GET() {
  try {
    const { user } = await requireUser();
    const supabase = createServiceClientSync();
    const { data, error } = await supabase
      .from('integration_audit_log')
      .select('id, action, source, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(RAW_LIMIT);
    if (error) throw error;
    const events = groupAuditEvents(data ?? []).slice(0, GROUPED_LIMIT);
    return NextResponse.json({ events });
  } catch (error) {
    return errorResponse(error);
  }
}
