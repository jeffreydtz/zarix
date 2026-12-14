import { parseArgentineNumber } from '@/lib/market-data/argentine-number';

const KEY_ALIASES: Record<string, string> = {
  monto: 'amount',
  importe: 'amount',
  cuenta: 'account',
  categoria: 'category',
  categoría: 'category',
  descripcion: 'description',
  descripción: 'description',
  comercio: 'description',
  merchant: 'description',
  fecha: 'transactionDate',
  moneda: 'currency',
  tipo: 'type',
};

const TYPE_ALIASES: Record<string, string> = {
  gasto: 'expense',
  egreso: 'expense',
  expense: 'expense',
  ingreso: 'income',
  income: 'income',
  transferencia: 'transfer',
  transfer: 'transfer',
};

/** "15.000" (es-AR thousands) must not become JS 15 via Number(). */
export function coerceToolAmount(value: unknown): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return value;
  const trimmed = value
    .trim()
    .replace(/^(ARS|USD|EUR|U\$S|US\$)\$?\s*/i, '')
    .replace(/^\$\s*/, '');
  const ar = parseArgentineNumber(trimmed);
  if (ar != null) return ar;
  const plain = Number(trimmed.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(plain) ? plain : value;
}

function renameKeys(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(args)) {
    const key = KEY_ALIASES[rawKey.toLowerCase()] || rawKey;
    if (!(key in out) || out[key] == null || out[key] === '') out[key] = value;
  }
  return out;
}

function normalizeTxShape(tx: Record<string, unknown>): Record<string, unknown> {
  const out = renameKeys(tx);
  if ('amount' in out) out.amount = coerceToolAmount(out.amount);
  if ('installments' in out) out.installments = coerceToolAmount(out.installments);
  if (typeof out.type === 'string') {
    const mapped = TYPE_ALIASES[out.type.toLowerCase().trim()];
    if (mapped) out.type = mapped;
  }
  if (out.amount != null && (out.type == null || out.type === '')) out.type = 'expense';
  if (typeof out.date === 'string' && !out.transactionDate) out.transactionDate = out.date;
  return out;
}

export function normalizeRegistryToolArgs(
  name: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  const out = normalizeTxShape(args);
  if (name === 'create_transactions' && Array.isArray(out.transactions)) {
    out.transactions = out.transactions.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeTxShape(item as Record<string, unknown>)
        : item
    );
  }
  return out;
}

/** Pull create_transaction fields from a photo-ticket proposal stored in bot history. */
export function parseTicketProposal(text: string): Record<string, unknown> | null {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  const out: Record<string, unknown> = {};

  const kvQuoted = (key: string) => raw.match(new RegExp(`${key}="([^"]*)"`))?.[1];
  const kvBare = (key: string) => raw.match(new RegExp(`${key}=([^\\s,]+)`))?.[1];
  const pick = (key: string) => kvQuoted(key) ?? kvBare(key);

  const amountKv = pick('amount');
  const typeKv = pick('type');
  const currencyKv = pick('currency');
  const accountKv = kvQuoted('account') ?? kvQuoted('cuenta');
  const categoryKv = kvQuoted('category') ?? kvQuoted('categoría') ?? kvQuoted('categoria');
  const descriptionKv = kvQuoted('description') ?? kvQuoted('descripción') ?? kvQuoted('descripcion');
  const dateKv = pick('transactionDate') ?? pick('date') ?? pick('fecha');

  if (amountKv) out.amount = coerceToolAmount(amountKv);
  if (typeKv) out.type = TYPE_ALIASES[typeKv.toLowerCase()] || typeKv;
  if (currencyKv) out.currency = currencyKv;
  if (accountKv) out.account = accountKv;
  if (categoryKv) out.category = categoryKv;
  if (descriptionKv) out.description = descriptionKv;
  if (dateKv) out.transactionDate = dateKv.replace(/,$/, '');

  const legacyAmount = raw.match(/monto\s+(\d+(?:[.,]\d+)*)(?:\s+(ARS|USD|EUR))?/i);
  if (out.amount == null && legacyAmount) {
    out.amount = coerceToolAmount(legacyAmount[1]);
    if (legacyAmount[2] && !out.currency) out.currency = legacyAmount[2].toUpperCase();
  }
  const legacyAccount = raw.match(/cuenta sugerida "([^"]+)"/i);
  if (!out.account && legacyAccount) out.account = legacyAccount[1];
  const legacyCategory = raw.match(/categor[íi]a "([^"]+)"/i);
  if (!out.category && legacyCategory) out.category = legacyCategory[1];
  const legacyDesc = raw.match(/descripci[oó]n "([^"]+)"/i);
  if (!out.description && legacyDesc) out.description = legacyDesc[1];
  const legacyDate = raw.match(/fecha\s+(\d{4}-\d{2}-\d{2})/i);
  if (!out.transactionDate && legacyDate) out.transactionDate = legacyDate[1];

  if (out.amount == null && !out.description && !out.account) return null;
  if (out.amount != null && !out.type) out.type = 'expense';
  return out;
}

export function mergeTicketProposal(
  args: Record<string, unknown>,
  history: Array<{ role?: string; text?: string }> | undefined,
  currentMessage?: string
): Record<string, unknown> {
  if (!history?.length) return args;
  let lastModelText = '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (turn?.role === 'model' && turn.text) {
      lastModelText = turn.text;
      break;
    }
  }
  const proposal = parseTicketProposal(lastModelText);
  if (!proposal) return args;
  const incoming = normalizeRegistryToolArgs('create_transaction', args);
  if (
    typeof incoming.amount === 'number' &&
    typeof proposal.amount === 'number' &&
    incoming.amount !== proposal.amount
  ) {
    return incoming;
  }
  const ownAmount = String(currentMessage || '').match(/(\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?)/);
  if (ownAmount) {
    const n = coerceToolAmount(ownAmount[1]);
    if (typeof n === 'number' && typeof proposal.amount === 'number' && n !== proposal.amount) {
      return incoming;
    }
  }
  const merged = { ...proposal };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined && value !== null && value !== '') merged[key] = value;
  }
  return normalizeRegistryToolArgs('create_transaction', merged);
}
