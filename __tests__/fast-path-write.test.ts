import { describe, expect, it } from 'vitest';
import {
  extractAccountMention,
  foldedHasKeyword,
  inferExpenseCategory,
  resolveAccountMention,
  categorySubtreeNames,
} from '@/lib/ai/fast-path';
import {
  completeFollowUpWriteArgs,
  resolveFastPathWrite,
  resolvePendingDraftWrite,
} from '@/lib/ai/follow-up-write';

const accounts = [
  { name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' },
  { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
  { name: 'Mercado Pago', type: 'digital_wallet', is_active: true, currency: 'ARS' },
];

const categories = [
  { id: 'cat-comida', name: 'Comida', type: 'expense', parent_id: null },
  { id: 'cat-verdu', name: 'Verdulería', type: 'expense', parent_id: 'cat-comida' },
  { id: 'cat-super', name: 'Super', type: 'expense', parent_id: null },
  { id: 'cat-trans', name: 'Transporte', type: 'expense', parent_id: null },
];

describe('fast-path account mentions', () => {
  it('strips trailing punctuation from "con la visa."', () => {
    expect(extractAccountMention('Pagué 800 de estacionamiento con la visa.')).toBe('visa');
    expect(extractAccountMention('pagué 800 de estacionamiento con la visa')).toBe('visa');
    expect(extractAccountMention('gasté 1200 en la verdulería')).toBeNull();
  });

  it('maps visa / mp / débito aliases onto the matching user account', () => {
    expect(resolveAccountMention('visa', accounts)).toEqual({ kind: 'unique', name: 'TC Galicia Visa' });
    expect(resolveAccountMention('la visa', accounts)).toEqual({ kind: 'unique', name: 'TC Galicia Visa' });
    expect(resolveAccountMention('mp', accounts)).toEqual({ kind: 'unique', name: 'Mercado Pago' });
    expect(resolveAccountMention('mercado pago', accounts)).toEqual({ kind: 'unique', name: 'Mercado Pago' });
    expect(resolveAccountMention('efectivo', accounts)).toEqual({ kind: 'unique', name: 'Efectivo ARS' });
    expect(
      resolveAccountMention('débito', [
        ...accounts,
        { name: 'Galicia Caja de Ahorro', type: 'bank', is_active: true, currency: 'ARS' },
      ])
    ).toEqual({ kind: 'unique', name: 'Galicia Caja de Ahorro' });
  });

  it('asks when "la tarjeta" matches more than one card', () => {
    const twoCards = [
      ...accounts,
      { name: 'Mastercard Galicia', type: 'credit_card', is_active: true, currency: 'ARS' },
    ];
    expect(resolveAccountMention('tarjeta', twoCards)).toMatchObject({ kind: 'ambiguous' });
    expect(resolveAccountMention('visa', twoCards)).toEqual({ kind: 'unique', name: 'TC Galicia Visa' });
  });
});

describe('fast-path category inference', () => {
  it('maps verdulería to Comida and estacionamiento to Transporte', () => {
    expect(inferExpenseCategory('verdulería', categories)).toBe('Verdulería');
    expect(
      inferExpenseCategory(
        'verdulería',
        categories.filter((c) => c.name !== 'Verdulería')
      )
    ).toBe('Comida');
    expect(inferExpenseCategory('800 de estacionamiento', categories)).toBe('Transporte');
    expect(inferExpenseCategory('almacén', categories)).toBe('Super');
  });

  it('lists a parent category plus its subcategories', () => {
    expect(categorySubtreeNames('comida', categories).sort()).toEqual(['Comida', 'Verdulería'].sort());
  });

  it('does not treat "gas" as a substring of "gastos"', () => {
    const withServicios = [...categories, { id: 'cat-serv', name: 'Servicios', type: 'expense', parent_id: null }];
    expect(foldedHasKeyword('gastos', 'gas')).toBe(false);
    expect(foldedHasKeyword('pague el gas', 'gas')).toBe(true);
    expect(inferExpenseCategory('gastos del mes', withServicios)).toBeNull();
    expect(inferExpenseCategory('pagué el gas', withServicios)).toBe('Servicios');
  });
});

describe('resolveFastPathWrite', () => {
  it('writes voice-like visa parking with account and category, no ask', () => {
    const result = resolveFastPathWrite(
      'Pagué 800 de estacionamiento con la visa.',
      [],
      accounts,
      categories
    );
    expect(result).toEqual({
      kind: 'write',
      args: expect.objectContaining({
        type: 'expense',
        amount: 800,
        account: 'TC Galicia Visa',
        category: 'Transporte',
        description: 'estacionamiento',
      }),
    });
  });

  it('writes verdulería against Comida and omits account when none is mentioned', () => {
    const result = resolveFastPathWrite('gasté 1200 en la verdulería', [], accounts, categories);
    expect(result?.kind).toBe('write');
    if (result?.kind !== 'write') return;
    expect(result.args).toMatchObject({ amount: 1200, category: 'Verdulería', description: 'verdulería' });
    expect(result.args.account).toBeUndefined();
  });

  it('asks instead of guessing when the card mention is ambiguous', () => {
    const twoCards = [
      ...accounts,
      { name: 'Mastercard Galicia', type: 'credit_card', is_active: true, currency: 'ARS' },
    ];
    const result = resolveFastPathWrite('pagué 500 con la tarjeta', [], twoCards, categories);
    expect(result).toMatchObject({ kind: 'ask_account' });
    if (result?.kind !== 'ask_account') return;
    expect(result.message).toMatch(/TC Galicia Visa/);
    expect(result.message).toMatch(/Mastercard Galicia/);
  });

  it('saves a ticket "sí" with the shown account and does not re-ask Galicia', () => {
    const galicia = [
      { name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' },
      { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
      { name: 'TC Galicia Mastercard', type: 'credit_card', is_active: true, currency: 'ARS' },
    ];
    const result = resolveFastPathWrite(
      'sí',
      [
        { role: 'user', text: '[Foto de un ticket de compra]' },
        {
          role: 'model',
          text:
            'Ticket para create_transaction si el usuario confirma: type=expense amount=27200 currency=ARS account="TC Galicia Visa" category="Super" description="SUPERMERCADO LA GALLEGA"',
        },
      ],
      galicia,
      categories
    );
    expect(result).toMatchObject({
      kind: 'write',
      args: expect.objectContaining({
        amount: 27200,
        account: 'TC Galicia Visa',
        category: 'Super',
        description: 'SUPERMERCADO LA GALLEGA',
      }),
    });
  });

  it('keeps completeFollowUpWriteArgs compatible for ordinal follow-ups', () => {
    const filled = completeFollowUpWriteArgs(
      'la primera',
      [
        { role: 'user', text: 'gasté 1200 en la verdulería' },
        { role: 'model', text: '¿Con qué cuenta?' },
      ],
      accounts,
      categories
    );
    expect(filled).toMatchObject({
      type: 'expense',
      amount: 1200,
      account: 'Efectivo ARS',
      category: 'Verdulería',
      description: 'verdulería',
    });
  });
});

describe('resolvePendingDraftWrite', () => {
  const draft = {
    type: 'expense',
    amount: 27200,
    currency: 'ARS',
    account: 'TC Galicia Visa',
    category: 'Super',
    description: 'SUPERMERCADO LA GALLEGA',
  };
  const galicia = [
    { name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' },
    { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
    { name: 'TC Galicia Mastercard', type: 'credit_card', is_active: true, currency: 'ARS' },
  ];

  it('saves sí/dale/ok exactly as shown', () => {
    for (const message of ['sí', 'dale', 'ok']) {
      const result = resolvePendingDraftWrite(message, draft, galicia);
      expect(result).toMatchObject({
        kind: 'write',
        args: expect.objectContaining({ account: 'TC Galicia Visa', amount: 27200, category: 'Super' }),
      });
    }
  });

  it('resolves an account name or ordinal without Gemini', () => {
    const pending = { ...draft, accountChoices: ['Galicia', 'TC Galicia Visa', 'TC Galicia Mastercard'] };
    expect(resolvePendingDraftWrite('TC Galicia Visa', pending, galicia)).toMatchObject({
      kind: 'write',
      args: expect.objectContaining({ account: 'TC Galicia Visa', amount: 27200 }),
    });
    expect(resolvePendingDraftWrite('2', pending, galicia)).toMatchObject({
      kind: 'write',
      args: expect.objectContaining({ account: 'TC Galicia Visa' }),
    });
  });

  it('does not swallow unrelated or unrecognized replies as a confirm', () => {
    expect(resolvePendingDraftWrite('que', draft, galicia)).toEqual({ kind: 'ignore' });
    expect(resolvePendingDraftWrite('eh?', draft, galicia)).toEqual({ kind: 'ignore' });
    expect(resolvePendingDraftWrite('¿cómo vengo este mes?', draft, galicia)).toEqual({ kind: 'ignore' });
    expect(resolvePendingDraftWrite('cuánto gasté en salidas este mes?', draft, galicia)).toEqual({
      kind: 'ignore',
    });
  });
});
