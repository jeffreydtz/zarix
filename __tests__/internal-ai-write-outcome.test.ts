import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ chat: vi.fn(), tool: vi.fn(), quota: vi.fn() }));
vi.mock('@/lib/ai/gemini', () => ({
  getGeminiForUser: async () => ({ chatWithTools: mocks.chat }),
  isGeminiQuotaError: (error: unknown) =>
    Boolean(error && typeof error === 'object' && (error as { status?: number }).status === 429),
}));
vi.mock('@/lib/ai/prompts', () => ({ buildBotSystemPrompt: () => 'fixture' }));
vi.mock('@/lib/ai/bot-tools', () => ({
  BOT_FUNCTION_DECLARATIONS: [
    { name: 'create_transaction' },
    { name: 'get_spending' },
    { name: 'get_budget_status' },
    { name: 'get_accounts' },
    { name: 'get_net_worth' },
  ],
  BOT_WRITE_TOOLS: new Set(['create_transaction']), executeBotTool: mocks.tool,
}));
vi.mock('@/lib/plans/service', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/plans/service')>();
  return { ...actual, withPlanQuota: mocks.quota };
});
import { processInternalAiChatMessage } from '@/lib/services/internal-ai-chat';
import { AmbiguousPlanWorkError } from '@/lib/plans/service';
import { formatArsAmount, formatLedgerConfirmation, UNRECOGNIZED_REPLY } from '@/lib/ai/chat-guardrails';
const input = { userId: 'owner', message: 'fixture', requestKey: 'stable', financialContext: {} as any };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.quota.mockImplementation(async (_input, work) => work());
  mocks.chat.mockImplementation(async (_message, options) => {
    await options.onToolCall('create_transaction', {});
    return { text: 'Listo, lo registré.', toolsUsed: ['create_transaction'] };
  });
});
describe('AI financial write outcomes', () => {
  it('never says executed or registered when a write was rejected', async () => {
    mocks.tool.mockResolvedValue({ response: { success: false, error: 'Cuenta no habilitada.' } });
    const result = await processInternalAiChatMessage(input);
    expect(result.mode).toBe('chat');
    expect(result.assistant_message).toBe('Cuenta no habilitada.');
    expect(result.raw_response).not.toContain('ejecuté');
    expect(result.raw_response).not.toContain('registré');
    expect(result.executed).toBeUndefined();
  });
  it('only confirms proven successful writes', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'Gasto', currency: 'ARS', amount: 1, accountName: 'Fixture' }],
    });
    const result = await processInternalAiChatMessage(input);
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(formatLedgerConfirmation({ amount: 1, accountName: 'Fixture' }));
    expect(result.assistant_message).not.toContain('⟦');
    expect(result.raw_response).not.toContain('ejecuté');
    expect(result.raw_response).not.toContain('⟦');
    expect(result.executed).toHaveLength(1);
  });
  it('does not treat a model text registration as success without a functionCall', async () => {
    mocks.chat.mockResolvedValue({
      text: 'Listo, registré $1.200 en Super ⟦ejecuté create_transaction con resultado confirmado⟧',
      toolsUsed: [],
    });
    const result = await processInternalAiChatMessage(input);
    expect(result.mode).toBe('chat');
    expect(result.executed).toBeUndefined();
    expect(result.assistant_message).toBe('No quedó ningún movimiento en el libro. Si querés cargarlo, decime el monto y la cuenta.');
    expect(result.assistant_message).not.toContain('⟦');
    expect(result.assistant_message).not.toMatch(/\$1\.200/);
    expect(result.raw_response).not.toContain('ejecuté');
    expect(mocks.tool).not.toHaveBeenCalled();
  });
  it('writes "gasté 1200 en la verdulería" without asking Gemini', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'verdulería', currency: 'ARS', amount: 1200, accountName: 'Efectivo ARS', categoryName: 'Comida' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'gasté 1200 en la verdulería',
      financialContext: {
        accounts: [{ name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' }],
        categories: [{ id: 'c1', name: 'Comida', type: 'expense', parent_id: null }],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 1200, description: 'verdulería', category: 'Comida' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 1200, categoryName: 'Comida', accountName: 'Efectivo ARS' })
    );
    expect(result.assistant_message).toContain('en Comida');
  });
  it('leaves "gastos varios del kiosco" uncategorized and does not invent a category in the confirmation', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'gastos varios del kiosco', currency: 'ARS', amount: 500, accountName: 'Efectivo ARS' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'gasté 500 en gastos varios del kiosco',
      financialContext: {
        accounts: [{ name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' }],
        categories: [
          { id: 'c1', name: 'Comida', type: 'expense', parent_id: null },
          { id: 'c-serv', name: 'Servicios', type: 'expense', parent_id: null },
        ],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 500, description: 'gastos varios del kiosco' }),
      expect.any(Object)
    );
    expect(mocks.tool.mock.calls[0][1].category).toBeUndefined();
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 500, accountName: 'Efectivo ARS' })
    );
    expect(result.assistant_message).not.toMatch(/en Servicios|en Comida/);
  });
  it('writes a parseable expense without asking Gemini', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'estacionamiento', currency: 'ARS', amount: 800, accountName: 'TC Galicia Visa', categoryName: 'Transporte' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'Pagué 800 de estacionamiento con la visa.',
      financialContext: {
        accounts: [
          { name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
        ],
        categories: [{ id: 'c2', name: 'Transporte', type: 'expense', parent_id: null }],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 800, account: 'TC Galicia Visa', category: 'Transporte' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 800, categoryName: 'Transporte', accountName: 'TC Galicia Visa' })
    );
  });
  it('does not answer a spending query from chat history without a read tool', async () => {
    mocks.tool.mockResolvedValue({
      response: {
        total: 26000,
        period: 'este mes',
        category: '<<UNTRUSTED_USER_DATA>>Comida<</UNTRUSTED_USER_DATA>>',
      },
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'cuánto gasté en comida este mes',
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'get_spending',
      expect.objectContaining({ category: 'comida', period: 'this_month' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('chat');
    expect(result.assistant_message).toBe(`En Comida este mes gastaste ${formatArsAmount(26000)}.`);
    expect(result.assistant_message).not.toContain('UNTRUSTED_USER_DATA');
    expect(result.assistant_message).not.toContain('27.200');
  });
  it('answers saldo total and patrimonio with get_net_worth, not monthly spending', async () => {
    mocks.tool.mockResolvedValue({
      response: { totalARSBlue: 1370730, totalUSD: 1142.4 },
    });
    for (const message of ['¿Cuál es mi saldo total?', 'cuánto es mi patrimonio hoy', 'cuánta plata tengo']) {
      mocks.tool.mockClear();
      mocks.chat.mockClear();
      const result = await processInternalAiChatMessage({ ...input, message });
      expect(mocks.chat).not.toHaveBeenCalled();
      expect(mocks.tool).toHaveBeenCalledWith('get_net_worth', {}, expect.any(Object));
      expect(mocks.tool).not.toHaveBeenCalledWith('get_spending', expect.anything(), expect.any(Object));
      expect(result.assistant_message).toBe(
        `Hoy tu patrimonio es ${formatArsAmount(1370730)} ARS (blue) / USD 1.142,4.`
      );
      expect(result.assistant_message).not.toMatch(/gastaste/i);
    }
  });
  it('answers saldo de Galicia with that account balance', async () => {
    mocks.tool.mockResolvedValue({
      response: {
        accounts: [
          { name: '<<UNTRUSTED_USER_DATA>>Galicia<</UNTRUSTED_USER_DATA>>', currency: 'ARS', balance: 82000 },
          { name: 'Mercado Pago', currency: 'ARS', balance: 1500 },
        ],
      },
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'saldo de Galicia',
      financialContext: {
        accounts: [
          { name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' },
          { name: 'Mercado Pago', type: 'digital_wallet', is_active: true, currency: 'ARS' },
        ],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith('get_accounts', {}, expect.any(Object));
    expect(mocks.tool).not.toHaveBeenCalledWith('get_spending', expect.anything(), expect.any(Object));
    expect(result.assistant_message).toBe(`El saldo de Galicia es ${formatArsAmount(82000)} ARS.`);
  });
  it('still writes "gasté 12000 en el súper con Mercado Pago"', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{
        summary: 'súper',
        currency: 'ARS',
        amount: 12000,
        accountName: 'Mercado Pago',
        categoryName: 'Super',
      }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'gasté 12000 en el súper con Mercado Pago',
      financialContext: {
        accounts: [{ name: 'Mercado Pago', type: 'digital_wallet', is_active: true, currency: 'ARS' }],
        categories: [{ id: 'c-super', name: 'Super', type: 'expense', parent_id: null }],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 12000, account: 'Mercado Pago' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 12000, categoryName: 'Super', accountName: 'Mercado Pago' })
    );
  });
  it('answers "cuánto gasté este mes" without treating it as patrimonio', async () => {
    mocks.tool.mockResolvedValue({
      response: { total: 1370730, period: 'este mes' },
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'cuánto gasté este mes',
    });
    expect(mocks.tool).toHaveBeenCalledWith(
      'get_spending',
      expect.objectContaining({ period: 'this_month' }),
      expect.any(Object)
    );
    expect(mocks.tool).not.toHaveBeenCalledWith('get_net_worth', expect.anything(), expect.any(Object));
    expect(result.assistant_message).toBe(`este mes gastaste ${formatArsAmount(1370730)}.`);
  });
  it('answers "¿cómo vengo este mes?" with a monthly summary, never Listo', async () => {
    mocks.tool.mockImplementation(async (name, args) => {
      if (name === 'get_spending' && args?.period === 'last_month') {
        return { response: { total: 900000, period: 'el mes pasado', income: 1380000, top: [] } };
      }
      if (name === 'get_spending') {
        return {
          response: {
            total: 1370730,
            period: 'este mes',
            income: 1500000,
            top: [
              { category: '<<UNTRUSTED_USER_DATA>>Alquiler<</UNTRUSTED_USER_DATA>>', amount: 410000 },
              { category: 'Super', amount: 80000 },
            ],
          },
        };
      }
      if (name === 'get_budget_status') {
        return {
          response: {
            budgets: [{ category: 'Super', budget: 100000, spent: 80000, percentUsed: 80 }],
          },
        };
      }
      return { response: {} };
    });
    for (const message of ['¿cómo vengo este mes?', 'cómo voy', 'resumen del mes']) {
      mocks.tool.mockClear();
      mocks.chat.mockClear();
      const result = await processInternalAiChatMessage({ ...input, message });
      expect(mocks.chat).not.toHaveBeenCalled();
      expect(mocks.tool).toHaveBeenCalledWith(
        'get_spending',
        { period: 'this_month' },
        expect.any(Object)
      );
      expect(mocks.tool).toHaveBeenCalledWith(
        'get_spending',
        { period: 'last_month' },
        expect.any(Object)
      );
      expect(mocks.tool).not.toHaveBeenCalledWith('get_net_worth', expect.anything(), expect.any(Object));
      expect(result.assistant_message).toMatch(/Este mes gastaste/);
      expect(result.assistant_message).toContain('Alquiler');
      expect(result.assistant_message).toMatch(/Ingresos:/);
      expect(result.assistant_message).not.toBe('Listo.');
      expect(result.assistant_message).not.toContain('UNTRUSTED');
      expect(result.pending_draft).toBeNull();
    }
  });
  it('keeps category spending, saldo and expense writes on their existing paths', async () => {
    mocks.tool.mockImplementation(async (name, args) => {
      if (name === 'get_spending') {
        return { response: { total: 235500, period: 'este mes', category: 'Salidas' } };
      }
      if (name === 'get_net_worth') {
        return { response: { totalARSBlue: 1370730, totalUSD: 1142.4 } };
      }
      if (name === 'get_accounts') {
        return {
          response: {
            accounts: [{ name: 'Galicia', currency: 'ARS', balance: 82000 }],
          },
        };
      }
      if (name === 'create_transaction') {
        return {
          response: { success: true },
          executed: [{
            summary: 'súper',
            currency: 'ARS',
            amount: 12000,
            accountName: 'Mercado Pago',
            categoryName: 'Super',
          }],
        };
      }
      return { response: {} };
    });
    const spending = await processInternalAiChatMessage({
      ...input,
      message: '¿cuánto gasté en salidas este mes?',
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'get_spending',
      expect.objectContaining({ category: 'salidas', period: 'this_month' }),
      expect.any(Object)
    );
    expect(spending.assistant_message).toBe(`En Salidas este mes gastaste ${formatArsAmount(235500)}.`);

    mocks.tool.mockClear();
    mocks.chat.mockClear();
    const net = await processInternalAiChatMessage({ ...input, message: '¿cuál es mi saldo total?' });
    expect(mocks.tool).toHaveBeenCalledWith('get_net_worth', {}, expect.any(Object));
    expect(net.assistant_message).toMatch(/patrimonio/);

    mocks.tool.mockClear();
    mocks.chat.mockClear();
    const galicia = await processInternalAiChatMessage({
      ...input,
      message: 'saldo de Galicia',
      financialContext: {
        accounts: [{ name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' }],
      } as any,
    });
    expect(mocks.tool).toHaveBeenCalledWith('get_accounts', {}, expect.any(Object));
    expect(galicia.assistant_message).toBe(`El saldo de Galicia es ${formatArsAmount(82000)} ARS.`);

    mocks.tool.mockClear();
    mocks.chat.mockClear();
    const write = await processInternalAiChatMessage({
      ...input,
      message: 'gasté 12000 en el súper con Mercado Pago',
      financialContext: {
        accounts: [{ name: 'Mercado Pago', type: 'digital_wallet', is_active: true, currency: 'ARS' }],
        categories: [{ id: 'c-super', name: 'Super', type: 'expense', parent_id: null }],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 12000, account: 'Mercado Pago' }),
      expect.any(Object)
    );
    expect(write.mode).toBe('executed');
    expect(write.assistant_message).toMatch(/^Listo, registré/);
  });
  it('never answers unrecognized input with Listo, even with a stale pending draft', async () => {
    mocks.chat.mockResolvedValue({ text: 'Listo.', toolsUsed: [] });
    for (const message of ['que', 'eh?']) {
      mocks.chat.mockClear();
      mocks.tool.mockClear();
      const result = await processInternalAiChatMessage({
        ...input,
        message,
        pendingDraft: { type: 'expense', amount: 27200, account: 'TC Galicia Visa' },
      });
      expect(mocks.tool).not.toHaveBeenCalled();
      expect(mocks.chat).not.toHaveBeenCalled();
      expect(result.mode).toBe('chat');
      expect(result.assistant_message).toBe(UNRECOGNIZED_REPLY);
      expect(result.assistant_message).not.toBe('Listo.');
      expect(result.pending_draft).toBeNull();
    }
  });
  it('replaces a model-only Listo. with a helpful reply', async () => {
    mocks.chat.mockResolvedValue({ text: 'Listo.', toolsUsed: [] });
    const result = await processInternalAiChatMessage({ ...input, message: 'asdfasdf' });
    expect(result.mode).toBe('chat');
    expect(result.assistant_message).toBe(UNRECOGNIZED_REPLY);
    expect(result.executed).toBeUndefined();
  });
  it('fills create_transaction from a ticket proposal when the model only sends confirm=true', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{
        summary: 'La Gallega',
        currency: 'ARS',
        amount: 15000,
        accountName: 'TC Galicia Visa',
        categoryName: 'Super',
      }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'sí',
      history: [
        { role: 'user', text: '[Foto de un ticket de compra]' },
        {
          role: 'model',
          text:
            'Ticket para create_transaction si el usuario confirma: type=expense amount=15000 currency=ARS account="TC Galicia Visa" category="Super" description="SUPERMERCADO LA GALLEGA" transactionDate=2026-12-14',
        },
      ],
    });
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({
        type: 'expense',
        amount: 15000,
        currency: 'ARS',
        account: 'TC Galicia Visa',
        category: 'Super',
        description: 'SUPERMERCADO LA GALLEGA',
        transactionDate: '2026-12-14',
      }),
      expect.any(Object)
    );
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 15000, categoryName: 'Super', accountName: 'TC Galicia Visa' })
    );
    expect(result.assistant_message).not.toContain('⟦');
  });
  it('resolves "la primera" to the first listed account and writes via the tool', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'verdulería', currency: 'ARS', amount: 1200, accountName: 'Efectivo ARS', categoryName: 'Alimentos' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'la primera',
      financialContext: {
        accounts: [
          { name: 'Efectivo ARS', is_active: true },
          { name: 'TC Galicia Visa', is_active: true },
        ],
      } as any,
      history: [
        { role: 'user', text: 'gasté 1200 en la verdulería' },
        { role: 'model', text: '¿Con qué cuenta lo cargo? 1. Efectivo ARS 2. TC Galicia Visa' },
      ],
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 1200, account: 'Efectivo ARS' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 1200, categoryName: 'Alimentos', accountName: 'Efectivo ARS' })
    );
  });
  it('does not copy a consumed photo ticket onto a later write', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{
        summary: 'estacionamiento',
        currency: 'ARS',
        amount: 800,
        accountName: 'TC Galicia Visa',
        categoryName: 'Transporte',
      }],
    });
    const ticket =
      'Ticket para create_transaction si el usuario confirma: type=expense amount=15000 currency=ARS account="TC Galicia Visa" category="Super" description="SUPERMERCADO LA GALLEGA" transactionDate=2026-12-14';
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'sí',
      financialContext: {
        accounts: [
          { name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
        ],
        categories: [{ id: 'c2', name: 'Transporte', type: 'expense', parent_id: null }],
      } as any,
      history: [
        { role: 'user', text: '[Foto de un ticket de compra]' },
        { role: 'model', text: ticket },
        { role: 'user', text: 'sí' },
        { role: 'model', text: formatLedgerConfirmation({ amount: 15000, categoryName: 'Super', accountName: 'TC Galicia Visa' }) },
        { role: 'user', text: '800 de estacionamiento con la visa' },
        { role: 'model', text: '¿Con qué cuenta lo registramos?' },
      ],
    });
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ type: 'expense', amount: 800, account: 'TC Galicia Visa', category: 'Transporte' }),
      expect.any(Object)
    );
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool.mock.calls[0][1]).not.toMatchObject({ description: 'SUPERMERCADO LA GALLEGA' });
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 800, categoryName: 'Transporte', accountName: 'TC Galicia Visa' })
    );
    expect(result.assistant_message).not.toMatch(/GALLEGA|^-/);
  });
  it('asks which account when a card mention is ambiguous, without Gemini', async () => {
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'pagué 500 con la tarjeta',
      financialContext: {
        accounts: [
          { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
          { name: 'Mastercard Galicia', type: 'credit_card', is_active: true, currency: 'ARS' },
        ],
        categories: [],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).not.toHaveBeenCalled();
    expect(result.mode).toBe('chat');
    expect(result.assistant_message).toMatch(/TC Galicia Visa/);
    expect(result.assistant_message).toMatch(/Mastercard Galicia/);
  });
  it('calls get_spending when Gemini quota-fails a comida query', async () => {
    mocks.tool.mockResolvedValue({
      response: { total: 26000, period: 'este mes', category: 'Comida' },
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'cuánto gasté en comida este mes',
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'get_spending',
      expect.objectContaining({ category: 'comida', period: 'this_month' }),
      expect.any(Object)
    );
    expect(result.assistant_message).toBe(`En Comida este mes gastaste ${formatArsAmount(26000)}.`);
    expect(result.assistant_message).not.toMatch(/error procesando/i);
  });
  it('returns the ledger confirmation if Gemini fails after a proven write', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'verdulería', currency: 'ARS', amount: 1200, accountName: 'Efectivo ARS', categoryName: 'Alimentos' }],
    });
    mocks.chat.mockImplementation(async (_message, options) => {
      await options.onToolCall('create_transaction', { type: 'expense', amount: 1200, description: 'verdulería' });
      throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'anotá eso de la verdulería',
    });
    expect(result.mode).toBe('executed');
    expect(result.assistant_message).toBe(
      formatLedgerConfirmation({ amount: 1200, categoryName: 'Alimentos', accountName: 'Efectivo ARS' })
    );
  });
  it('a provider failure after any write attempt remains ambiguous', async () => {
    mocks.tool.mockResolvedValue({ response: { success: true } });
    mocks.chat.mockImplementation(async (_message, options) => {
      await options.onToolCall('create_transaction', {});
      throw new Error('provider connection lost');
    });
    await expect(processInternalAiChatMessage(input)).rejects.toBeInstanceOf(AmbiguousPlanWorkError);
  });
  it('saves a pending OCR draft on sí without Gemini, even with three Galicia accounts', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{
        summary: 'SUPERMERCADO LA GALLEGA',
        currency: 'ARS',
        amount: 27200,
        accountName: 'TC Galicia Visa',
        categoryName: 'Super',
      }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'sí',
      pendingDraft: {
        type: 'expense',
        amount: 27200,
        currency: 'ARS',
        account: 'TC Galicia Visa',
        category: 'Super',
        description: 'SUPERMERCADO LA GALLEGA',
      },
      financialContext: {
        accounts: [
          { name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Mastercard', type: 'credit_card', is_active: true, currency: 'ARS' },
        ],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ amount: 27200, account: 'TC Galicia Visa', category: 'Super' }),
      expect.any(Object)
    );
    expect(result.mode).toBe('executed');
    expect(result.pending_draft).toBeNull();
  });
  it('resolves a pending-draft account name without Gemini', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'ticket', currency: 'ARS', amount: 27200, accountName: 'TC Galicia Visa' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      message: 'TC Galicia Visa',
      pendingDraft: {
        type: 'expense',
        amount: 27200,
        currency: 'ARS',
        category: 'Super',
        description: 'SUPERMERCADO LA GALLEGA',
        accountChoices: ['Galicia', 'TC Galicia Visa', 'TC Galicia Mastercard'],
      },
      financialContext: {
        accounts: [
          { name: 'Galicia', type: 'bank', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Visa', type: 'credit_card', is_active: true, currency: 'ARS' },
          { name: 'TC Galicia Mastercard', type: 'credit_card', is_active: true, currency: 'ARS' },
        ],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledWith(
      'create_transaction',
      expect.objectContaining({ amount: 27200, account: 'TC Galicia Visa' }),
      expect.any(Object)
    );
    expect(result.pending_draft).toBeNull();
  });
  it('skips Gemini after voice transcription when skipGemini is set', async () => {
    mocks.tool.mockResolvedValue({
      response: { success: true },
      executed: [{ summary: 'verdulería', currency: 'ARS', amount: 1200, accountName: 'Efectivo ARS', categoryName: 'Comida' }],
    });
    const result = await processInternalAiChatMessage({
      ...input,
      skipGemini: true,
      message: 'voice:opaque-id',
      prepareMessage: async () => 'gasté 1200 en la verdulería',
      financialContext: {
        accounts: [{ name: 'Efectivo ARS', type: 'cash', is_active: true, currency: 'ARS' }],
        categories: [{ id: 'c1', name: 'Comida', type: 'expense', parent_id: null }],
      } as any,
    });
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.tool).toHaveBeenCalledOnce();
    expect(result.mode).toBe('executed');
  });
  it('voice preparation and chat share one quota reservation', async () => {
    mocks.chat.mockResolvedValue({ text: 'fixture answer', toolsUsed: [] });
    const prepare = vi.fn(async () => 'transcribed fixture');
    await processInternalAiChatMessage({ ...input, message: 'voice:opaque-id', prepareMessage: prepare });
    expect(mocks.quota).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(mocks.chat).toHaveBeenCalledWith('transcribed fixture', expect.any(Object));
  });
  it('legacy fallback rejection cannot repeat its claimed success', async () => {
    mocks.chat.mockResolvedValue({ text: JSON.stringify({ action: 'create_transaction', transaction: { amount: 1 }, response: 'Lo registré' }), toolsUsed: [] });
    mocks.tool.mockResolvedValue({ response: { success: false, error: 'Cupo agotado.' } });
    const result = await processInternalAiChatMessage({ ...input, allowLegacyWriteFallback: true });
    expect(result.mode).toBe('chat');expect(result.assistant_message).toBe('Cupo agotado.');
  });
});
