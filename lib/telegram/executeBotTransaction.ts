import { AmbiguousFinancialMutationError } from '@/lib/financial-mutation-error';
import { ApiError } from '@/lib/api-handler';
import type { FinancialContext } from '@/lib/ai/prompts';
import { parseBotTransactionDateInput } from '@/lib/transaction-date';
import { parseTransactionCurrency } from '@/lib/constants/transaction-currencies';
import { FxUnavailableError } from '@/lib/executable-fx';
import { accountsService } from '@/lib/services/accounts';
import { cotizacionesService } from '@/lib/services/cotizaciones';
import { transactionsService } from '@/lib/services/transactions';
import { transactionRequestHash } from '@/lib/transaction-idempotency';
import type { ExecutedTransactionSummary } from '@/types/internal-ai-chat';
import type { Transaction } from '@/types/database';

export type BotTxPayload = {
  type?: string;
  amount?: number;
  currency?: string;
  account?: string | null;
  accountId?: string;
  category?: string;
  categoryId?: string | null;
  description?: string;
  destinationAccount?: string;
  destinationAccountId?: string;
  installments?: number;
  /** ISO o YYYY-MM-DD; el modelo también puede mandar `date` (alias). */
  transactionDate?: string;
  date?: string;
};

export type ExecuteBotTxResult =
  | { kind: 'success'; reply: string; executed?: ExecutedTransactionSummary }
  | { kind: 'abort'; reply: string };

function normalizeTxType(raw?: string): 'expense' | 'income' | 'transfer' {
  const t = (raw || 'expense').toLowerCase();
  if (t === 'income' || t === 'transfer') return t;
  return 'expense';
}

/**
 * Crea un movimiento a partir del JSON del modelo (Telegram / voz).
 * Devuelve el texto a mostrar o un abort con mensaje ya listo para el usuario.
 */
