import { describe, expect, it } from 'vitest';
import { receiptDescription, receiptTransactionDate } from '@/lib/telegram/receipt-proposal';
import { APP_CIVIL_TIMEZONE, transactionCivilYmd } from '@/lib/transaction-date';

describe('receipt proposal', () => {
  it('uses the merchant name instead of a generic compra description', () => {
    expect(
      receiptDescription({ merchant: 'SUPERMERCADO LA GALLEGA', description: 'Compra en supermercado' })
    ).toBe('SUPERMERCADO LA GALLEGA');
  });

  it('stamps the current Córdoba clock onto a date-only ticket', () => {
    const now = new Date('2026-12-14T20:10:00.000Z');
    const iso = receiptTransactionDate('2026-12-14', now);
    expect(iso).toBe('2026-12-14T20:10:00.000Z');
    expect(transactionCivilYmd(iso!, APP_CIVIL_TIMEZONE)).toBe('2026-12-14');
    expect(iso).not.toBe('2026-12-14T12:00:00.000Z');
  });
});
