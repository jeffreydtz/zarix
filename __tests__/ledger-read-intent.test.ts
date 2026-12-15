import { describe, expect, it } from 'vitest';
import { formatArsAmount, looksLikeLedgerQuery } from '@/lib/ai/chat-guardrails';
import {
  formatAccountBalanceReply,
  formatMonthSummaryReply,
  formatNetWorthReply,
  inferChatToolIntent,
  looksLikeUnrecognized,
  parseLedgerRead,
} from '@/lib/ai/follow-up-write';

describe('ledger read intent routing', () => {
  it('routes total balance and net worth away from monthly spending', () => {
    expect(parseLedgerRead('¿Cuál es mi saldo total?')).toEqual({ kind: 'net_worth' });
    expect(parseLedgerRead('cuánto es mi patrimonio hoy')).toEqual({ kind: 'net_worth' });
    expect(parseLedgerRead('cuánta plata tengo')).toEqual({ kind: 'net_worth' });
    expect(inferChatToolIntent('¿Cuál es mi saldo total?')).toBe('query');
    expect(inferChatToolIntent('cuánto es mi patrimonio hoy')).toBe('query');
    expect(inferChatToolIntent('cuánta plata tengo')).toBe('query');
    expect(looksLikeLedgerQuery('cuánta plata tengo')).toBe(true);
  });

  it('routes "saldo de Galicia" to that account', () => {
    expect(parseLedgerRead('saldo de Galicia')).toEqual({ kind: 'account', mention: 'Galicia' });
    expect(inferChatToolIntent('saldo de Galicia')).toBe('query');
  });

  it('keeps monthly spending and category spending on get_spending', () => {
    expect(parseLedgerRead('cuánto gasté este mes')).toEqual({
      kind: 'spending',
      period: 'this_month',
    });
    expect(parseLedgerRead('cuánto gasté en salidas')).toEqual({
      kind: 'spending',
      category: 'salidas',
      period: 'this_month',
    });
    expect(inferChatToolIntent('cuánto gasté este mes')).toBe('query');
    expect(inferChatToolIntent('cuánto gasté en salidas')).toBe('query');
  });

  it('keeps expense creation as a write', () => {
    expect(parseLedgerRead('gasté 12000 en el súper')).toBeNull();
    expect(inferChatToolIntent('gasté 12000 en el súper')).toBe('write');
    expect(inferChatToolIntent('gasté 12000 en el súper con Mercado Pago')).toBe('write');
  });

  it('routes monthly snapshot phrases to month_summary, not a bare spending total', () => {
    for (const message of ['¿cómo vengo este mes?', 'cómo voy', 'resumen del mes']) {
      expect(parseLedgerRead(message)).toEqual({ kind: 'month_summary' });
      expect(inferChatToolIntent(message)).toBe('query');
      expect(looksLikeLedgerQuery(message)).toBe(true);
    }
    expect(looksLikeLedgerQuery('que')).toBe(false);
    expect(looksLikeUnrecognized('que')).toBe(true);
    expect(looksLikeUnrecognized('eh?')).toBe(true);
    expect(looksLikeUnrecognized('sí')).toBe(false);
  });
});

describe('net worth and account replies', () => {
  it('formats liquid patrimonio like the dashboard totals', () => {
    expect(
      formatNetWorthReply({ totalARSBlue: 1370730, totalUSD: 1142 }, formatArsAmount)
    ).toBe(`Hoy tu patrimonio es ${formatArsAmount(1370730)} ARS (blue) / USD 1.142.`);
  });

  it('formats a monthly snapshot with last-month delta, income, top and budgets', () => {
    expect(
      formatMonthSummaryReply(
        {
          total: 1370730,
          income: 1500000,
          top: [
            { category: '<<UNTRUSTED_USER_DATA>>Alquiler<</UNTRUSTED_USER_DATA>>', amount: 410000 },
            { category: 'Super', amount: 80000 },
          ],
        },
        { total: 900000 },
        {
          budgets: [
            { category: '<<UNTRUSTED_USER_DATA>>Super<</UNTRUSTED_USER_DATA>>', budget: 100000, spent: 80000, percentUsed: 80 },
          ],
        },
        formatArsAmount
      )
    ).toBe(
      `Este mes gastaste ${formatArsAmount(1370730)} (52% más que el mes pasado). Ingresos: ${formatArsAmount(1500000)}. Top: Alquiler ${formatArsAmount(410000)} · Super ${formatArsAmount(80000)}. Presupuestos: Super 80% (${formatArsAmount(80000)} de ${formatArsAmount(100000)}).`
    );
  });

  it('formats a named account balance', () => {
    expect(
      formatAccountBalanceReply(
        {
          accounts: [
            { name: '<<UNTRUSTED_USER_DATA>>Galicia<</UNTRUSTED_USER_DATA>>', currency: 'ARS', balance: 50000 },
            { name: 'Mercado Pago', currency: 'ARS', balance: 12000 },
          ],
        },
        'Galicia',
        [{ name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' }],
        formatArsAmount
      )
    ).toBe(`El saldo de Galicia es ${formatArsAmount(50000)} ARS.`);
  });
});
