import { createHash, randomUUID } from 'node:crypto';
import { withFinancialRequestContext } from '@/lib/financial-request-context';
import { withPlanQuota, AmbiguousPlanWorkError } from '@/lib/plans/service';
import { getGeminiForUser, type GeminiContent } from '@/lib/ai/gemini';
import { stripUntrustedWrappers } from '@/lib/ai/registry/mask';
import {
  HALLUCINATED_WRITE_REPLY,
  MISSING_READ_TOOL_REPLY,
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
  formatAccountBalanceReply,
  formatMonthSummaryReply,
  formatNetWorthReply,
  formatSpendingReply,
  inferChatToolIntent,
  isOrdinalAccountMessage,
  looksLikeUnrecognized,
  looksLikeWriteFollowUp,
  parseLedgerRead,
  parseSpendingQuery,
  resolveFastPathWrite,
  resolveListedAccount,
  resolvePendingDraftWrite,
  toolChoiceForIntent,
} from '@/lib/ai/follow-up-write';
import { buildBotSystemPrompt, type FinancialContext } from '@/lib/ai/prompts';
import {
  BOT_FUNCTION_DECLARATIONS,
  BOT_WRITE_TOOLS,
  executeBotTool,
} from '@/lib/ai/bot-tools';
import { mergeTicketProposal } from '@/lib/ai/registry/normalize-args';
import type {
  ExecutedTransactionSummary,
  InternalAiChatHistoryItem,
  InternalAiChatSuccessResponse,
} from '@/types/internal-ai-chat';

export const MAX_BATCH_TRANSACTIONS = 12;
export const MAX_CHAT_HISTORY_TURNS = 24;
export const MAX_CHAT_MESSAGE_CHARS = 4000;

/**
 * El bot viejo (antes de function calling) respondía con JSON
 * `{ action, transaction(s), response }`. Esos turnos quedaron guardados en
 * bot_sessions; al reinyectarlos como historial le enseñan al modelo a volver a
 * responder JSON en vez de llamar tools. Lo detectamos para neutralizarlo.
 */
type LegacyAction = {
  /** Tool de escritura a ejecutar, o '' si la acción no escribe datos. */
  tool: '' | 'create_transaction' | 'create_transactions';
  args: Record<string, unknown>;
  /** Texto humano que traía el JSON (campo `response`). */
  response: string;
};

function parseLegacyActionJson(text: string): LegacyAction | null {
  const t = text
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  if (!t.startsWith('{')) return null;

  let obj: any;
  try {
    obj = JSON.parse(t);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || !('action' in obj)) return null;

  const response = typeof obj.response === 'string' ? obj.response : '';
  if (obj.action === 'create_transaction' && obj.transaction && typeof obj.transaction === 'object') {
    return { tool: 'create_transaction', args: obj.transaction, response };
  }
  if (obj.action === 'create_transactions' && Array.isArray(obj.transactions)) {
    return { tool: 'create_transactions', args: { transactions: obj.transactions }, response };
  }
  return { tool: '', args: {}, response };
}

export function mapHistoryToGemini(history: InternalAiChatHistoryItem[] = []): GeminiContent[] {
  const out: GeminiContent[] = [];
  const capped = history.slice(-MAX_CHAT_HISTORY_TURNS);
  for (const h of capped) {
    const role = h?.role === 'model' ? 'model' : h?.role === 'user' ? 'user' : null;
    if (!role) continue;
    const raw = h?.text?.trim();
    if (!raw) continue;
    const clipped = raw.slice(0, MAX_CHAT_MESSAGE_CHARS);
    // Turnos del modelo en formato JSON viejo → quedarnos solo con el texto.
    const legacy = role === 'model' ? parseLegacyActionJson(clipped)?.response ?? clipped : clipped;
    const text = stripInternalHistoryMarkers(legacy);
    if (text.trim()) out.push({ role, parts: [{ text }] });
  }
  return out;
}

function executionSummaryLine(executed: ExecutedTransactionSummary): string {
  return formatLedgerConfirmation(executed);
}

