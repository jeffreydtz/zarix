import { describe, expect, it } from 'vitest';
import {
  HALLUCINATED_WRITE_REPLY,
  UNRECOGNIZED_REPLY,
  claimsUnverifiedWrite,
  formatArsAmount,
  formatLedgerConfirmation,
  isGenericAck,
  looksLikeLedgerQuery,
  stripInternalHistoryMarkers,
  usedReadTool,
} from '@/lib/ai/chat-guardrails';
import {
  completeFollowUpWriteArgs,
  formatSpendingReply,
  inferChatToolIntent,
  resolveListedAccount,
} from '@/lib/ai/follow-up-write';
import {
  coerceToolAmount,
  mergeTicketProposal,
  normalizeRegistryToolArgs,
  parseTicketProposal,
} from '@/lib/ai/registry/normalize-args';
import { mapHistoryToGemini } from '@/lib/services/internal-ai-chat';
import { TOOL_SCHEMAS } from '@/lib/ai/registry/schemas';

describe('internal history markers', () => {
  it('strips copyable execution stamps so they never reach the model or the user', () => {
    expect(
      stripInternalHistoryMarkers('Listo, registré $1.200\n⟦ejecuté create_transaction con resultado confirmado⟧')
    ).toBe('Listo, registré $1.200');
    expect(claimsUnverifiedWrite('Listo, registré $1.200 en Super')).toBe(true);
    expect(claimsUnverifiedWrite('registré el gasto de $800 en estacionamiento')).toBe(true);
    expect(claimsUnverifiedWrite('Listo, lo registré.')).toBe(true);
    expect(claimsUnverifiedWrite('⟦ejecuté create_transaction con resultado confirmado⟧')).toBe(true);
    expect(claimsUnverifiedWrite(HALLUCINATED_WRITE_REPLY)).toBe(false);
    expect(claimsUnverifiedWrite('¿En qué te ayudo?')).toBe(false);
    expect(looksLikeLedgerQuery('cuánto gasté en comida este mes')).toBe(true);
    expect(looksLikeLedgerQuery('¿cómo vengo este mes?')).toBe(true);
    expect(looksLikeLedgerQuery('resumen del mes')).toBe(true);
    expect(looksLikeLedgerQuery('que')).toBe(false);
    expect(looksLikeLedgerQuery('pagué 800 de estacionamiento con la visa')).toBe(false);
    expect(usedReadTool(['create_transaction'])).toBe(false);
    expect(usedReadTool(['get_spending'])).toBe(true);
    expect(isGenericAck('Listo.')).toBe(true);
    expect(isGenericAck('Listo, registré $1.200')).toBe(false);
    expect(UNRECOGNIZED_REPLY).toMatch(/No te entendí/);
  });

  it('drops markers when replaying bot session history into Gemini', () => {
    const out = mapHistoryToGemini([
      { role: 'user', text: 'gasté 1200' },
      { role: 'model', text: 'Listo\n⟦ejecuté create_transaction con resultado confirmado⟧' },
    ]);
    expect(out[1].parts[0].text).toBe('Listo');
    expect(out[1].parts[0].text).not.toContain('⟦');
  });

  it('strips UNTRUSTED_USER_DATA wrappers from user-facing and replayed text', () => {
    expect(
      stripInternalHistoryMarkers('En <<UNTRUSTED_USER_DATA>>Comida<</UNTRUSTED_USER_DATA>> este mes gastaste $26.000.')
    ).toBe('En Comida este mes gastaste $26.000.');
    expect(
      formatLedgerConfirmation({
        amount: 1200,
        categoryName: '<<UNTRUSTED_USER_DATA>>Alimentos<</UNTRUSTED_USER_DATA>>',
        accountName: '<<UNTRUSTED_USER_DATA>>Efectivo ARS<</UNTRUSTED_USER_DATA>>',
      })
    ).toBe('Listo, registré $1.200 en Alimentos con Efectivo ARS.');
    expect(formatLedgerConfirmation({ amount: 500, accountName: 'Efectivo ARS' })).toBe(
      'Listo, registré $500 con Efectivo ARS.'
    );
    expect(formatLedgerConfirmation({ amount: 500, categoryName: 'Comida', accountName: 'Efectivo ARS' })).toBe(
      'Listo, registré $500 en Comida con Efectivo ARS.'
    );
  });
});

