import type { AccountType } from '@/types/database';

export type FastPathAccount = {
  name: string;
  type?: string | null;
  is_active?: boolean | null;
  currency?: string | null;
};

export type FastPathCategory = {
  id?: string;
  name: string;
  type?: string | null;
  parent_id?: string | null;
};

export type AccountResolution =
  | { kind: 'none' }
  | { kind: 'unique'; name: string }
  | { kind: 'ambiguous'; names: string[] };

const ACCOUNT_HINTS: Array<{ tokens: string[]; types: AccountType[] }> = [
  { tokens: ['visa'], types: ['credit_card'] },
  { tokens: ['mastercard', 'master'], types: ['credit_card'] },
  { tokens: ['amex', 'americanexpress'], types: ['credit_card'] },
  { tokens: ['naranja'], types: ['credit_card'] },
  { tokens: ['tarjeta', 'credito'], types: ['credit_card'] },
  { tokens: ['debito', 'debit'], types: ['bank'] },
  { tokens: ['efectivo', 'cash', 'plata'], types: ['cash'] },
  { tokens: ['mercadopago', 'meli'], types: ['digital_wallet'] },
  { tokens: ['mp'], types: ['digital_wallet'] },
];

const CATEGORY_HINTS: Array<{ keys: string[]; prefer: string[] }> = [
  {
    keys: ['verduler', 'carnicer', 'panader', 'comida', 'almuerzo', 'cena', 'desayuno', 'cafe', 'restaurant', 'resto', 'delivery', 'rappi', 'pedidosya', 'hamburgues', 'pizza', 'asado'],
    prefer: ['Comida', 'Alimentos', 'Super', 'Supermercado'],
  },
  {
    keys: ['almacen', 'super', 'supermerc'],
    prefer: ['Super', 'Supermercado', 'Comida', 'Alimentos'],
  },
  {
    keys: ['estacionamiento', 'nafta', 'uber', 'cabify', 'taxi', 'subte', 'tren', 'bondi', 'peaje', 'combustible', 'colectivo'],
    prefer: ['Transporte', 'Auto', 'Movilidad'],
  },
  { keys: ['farmacia', 'medico', 'dentista', 'obra social'], prefer: ['Salud'] },
  { keys: ['netflix', 'spotify', 'disney', 'hbo', 'youtube', 'prime', 'flow'], prefer: ['Suscripciones'] },
  { keys: ['luz', 'gas', 'agua', 'internet', 'telefono', 'expensas'], prefer: ['Servicios'] },
  { keys: ['alquiler', 'inmobiliaria'], prefer: ['Hogar'] },
  { keys: ['ropa', 'zapatilla', 'shopping'], prefer: ['Indumentaria'] },
];

