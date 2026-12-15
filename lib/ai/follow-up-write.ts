import { looksLikeLedgerQuery, READ_TOOL_NAMES } from '@/lib/ai/chat-guardrails';
import {
  askAccountQuestion,
  extractAccountMention,
  foldKey,
  inferExpenseCategory,
  resolveAccountMention,
  type FastPathAccount,
  type FastPathCategory,
} from '@/lib/ai/fast-path';
import { coerceToolAmount, normalizeRegistryToolArgs, parseTicketProposal } from '@/lib/ai/registry/normalize-args';
import { stripUntrustedWrappers } from '@/lib/ai/registry/mask';

export type FastPathWriteResult =
  | { kind: 'write'; args: Record<string, unknown> }
  | { kind: 'ask_account'; message: string; draft: Record<string, unknown> }
  | { kind: 'ignore' };

export type ChatToolIntent = 'write' | 'query' | 'none';

export type LedgerReadQuery =
  | { kind: 'spending'; category?: string; period?: string }
  | { kind: 'net_worth' }
  | { kind: 'account'; mention: string }
  | { kind: 'month_summary' };

const SPENDING_QUERY_RE =
  /\bcuant[oa]s?\s+gaste\b|\b(gastamos|gastaste|gastos|presupuesto)\b|en que se me va|\bque (cargue|gaste)\b|ultimos (gastos|movimientos)/;

/** "cómo vengo / cómo voy / resumen del mes" — monthly snapshot, not a single spending total. */
const MONTH_SUMMARY_RE =
  /\bcomo\s+(vengo|voy|ando)\b|\bcomo\s+me\s+(va|viene|esta yendo)\b|\bcomo\s+va\s+(el\s+|mi\s+|este\s+)?(mes|presupuesto)\b|\bcomo\s+viene\s+(el\s+|este\s+)?mes\b|\bresumen(\s+(del|de este|mensual))?(\s+mes)?\b|\bresumen mensual\b/;

const UNRECOGNIZED_UTTERANCE_RE =
  /^(que|qu[eé]|eh|e|huh|hmm|mmm|and[aá]|bueno\?+|y\?+|perd[oó]n|como\?+)[\s!?.¿¡]*$/i;

const NET_WORTH_QUERY_RE =
  /\b(patrimonio|saldos?|balance)\b|\b(plata|dinero|guita|pesos)\b.+\b(tengo|tenes|tiene|hay)\b|\bcuant[oa]s?\s+(tengo|hay|me queda)\b/;

const NET_WORTH_ACCOUNT_STOPWORDS = new Set([
  'total',
  'hoy',
  'actual',
  'neto',
  'general',
  'disponible',
  'liquido',
  'todo',
  'todos',
  'ahora',
  'cuenta',
  'cuentas',
]);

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
  const mention = extractAccountMention(raw);
  if (mention) out.account = mention;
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