describe('create_transaction arg coercion', () => {
  it('parses Argentine thousands and Spanish aliases', () => {
    expect(coerceToolAmount('15.000')).toBe(15000);
    expect(coerceToolAmount('15000')).toBe(15000);
    const normalized = normalizeRegistryToolArgs('create_transaction', {
      monto: '15.000',
      tipo: 'gasto',
      cuenta: 'TC Galicia Visa',
      categoría: 'Super',
      fecha: '2026-12-14',
    });
    expect(normalized).toMatchObject({
      amount: 15000,
      type: 'expense',
      account: 'TC Galicia Visa',
      category: 'Super',
      transactionDate: '2026-12-14',
    });
    expect(TOOL_SCHEMAS.create_transaction.safeParse(normalized).success).toBe(true);
  });

  it('rejects confirm-only payloads that still lack amount after aliases', () => {
    const normalized = normalizeRegistryToolArgs('create_transaction', { confirm: true });
    expect(TOOL_SCHEMAS.create_transaction.safeParse(normalized).success).toBe(false);
  });

  it('parses a ticket proposal and merges it under confirm-only args', () => {
    const text =
      'Ticket para create_transaction si el usuario confirma: type=expense amount=15000 currency=ARS account="TC Galicia Visa" category="Super" description="SUPERMERCADO LA GALLEGA" transactionDate=2026-12-14';
    expect(parseTicketProposal(text)).toMatchObject({
      type: 'expense',
      amount: 15000,
      account: 'TC Galicia Visa',
      description: 'SUPERMERCADO LA GALLEGA',
      transactionDate: '2026-12-14',
    });
    const merged = mergeTicketProposal({ confirm: true }, [
      { role: 'user', text: '[Foto de un ticket de compra]' },
      { role: 'model', text },
    ]);
    expect(merged.amount).toBe(15000);
    expect(merged.confirm).toBe(true);
    expect(TOOL_SCHEMAS.create_transaction.safeParse(merged).success).toBe(true);
  });

  it('still understands the previous prose ticket proposal format', () => {
    const parsed = parseTicketProposal(
      'Analicé la foto de un ticket y detecté un gasto para confirmar: monto 15000 ARS, cuenta sugerida "TC Galicia Visa", categoría "Super", descripción "SUPERMERCADO LA GALLEGA", fecha 2026-12-14. Le pregunté al usuario si lo registro; si confirma, registrá este gasto con estos datos.'
    );
    expect(parsed).toMatchObject({
      amount: 15000,
      currency: 'ARS',
      account: 'TC Galicia Visa',
      category: 'Super',
      type: 'expense',
      transactionDate: '2026-12-14',
    });
  });

  it('does not merge a stale ticket once a later model turn is not the proposal', () => {
    const ticket =
      'Ticket para create_transaction si el usuario confirma: type=expense amount=15000 currency=ARS account="TC Galicia Visa" category="Super" description="SUPERMERCADO LA GALLEGA" transactionDate=2026-12-14';
    const merged = mergeTicketProposal(
      { type: 'expense', amount: 800, account: 'visa' },
      [
        { role: 'user', text: '[Foto de un ticket de compra]' },
        { role: 'model', text: ticket },
        { role: 'user', text: '800 de estacionamiento con la visa' },
        { role: 'model', text: '¿Con qué cuenta lo registramos?' },
      ],
      'sí'
    );
    expect(merged).toMatchObject({ type: 'expense', amount: 800, account: 'visa' });
    expect(merged.description).not.toBe('SUPERMERCADO LA GALLEGA');
  });
});

describe('follow-up writes and confirmations', () => {
  it('maps "la primera" to the first listed account', () => {
    expect(
      resolveListedAccount('la primera', [{ name: 'Efectivo ARS' }, { name: 'TC Galicia Visa' }])
    ).toBe('Efectivo ARS');
    const filled = completeFollowUpWriteArgs(
      'la primera',
      [
        { role: 'user', text: 'gasté 1200 en la verdulería' },
        { role: 'model', text: '¿Con qué cuenta?' },
      ],
      [{ name: 'Efectivo ARS' }, { name: 'TC Galicia Visa' }]
    );
    expect(filled).toMatchObject({ type: 'expense', amount: 1200, account: 'Efectivo ARS', description: 'verdulería' });
    expect(inferChatToolIntent('la primera', [
      { role: 'user', text: 'gasté 1200 en la verdulería' },
      { role: 'model', text: '¿Con qué cuenta?' },
    ])).toBe('write');
    expect(inferChatToolIntent('cuánto gasté en comida este mes')).toBe('query');
  });

  it('builds a natural ledger confirmation from the tool result', () => {
    expect(
      formatLedgerConfirmation({ amount: 800, categoryName: 'Transporte', accountName: 'TC Galicia Visa' })
    ).toMatch(/^Listo, registré \$800 en Transporte con TC Galicia Visa\.$/);
  });

  it('unwraps UNTRUSTED_USER_DATA from spending replies', () => {
    expect(
      formatSpendingReply(
        {
          total: 26000,
          period: 'este mes',
          category: '<<UNTRUSTED_USER_DATA>>Comida<</UNTRUSTED_USER_DATA>>',
        },
        formatArsAmount
      )
    ).toBe(`En Comida este mes gastaste ${formatArsAmount(26000)}.`);
  });
});
