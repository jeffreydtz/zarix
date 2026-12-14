import { looksLikeLedgerQuery, READ_TOOL_NAMES } from '@/lib/ai/chat-guardrails';
import { coerceToolAmount, normalizeRegistryToolArgs, parseTicketProposal } from '@/lib/ai/registry/normalize-args';
import { stripUntrustedWrappers } from '@/lib/ai/registry/mask';

export type ChatToolIntent = 'write' | 'query' | 'none';

export type GeminiToolChoice = {
  mode: 'AUTO' | 'ANY' | 'NONE';
  allowedFunctionNames?: string[];
};

const SHORT_CONFIRM_RE = /^(s[ií]|dale|ok|okay|va|confirmo|registralo|listo)[\s!.]*$/i;

const ORDINAL_RE =
  /^(?:la |el )?(primera|primer|1ra|segunda|segundo|2da|tercera|tercer|3ra|[123])(?:o|a|er|era|º)?[\s!.]*$/i;

const ORDINAL_INDEX: Record<string, number> = {
  primera: 0,
  primer: 0,
  '1ra': 0,
  '1': 0,
  segunda: 1,
  segundo: 1,
  '2da': 1,
  '2': 1,
  tercera: 2,
  tercer: 2,
  '3ra': 2,
  '3': 2,
};

export function looksLikeShortConfirm(message: string): boolean {
  return SHORT_CONFIRM_RE.test(String(message || '').trim());
}

export function isOrdinalAccountMessage(message: string): boolean {
  return ORDINAL_RE.test(String(message || '').trim());
}

/** "la primera" → accounts[0].name in the listed (prompt) order. */
export function resolveListedAccount(
  message: string,
  accounts: Array<{ name: string }> | undefined
): string | null {
  if (!accounts?.length) return null;
  const t = String(message || '').trim();
  const m = t.match(ORDINAL_RE);
  if (!m) return null;
  const key = m[1].toLowerCase();
  const idx = ORDINAL_INDEX[key];
  if (idx == null || idx >= accounts.length) return null;
  return accounts[idx].name;
}

export function parseExpenseUtterance(text: string): Record<string, unknown> | null {
  const raw = String(text || '').trim();
  if (!raw || looksLikeLedgerQuery(raw) || looksLikeShortConfirm(raw) || isOrdinalAccountMessage(raw)) {
    return null;
  }
  const amountMatch =
    raw.match(
      /(?:gast[eé]|pagu[eé]|cobr[eé]|compr[eé]|anot[eé]|cargu[eé])\s+(?:\$\s*)?(\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?)/i
    ) || raw.match(/^(?:\$\s*)?(\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?)\s+(?:de|en|pesos|ars)/i);
  if (!amountMatch) return null;
  const amount = coerceToolAmount(amountMatch[1]);
  if (typeof amount !== 'number' || amount <= 0) return null;
  const out: Record<string, unknown> = { type: 'expense', amount };
  const con = raw.match(/\bcon\s+(?:la\s+|el\s+)?([^,?.]+)$/i);
  if (con?.[1]) out.account = con[1].trim();
  const en = raw.match(/\b(?:en|de)\s+(.+?)(?:\s+con\s+|$)/i);
  if (en?.[1]) {
    out.description = en[1]
      .trim()
      .replace(/\s+con\s+(?:la\s+|el\s+)?.+$/i, '')
      .replace(/^(la|el)\s+/i, '');
  }
  return out;
}

export function looksLikeNewExpense(message: string): boolean {
  return Boolean(parseExpenseUtterance(message)?.amount);
}

export function looksLikeWriteFollowUp(
  message: string,
  history: Array<{ role?: string; text?: string }> | undefined
): boolean {
  if (!history?.length) return false;
  const follow =
    looksLikeShortConfirm(message) ||
    isOrdinalAccountMessage(message) ||
    /^\s*con\s+(la\s+|el\s+)?\S+/i.test(message);
  if (!follow) return false;
  return Boolean(lastUserExpense(history) || lastModelTicketProposal(history));
}

