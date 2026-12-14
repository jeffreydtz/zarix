import { parseBotTransactionDateInput, stampCivilDateWithCordobaClock } from '@/lib/transaction-date';

/** Prefer the extracted merchant over a generic "Compra en supermercado" phrase. */
export function receiptDescription(parsed: { merchant?: unknown; description?: unknown }): string {
  const merchant = String(parsed.merchant ?? '').trim();
  if (merchant && !/^(comercio|merchant)$/i.test(merchant)) return merchant;
  const description = String(parsed.description ?? '').trim();
  return description || merchant || 'compra';
}

/** Ticket dates are usually YYYY-MM-DD with no time: stamp the current Córdoba clock. */
export function receiptTransactionDate(dateRaw: unknown, now: Date = new Date()): string | undefined {
  const s = typeof dateRaw === 'string' ? dateRaw.trim() : '';
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return stampCivilDateWithCordobaClock(s, now);
  return parseBotTransactionDateInput(s);
}