export async function executeBotTransaction(
  userId: string,
  financialContext: FinancialContext,
  txData: BotTxPayload,
  options?: {
    summaryResponse?: string;
    source?: 'web' | 'telegram' | 'wallet' | 'api' | 'mcp' | 'email' | 'statement';
    requestId?: string;
  }
): Promise<ExecuteBotTxResult> {
  const summaryResponse = options?.summaryResponse ?? '';
  const source = options?.source ?? 'telegram';
  const requestId = options?.requestId;

  if (!txData.amount || txData.amount <= 0) {
    return {
      kind: 'abort',
      reply: summaryResponse || 'No pude entender el monto. ¿Podés ser más específico?',
    };
  }

  const txType = normalizeTxType(txData.type);
  const explicitCurrency = txData.currency != null && String(txData.currency).trim() !== '';
  const txCurrency = explicitCurrency ? parseTransactionCurrency(String(txData.currency)) : 'ARS';
  if (!txCurrency) {
    return {
      kind: 'abort',
      reply: 'Moneda no admitida. Usá ARS, USD o EUR.',
    };
  }

  let accountId = '';
  let accountName = '';
  let selectedAccount: (typeof financialContext.accounts)[0] | null = null;

  if (txData.accountId) {
    selectedAccount = financialContext.accounts.find((a) => a.id === txData.accountId) ?? null;
    if (!selectedAccount) {
      const listed = await accountsService.list(userId);
      selectedAccount = listed.find((a) => a.id === txData.accountId) ?? null;
    }
    if (!selectedAccount) {
      return { kind: 'abort', reply: 'La cuenta no existe.' };
    }
    accountId = selectedAccount.id;
    accountName = selectedAccount.name;
  } else if (txData.account) {
    const fuzzyResult = await accountsService.findByNameFuzzy(userId, txData.account, {
      currency: txCurrency,
    });

    if (fuzzyResult.confidence === 'exact' || fuzzyResult.confidence === 'high') {
      accountId = fuzzyResult.account!.id;
      accountName = fuzzyResult.account!.name;
      selectedAccount = fuzzyResult.account;
    } else if (
      fuzzyResult.confidence === 'low' &&
      fuzzyResult.suggestions &&
      fuzzyResult.suggestions.length > 0
    ) {
      const suggestionList = fuzzyResult.suggestions
        .map((s) => `• ${s.icon || '💳'} ${s.name}`)
        .join('\n');

      return {
        kind: 'abort',
        reply:
          `No encontré "${txData.account}" exactamente. ¿Quisiste decir alguna de estas?\n\n${suggestionList}\n\n` +
          `Respondé con el nombre exacto o decime "crear ${txData.account}" si querés crear una cuenta nueva.`,
      };
    } else {
      const accountsList = financialContext.accounts
        .slice(0, 5)
        .map((a) => `• ${a.icon || '💳'} ${a.name}`)
        .join('\n');

      return {
        kind: 'abort',
        reply:
          `No encontré la cuenta "${txData.account}". Tus cuentas son:\n\n${accountsList}\n\n` +
          `¿Querés crear la cuenta "${txData.account}"? Respondé "crear ${txData.account}" o usá una de las existentes.`,
      };
    }
  }

  if (!accountId) {
    const sameCurrency = financialContext.accounts.filter(
      (a) => a.is_active !== false && a.currency === txCurrency
    );
    const defaultAccount =
      sameCurrency.find((a) => a.type === 'cash') ||
      sameCurrency.find((a) => a.type !== 'credit_card') ||
      sameCurrency[0];
    if (!defaultAccount) {
      return {
        kind: 'abort',
        reply: `No tenés cuentas en ${txCurrency}. ¿Querés crear una? Decime "crear cuenta ${txCurrency.toLowerCase()}".`,
      };
    }
    accountId = defaultAccount.id;
    accountName = defaultAccount.name;
    selectedAccount = defaultAccount;
  }

  let categoryId: string | undefined;
  let categoryName = txData.category;
  if (txData.categoryId) {
    const byId = financialContext.categories.find((c) => c.id === txData.categoryId);
    if (byId) {
      categoryId = byId.id;
      categoryName = byId.name;
    }
  } else if (txData.category) {
    const category = financialContext.categories.find(
      (c) => c.name.toLowerCase() === txData.category!.toLowerCase()
    );
    if (category) {
      categoryId = category.id;
      categoryName = category.name;
    }
  }

  let destinationAccountId: string | undefined = txData.destinationAccountId;
  if (!destinationAccountId && txData.destinationAccount) {
    const destResult = await accountsService.findByNameFuzzy(userId, txData.destinationAccount);
    if (destResult.account) {
      destinationAccountId = destResult.account.id;
    } else if (txType === 'transfer') {
      // Sin destino resuelto, la transferencia se crearía de un solo lado y la
      // plata "desaparecería" del origen. Abortamos con mensaje claro.
      const accountsList = financialContext.accounts
        .slice(0, 5)
        .map((a) => `• ${a.icon || '💳'} ${a.name}`)
        .join('\n');

      return {
        kind: 'abort',
        reply:
          `No encontré la cuenta destino "${txData.destinationAccount}". Tus cuentas son:\n\n${accountsList}\n\n` +
          `Decime el nombre exacto de la cuenta a la que transferiste.`,
      };
    }
  }

  if (txType === 'transfer' && !destinationAccountId) {
    return {
      kind: 'abort',
      reply: 'Para registrar una transferencia necesito la cuenta destino. ¿A qué cuenta transferiste?',
    };
  }

  const resolvedDate =
    parseBotTransactionDateInput(txData.transactionDate) ??
    parseBotTransactionDateInput(txData.date);

  const idempotencyIntent = {
    type: txType,
    amount: txData.amount,
    currency: txCurrency,
    accountId,
    destinationAccountId: destinationAccountId ?? null,
    categoryId: categoryId ?? null,
    description: txData.description ?? null,
    transactionDate: resolvedDate ?? null,
    installments: txData.installments && txData.installments > 1 ? txData.installments : null,
    source,
  };

  const successFromPersisted = (tx: Transaction, conversionNote = ''): ExecuteBotTxResult => {
    const persistedAmount = Number(tx.amount);
    const persistedCurrency = String(tx.currency || txCurrency);
    let responseWithAccount: string;
    if (summaryResponse.trim()) {
      responseWithAccount = summaryResponse.includes(accountName)
        ? summaryResponse
        : `${summaryResponse} (desde ${accountName})`;
    } else {
      const desc = txData.description || txType;
      responseWithAccount = `✓ ${desc} — ${accountName}`;
    }
    if (conversionNote) {
      responseWithAccount += conversionNote;
    } else if (
      Number.isFinite(persistedAmount) &&
      (persistedAmount !== txData.amount || persistedCurrency !== txCurrency)
    ) {
      responseWithAccount += ` (${txData.amount} ${txCurrency} → ${persistedAmount.toFixed(2)} ${persistedCurrency})`;
    }
    return {
      kind: 'success',
      reply: responseWithAccount,
      executed: {
        id: tx.id,
        summary: responseWithAccount,
        amount: persistedAmount,
        currency: persistedCurrency,
        accountName,
        categoryName,
      },
    };
  };

  if (requestId) {
    const prior = await transactionsService.peekDurableRequest(userId, requestId);
    if (prior) {
      if (prior.request_hash !== transactionRequestHash(idempotencyIntent as Record<string, unknown>)) {
        throw new ApiError('La solicitud ya se usó con otros datos.', 409);
      }
      return successFromPersisted(prior.response);
    }
  }

  let finalCurrency: string = txCurrency;
  let finalAmount = txData.amount;
  let conversionNote = '';

  if (selectedAccount && txCurrency !== selectedAccount.currency) {
    const isMulticurrency =
      selectedAccount.is_multicurrency &&
      (selectedAccount.secondary_currency === txCurrency ||
        selectedAccount.currency === txCurrency);

    if (!isMulticurrency && selectedAccount.type === 'credit_card') {
      const rate = await cotizacionesService.getExchangeRate(txCurrency, selectedAccount.currency);
      if (rate > 0) {
        finalAmount = txData.amount * rate;
        finalCurrency = selectedAccount.currency;
        conversionNote = ` (${txData.amount} ${txCurrency} × $${rate.toFixed(2)} = $${finalAmount.toFixed(2)} ${finalCurrency})`;
      }
    }
  }

  try {
    const createdTransaction = await transactionsService.create({
      userId,
      type: txType,
      accountId,
      destinationAccountId,
      amount: finalAmount,
      currency: finalCurrency,
      categoryId,
      description: txData.description,
      source,
      ...(requestId ? { requestId } : {}),
      ...(resolvedDate ? { transactionDate: resolvedDate } : {}),
      ...(txData.installments && txData.installments > 1 ? { installments: txData.installments } : {}),
      idempotencyIntent,
    });
    const persistedMatchesAttempt =
      Number(createdTransaction.amount) === finalAmount &&
      String(createdTransaction.currency || txCurrency) === finalCurrency;
    return successFromPersisted(
      createdTransaction,
      persistedMatchesAttempt ? conversionNote : ''
    );
  } catch (txError: unknown) {
    if (txError instanceof FxUnavailableError) {
      throw txError;
    }
    console.error('Transaction error:', txError);
    // A transport error can happen after the ledger commit. Returning abort here
    // invites the model to issue a second write with a fresh operation key.
    throw new AmbiguousFinancialMutationError(txError);
  }
}
