import { describe, expect, it } from 'vitest';
import { AUDIT_ACTIONS } from '@/lib/integrations/audit';
import {
  auditEventLabel,
  formatAuditWhen,
  groupAuditEvents,
  type AuditHistoryRow,
} from '@/lib/integrations/audit-history';

function row(
  partial: Partial<AuditHistoryRow> & Pick<AuditHistoryRow, 'id' | 'created_at'>
): AuditHistoryRow {
  return {
    action: 'inbox.confirm',
    source: 'statement',
    ...partial,
  };
}

describe('auditEventLabel', () => {
  it('maps every known action to rioplatense Spanish without the raw code', () => {
    const cases: Array<{ action: (typeof AUDIT_ACTIONS)[number]; source: string; expected: string }> = [
      { action: 'token.create', source: 'web', expected: 'Creaste una clave de acceso' },
      { action: 'token.revoke', source: 'web', expected: 'Revocaste una clave de acceso' },
      { action: 'token.use', source: 'mcp', expected: 'Usaste una clave de acceso' },
      { action: 'ingest', source: 'wallet', expected: 'Cargaste un gasto desde el teléfono' },
      { action: 'ingest.statement', source: 'statement', expected: 'Cargaste un resumen' },
      { action: 'ingest.email', source: 'email', expected: 'Cargaste movimientos por mail' },
      { action: 'inbox.confirm', source: 'statement', expected: 'Confirmaste movimientos del resumen' },
      { action: 'inbox.confirm', source: 'email', expected: 'Confirmaste movimientos del mail' },
      { action: 'inbox.confirm', source: 'wallet', expected: 'Confirmaste un gasto del teléfono' },
      { action: 'inbox.confirm', source: 'telegram', expected: 'Confirmaste un movimiento de Telegram' },
      { action: 'inbox.confirm', source: 'web', expected: 'Confirmaste un movimiento' },
      { action: 'inbox.discard', source: 'statement', expected: 'Descartaste movimientos' },
      { action: 'inbox.discard', source: 'wallet', expected: 'Descartaste un movimiento' },
      { action: 'mcp.write', source: 'mcp', expected: 'Registraste un movimiento por MCP' },
      { action: 'api.write', source: 'api', expected: 'Registraste un movimiento por la API' },
      { action: 'secrets.update', source: 'web', expected: 'Actualizaste una integración' },
    ];
    const covered = new Set(cases.map((item) => item.action));
    expect([...AUDIT_ACTIONS].sort()).toEqual([...covered].sort());
    for (const item of cases) {
      const label = auditEventLabel(item.action, item.source);
      expect(label).toBe(item.expected);
      expect(label.toLowerCase()).not.toContain(item.action);
    }
  });

  it('uses a generic fallback for unknown codes and never echoes the raw code', () => {
    const label = auditEventLabel('inbox.explode', 'statement');
    expect(label).toBe('Hubo actividad en tu cuenta');
    expect(label).not.toMatch(/inbox/i);
    expect(label).not.toContain('explode');
  });

  it('puts the count into grouped copy', () => {
    expect(auditEventLabel('inbox.confirm', 'statement', 10)).toBe('Confirmaste 10 movimientos del resumen');
    expect(auditEventLabel('inbox.discard', 'statement', 3)).toBe('Descartaste 3 movimientos');
    expect(auditEventLabel('ingest.statement', 'statement', 2)).toBe('Cargaste 2 resúmenes');
    expect(auditEventLabel('token.use', 'wallet', 5)).toBe('Usaste 5 veces una clave de acceso');
  });
});

describe('formatAuditWhen', () => {
  it('formats a Córdoba civil timestamp in 24h', () => {
    expect(formatAuditWhen('2026-11-10T18:37:50.742Z')).toBe('10/11/2026 15:37');
  });

  it('shows a time range on the same day, oldest first', () => {
    expect(formatAuditWhen('2026-11-10T18:37:50.742Z', '2026-11-10T18:36:10.000Z')).toBe(
      '10/11/2026 15:36–15:37'
    );
  });
});

describe('groupAuditEvents', () => {
  it('collapses consecutive identical events inside a short window', () => {
    const grouped = groupAuditEvents([
      row({ id: 'c3', created_at: '2026-11-10T18:37:50.000Z' }),
      row({ id: 'c2', created_at: '2026-11-10T18:37:20.000Z' }),
      row({ id: 'c1', created_at: '2026-11-10T18:36:10.000Z' }),
      row({ id: 's1', action: 'ingest.statement', created_at: '2026-11-10T18:35:00.000Z' }),
    ]);
    expect(grouped).toEqual([
      {
        id: 'c3',
        count: 3,
        label: 'Confirmaste 3 movimientos del resumen',
        when: '10/11/2026 15:36–15:37',
      },
      {
        id: 's1',
        count: 1,
        label: 'Cargaste un resumen',
        when: '10/11/2026 15:35',
      },
    ]);
  });

  it('does not merge different actions or a gap larger than the window', () => {
    const grouped = groupAuditEvents([
      row({ id: 'd1', action: 'inbox.discard', created_at: '2026-11-10T18:40:00.000Z' }),
      row({ id: 'c1', created_at: '2026-11-10T18:39:50.000Z' }),
      row({ id: 'c0', created_at: '2026-11-10T18:30:00.000Z' }),
    ]);
    expect(grouped.map((item) => ({ id: item.id, count: item.count, label: item.label }))).toEqual([
      { id: 'd1', count: 1, label: 'Descartaste movimientos' },
      { id: 'c1', count: 1, label: 'Confirmaste movimientos del resumen' },
      { id: 'c0', count: 1, label: 'Confirmaste movimientos del resumen' },
    ]);
  });

  it('does not merge non-consecutive repeats', () => {
    const grouped = groupAuditEvents([
      row({ id: 'a2', created_at: '2026-11-10T18:37:10.000Z' }),
      row({ id: 'b1', action: 'inbox.discard', created_at: '2026-11-10T18:37:05.000Z' }),
      row({ id: 'a1', created_at: '2026-11-10T18:37:00.000Z' }),
    ]);
    expect(grouped.map((item) => item.id)).toEqual(['a2', 'b1', 'a1']);
    expect(grouped.every((item) => item.count === 1)).toBe(true);
  });
});