export function looksLikeUnrecognized(message: string): boolean {
  const t = String(message || '').trim();
  if (!t) return true;
  if (looksLikeShortConfirm(t) || isOrdinalAccountMessage(t)) return false;
  if (UNRECOGNIZED_UTTERANCE_RE.test(t)) return true;
  return t.length <= 2 && !/\d/.test(t);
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

function activeAccountNames(accounts: FastPathAccount[] | undefined): string[] {
  return (accounts || [])
    .filter((a) => a.is_active !== false && a.name?.trim())
    .map((a) => a.name);
}

function draftAccountChoices(draft: Record<string, unknown>): string[] {
  const raw = draft.accountChoices;
  if (!Array.isArray(raw)) return [];
  return raw.filter((name): name is string => typeof name === 'string' && Boolean(name.trim()));
}

function writeDraftArgs(
  draft: Record<string, unknown>,
  account?: string
): Record<string, unknown> {
  const next = { ...draft };
  delete next.accountChoices;
  if (account) next.account = account;
  if (!next.type) next.type = 'expense';
  return normalizeRegistryToolArgs('create_transaction', next);
}

/**
 * Confirm or pick an account for a stored OCR/ask draft. Never routes to Gemini:
 * "sí"/"dale"/"ok" saves the draft as shown; a number or account name fills account.
 */
export function resolvePendingDraftWrite(
  message: string,
  draft: Record<string, unknown> | null | undefined,
  accounts: FastPathAccount[] | undefined
): FastPathWriteResult {
  if (!draft || draft.amount == null) return { kind: 'ignore' };
  if (
    looksLikeLedgerQuery(message) ||
    looksLikeNewExpense(message) ||
    looksLikeUnrecognized(message)
  ) {
    return { kind: 'ignore' };
  }

  const trimmed = String(message || '').trim();
  if (!trimmed) return { kind: 'ignore' };

  const choices = draftAccountChoices(draft);
  const listedPool = (choices.length ? choices : activeAccountNames(accounts)).map((name) => ({
    name,
  }));

  if (looksLikeShortConfirm(trimmed)) {
    return { kind: 'write', args: writeDraftArgs(draft) };
  }

  const listed = resolveListedAccount(trimmed, listedPool);
  if (listed) return { kind: 'write', args: writeDraftArgs(draft, listed) };

  const folded = foldKey(trimmed);
  const exact = (choices.length ? choices : activeAccountNames(accounts)).find(
    (name) => foldKey(name) === folded
  );
  if (exact) return { kind: 'write', args: writeDraftArgs(draft, exact) };

  const mention = extractAccountMention(trimmed);
  if (mention) {
    const resolved = resolveAccountMention(mention, accounts);
    if (resolved.kind === 'unique') {
      return { kind: 'write', args: writeDraftArgs(draft, resolved.name) };
    }
    if (resolved.kind === 'ambiguous') {
      return {
        kind: 'ask_account',
        message: askAccountQuestion(resolved.names),
        draft: { ...draft, accountChoices: resolved.names },
      };
    }
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= 4 && !/[?]/.test(trimmed)) {
    const resolved = resolveAccountMention(trimmed, accounts);
    if (resolved.kind === 'unique') {
      return { kind: 'write', args: writeDraftArgs(draft, resolved.name) };
    }
    if (resolved.kind === 'ambiguous') {
      return {
        kind: 'ask_account',
        message: askAccountQuestion(resolved.names),
        draft: { ...draft, accountChoices: resolved.names },
      };
    }
  }

  return { kind: 'ignore' };
}

export function inferChatToolIntent(
  message: string,
  history?: Array<{ role?: string; text?: string }>
): ChatToolIntent {
  if (looksLikeNewExpense(message) || looksLikeWriteFollowUp(message, history)) return 'write';
  if (parseLedgerRead(message) || looksLikeLedgerQuery(message)) return 'query';
  return 'none';
}

function stripQueryTail(value: string): string {
  return value
    .replace(/[.!?,;:¿¡]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBalanceAccountMention(message: string): string | null {
  const raw = stripQueryTail(String(message || ''));
  if (!raw) return null;
  const match =
    raw.match(
      /(?:saldo|balance)\s+(?:de(?:l)?|en)\s+(?:la\s+cuenta\s+|mi\s+cuenta\s+|la\s+|el\s+|mi\s+|mis\s+)?(.+)$/i
    ) ||
    raw.match(
      /cu[aá]nt[oa]s?\s+(?:plata|dinero|guita\s+)?(?:tengo|hay|me queda)\s+en\s+(?:la\s+cuenta\s+|la\s+|el\s+|mi\s+)?(.+)$/i
    );
  const mention = stripQueryTail(match?.[1] || '');
  if (!mention) return null;
  const folded = foldKey(mention);
  if (!folded || NET_WORTH_ACCOUNT_STOPWORDS.has(folded)) return null;
  return mention;
}

/**
 * Deterministic read routing for cheap Gemini flash-lite: spending vs
 * patrimonio/saldo total vs saldo de una cuenta, without asking the model.
 */
export function parseLedgerRead(message: string): LedgerReadQuery | null {
  const raw = String(message || '').trim();
  if (!raw) return null;
  const folded = foldKey(raw);
  if (!folded) return null;

  if (MONTH_SUMMARY_RE.test(folded)) return { kind: 'month_summary' };

  if (SPENDING_QUERY_RE.test(folded)) {
    return { kind: 'spending', ...parseSpendingQuery(raw) };
  }

  const mention = extractBalanceAccountMention(raw);
  if (mention) return { kind: 'account', mention };

  if (NET_WORTH_QUERY_RE.test(folded)) return { kind: 'net_worth' };
  if (looksLikeLedgerQuery(raw)) return { kind: 'spending', ...parseSpendingQuery(raw) };
  return null;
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
  accounts: FastPathAccount[] | undefined,
  categories?: FastPathCategory[]
): Record<string, unknown> | null {
  const resolved = resolveFastPathWrite(message, history, accounts, categories);
  return resolved?.kind === 'write' ? resolved.args : null;
}

export function resolveFastPathWrite(
  message: string,
  history: Array<{ role?: string; text?: string }> | undefined,
  accounts: FastPathAccount[] | undefined,
  categories?: FastPathCategory[]
): FastPathWriteResult | null {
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

  const keepTicketAccount = Boolean(ticket && looksLikeShortConfirm(message) && !fromCurrent?.amount);

  if (listed) {
    base.account = listed;
  } else if (keepTicketAccount) {
    // OCR "sí" must keep the account shown in the summary. Re-resolving
    // "TC Galicia Visa" against a "Galicia" bank account is what re-asked.
  } else {
    const mention =
      extractAccountMention(message) || (typeof base.account === 'string' ? base.account : null);
    if (mention) {
      const resolved = resolveAccountMention(mention, accounts);
      if (resolved.kind === 'ambiguous') {
        return {
          kind: 'ask_account',
          message: askAccountQuestion(resolved.names),
          draft: { ...base, accountChoices: resolved.names },
        };
      }
      if (resolved.kind === 'unique') base.account = resolved.name;
      else base.account = mention;
    } else {
      delete base.account;
    }
  }

  if (!base.category) {
    const haystack = [String(base.description || ''), message].filter(Boolean).join(' ');
    const inferred = inferExpenseCategory(haystack, categories);
    if (inferred) base.category = inferred;
  }
  if (!base.type) base.type = 'expense';
  return { kind: 'write', args: normalizeRegistryToolArgs('create_transaction', base) };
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

function monthSummaryTopLine(
  top: unknown,
  formatAmount: (n: number) => string
): string {
  if (!Array.isArray(top) || !top.length) return '';
  const bits = top.slice(0, 4).flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const rec = row as Record<string, unknown>;
    const name = stripUntrustedWrappers(String(rec.category || rec.name || '')).trim();
    const amount = Number(rec.amount);
    if (!name || !Number.isFinite(amount)) return [];
    return [`${name} ${formatAmount(amount)}`];
  });
  return bits.length ? `Top: ${bits.join(' · ')}.` : '';
}

function monthSummaryBudgetLine(
  budgets: Record<string, unknown>,
  formatAmount: (n: number) => string
): string {
  const rows = Array.isArray(budgets.budgets) ? budgets.budgets : [];
  const bits = rows.slice(0, 4).flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const rec = row as Record<string, unknown>;
    const name = stripUntrustedWrappers(String(rec.category || '')).trim();
    const spent = Number(rec.spent);
    const budget = Number(rec.budget);
    const percent = Number(rec.percentUsed);
    if (!name || !Number.isFinite(budget) || budget <= 0) return [];
    const pct = Number.isFinite(percent) ? Math.round(percent) : 0;
    const spentTxt = Number.isFinite(spent) ? formatAmount(spent) : formatAmount(0);
    return [`${name} ${pct}% (${spentTxt} de ${formatAmount(budget)})`];
  });
  return bits.length ? `Presupuestos: ${bits.join(' · ')}.` : '';
}