export async function processInternalAiChatMessage(input: {
  userId: string;
  requestKey?: string;
  /** Immutable provider event binds retries independently of evolving bot history. */
  eventFingerprint?: string;
  /** Server-only media preparation runs inside the same one-request quota. */
  prepareMessage?: () => Promise<string>;
  message: string;
  financialContext: FinancialContext;
  history?: InternalAiChatHistoryItem[];
  pendingDraft?: Record<string, unknown> | null;
  /** Voice: transcription already used the one allowed model call. */
  skipGemini?: boolean;
  allowLegacyWriteFallback?: boolean;
  source?: 'web' | 'telegram' | 'wallet' | 'api' | 'mcp' | 'email' | 'statement';
}): Promise<InternalAiChatSuccessResponse> {
  const requestKey = input.requestKey || randomUUID();
  const financialKey = `ai:${input.userId}:${createHash('sha256').update(requestKey).digest('hex')}`;
  return withPlanQuota({ userId: input.userId, feature: 'ai', requestKey,
    fingerprint: input.eventFingerprint || JSON.stringify({ message: input.message, history: input.history ?? [] }),
  }, () => withFinancialRequestContext(financialKey, async () => {
    let writeAttempted = false;
    const executed: ExecutedTransactionSummary[] = [];
    try {
      const messageText = input.prepareMessage ? await input.prepareMessage() : input.message;
      const systemPrompt = buildBotSystemPrompt(input.financialContext);
      const listedAccounts = (input.financialContext.accounts || []).filter((a) => a.is_active !== false);
      const pendingResolved = resolvePendingDraftWrite(
        messageText,
        input.pendingDraft,
        listedAccounts
      );
      const intent = inferChatToolIntent(messageText, input.history);
      // Siempre 'full' (gemini-2.5-flash): el modelo lite es poco confiable para
      // function-calling y deja de llamar create_transaction (movimiento "responde
      // bien pero no impacta"). El costo extra es despreciable para este volumen.
      const tier = 'full' as const;
      let writeCalls = 0;
      const successfulWrites = new Set<string>();
      const failedWrites: string[] = [];
      let pendingConfirm: { preview: string } | undefined;
      let spendingReply = '';
      const allowedTools = new Set(BOT_FUNCTION_DECLARATIONS.map((d) => d.name));
      const toolChoice = toolChoiceForIntent(intent, allowedTools);

      const runTool = async (name: string, args: Record<string, unknown>) => {
        if (BOT_WRITE_TOOLS.has(name)) {
          writeAttempted = true;
          writeCalls += 1;
          if (writeCalls > 2 || executed.length >= MAX_BATCH_TRANSACTIONS) {
            return { success: false, error: 'Límite de escrituras en este mensaje. Confirmá el resto después.' };
          }
        }
        let toolArgs = args;
        if (name === 'create_transaction' || name === 'create_transactions') {
          toolArgs = mergeTicketProposal(args, input.history, messageText);
          const listed = resolveListedAccount(messageText, listedAccounts);
          if (listed && (toolArgs.account == null || toolArgs.account === '' || isOrdinalAccountMessage(String(toolArgs.account)))) {
            toolArgs = { ...toolArgs, account: listed };
          }
        }
        const out = await executeBotTool(name, toolArgs, {
          userId: input.userId,
          financialContext: input.financialContext,
          source: input.source ?? 'web',
        });
        if (out.response?.needs_confirm) {
          const raw = out.response.preview;
          let preview = '¿Confirmás esta acción?';
          if (typeof raw === 'string' && raw.trim()) preview = raw;
          else if (raw && typeof raw === 'object') {
            const o = raw as Record<string, unknown>;
            preview = [o.type, o.amount != null ? `${o.amount} ${o.currency ?? ''}`.trim() : null, o.description]
              .filter(Boolean)
              .join(' · ') || preview;
          } else if (out.response.error) {
            preview = String(out.response.error);
          }
          pendingConfirm = { preview };
        }
        if (out.executed?.length) executed.push(...out.executed);
        if (BOT_WRITE_TOOLS.has(name)) {
          if (out.response?.success === true || out.executed?.length) successfulWrites.add(name);
          else if (!out.response?.needs_confirm) failedWrites.push(String(out.response?.error || 'No se pudo completar la operación.'));
        }
        if (out.response && typeof out.response === 'object') {
          const payload = out.response as Record<string, unknown>;
          if (name === 'get_spending') {
            spendingReply = formatSpendingReply(payload, formatArsAmount);
          } else if (name === 'get_net_worth') {
            spendingReply = formatNetWorthReply(payload, formatArsAmount);
          }
        }
        return out.response;
      };

      let text = '';
      const toolsUsed: string[] = [];
      let modelToolNames: string[] = [];
      let leftoverPending: Record<string, unknown> | null = null;

      const fulfillLedgerQuery = async () => {
        leftoverPending = null;
        const read = parseLedgerRead(messageText) ?? {
          kind: 'spending' as const,
          ...parseSpendingQuery(messageText),
        };
        if (read.kind === 'month_summary') {
          const thisMonth = await runTool('get_spending', { period: 'this_month' });
          if (!toolsUsed.includes('get_spending')) toolsUsed.push('get_spending');
          const lastMonth = await runTool('get_spending', { period: 'last_month' });
          const budgets = await runTool('get_budget_status', {});
          if (!toolsUsed.includes('get_budget_status')) toolsUsed.push('get_budget_status');
          spendingReply = formatMonthSummaryReply(
            thisMonth && typeof thisMonth === 'object' ? (thisMonth as Record<string, unknown>) : {},
            lastMonth && typeof lastMonth === 'object' ? (lastMonth as Record<string, unknown>) : {},
            budgets && typeof budgets === 'object' ? (budgets as Record<string, unknown>) : {},
            formatArsAmount
          );
          return;
        }
        if (read.kind === 'net_worth') {
          await runTool('get_net_worth', {});
          if (!toolsUsed.includes('get_net_worth')) toolsUsed.push('get_net_worth');
          return;
        }
        if (read.kind === 'account') {
          const response = await runTool('get_accounts', {});
          if (!toolsUsed.includes('get_accounts')) toolsUsed.push('get_accounts');
          if (response && typeof response === 'object') {
            spendingReply = formatAccountBalanceReply(
              response as Record<string, unknown>,
              read.mention,
              listedAccounts,
              formatArsAmount
            );
          }
          return;
        }
        await runTool('get_spending', { category: read.category, period: read.period });
        if (!toolsUsed.includes('get_spending')) toolsUsed.push('get_spending');
      };
      if (pendingResolved.kind === 'ask_account') {
        const message = stripUntrustedWrappers(pendingResolved.message);
        return {
          mode: 'chat',
          assistant_message: message,
          raw_response: message,
          pending_draft: pendingResolved.draft,
        };
      }
      if (pendingResolved.kind === 'write' && typeof pendingResolved.args.amount === 'number') {
        await runTool('create_transaction', pendingResolved.args);
        if (!toolsUsed.includes('create_transaction')) toolsUsed.push('create_transaction');
      }
      const filledWrite =
        pendingResolved.kind === 'ignore' && intent === 'write'
          ? resolveFastPathWrite(
              messageText,
              input.history,
              listedAccounts,
              input.financialContext.categories
            )
          : null;
      if (filledWrite?.kind === 'ask_account') {
        const message = stripUntrustedWrappers(filledWrite.message);
        return {
          mode: 'chat',
          assistant_message: message,
          raw_response: message,
          pending_draft: filledWrite.draft,
        };
      }
      if (pendingResolved.kind === 'write') {
        leftoverPending = null;
      } else if (intent === 'query') {
        await fulfillLedgerQuery();
      } else if (filledWrite?.kind === 'write' && typeof filledWrite.args.amount === 'number') {
        leftoverPending = null;
        await runTool('create_transaction', filledWrite.args);
        if (!toolsUsed.includes('create_transaction')) toolsUsed.push('create_transaction');
      } else if (looksLikeUnrecognized(messageText)) {
        leftoverPending = null;
        text = UNRECOGNIZED_REPLY;
      } else if (input.skipGemini) {
        leftoverPending = null;
        text =
          'No pude armar el movimiento con eso. Escribime el gasto (monto y cuenta).';
      } else {
        const gemini = await getGeminiForUser(input.userId);
        try {
          const chat = await gemini.chatWithTools(messageText.slice(0, MAX_CHAT_MESSAGE_CHARS), {
            tier,
            systemInstruction: systemPrompt,
            history: mapHistoryToGemini(input.history),
            functionDeclarations: BOT_FUNCTION_DECLARATIONS,
            allowedToolNames: allowedTools,
            maxTokens: 2048,
            toolChoice,
            stopAfterTools: intent === 'write',
            onToolCall: async (name, args) => runTool(name, args),
          });
          text = chat.text;
          toolsUsed.push(...chat.toolsUsed);
          modelToolNames = [...chat.toolsUsed];
        } catch (error) {
          if (executed.length > 0) {
            // Write already landed; confirmation is built from the ledger below.
          } else {
            throw error;
          }
        }
      }

      let assistantText = text;

      // Red de seguridad: si el modelo no llamó ninguna tool y devolvió JSON viejo
      // {action, transaction, response} (por historial heredado del bot anterior),
      // lo ejecutamos a mano para no perder el movimiento ni mostrarle JSON crudo.
      if (
        input.allowLegacyWriteFallback &&
        toolsUsed.length === 0 &&
        executed.length === 0 &&
        assistantText
      ) {
        const legacy = parseLegacyActionJson(assistantText);
        if (legacy?.tool) {
          try {
            await runTool(legacy.tool, legacy.args);
            toolsUsed.push(legacy.tool);
            assistantText = '';
          } catch (error) {
            throw new AmbiguousPlanWorkError(error);
          }
        } else if (legacy) {
          assistantText = legacy.response;
        }
      }

      if (
        executed.length === 0 &&
        successfulWrites.size === 0 &&
        intent === 'write' &&
        looksLikeWriteFollowUp(messageText, input.history)
      ) {
        const filled = completeFollowUpWriteArgs(
          messageText,
          input.history,
          listedAccounts,
          input.financialContext.categories
        );
        if (filled && typeof filled.amount === 'number') {
          await runTool('create_transaction', filled);
          if (!toolsUsed.includes('create_transaction')) toolsUsed.push('create_transaction');
          assistantText = '';
        }
      }

      if (intent === 'query' && !usedReadTool(toolsUsed)) {
        await fulfillLedgerQuery();
      }

      const didWrite = executed.length > 0 || successfulWrites.size > 0;
      const cleanedModelText = stripInternalHistoryMarkers(assistantText);
      const ledgerSummary = executed.length
        ? executed.map(executionSummaryLine).join('\n')
        : '';

      let message: string;
      if (pendingConfirm) {
        message = stripInternalHistoryMarkers(pendingConfirm.preview);
      } else if (didWrite) {
        message = ledgerSummary || 'Listo, registré el movimiento.';
      } else if (failedWrites.length) {
        message = failedWrites.map(stripInternalHistoryMarkers).join('\n');
      } else if (
        usedReadTool(modelToolNames) &&
        cleanedModelText &&
        !claimsUnverifiedWrite(cleanedModelText) &&
        !isGenericAck(cleanedModelText)
      ) {
        message = cleanedModelText;
      } else if (spendingReply) {
        message = spendingReply;
      } else if (claimsUnverifiedWrite(cleanedModelText)) {
        message = HALLUCINATED_WRITE_REPLY;
      } else if (looksLikeLedgerQuery(messageText) && !usedReadTool(toolsUsed)) {
        message = MISSING_READ_TOOL_REPLY;
      } else if (!cleanedModelText || isGenericAck(cleanedModelText)) {
        message = UNRECOGNIZED_REPLY;
      } else {
        message = cleanedModelText;
      }

      message = stripUntrustedWrappers(message);

      return {
        mode: pendingConfirm ? 'confirm' : didWrite ? 'executed' : 'chat',
        assistant_message: message,
        executed: executed.length ? executed : undefined,
        pending_confirm: pendingConfirm,
        raw_response: message,
        pending_draft:
          didWrite || intent === 'query' || looksLikeUnrecognized(messageText) ? null : leftoverPending,
      };
    } catch (error) {
      if (executed.length > 0) {
        const message = stripUntrustedWrappers(
          executed.map(executionSummaryLine).join('\n') || 'Listo, registré el movimiento.'
        );
        return {
          mode: 'executed',
          assistant_message: message,
          executed,
          raw_response: message,
          pending_draft: null,
        };
      }
      if (writeAttempted) throw new AmbiguousPlanWorkError(error);
      throw error;
    }
  }));
}
