import { NextResponse } from 'next/server';
import { verifyAdminBearer } from '@/lib/admin-auth';
import { planError } from '@/lib/plans/rules';
import { subscriptionsService } from '@/lib/services/subscriptions';

export const dynamic = 'force-dynamic';

function unauthorized() {
  return NextResponse.json({ error: 'No autorizado.' }, { status: 401 });
}

export async function GET(request: Request) {
  if (!verifyAdminBearer(request.headers.get('authorization'))) return unauthorized();
  try {
    const quota = await subscriptionsService.getScholarshipQuota();
    return NextResponse.json(quota);
  } catch (error) {
    console.error('premium scholarship quota error:', error);
    return NextResponse.json({ error: 'No se pudo leer el cupo de becas.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!verifyAdminBearer(request.headers.get('authorization'))) return unauthorized();
  try {
    const body = (await request.json().catch(() => null)) as {
      user_id?: unknown;
      source?: unknown;
      reason?: unknown;
    } | null;
    const userId = typeof body?.user_id === 'string' ? body.user_id.trim() : '';
    const source = body?.source === 'organizacion' || body?.source === 'postulacion' ? body.source : null;
    const reason = typeof body?.reason === 'string' ? body.reason : '';
    if (!userId || !source) {
      return NextResponse.json({ error: 'Indicá user_id y source (organizacion o postulacion).' }, { status: 400 });
    }
    const grant = await subscriptionsService.grantScholarship({ userId, source, reason });
    return NextResponse.json(grant, { status: 201 });
  } catch (error) {
    const mapped = planError(error);
    if (mapped) return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    console.error('premium scholarship grant error:', error);
    return NextResponse.json({ error: 'No se pudo otorgar la beca.' }, { status: 500 });
  }
}
