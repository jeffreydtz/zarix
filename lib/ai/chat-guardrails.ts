import { stripUntrustedWrappers } from '@/lib/ai/registry/mask';

/** Markers we used to stamp into bot history so the model would "remember" a write. Lite models copy them into user-facing text and skip the tool. */

const INTERNAL_MARKER_RE = /⟦[^⟧]*⟧/g;
const COPIED_MARKER_RE = /⟦[^⟧]*⟧|ejecut[eé]\s+create_transaction/i;

// `\b` is ASCII-only, so it fails after accented verbs like "registré".
const WRITE_CLAIM_RE =
  /(?:registr[eé]|anot[eé]|cargu[eé]|guard[eé])(?=\s|$|[.,!?:])|ya est[aá] (en el libro|anotad|registrad)|queda registrad|lo dej[eé] cargad/i;

const LEDGER_QUERY_RE =
  /cu[aá]nto\s+(gast|tengo|hay|me queda)|cu[aá]nt[oa]s?\s+(plata|dinero|guita)|en qu[eé]\s+se me va|c[oó]mo\s+(va|voy|vengo|ando|est[aá]n?\s+(mi |el )?(presupuesto|cartera|patrimonio|mes))|mostr(ame|á)\s+(mis )?(gastos|movimientos|últimos)|presupuesto|cartera|patrimonio|saldos?\b|cotizaci|a c[oó]mo est[aá]|qu[eé]\s+(cargu[eé]|gast[eé])|\bresumen(\s+(del|de este|mensual))?(\s+mes)?\b/i;

export const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'get_spending',
  'list_transactions',
  'get_budget_status',
  'get_portfolio',
  'get_net_worth',
  'get_accounts',
  'get_quotes',
  'list_recurring',
]);

export const HALLUCINATED_WRITE_REPLY =
  'No quedó ningún movimiento en el libro. Si querés cargarlo, decime el monto y la cuenta.';

export const MISSING_READ_TOOL_REPLY =
  'No consulté tus datos en este turno. Preguntame de nuevo, por ejemplo: "cuánto gasté en comida este mes".';

export const UNRECOGNIZED_REPLY =
  'No te entendí. Podés preguntarme "cuánto gasté este mes", "cómo vengo este mes" o "cuál es mi saldo", o cargar un gasto así: "gasté 5000 en el súper".';

const GENERIC_ACK_RE = /^(listo|ok|okay|dale|va|hecho)[\s!.]*$/i;

/** Bare "Listo." / "ok" with no action — never a real answer. */
export function isGenericAck(text: string): boolean {
  return GENERIC_ACK_RE.test(String(text || '').trim());
}

export function stripInternalHistoryMarkers(text: string): string {
  return stripUntrustedWrappers(
    String(text || '')
      .replace(INTERNAL_MARKER_RE, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim()
  );
}

export function claimsUnverifiedWrite(text: string): boolean {
  const raw = String(text || '');
  if (COPIED_MARKER_RE.test(raw)) return true;
  const cleaned = stripInternalHistoryMarkers(raw);
  if (!cleaned || /^no\b/i.test(cleaned)) return false;
  return WRITE_CLAIM_RE.test(cleaned);
}

export function looksLikeLedgerQuery(message: string): boolean {
  return LEDGER_QUERY_RE.test(String(message || '').toLowerCase());
}

export function usedReadTool(toolsUsed: readonly string[]): boolean {
  return toolsUsed.some((name) => READ_TOOL_NAMES.has(name));
}

export function formatArsAmount(amount: number): string {
  return `$${Number(amount).toLocaleString('es-AR')}`;
}

/** User-facing write confirmation. Built from the ledger result, never model prose. */
export function formatLedgerConfirmation(executed: {
  amount: number;
  accountName?: string;
  categoryName?: string;
}): string {
  const parts = [`Listo, registré ${formatArsAmount(executed.amount)}`];
  const category = stripUntrustedWrappers(executed.categoryName || '');
  const account = stripUntrustedWrappers(executed.accountName || '');
  if (category) parts.push(`en ${category}`);
  if (account) parts.push(`con ${account}`);
  return `${parts.join(' ')}.`;
}