export function inferChatToolIntent(
  message: string,
  history?: Array<{ role?: string; text?: string }>
): ChatToolIntent {
  if (looksLikeLedgerQuery(message)) return 'query';
  if (looksLikeNewExpense(message) || looksLikeWriteFollowUp(message, history)) return 'write';
  return 'none';
}

export function toolChoiceForIntent(
  intent: ChatToolIntent,
  available: ReadonlySet<string>
): GeminiToolChoice | undefined {
  if (intent === 'write') {
    const names = ['create_transaction', 'create_transactions'].filter((n) => available.has(n));
    if (!names.length) return undefined;
    return { mode: 'ANY', allowedFunctionNames: names };
  }
  if (intent === 'query') {
    const names = [...READ_TOOL_NAMES].filter((n) => available.has(n));
    if (!names.length) return undefined;
    return { mode: 'ANY', allowedFunctionNames: names };
  }
  return undefined;
}

function lastModelTicketProposal(
  history: Array<{ role?: string; text?: string }> | undefined
): Record<string, unknown> | null {
  if (!history?.length) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (turn?.role !== 'model' || !turn.text) continue;
    return parseTicketProposal(turn.text);
  }
  return null;
}

function lastUserExpense(
  history: Array<{ role?: string; text?: string }> | undefined
): Record<string, unknown> | null {
  if (!history?.length) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (turn?.role !== 'user' || !turn.text) continue;
    const parsed = parseExpenseUtterance(turn.text);
    if (parsed?.amount) return parsed;
  }
  return null;
}

/** Photo ticket is only active when it is the last model turn. */
export function completeFollowUpWriteArgs(
  message: string,
  history: Array<{ role?: string; text?: string }> | undefined,
  accounts: Array<{ name: string }> | undefined
): Record<string, unknown> | null {
  const listed = resolveListedAccount(message, accounts);
  let lastModelText = '';
  if (history?.length) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const text = history[i]?.role === 'model' ? history[i].text : undefined;
      if (text) {
        lastModelText = text;
        break;
      }
    }
  }
  const ticket = parseTicketProposal(lastModelText);
  const fromCurrent = parseExpenseUtterance(message);
  const fromHistory = lastUserExpense(history);
  let base: Record<string, unknown> | null = null;
  if (ticket && (looksLikeShortConfirm(message) || listed) && !fromCurrent?.amount) {
    base = { ...ticket };
  } else {
    base = fromCurrent || fromHistory;
  }
  if (!base || base.amount == null) return null;
  if (listed) base.account = listed;
  else if (fromCurrent?.account) base.account = fromCurrent.account;
  if (!base.type) base.type = 'expense';
  return normalizeRegistryToolArgs('create_transaction', base);
}

export function parseSpendingQuery(message: string): { category?: string; period?: string } {
  const t = String(message || '').toLowerCase();
  const period = /mes pasado|el mes anterior/.test(t)
    ? 'last_month'
    : /esta semana/.test(t)
      ? 'this_week'
      : /este a[ñn]o/.test(t)
        ? 'this_year'
        : 'this_month';
  const en = t.match(/\ben\s+([a-záéíóúüñ ]+?)(?:\s+este|\s+el mes|\s+esta|\s*\?|$)/i);
  const category = en?.[1]?.trim().replace(/\s+/g, ' ');
  if (!category || /^(total|general|todo)$/i.test(category)) return { period };
  return { period, category };
}

export function formatSpendingReply(
  response: Record<string, unknown>,
  formatAmount: (n: number) => string
): string {
  const total = Number(response.total);
  const amount = formatAmount(Number.isFinite(total) ? total : 0);
  const period = stripUntrustedWrappers(
    typeof response.period === 'string' && response.period.trim() ? response.period : 'este período'
  );
  const category = stripUntrustedWrappers(typeof response.category === 'string' ? response.category : '');
  if (category) return `En ${category} ${period} gastaste ${amount}.`;
  return `${period} gastaste ${amount}.`;
}