/** Short monthly snapshot: spend vs last month (or budgets), top categories, income if any. */
export function formatMonthSummaryReply(
  thisMonth: Record<string, unknown>,
  lastMonth: Record<string, unknown>,
  budgets: Record<string, unknown>,
  formatAmount: (n: number) => string
): string {
  const spent = Number(thisMonth.total);
  const spentTxt = formatAmount(Number.isFinite(spent) ? spent : 0);
  const prev = Number(lastMonth.total);
  const lines: string[] = [];
  if (Number.isFinite(prev) && prev > 0 && Number.isFinite(spent)) {
    const diff = spent - prev;
    if (diff === 0) {
      lines.push(`Este mes gastaste ${spentTxt} (igual que el mes pasado).`);
    } else {
      const pct = Math.round((Math.abs(diff) / prev) * 100);
      const vs = diff > 0 ? `${pct}% más que el mes pasado` : `${pct}% menos que el mes pasado`;
      lines.push(`Este mes gastaste ${spentTxt} (${vs}).`);
    }
  } else {
    lines.push(`Este mes gastaste ${spentTxt}.`);
  }

  const income = Number(thisMonth.income);
  if (Number.isFinite(income) && income > 0) {
    lines.push(`Ingresos: ${formatAmount(income)}.`);
  }

  const topLine = monthSummaryTopLine(thisMonth.top, formatAmount);
  if (topLine) lines.push(topLine);

  const budgetLine = monthSummaryBudgetLine(budgets, formatAmount);
  if (budgetLine) lines.push(budgetLine);

  return lines.join(' ');
}