export function foldKey(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Keyword match on a folded haystack using word boundaries so "gas" does not
 * hit inside "gastos". Stems longer than 3 chars still match at a word start
 * (verdulería, supermercado).
 */
export function foldedHasKeyword(folded: string, key: string): boolean {
  const needle = foldKey(key);
  if (!folded || !needle) return false;
  const escaped = escapeRegExp(needle);
  if (needle.includes(' ') || needle.length <= 3) {
    return new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(folded);
  }
  return new RegExp(`(?:^|\\s)${escaped}`).test(folded);
}

/** "con la visa." / "con mp" / "con Mercado Pago" at the end of an utterance. */
export function extractAccountMention(text: string): string | null {
  const cleaned = String(text || '')
    .trim()
    .replace(/[.!?,;:]+$/g, '')
    .trim();
  const con = cleaned.match(/\bcon\s+(?:la\s+|el\s+)?(.+)$/i);
  if (!con?.[1]) return null;
  const mention = con[1].replace(/[.!?,;:]+$/g, '').trim();
  if (!mention || /^(la|el|los|las)$/i.test(mention)) return null;
  return mention;
}

function activeAccounts(accounts: FastPathAccount[] | undefined): FastPathAccount[] {
  return (accounts || []).filter((a) => a.is_active !== false && a.name?.trim());
}

function hintForMention(folded: string): (typeof ACCOUNT_HINTS)[number] | undefined {
  const compact = folded.replace(/\s+/g, '');
  return ACCOUNT_HINTS.find((hint) =>
    hint.tokens.some((token) => folded === token || folded.includes(token) || compact === token)
  );
}

export function resolveAccountMention(
  mention: string | null | undefined,
  accounts: FastPathAccount[] | undefined
): AccountResolution {
  const raw = String(mention || '').trim();
  if (!raw) return { kind: 'none' };
  const listed = activeAccounts(accounts);
  if (!listed.length) return { kind: 'none' };

  const folded = foldKey(raw);
  const mentionCompact = folded.replace(/\s+/g, '');
  const hint = hintForMention(folded);
  const scored = listed.map((account) => {
    const nameFold = foldKey(account.name);
    const nameCompact = nameFold.replace(/\s+/g, '');
    let score = 0;
    if (nameFold === folded) score = 100;
    else if (nameFold.includes(folded) || folded.includes(nameFold)) score = 80;
    else if (mentionCompact.length >= 2 && nameCompact.includes(mentionCompact)) score = 78;
    else {
      const mentionTokens = folded.split(' ').filter((t) => t.length > 1);
      const nameTokens = nameFold.split(' ').filter((t) => t.length > 1);
      const overlap = mentionTokens.filter((t) => nameTokens.some((n) => n.includes(t) || t.includes(n)));
      if (overlap.length) score = 60 + overlap.length * 5;
    }
    if (hint) {
      const typeMatch = hint.types.includes((account.type || '') as AccountType);
      const nameHint = hint.tokens.some((token) => nameFold.includes(token) || nameCompact.includes(token));
      if (nameHint) score = Math.max(score, 75);
      else if (typeMatch) score = Math.max(score, 55);
    }
    return { name: account.name, score };
  });

  const hits = scored.filter((s) => s.score >= 55).sort((a, b) => b.score - a.score);
  if (!hits.length) return { kind: 'none' };
  const best = hits[0].score;
  const tied = hits.filter((s) => s.score >= best - 10).map((s) => s.name);
  const unique = [...new Set(tied)];
  if (unique.length === 1) return { kind: 'unique', name: unique[0] };
  return { kind: 'ambiguous', names: unique };
}

export function askAccountQuestion(names: string[]): string {
  const lines = names.map((name, i) => `${i + 1}. ${name}`).join(' ');
  return `¿Con qué cuenta lo cargo? Tenés: ${lines}`;
}

export function inferExpenseCategory(
  text: string,
  categories: FastPathCategory[] | undefined
): string | null {
  const expense = (categories || []).filter((c) => (c.type || 'expense') === 'expense' && c.name?.trim());
  if (!expense.length) return null;
  const folded = foldKey(text);
  if (!folded) return null;

  const direct = expense.find((c) => {
    const name = foldKey(c.name);
    return name && (foldedHasKeyword(folded, name) || foldedHasKeyword(name, folded));
  });
  if (direct) return direct.name;

  for (const hint of CATEGORY_HINTS) {
    if (!hint.keys.some((key) => foldedHasKeyword(folded, key))) continue;
    for (const prefer of hint.prefer) {
      const want = foldKey(prefer);
      const match = expense.find((c) => {
        const name = foldKey(c.name);
        return name === want || name.includes(want) || want.includes(name);
      });
      if (match) return match.name;
    }
  }
  return null;
}

export function categorySubtreeNames(
  query: string,
  categories: FastPathCategory[] | undefined
): string[] {
  const list = categories || [];
  const folded = foldKey(query);
  if (!folded || !list.length) return [];
  const roots = list.filter((c) => {
    const name = foldKey(c.name);
    return name === folded || name.includes(folded) || folded.includes(name);
  });
  const ids = new Set(roots.map((c) => c.id).filter((id): id is string => Boolean(id)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of list) {
      if (c.id && c.parent_id && ids.has(c.parent_id) && !ids.has(c.id)) {
        ids.add(c.id);
        grew = true;
      }
    }
  }
  const names = list.filter((c) => (c.id ? ids.has(c.id) : roots.includes(c))).map((c) => c.name);
  return [...new Set(names)];
}
