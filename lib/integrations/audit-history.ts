import { AUDIT_ACTIONS, type AuditAction } from '@/lib/integrations/audit';

/** Collapse bursts of the same action (e.g. one-by-one inbox confirms). */
export const AUDIT_GROUP_WINDOW_MS = 2 * 60 * 1000;

const TZ = 'America/Argentina/Buenos_Aires';
const UNKNOWN_LABEL = 'Hubo actividad en tu cuenta';

export type AuditHistoryRow = {
  id: string;
  action: string;
  source: string;
  created_at: string;
};

export type GroupedAuditEvent = {
  id: string;
  label: string;
  when: string;
  count: number;
};

function isAuditAction(value: string): value is AuditAction {
  return (AUDIT_ACTIONS as readonly string[]).includes(value);
}

function withCount(count: number, singular: string, plural: string): string {
  if (count <= 1) return singular;
  return plural.replace('{n}', String(count));
}

function confirmLabel(source: string, count: number): string {
  if (source === 'statement') {
    return withCount(count, 'Confirmaste movimientos del resumen', 'Confirmaste {n} movimientos del resumen');
  }
  if (source === 'email') {
    return withCount(count, 'Confirmaste movimientos del mail', 'Confirmaste {n} movimientos del mail');
  }
  if (source === 'wallet') {
    return withCount(count, 'Confirmaste un gasto del teléfono', 'Confirmaste {n} gastos del teléfono');
  }
  if (source === 'telegram') {
    return withCount(count, 'Confirmaste un movimiento de Telegram', 'Confirmaste {n} movimientos de Telegram');
  }
  return withCount(count, 'Confirmaste un movimiento', 'Confirmaste {n} movimientos');
}

function discardLabel(source: string, count: number): string {
  if (source === 'statement') {
    return withCount(count, 'Descartaste movimientos', 'Descartaste {n} movimientos');
  }
  return withCount(count, 'Descartaste un movimiento', 'Descartaste {n} movimientos');
}

/** Plain rioplatense copy. Unknown codes never appear in the string. */
export function auditEventLabel(action: string, source: string, count = 1): string {
  if (!isAuditAction(action)) return UNKNOWN_LABEL;
  switch (action) {
    case 'token.create':
      return withCount(count, 'Creaste una clave de acceso', 'Creaste {n} claves de acceso');
    case 'token.revoke':
      return withCount(count, 'Revocaste una clave de acceso', 'Revocaste {n} claves de acceso');
    case 'token.use':
      return withCount(count, 'Usaste una clave de acceso', 'Usaste {n} veces una clave de acceso');
    case 'ingest':
      return withCount(count, 'Cargaste un gasto desde el teléfono', 'Cargaste {n} gastos desde el teléfono');
    case 'ingest.statement':
      return withCount(count, 'Cargaste un resumen', 'Cargaste {n} resúmenes');
    case 'ingest.email':
      return withCount(count, 'Cargaste movimientos por mail', 'Cargaste {n} veces movimientos por mail');
    case 'inbox.confirm':
      return confirmLabel(source, count);
    case 'inbox.discard':
      return discardLabel(source, count);
    case 'mcp.write':
      return withCount(count, 'Registraste un movimiento por MCP', 'Registraste {n} movimientos por MCP');
    case 'api.write':
      return withCount(count, 'Registraste un movimiento por la API', 'Registraste {n} movimientos por la API');
    case 'secrets.update':
      return withCount(count, 'Actualizaste una integración', 'Actualizaste {n} veces una integración');
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function civilParts(iso: string): { date: string; time: string } | null {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return { date: `${get('day')}/${get('month')}/${get('year')}`, time: `${hour}:${get('minute')}` };
}

export function formatAuditWhen(startedAt: string, endedAt: string = startedAt): string {
  const start = civilParts(startedAt);
  const end = civilParts(endedAt);
  if (!start) return '';
  if (!end || (start.date === end.date && start.time === end.time)) {
    return `${start.date} ${start.time}`;
  }
  if (start.date === end.date) {
    return `${start.date} ${end.time}–${start.time}`;
  }
  return `${end.date} ${end.time}–${start.date} ${start.time}`;
}

/**
 * Groups consecutive same action+source rows when each step is within the window.
 * `events` must be newest-first; output stays newest-first.
 */
export function groupAuditEvents(
  events: AuditHistoryRow[],
  windowMs: number = AUDIT_GROUP_WINDOW_MS
): GroupedAuditEvent[] {
  const groups: Array<{
    id: string;
    action: string;
    source: string;
    count: number;
    newest: string;
    oldest: string;
  }> = [];

  for (const event of events) {
    const created = event.created_at;
    const last = groups[groups.length - 1];
    const gap =
      last && Number.isFinite(Date.parse(last.oldest)) && Number.isFinite(Date.parse(created))
        ? Date.parse(last.oldest) - Date.parse(created)
        : Number.POSITIVE_INFINITY;
    if (last && last.action === event.action && last.source === event.source && gap >= 0 && gap <= windowMs) {
      last.count += 1;
      last.oldest = created;
      continue;
    }
    groups.push({
      id: event.id,
      action: event.action,
      source: event.source,
      count: 1,
      newest: created,
      oldest: created,
    });
  }

  return groups.map((group) => ({
    id: group.id,
    label: auditEventLabel(group.action, group.source, group.count),
    when: formatAuditWhen(group.newest, group.oldest),
    count: group.count,
  }));
}