function formatUsdAmount(amount: number): string {
  return Number(amount).toLocaleString('es-AR', { maximumFractionDigits: 2 });
}

/** Same liquid totals the dashboard hero uses (ARS blue + USD). */
export function formatNetWorthReply(
  response: Record<string, unknown>,
  formatAmount: (n: number) => string
): string {
  if (response.fxUnavailable) {
    return 'No pude armar el patrimonio hoy porque faltan cotizaciones. Pedime el saldo de una cuenta.';
  }
  const ars = Number(response.totalARSBlue);
  const usd = Number(response.totalUSD);
  const parts: string[] = [];
  if (Number.isFinite(ars)) parts.push(`${formatAmount(ars)} ARS (blue)`);
  if (Number.isFinite(usd)) parts.push(`USD ${formatUsdAmount(usd)}`);
  if (!parts.length) {
    return 'No pude armar el patrimonio hoy porque faltan cotizaciones. Pedime el saldo de una cuenta.';
  }
  return `Hoy tu patrimonio es ${parts.join(' / ')}.`;
}

export function formatAccountBalanceReply(
  response: Record<string, unknown>,
  mention: string,
  accounts: FastPathAccount[] | undefined,
  formatAmount: (n: number) => string
): string {
  const rows = Array.isArray(response.accounts) ? response.accounts : [];
  const toolAccounts = rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
    .map((row) => ({
      name: stripUntrustedWrappers(String(row.name || '')),
      currency: String(row.currency || 'ARS'),
      balance: Number(row.balance),
    }))
    .filter((row) => row.name);

  const resolved = resolveAccountMention(mention, [
    ...(accounts || []),
    ...toolAccounts.map((row) => ({ name: row.name })),
  ]);
  if (resolved.kind === 'ambiguous') {
    return `¿De qué cuenta querés el saldo? Tenés: ${resolved.names.join(', ')}.`;
  }

  const want = resolved.kind === 'unique' ? foldKey(resolved.name) : foldKey(mention);
  const hit =
    toolAccounts.find((row) => foldKey(row.name) === want) ||
    toolAccounts.find((row) => {
      const name = foldKey(row.name);
      return Boolean(want) && (name.includes(want) || want.includes(name));
    });

  if (!hit) {
    const listed = toolAccounts.map((row) => row.name).slice(0, 6);
    return listed.length
      ? `No encontré esa cuenta. Tenés: ${listed.join(', ')}.`
      : 'No encontré cuentas activas.';
  }

  const amount = formatAmount(Number.isFinite(hit.balance) ? hit.balance : 0);
  return `El saldo de ${hit.name} es ${amount} ${hit.currency}.`;
}
