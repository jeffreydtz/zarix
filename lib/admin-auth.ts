import { verifyCronBearer } from '@/lib/cron-auth';

/**
 * Bearer for admin-only RPCs (Premium solidario grants). Fail-closed if
 * ADMIN_API_SECRET is missing, the same way cron endpoints refuse an unset secret.
 */
export function verifyAdminBearer(authorizationHeader: string | null): boolean {
  return verifyCronBearer(authorizationHeader, process.env.ADMIN_API_SECRET);
}
