import { parseCSVFile } from '@/lib/import/csv';
import { parseImportDate, excelSerialToUtcCalendarDate, type ParseImportDateOpts, type ImportDateAmbiguousOrder } from '@/lib/import/date';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { coerceTransactionCurrency, isTransactionCurrency } from '@/lib/constants/transaction-currencies';
import { createClient } from '@/lib/supabase/server';
import { createServiceClientSync } from '@/lib/supabase/server';
import { cotizacionesService } from '@/lib/services/cotizaciones';
import { createHash } from 'node:crypto';
import { computeTransferAmounts } from '@/lib/services/transactions';
import { transactionRequestHash } from '@/lib/transaction-idempotency';
import { normalizeCurrency } from '@/lib/transaction-exchange';
import type { ImportSkippedDetail } from '@/types/import';
import { ApiError, errorResponse } from '@/lib/api-handler';
import { requirePremium } from '@/lib/plans/access';

const MAX_SKIPPED_DETAILS = 250;
/** Límite de tamaño de archivo de import (mitiga DoS y reduce superficie de bugs en parsers). */
const MAX_IMPORT_FILE_BYTES = 12 * 1024 * 1024;

interface ImportedTransaction {
  date: string;
  type: 'expense' | 'income' | 'transfer' | 'adjustment';
  amount: number;
  currency: string;
  account: string;
  category?: string;
  description?: string;
  notes?: string;
  /** Si el monto en moneda de transacción (ej. USD) difiere del de cuenta (ej. ARS), va el equivalente en moneda de cuenta */
  amountInAccountCurrency?: number;
  destinationAccount?: string;
  accountCurrency?: string;
  destinationCurrency?: string;
  destinationAmountInAccountCurrency?: number;
  exchangeRate?: number;
}

interface ImportedTransferRow {
  date: string;
  outgoingName: string;
  incomingName: string;
  amountOutgoing: number;
  currencyOutgoing: string;
  amountIncoming?: number;
  currencyIncoming?: string;
  comment?: string;
  originalAmount?: number;
  originalCurrency?: string;
}

type UnresolvedAction = 'none' | 'map' | 'keep_name';

interface UnresolvedResolution {
  action: UnresolvedAction;
  accountId?: string;
}

/**
 * El export antepone `'` a celdas que parecen fórmula (=, +, -, @, tab) para
 * mitigar inyección de fórmulas CSV. Al importar columnas de TEXTO, sacamos
 * UNA comilla simple inicial solo en ese caso, para que export→import
 * devuelva el texto exacto.
 */
function stripFormulaGuardApostrophe(s: string): string {
  return /^'[=+\-@\t]/.test(s) ? s.slice(1) : s;
}

function normalizeHeader(h: string): string {
  return h.replace(/"/g, '').trim().toLowerCase();
}

/**
 * Clave estable para emparejar nombres en import (cuentas/categorías):
 * minúsculas, espacios colapsados e insensible a tildes y otros diacríticos
 * (ej. "Categoría" = "Categoria" = "CATEGORÍA").
 */
function normalizeImportMatchKey(s: string): string {
  return s
    .trim()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Primera entrada gana si dos nombres colisionan tras normalizar (caso raro). */
function buildImportLookupMap<T extends { name: string }>(items: T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    const key = normalizeImportMatchKey(item.name);
    if (!map.has(key)) {
      map.set(key, item);
    }
  }
  return map;
}

/** Códigos ISO típicos ARS, USD, EUR (3 letras) */
function normalizeCurrencyCode(raw: string): string | null {
  const t = raw.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (t.length === 3) return t;
  if (t.length > 3) return t.slice(0, 3);
  return null;
}

function findColumnIndex(headers: string[], matchers: RegExp[]): number {
  const normalized = headers.map(normalizeHeader);
  for (let i = 0; i < normalized.length; i++) {
    const h = normalized[i];
    if (matchers.some((re) => re.test(h))) return i;
  }
  return -1;
}

function parseImportAmount(amountValue: unknown): number | null {
  if (typeof amountValue === 'number' && Number.isFinite(amountValue)) {
    return Math.abs(amountValue);
  }

  const raw = String(amountValue ?? '').trim();
  if (!raw) return null;

  const cleaned = raw.replace(/[^\d.,\-]/g, '');
  if (!cleaned) return null;

  const dotDecimalPattern = /^-?\d+(?:\.\d+)?$/;
  if (dotDecimalPattern.test(cleaned)) {
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return null;
    return Math.abs(parsed);
  }

  const commaAsDecimal = /^-?\d{1,3}(?:\.\d{3})*,\d+$/;
  if (commaAsDecimal.test(cleaned)) {
    const normalized = cleaned.replace(/\./g, '').replace(',', '.');
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) return Math.abs(parsed);
  }

  const simpleCommaDecimal = /^-?\d+,\d+$/;
  if (simpleCommaDecimal.test(cleaned)) {
    const parsed = Number(cleaned.replace(',', '.'));
    if (Number.isFinite(parsed)) return Math.abs(parsed);
  }

  return null;
}

/** Contexto legible de una fila cruda para el detalle de omitidos en parseo. */
function formatRawRowContext(rawDate: string, rawAmount: string, extra?: string): string {
  const parts = [
    rawDate ? `Fecha: ${rawDate}` : null,
    rawAmount ? `Monto: ${rawAmount}` : null,
    extra || null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function parseStandardCSV(
  headers: string[],
  rows: string[][],
  parseOpts: ParseImportDateOpts,
  skips: ImportSkippedDetail[]
): ImportedTransaction[] {
  const h = headers.map(normalizeHeader);

  const dateIdx = h.findIndex((x) => ['fecha', 'date'].includes(x));
  const typeIdx = h.findIndex((x) => ['tipo', 'type'].includes(x));
  const amountIdx = h.findIndex((x) => ['monto', 'amount'].includes(x));
  // Columna del export propio: equivalente en moneda de la cuenta.
  const amountInAccountIdx = h.findIndex((x) =>
    ['monto en cuenta', 'amount in account'].includes(x)
  );
  const currencyIdx = h.findIndex((x) => ['moneda', 'currency'].includes(x));
  const accountIdx = h.findIndex((x) => ['cuenta', 'account'].includes(x));
  const categoryIdx = h.findIndex((x) =>
    ['categoría', 'categoria', 'category'].includes(x)
  );
  const descriptionIdx = h.findIndex((x) =>
    ['descripción', 'descripcion', 'description'].includes(x)
  );
  const notesIdx = h.findIndex((x) => ['notas', 'notes'].includes(x));
  const destinationIdx = h.findIndex((x) => ['cuenta destino', 'destination account'].includes(x));
  const accountCurrencyIdx = h.findIndex((x) => ['moneda cuenta', 'account currency'].includes(x));
  const destinationCurrencyIdx = h.findIndex((x) => ['moneda destino', 'destination currency'].includes(x));
  const destinationAmountIdx = h.findIndex((x) => ['monto en destino', 'destination amount'].includes(x));
  const exchangeRateIdx = h.findIndex((x) => ['tasa de cambio', 'exchange rate'].includes(x));

  if (dateIdx === -1 || amountIdx === -1) {
    throw new Error('CSV debe tener columnas "Fecha" y "Monto"');
  }

  const transactions: ImportedTransaction[] = [];
  const getValue = (row: string[], idx: number) =>
    idx >= 0 && idx < row.length ? row[idx] : '';

  // Columnas de TEXTO: revertir la comilla anti-fórmula del export (ver stripFormulaGuardApostrophe).
  const getText = (row: string[], idx: number) => stripFormulaGuardApostrophe(getValue(row, idx));

  for (const row of rows) {
    // Fila totalmente vacía (ej. ",,,,,"): ignorar sin contarla como omitida.
    if (row.every((c) => !String(c ?? '').trim())) continue;

    const rawType = getValue(row, typeIdx).toLowerCase();
    let type: 'expense' | 'income' | 'transfer' | 'adjustment' = 'expense';
    if (['ingreso', 'income'].includes(rawType)) type = 'income';
    else if (['transferencia', 'transfer'].includes(rawType)) type = 'transfer';
    else if (['ajuste', 'adjustment'].includes(rawType)) type = 'adjustment';

    const rawAmount = getValue(row, amountIdx);
    const rawDate = getValue(row, dateIdx);
    const rowContext = formatRawRowContext(
      rawDate,
      rawAmount,
      getText(row, descriptionIdx) ? `Desc.: ${getText(row, descriptionIdx)}` : undefined
    );

    const amount = parseImportAmount(rawAmount);
    if (amount === null || amount === 0) {
      skips.push({
        title: 'Fila omitida — monto inválido',
        reason: `No se pudo interpretar el monto "${rawAmount || '(vacío)'}" o es cero.`,
        suggestion:
          'Usá un monto numérico mayor a 0 (ej. 1234,56 o 1234.56) en la columna "Monto" y reintentá.',
        context: rowContext,
      });
      continue;
    }

    const parsedDate = parseImportDate(rawDate, parseOpts);
    if (!parsedDate) {
      skips.push({
        title: 'Fila omitida — fecha inválida',
        reason: `No se pudo interpretar la fecha "${rawDate || '(vacía)'}".`,
        suggestion:
          'Usá un formato de fecha reconocible (ej. 2024-01-15 o 15/01/2024) en la columna "Fecha" y reintentá.',
        context: rowContext,
      });
      continue;
    }

    const amountInAccount =
      amountInAccountIdx >= 0
        ? parseImportAmount(getValue(row, amountInAccountIdx))
        : null;

    transactions.push({
      date: parsedDate.toISOString(),
      type,
      amount,
      currency: getValue(row, currencyIdx) || 'ARS',
      account: getText(row, accountIdx) || '',
      category: getText(row, categoryIdx) || undefined,
      description: getText(row, descriptionIdx) || undefined,
      notes: getText(row, notesIdx) || undefined,
      amountInAccountCurrency:
        amountInAccount !== null && amountInAccount > 0 ? amountInAccount : undefined,
      destinationAccount: getText(row, destinationIdx) || undefined,
      accountCurrency: getValue(row, accountCurrencyIdx) || undefined,
      destinationCurrency: getValue(row, destinationCurrencyIdx) || undefined,
      destinationAmountInAccountCurrency: parseImportAmount(getValue(row, destinationAmountIdx)) ?? undefined,
      exchangeRate: parseImportAmount(getValue(row, exchangeRateIdx)) ?? undefined,
    });
  }

  return transactions;
}

function tryParseTransferCSV(
  headers: string[],
  rows: string[][],
  parseOpts: ParseImportDateOpts,
  skips: ImportSkippedDetail[]
): ImportedTransferRow[] | null {
  const dateIdx = findColumnIndex(headers, [
    /^fecha y hora$/,
    /^fecha_hora$/,
    /^date and time$/,
    /^datetime$/,
    /^fecha$/,
    /^fecha.*hora$/,
    /^date.*time$/,
  ]);

  const outgoingIdx = findColumnIndex(headers, [
    /^outgoing$/,
    /^origen$/,
    /^saliente$/,
    /^cuenta origen$/,
    /^cuenta_origen$/,
    /^cuenta saliente$/,
  ]);

  const incomingIdx = findColumnIndex(headers, [
    /^incoming$/,
    /^destino$/,
    /^entrante$/,
    /^cuenta destino$/,
    /^cuenta_destino$/,
    /^cuenta entrante$/,
  ]);

  const amountOutIdx = findColumnIndex(headers, [
    /^amount in outgoing currency$/,
    /^monto en moneda origen$/,
    /^monto moneda origen$/,
    /^monto en moneda de origen$/,
    /^monto moneda saliente$/,
  ]);

  const currencyOutIdx = findColumnIndex(headers, [
    /^outgoing currency$/,
    /^moneda origen$/,
    /^moneda saliente$/,
  ]);

  const amountInIdx = findColumnIndex(headers, [
    /^amount in incoming currency$/,
    /^monto en moneda destino$/,
    /^monto moneda destino$/,
    /^monto en moneda de destino$/,
    /^monto moneda entrante$/,
  ]);

  const currencyInIdx = findColumnIndex(headers, [
    /^incoming currency$/,
    /^moneda destino$/,
    /^moneda entrada$/,
  ]);

  const commentIdx = findColumnIndex(headers, [/^comment$/, /^comentario$/]);

  if (
    dateIdx < 0 ||
    outgoingIdx < 0 ||
    incomingIdx < 0 ||
    amountOutIdx < 0 ||
    currencyOutIdx < 0 ||
    outgoingIdx === incomingIdx
  ) {
    return null;
  }

  const out: ImportedTransferRow[] = [];
  const getValue = (row: string[], idx: number) =>
    idx >= 0 && idx < row.length ? row[idx] : '';

  for (const row of rows) {
    // Fila totalmente vacía: ignorar sin contarla como omitida.
    if (row.every((c) => !String(c ?? '').trim())) continue;

    const outgoingName = getValue(row, outgoingIdx).trim();
    const incomingName = getValue(row, incomingIdx).trim();
    const rawAmountOut = getValue(row, amountOutIdx);
    const rawDate = getValue(row, dateIdx);
    const amountOutgoing = parseImportAmount(rawAmountOut);
    const currencyOutgoing = getValue(row, currencyOutIdx).trim() || 'ARS';
    const rowContext = formatRawRowContext(
      rawDate,
      rawAmountOut ? `${rawAmountOut} ${currencyOutgoing}` : '',
      outgoingName || incomingName ? `${outgoingName || '(vacío)'} → ${incomingName || '(vacío)'}` : undefined
    );

    if (!outgoingName || !incomingName) {
      skips.push({
        title: 'Transferencia omitida — falta cuenta de origen o destino',
        reason: 'La fila no tiene nombre en la columna de origen o de destino.',
        suggestion:
          'Completá ambas columnas (origen y destino) con nombres de cuentas y reintentá.',
        context: rowContext,
      });
      continue;
    }
    if (amountOutgoing === null || amountOutgoing === 0) {
      skips.push({
        title: 'Transferencia omitida — monto inválido',
        reason: `No se pudo interpretar el monto "${rawAmountOut || '(vacío)'}" o es cero.`,
        suggestion: 'Usá un monto numérico mayor a 0 en la columna de monto de origen y reintentá.',
        context: rowContext,
      });
      continue;
    }

    const parsedDate = parseImportDate(rawDate, parseOpts);
    if (!parsedDate) {
      skips.push({
        title: 'Transferencia omitida — fecha inválida',
        reason: `No se pudo interpretar la fecha "${rawDate || '(vacía)'}".`,
        suggestion:
          'Usá un formato de fecha reconocible (ej. 2024-01-15 o 15/01/2024) y reintentá.',
        context: rowContext,
      });
      continue;
    }

    let amountIncoming: number | undefined;
    if (amountInIdx >= 0) {
      const v = parseImportAmount(getValue(row, amountInIdx));
      if (v !== null && v > 0) amountIncoming = v;
    }

    let currencyIncoming: string | undefined;
    if (currencyInIdx >= 0) {
      const c = getValue(row, currencyInIdx).trim();
      if (c) currencyIncoming = c;
    }

    const comment = commentIdx >= 0 ? getValue(row, commentIdx).trim() : undefined;

    out.push({
      date: parsedDate.toISOString(),
      outgoingName,
      incomingName,
      amountOutgoing,
      currencyOutgoing,
      amountIncoming,
      currencyIncoming,
      comment: comment || undefined,
    });
  }

  return out;
}

function parseUnifiedFromGrid(
  headers: string[],
  rows: string[][],
  parseOpts: ParseImportDateOpts,
  skips: ImportSkippedDetail[]
):
  | { kind: 'standard'; transactions: ImportedTransaction[] }
  | { kind: 'transfer'; transfers: ImportedTransferRow[] } {
  if (headers.length === 0) {
    return { kind: 'standard', transactions: [] };
  }

  const transferRows = tryParseTransferCSV(headers, rows, parseOpts, skips);
  if (transferRows !== null) {
    return { kind: 'transfer', transfers: transferRows };
  }

  return { kind: 'standard', transactions: parseStandardCSV(headers, rows, parseOpts, skips) };
}

/** Formato Airtable / export multi-hoja: Date and time, Category, Account, Amount in account currency, Account currency, Comment… */
function inferTxTypeFromSheetName(sheetName: string): 'expense' | 'income' | null {
  const n = sheetName.toLowerCase();
  if (n.includes('expense')) return 'expense';
  if (n.includes('income')) return 'income';
  return null;
}

function tryParseAirtableExpenseIncome(
  headers: string[],
  rows: string[][],
  sheetName: string,
  parseOpts: ParseImportDateOpts,
  skips: ImportSkippedDetail[]
): ImportedTransaction[] | null {
  const amountInAcctIdx = findColumnIndex(headers, [/^amount in account currency$/i]);
  const currencyAcctIdx = findColumnIndex(headers, [/^account currency$/i]);
  const accountIdx = findColumnIndex(headers, [/^account$/i]);
  const dateIdx = findColumnIndex(headers, [
    /^date and time$/i,
    /^fecha y hora$/i,
    /^fecha$/i,
  ]);
  const txAmtIdx = findColumnIndex(headers, [
    /^transaction amount in transaction currency$/i,
    /^monto en moneda de transacción$/i,
    /^monto transacción$/i,
  ]);
  const txCurIdx = findColumnIndex(headers, [
    /^transaction currency$/i,
    /^moneda de transacción$/i,
  ]);

  if (amountInAcctIdx < 0 || currencyAcctIdx < 0 || accountIdx < 0 || dateIdx < 0) {
    return null;
  }

  const categoryIdx = findColumnIndex(headers, [/^category$/i, /^categoría$/i]);
  const commentIdx = findColumnIndex(headers, [/^comment$/i, /^comentario$/i]);
  const tagsIdx = findColumnIndex(headers, [/^tags$/i]);

  const txType = inferTxTypeFromSheetName(sheetName) ?? 'expense';

  const out: ImportedTransaction[] = [];
  const getValue = (row: string[], idx: number) =>
    idx >= 0 && idx < row.length ? row[idx] : '';

  for (const row of rows) {
    // Fila totalmente vacía: ignorar sin contarla como omitida.
    if (row.every((c) => !String(c ?? '').trim())) continue;

    const rawDate = getValue(row, dateIdx);
    const rawAcctAmt = getValue(row, amountInAcctIdx);
    const rowContext = formatRawRowContext(rawDate, rawAcctAmt);

    const parsedDate = parseImportDate(rawDate, parseOpts);
    if (!parsedDate) {
      skips.push({
        title: 'Fila omitida — fecha inválida',
        reason: `No se pudo interpretar la fecha "${rawDate || '(vacía)'}".`,
        suggestion:
          'Usá un formato de fecha reconocible (ej. 2024-01-15 o 15/01/2024) y reintentá.',
        context: rowContext,
      });
      continue;
    }

    const acctAmt = parseImportAmount(rawAcctAmt);
    const acctCurRaw = getValue(row, currencyAcctIdx).trim();
    const acctCode = normalizeCurrencyCode(acctCurRaw);
    const acctCurNorm = acctCode || acctCurRaw.toUpperCase() || 'ARS';

    const txAmt = txAmtIdx >= 0 ? parseImportAmount(getValue(row, txAmtIdx)) : null;
    const txCurNorm = txCurIdx >= 0 ? normalizeCurrencyCode(getValue(row, txCurIdx).trim()) : null;

    const useTxnCurrency =
      txAmt !== null && txAmt > 0 && txCurNorm !== null;

    let amount: number;
    let currency: string;
    let amountInAccountCurrency: number | undefined;
    let notes: string | undefined;

    if (useTxnCurrency) {
      amount = txAmt;
      currency = txCurNorm;
      if (acctAmt !== null && acctAmt > 0) {
        amountInAccountCurrency = acctAmt;
        if (acctCode && acctCode !== txCurNorm) {
          notes = `Equiv. importe en cuenta (${acctCode}): ${acctAmt}`;
        }
      }
    } else {
      if (acctAmt === null || acctAmt === 0) {
        skips.push({
          title: 'Fila omitida — monto inválido',
          reason: `No se pudo interpretar el monto "${rawAcctAmt || '(vacío)'}" o es cero.`,
          suggestion:
            'Usá un monto numérico mayor a 0 en la columna de monto en moneda de la cuenta y reintentá.',
          context: rowContext,
        });
        continue;
      }
      amount = acctAmt;
      currency = acctCurNorm;
    }

    const account = getValue(row, accountIdx).trim();
    const category = categoryIdx >= 0 ? getValue(row, categoryIdx).trim() : '';
    const comment = commentIdx >= 0 ? getValue(row, commentIdx).trim() : '';
    const tags = tagsIdx >= 0 ? getValue(row, tagsIdx).trim() : '';
    const description = [comment, tags].filter(Boolean).join(' ').trim() || undefined;

    out.push({
      date: parsedDate.toISOString(),
      type: txType,
      amount,
      currency,
      account,
      category: category || undefined,
      description,
      notes,
      amountInAccountCurrency,
    });
  }

  return out;
}

function sheetCellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v > 20000 && v < 80000) {
      const cal = excelSerialToUtcCalendarDate(v);
      if (cal) {
        const y = cal.getUTCFullYear();
        const m = String(cal.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cal.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
    }
    return String(v);
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    // exceljs materializa las celdas de fecha como Date en UTC (medianoche UTC
    // del día calendario): leer con getters UTC evita correr un día según la
    // zona horaria del servidor.
    const y = v.getUTCFullYear();
    const m = String(v.getUTCMonth() + 1).padStart(2, '0');
    const d = String(v.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).trim();
}

type SheetCellRaw = string | number | Date | null;

/**
 * Normaliza el valor crudo de una celda de exceljs a string/number/Date,
 * cubriendo rich text, hipervínculos y resultados de fórmulas (equivalente
 * al comportamiento previo de sheet_to_json de xlsx: encabezados y celdas
 * vacías → '', fechas → Date, números → number).
 */
function excelCellValueToRaw(v: ExcelJS.CellValue): SheetCellRaw {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number') return v;
  if (v instanceof Date) return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') {
    if ('richText' in v && Array.isArray(v.richText)) {
      return v.richText.map((rt) => rt?.text ?? '').join('');
    }
    if ('text' in v && v.text != null) {
      // Hipervínculo: nos quedamos con el texto visible.
      const t = (v as ExcelJS.CellHyperlinkValue).text;
      return typeof t === 'string' ? t : excelCellValueToRaw(t as ExcelJS.CellValue);
    }
    if ('result' in v) {
      const r = (v as ExcelJS.CellFormulaValue).result;
      if (r === null || r === undefined) return null;
      if (typeof r === 'string' || typeof r === 'number' || r instanceof Date) return r;
      return null; // resultado de error (#REF!, etc.)
    }
    if ('error' in v) return null;
  }
  return null;
}

/** Salta filas tipo "expenses list" hasta la fila de encabezados reales */
function findHeaderRowIndex(rows: string[][]): number {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const h0 = normalizeHeader(rows[i][0] || '');
    if (
      h0 === 'date and time' ||
      h0 === 'fecha' ||
      h0 === 'date' ||
      (h0.includes('fecha') && h0.length < 24)
    ) {
      return i;
    }
  }
  return -1;
}

interface ParsedImport {
  transactions: ImportedTransaction[];
  transfers: ImportedTransferRow[];
  /** Filas descartadas durante el parseo (fecha/monto ilegibles): se reportan como omitidas. */
  skips: ImportSkippedDetail[];
}

async function parseXlsxWorkbook(
  buffer: ArrayBuffer,
  parseOpts: ParseImportDateOpts
): Promise<ParsedImport> {
  const out: ParsedImport = { transactions: [], transfers: [], skips: [] };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new Error(
      'No se pudo leer el archivo .xlsx. Verificá que sea un Excel válido y no esté dañado.'
    );
  }

  for (const sheet of wb.worksheets) {
    const asStrings: string[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      const cellCount = row.cellCount;
      for (let c = 1; c <= cellCount; c++) {
        cells.push(sheetCellToString(excelCellValueToRaw(row.getCell(c).value)));
      }
      asStrings.push(cells);
    });

    const nonEmpty = asStrings.filter((r) => r.some((c) => c.length > 0));
    if (nonEmpty.length < 2) continue;

    let headerIdx = findHeaderRowIndex(nonEmpty);
    if (headerIdx < 0) headerIdx = 0;

    const headers = nonEmpty[headerIdx].map((h) => String(h));
    const dataRows = nonEmpty.slice(headerIdx + 1);

    const transferRows = tryParseTransferCSV(headers, dataRows, parseOpts, out.skips);
    if (transferRows !== null) {
      out.transfers.push(...transferRows);
      continue;
    }

    const airtable = tryParseAirtableExpenseIncome(
      headers,
      dataRows,
      sheet.name,
      parseOpts,
      out.skips
    );
    if (airtable !== null) {
      out.transactions.push(...airtable);
      continue;
    }

    try {
      const unified = parseUnifiedFromGrid(headers, dataRows, parseOpts, out.skips);
      if (unified.kind === 'transfer') {
        out.transfers.push(...unified.transfers);
      } else {
        out.transactions.push(...unified.transactions);
      }
    } catch {
      /* hoja no reconocida */
    }
  }

  return out;
}

function parseCSVUnified(
  text: string,
  parseOpts: ParseImportDateOpts,
  skips: ImportSkippedDetail[]
):
  | { kind: 'standard'; transactions: ImportedTransaction[] }
  | { kind: 'transfer'; transfers: ImportedTransferRow[] } {
  const { headers, rows } = parseCSVFile(text);
  return parseUnifiedFromGrid(headers, rows, parseOpts, skips);
}

function collectUnresolvedAccountNames(
  accountMap: Map<string, { id: string; name: string; currency: string }>,
  transactions: ImportedTransaction[]
): string[] {
  return Array.from(
    new Set(
      transactions
        .map((t) => t.account?.trim())
        .filter((name): name is string =>
          Boolean(name && !accountMap.has(normalizeImportMatchKey(name)))
        )
    )
  );
}

function collectUnresolvedForTransfers(
  accountMap: Map<string, { id: string; name: string; currency: string }>,
  transfers: ImportedTransferRow[]
): string[] {
  const names = new Set<string>();
  for (const t of transfers) {
    const o = t.outgoingName.trim();
    const i = t.incomingName.trim();
    if (o && !accountMap.has(normalizeImportMatchKey(o))) names.add(o);
    if (i && !accountMap.has(normalizeImportMatchKey(i))) names.add(i);
  }
  return Array.from(names);
}

function resolveAccountId(
  rawName: string,
  accountMap: Map<string, { id: string; name: string; currency: string }>,
  resolutions: Record<string, UnresolvedResolution>,
  currency: string,
  allowCurrencyFallback = true,
  validAccountIds?: Set<string>
): { accountId: string | null; notesAppend: string | null; skipReason: string | null } {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { accountId: null, notesAppend: null, skipReason: 'Sin nombre de cuenta' };
  }

  const found = accountMap.get(normalizeImportMatchKey(trimmed));
  if (found) {
    return { accountId: found.id, notesAppend: null, skipReason: null };
  }

  const resolution = resolutions[trimmed] || null;
  const fallbackByCurrency = Array.from(accountMap.values()).find((a) => a.currency === currency);

  if (resolution?.action === 'map' && resolution.accountId) {
    if (validAccountIds && !validAccountIds.has(resolution.accountId)) {
      return {
        accountId: null,
        notesAppend: null,
        skipReason: 'La cuenta elegida en el mapeo ya no existe o está desactivada',
      };
    }
    return { accountId: resolution.accountId, notesAppend: null, skipReason: null };
  }
  if (resolution?.action === 'keep_name') {
    return {
      accountId: null,
      notesAppend: `Cuenta original importada: ${trimmed}`,
      skipReason: null,
    };
  }
  if (resolution?.action === 'none') {
    return { accountId: null, notesAppend: null, skipReason: null };
  }
  if (allowCurrencyFallback && fallbackByCurrency) {
    return { accountId: fallbackByCurrency.id, notesAppend: null, skipReason: null };
  }

  return {
    accountId: null,
    notesAppend: null,
    skipReason: `Cuenta "${trimmed}" no resuelta`,
  };
}

function formatTxContext(tx: ImportedTransaction): string {
  const parts = [
    tx.date ? `Fecha: ${String(tx.date).slice(0, 10)}` : null,
    tx.amount != null ? `Monto: ${tx.amount} ${tx.currency}` : null,
    tx.description ? `Desc.: ${tx.description}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function formatTransferContext(tr: ImportedTransferRow): string {
  const parts = [
    tr.date ? `Fecha: ${String(tr.date).slice(0, 10)}` : null,
    `Monto: ${tr.amountOutgoing} ${tr.currencyOutgoing}`,
    tr.comment ? `Nota: ${tr.comment}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function suggestionForUnresolvedTransferName(rawName: string, side: 'origen' | 'destino'): string {
  const n = rawName.trim();
  if (!n) {
    return `Completá la columna de ${side} en el archivo. El nombre debe coincidir con una cuenta activa en Zarix (pestaña Cuentas), salvo tildes/mayúsculas.`;
  }
  return `Creá en Zarix una cuenta llamada como en el archivo o, si ya existe con otro nombre, en la pantalla de revisión del import asigná "${n}" a la cuenta correcta.`;
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const formData = await request.formData();
    const mode = (formData.get('mode') as string) || 'import';
    const file = formData.get('file') as File;

    if (!file || typeof file === 'string' || typeof file.text !== 'function') {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }
    if (mode !== 'preview' && mode !== 'import') {
      return NextResponse.json({ error: 'Modo de importación inválido' }, { status: 400 });
    }
    if (mode === 'import') {
      await requirePremium(user.id);
    }

    if (file.size > MAX_IMPORT_FILE_BYTES) {
      return NextResponse.json(
        { error: `El archivo supera el máximo permitido (${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB)` },
        { status: 413 }
      );
    }

    const rawDateFmt = (formData.get('dateFormat') as string) || 'dmy';
    const ambiguousOrder: ImportDateAmbiguousOrder = rawDateFmt === 'mdy' ? 'mdy' : 'dmy';
    const dateParseOpts: ParseImportDateOpts = { ambiguousOrder };

    const lowerName = file.name.toLowerCase();
    const fileHash = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
    const batchId = formData.get('batchId');
    if (mode === 'import' && (typeof batchId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId))) {
      throw new ApiError('Previsualizá el archivo y confirmá un lote con identificador estable.', 400);
    }
    if (mode === 'import' && formData.get('ownerId') !== user.id) {
      throw new ApiError('El lote pertenece a otra sesión. Volvé a seleccionarlo con la cuenta original.', 409);
    }
    const skipDuplicates = formData.get('skipDuplicates') === 'true';
    const resolutionsSchema = z.record(z.object({
      action: z.enum(['none', 'map', 'keep_name']), accountId: z.string().optional(),
    }));
    let resolutions: Record<string, UnresolvedResolution> = {};
    if (mode === 'import') {
      try { resolutions = resolutionsSchema.parse(JSON.parse(String(formData.get('resolutions') || '{}'))); }
      catch { throw new ApiError('El mapeo de cuentas no es válido.', 400); }
    }
    const batchHash = transactionRequestHash({ fileHash, format: lowerName.split('.').pop(),
      dateFormat: ambiguousOrder, resolutions, skipDuplicates, protocol: 1 });

    let combined: ParsedImport;

    if (lowerName.endsWith('.json')) {
      const text = await file.text();
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        return NextResponse.json(
          { error: 'El archivo JSON no es válido o está corrupto.' },
          { status: 400 }
        );
      }
      // Fechas inválidas o faltantes: la fila se OMITE con detalle (antes se
      // asignaba silenciosamente la fecha de hoy, distorsionando los datos).
      const jsonDateSkip = (rawDate: unknown, tx: any): ImportSkippedDetail => ({
        title: `Movimiento omitido — ${tx?.description || 'sin descripción'}`,
        reason: `La fecha "${rawDate ? String(rawDate) : '(vacía)'}" no se pudo interpretar.`,
        suggestion:
          'Corregí el campo de fecha en el JSON (formato ISO, ej. 2024-01-15 o 2024-01-15T12:00:00Z) y reintentá.',
        context: tx?.amount != null ? `Monto: ${tx.amount} ${tx.currency || 'ARS'}` : undefined,
      });

      if (Array.isArray(json)) {
        combined = { transfers: [], transactions: [], skips: [] };
        for (const tx of json as any[]) {
          if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
            combined.skips.push({ title: 'Fila omitida — formato inválido', reason: 'Cada movimiento debe ser un objeto JSON.', suggestion: 'Corregí la estructura de esta fila.' });
            continue;
          }
          const rawDate = tx.date || tx.transaction_date || '';
          const parsedDate = parseImportDate(rawDate, dateParseOpts);
          if (!parsedDate) {
            combined.skips.push(jsonDateSkip(rawDate, tx));
            continue;
          }
          const amt = parseImportAmount(tx.amount) || 0;
          const amtAcct =
            typeof tx.amount_in_account_currency === 'number' &&
            Number.isFinite(tx.amount_in_account_currency)
              ? Math.abs(tx.amount_in_account_currency)
              : typeof tx.amountInAccountCurrency === 'number' &&
                  Number.isFinite(tx.amountInAccountCurrency)
                ? Math.abs(tx.amountInAccountCurrency)
                : undefined;
          combined.transactions.push({
            date: parsedDate.toISOString(),
            type: tx.type || 'expense',
            amount: amt,
            currency: tx.currency || 'ARS',
            account: tx.account || tx.accountName || '',
            category: tx.category || tx.categoryName,
            description: tx.description,
            notes: tx.notes,
            amountInAccountCurrency: amtAcct,
            destinationAccount: tx.destinationAccount || tx.destinationAccountName,
            accountCurrency: tx.accountCurrency,
            destinationCurrency: tx.destinationCurrency,
            destinationAmountInAccountCurrency: parseImportAmount(tx.destinationAmountInAccountCurrency ?? tx.destination_amount_in_account_currency) ?? undefined,
            exchangeRate: parseImportAmount(tx.exchangeRate ?? tx.exchange_rate) ?? undefined,
          });
        }
      } else if (Array.isArray(json?.data?.transactions)) {
        combined = { transfers: [], transactions: [], skips: [] };
        // IDs from a backup are only used to recover its names. They never
        // become database references; names are later mapped to this user's accounts.
        const backupAccounts = new Map<string, { name: string; currency?: string }>(
          (Array.isArray(json.data.accounts) ? json.data.accounts : [])
            .filter((a: any) => a && typeof a.id === 'string' && typeof a.name === 'string')
            .map((a: any) => [a.id, { name: a.name, currency: typeof a.currency === 'string' ? a.currency : undefined }])
        );
        const backupCategories = new Map<string, string>(
          (Array.isArray(json.data.categories) ? json.data.categories : [])
            .filter((c: any) => c && typeof c.id === 'string' && typeof c.name === 'string')
            .map((c: any) => [c.id, c.name])
        );
        for (const tx of json.data.transactions as any[]) {
          if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
            combined.skips.push({ title: 'Fila omitida — formato inválido', reason: 'Cada movimiento debe ser un objeto JSON.', suggestion: 'Corregí la estructura de esta fila.' });
            continue;
          }
          const rawDate = tx.transaction_date || '';
          const parsedDate = parseImportDate(rawDate, dateParseOpts);
          if (!parsedDate) {
            combined.skips.push(jsonDateSkip(rawDate, tx));
            continue;
          }
          combined.transactions.push({
            date: parsedDate.toISOString(),
            type: tx.type || 'expense',
            amount: parseImportAmount(tx.amount) || 0,
            currency: tx.currency || 'ARS',
            account: backupAccounts.get(tx.account_id)?.name || '',
            category: backupCategories.get(tx.category_id),
            description: tx.description,
            notes: tx.notes,
            amountInAccountCurrency: parseImportAmount(tx.amount_in_account_currency) ?? undefined,
            destinationAccount: backupAccounts.get(tx.destination_account_id)?.name,
            accountCurrency: backupAccounts.get(tx.account_id)?.currency,
            destinationCurrency: backupAccounts.get(tx.destination_account_id)?.currency,
            destinationAmountInAccountCurrency: parseImportAmount(tx.destination_amount_in_account_currency) ?? undefined,
            exchangeRate: parseImportAmount(tx.exchange_rate) ?? undefined,
          });
        }
      } else {
        return NextResponse.json({ error: 'Invalid JSON format' }, { status: 400 });
      }
    } else if (lowerName.endsWith('.xls') && !lowerName.endsWith('.xlsx')) {
      // exceljs no lee el formato binario .xls (Excel 97-2003).
      return NextResponse.json(
        {
          error:
            'Los archivos .xls (Excel 97-2003) ya no son compatibles. Abrí el archivo en Excel o Google Sheets, guardalo como .xlsx o CSV, y volvé a intentar.',
        },
        { status: 400 }
      );
    } else if (lowerName.endsWith('.xlsx')) {
      const buffer = await file.arrayBuffer();
      try {
        combined = await parseXlsxWorkbook(buffer, dateParseOpts);
      } catch (e) {
        // Archivo inválido/dañado: error del usuario, no del servidor.
        return NextResponse.json(
          { error: e instanceof Error ? e.message : 'No se pudo leer el archivo .xlsx.' },
          { status: 400 }
        );
      }
    } else {
      const text = await file.text();
      const parseSkips: ImportSkippedDetail[] = [];
      let parsed;
      try {
        parsed = parseCSVUnified(text, dateParseOpts, parseSkips);
      } catch (e) {
        // CSV sin columnas requeridas u otro problema de formato: 400, no 500.
        return NextResponse.json(
          { error: e instanceof Error ? e.message : 'No se pudo leer el archivo CSV.' },
          { status: 400 }
        );
      }
      combined =
        parsed.kind === 'transfer'
          ? { transactions: [], transfers: parsed.transfers, skips: parseSkips }
          : { transactions: parsed.transactions, transfers: [], skips: parseSkips };
    }

    // Exported mixed files carry both sides of transfers. Preserve those
    // equivalents instead of silently discarding transfers or using today's FX.
    const standardTransactions: ImportedTransaction[] = [];
    for (const tx of combined.transactions) {
      if (tx.type !== 'transfer' || !tx.destinationAccount) {
        standardTransactions.push(tx);
        continue;
      }
      const sourceAmount = tx.amountInAccountCurrency ?? tx.amount;
      const destinationAmount = tx.destinationAmountInAccountCurrency ??
        (tx.exchangeRate != null && tx.exchangeRate > 0 ? tx.amount * tx.exchangeRate : undefined);
      if (!Number.isFinite(sourceAmount) || sourceAmount <= 0 ||
          (destinationAmount != null && (!Number.isFinite(destinationAmount) || destinationAmount <= 0)) ||
          typeof tx.account !== 'string' || typeof tx.destinationAccount !== 'string' ||
          (tx.accountCurrency != null && typeof tx.accountCurrency !== 'string') ||
          (tx.destinationCurrency != null && typeof tx.destinationCurrency !== 'string') ||
          (tx.description != null && typeof tx.description !== 'string') ||
          !isTransactionCurrency(tx.currency)) {
        combined.skips.push({ title: 'Transferencia omitida — formato inválido', reason: 'Los equivalentes deben ser montos positivos y las cuentas deben tener nombre.', suggestion: 'Revisá los datos de origen y destino.' });
        continue;
      }
      combined.transfers.push({
        date: tx.date,
        outgoingName: tx.account,
        incomingName: tx.destinationAccount,
        amountOutgoing: sourceAmount,
        currencyOutgoing: tx.accountCurrency || (tx.amountInAccountCurrency != null ? '' : tx.currency),
        amountIncoming: destinationAmount,
        currencyIncoming: tx.destinationCurrency,
        originalAmount: tx.amount,
        originalCurrency: tx.currency,
        comment: tx.description,
      });
    }
    combined.transactions = standardTransactions;

    // Saneo de filas provenientes del archivo (no confiar en el contenido):
    // `type` y `currency` se fuerzan a valores permitidos antes de insertar.
    const importedTxSchema = z.object({
      date: z.string().min(1),
      type: z.enum(['expense', 'income', 'transfer', 'adjustment']),
      amount: z.coerce.number().finite().nonnegative().catch(0),
      currency: z
        .string()
        .refine(isTransactionCurrency, 'Moneda no admitida')
        .transform(coerceTransactionCurrency),
      account: z.string(),
      category: z.string().optional(),
      description: z.string().optional(),
      notes: z.string().optional(),
      amountInAccountCurrency: z.coerce.number().finite().nonnegative().optional(),
    });
    const parsedTx: typeof combined.transactions = [];
    for (const t of combined.transactions) {
      const parsed = importedTxSchema.safeParse(t);
      if (!parsed.success) {
        combined.skips.push({
          title: `Movimiento omitido — ${(t as { description?: string }).description || 'sin descripción'}`,
          reason: 'Tipo, moneda o monto inválidos.',
          suggestion: 'Usá un tipo permitido, moneda ARS/USD/EUR y un monto numérico.',
        });
        continue;
      }
      parsedTx.push(parsed.data as (typeof combined.transactions)[number]);
    }
    combined.transactions = parsedTx;

    const totalCount = combined.transactions.length + combined.transfers.length;

    if (totalCount === 0) {
      if (combined.skips.length > 0) {
        return NextResponse.json(
          {
            error:
              'No se pudo importar ninguna fila: todas fueron omitidas por fecha o monto ilegibles.',
            skippedDetails: combined.skips.slice(0, MAX_SKIPPED_DETAILS),
          },
          { status: 400 }
        );
      }
      return NextResponse.json({ error: 'No transactions found in file' }, { status: 400 });
    }

    const serviceSupabase = createServiceClientSync();

    const { data: accountsRaw, error: accountsError } = await serviceSupabase
      .from('accounts')
      .select('id, name, currency')
      .eq('user_id', user.id)
      .eq('is_active', true);

    if (accountsError) throw accountsError;
    let accounts = [...(accountsRaw || [])].sort((a, b) =>
      a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
    );

    const { data: categoriesRaw, error: categoriesError } = await serviceSupabase
      .from('categories')
      .select('id, name')
      .or(`user_id.eq.${user.id},is_system.eq.true`);

    if (categoriesError) throw categoriesError;
    let categories = categoriesRaw || [];
    if (mode === 'import') {
      // Freeze automatic name mapping as well as user choices for the entire
      // batch. An account rename while retrying must never redirect a row.
      const { data: context, error } = await serviceSupabase.rpc('begin_import_batch', {
        p_user_id: user.id, p_batch_id: batchId, p_intent_hash: batchHash,
        p_context: { accounts, categories },
      });
      if (error?.code === 'Z0001') throw new ApiError('Ese lote ya está vinculado a otro archivo o configuración. Usá sus datos originales.', 409);
      if (error) throw error;
      accounts = context.accounts;
      categories = context.categories;
    }
    const accountMap = buildImportLookupMap(accounts || []);
    const validAccountIds = new Set(accounts.map((a) => a.id));
    const accountCurrencyById = new Map(accounts.map((a) => [a.id, a.currency]));
    const categoryMap = buildImportLookupMap(categories || []);

    const unresolvedTransfers = collectUnresolvedForTransfers(accountMap, combined.transfers);
    const unresolvedStandard = collectUnresolvedAccountNames(accountMap, combined.transactions);
    const unresolvedAccountNames = Array.from(
      new Set([...unresolvedTransfers, ...unresolvedStandard])
    );

    const importKindPreview =
      combined.transfers.length > 0 && combined.transactions.length > 0
        ? 'mixed'
        : combined.transfers.length > 0
          ? 'transfer'
          : 'standard';

    if (mode === 'preview') {
      return NextResponse.json({
        success: true,
        fileHash,
        ownerId: user.id,
        total: totalCount,
        importKind: importKindPreview,
        unresolvedAccounts: unresolvedAccountNames,
        accounts: (accounts || []).map((a) => ({ id: a.id, name: a.name, currency: a.currency })),
      });
    }

    let imported = 0;
    let skipped = 0;
    let pending = 0;
    let fxUnavailable = false;
    const skippedDetails: ImportSkippedDetail[] = [];

    const pushSkip = (detail: ImportSkippedDetail) => {
      skipped++;
      if (skippedDetails.length < MAX_SKIPPED_DETAILS) {
        skippedDetails.push(detail);
      }
    };

    // Filas descartadas durante el parseo (fecha/monto ilegibles): cuentan
    // como omitidas con su detalle. Una escritura sin confirmar nunca se omite.
    for (const parseSkip of combined.skips) {
      pushSkip(parseSkip);
    }

    // Receipts are loaded before resolving accounts or fetching FX. A committed
    // row remains confirmed even if the account is later archived or FX fails.
    const priorRows = new Map<string, { request_hash: string; response: unknown }>();
    for (let offset = 0; ; offset += 1000) {
      const { data: receipts, error: receiptError } = await serviceSupabase.from('transaction_requests')
        .select('request_id, request_hash, response').eq('user_id', user.id)
        .like('request_id', `import:${batchId}:%`).order('request_id').range(offset, offset + 999);
      if (receiptError) throw receiptError;
      for (const receipt of receipts || []) priorRows.set(receipt.request_id, receipt);
      if ((receipts?.length || 0) < 1000) break;
    }
    const rowIdentity = (kind: string, index: number, row: object) => ({
      requestId: `import:${batchId}:${kind}:${index}`,
      requestHash: transactionRequestHash({ batchHash, kind, index, row }),
    });
    const duplicateSkip = () => pushSkip({
      title: 'Movimiento omitido — coincidencia exacta',
      reason: 'Elegiste omitir coincidencias por fecha y hora, tipo, monto, moneda, cuentas, equivalentes, categoría, descripción y notas.',
      suggestion: 'Si son operaciones distintas, importá un lote nuevo sin omitir coincidencias.',
    });
    const countAcknowledgedRow = (response: unknown): boolean => {
      if (!response || typeof response !== 'object') return false;
      if ('import_skipped_duplicate' in response && response.import_skipped_duplicate === true) {
        duplicateSkip();
      } else if ('id' in response && typeof response.id === 'string' && response.id.length > 0 &&
          'user_id' in response && response.user_id === user.id) {
        imported++;
      } else {
        return false;
      }
      return true;
    };
    const replayRow = ({ requestId, requestHash }: ReturnType<typeof rowIdentity>): boolean => {
      const prior = priorRows.get(requestId);
      if (!prior) return false;
      if (prior.request_hash !== requestHash) throw new ApiError('El contenido de esta fila cambió para el mismo lote.', 409);
      if (!countAcknowledgedRow(prior.response)) pending++;
      return true;
    };
    const reconcileRow = async (identity: ReturnType<typeof rowIdentity>) => {
      try {
        const { data: receipt, error } = await serviceSupabase.from('transaction_requests')
          .select('request_hash, response').eq('user_id', user.id)
          .eq('request_id', identity.requestId).maybeSingle();
        if (!error && receipt) {
          if (receipt.request_hash !== identity.requestHash) {
            throw new ApiError('El contenido de esta fila cambió para el mismo lote.', 409);
          }
          if (countAcknowledgedRow(receipt.response)) return;
        }
      } catch (error) {
        if (error instanceof ApiError) throw error;
      }
      // An absent/unreadable receipt can race an in-flight commit. Keep the
      // original batch pending; only its same-ID replay may settle the outcome.
      pending++;
    };
    const persistRow = async (identity: ReturnType<typeof rowIdentity>, row: Record<string, unknown>) => {
      // A transport/RPC error (or malformed acknowledgement) does not prove a
      // rollback. Reconcile the exact durable receipt before classifying a row.
      try {
        const { data, error } = await serviceSupabase.rpc('create_import_transaction_once', {
          p_user_id: user.id, p_batch_id: batchId, p_request_id: identity.requestId,
          p_request_hash: identity.requestHash, p_transaction: row, p_skip_duplicates: skipDuplicates,
        });
        if (!error && countAcknowledgedRow(data)) return;
      } catch {
        // The request may have committed even when the client threw.
      }
      await reconcileRow(identity);
    };

    for (const [index, tr] of combined.transfers.entries()) {
      const identity = rowIdentity('transfer', index, tr);
      if (replayRow(identity)) continue;
      const outRes = resolveAccountId(
        tr.outgoingName,
        accountMap,
        resolutions,
        tr.currencyOutgoing,
        false,
        validAccountIds
      );
      const inRes = resolveAccountId(
        tr.incomingName,
        accountMap,
        resolutions,
        tr.currencyIncoming || tr.currencyOutgoing,
        false,
        validAccountIds
      );

      if (outRes.skipReason || !outRes.accountId) {
        const raw = tr.outgoingName?.trim() || '';
        pushSkip({
          title: `Transferencia omitida — origen "${raw || '(vacío)'}"`,
          reason:
            outRes.skipReason ||
            (!outRes.accountId
              ? 'No hay cuenta de origen válida (p. ej. nombre vacío o sin mapear).'
              : 'No se pudo determinar la cuenta de origen.'),
          suggestion: suggestionForUnresolvedTransferName(tr.outgoingName, 'origen'),
          context: formatTransferContext(tr),
        });
        continue;
      }
      if (inRes.skipReason || !inRes.accountId) {
        const raw = tr.incomingName?.trim() || '';
        pushSkip({
          title: `Transferencia omitida — destino "${raw || '(vacío)'}"`,
          reason:
            inRes.skipReason ||
            (!inRes.accountId
              ? 'No hay cuenta de destino válida.'
              : 'No se pudo determinar la cuenta de destino.'),
          suggestion: suggestionForUnresolvedTransferName(tr.incomingName, 'destino'),
          context: formatTransferContext(tr),
        });
        continue;
      }

      if (outRes.accountId === inRes.accountId) {
        pushSkip({
          title: 'Transferencia omitida — origen y destino iguales',
          reason: 'Origen y destino apuntan a la misma cuenta en Zarix; una transferencia requiere dos cuentas distintas.',
          suggestion:
            'Corregí el archivo: dos columnas distintas con nombres de cuentas diferentes, o dividí en dos movimientos (egreso en una cuenta e ingreso manual en la otra).',
          context: formatTransferContext(tr),
        });
        continue;
      }

      let description = tr.comment || 'Transferencia importada';
      let exchangeRateOverride: number | undefined;
      const sourceCurrency = accountCurrencyById.get(outRes.accountId)!;
      const destinationCurrency = accountCurrencyById.get(inRes.accountId)!;
      if ((tr.currencyOutgoing && normalizeCurrency(tr.currencyOutgoing) !== normalizeCurrency(sourceCurrency)) ||
          (tr.currencyIncoming && normalizeCurrency(tr.currencyIncoming) !== normalizeCurrency(destinationCurrency))) {
        pushSkip({ title: 'Transferencia omitida — moneda incompatible', reason: 'La moneda del archivo no coincide con la cuenta mapeada.', suggestion: 'Mapeá a cuentas de la misma moneda o corregí los equivalentes.', context: formatTransferContext(tr) });
        continue;
      }
      const amountIncoming = tr.amountIncoming ??
        (tr.originalCurrency && normalizeCurrency(tr.originalCurrency) === normalizeCurrency(destinationCurrency)
          ? tr.originalAmount : undefined);
      if (normalizeCurrency(destinationCurrency) !== normalizeCurrency(sourceCurrency)) {
        if (!(amountIncoming && amountIncoming > 0 && tr.amountOutgoing > 0)) {
          pushSkip({
            title: `Transferencia omitida — ${tr.outgoingName} → ${tr.incomingName}`,
            reason: 'Falta el monto en destino para una transferencia entre monedas distintas.',
            suggestion: 'Completá el equivalente en la moneda de destino (no usamos la cotización de hoy).',
            context: formatTransferContext(tr),
          });
          continue;
        }
        exchangeRateOverride = amountIncoming / tr.amountOutgoing;
        description += ` (${amountIncoming} ${destinationCurrency} en destino)`;
      }

      try {
        const amounts = await computeTransferAmounts(tr.amountOutgoing, sourceCurrency,
          sourceCurrency, destinationCurrency, exchangeRateOverride);
        await persistRow(identity, {
          user_id: user.id,
          type: 'transfer',
          account_id: outRes.accountId,
          destination_account_id: inRes.accountId,
          amount: tr.amountOutgoing,
          currency: sourceCurrency,
          amount_in_account_currency: amounts.amountInSource,
          destination_amount_in_account_currency: amounts.amountInDestination,
          exchange_rate: amounts.exchangeRate !== 1 ? amounts.exchangeRate : null,
          description,
          transaction_date: tr.date,
        });
      } catch (e: unknown) {
        if (e instanceof ApiError) throw e;
        const errMsg = e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e);
        pushSkip({
          title: `Transferencia omitida — ${tr.outgoingName} → ${tr.incomingName}`,
          reason: `Error al crear el movimiento: ${errMsg}`,
          suggestion:
            'Revisá monedas, montos y que ambas cuentas existan. Si el error menciona validación, ajustá el archivo y reintentá.',
          context: formatTransferContext(tr),
        });
      }
    }

    for (const [index, tx] of combined.transactions.entries()) {
      const identity = rowIdentity('transaction', index, tx);
      if (replayRow(identity)) continue;
      // Match CSV validation without removing entries or changing the durable
      // identities of later rows. An immutable invalid amount cannot commit.
      if (!Number.isFinite(tx.amount) || tx.amount <= 0) {
        pushSkip({
          title: 'Fila omitida — monto inválido',
          reason: 'El monto debe ser numérico y mayor a 0.',
          suggestion: 'Corregí el monto de esta fila en el archivo y reintentá.',
          context: formatTxContext(tx),
        });
        continue;
      }
      const rawAccountName = (tx.account || '').trim();
      const hasAccountInFile = rawAccountName.length > 0;
      let account = hasAccountInFile ? accountMap.get(normalizeImportMatchKey(rawAccountName)) : undefined;

      let accountId: string | null = null;
      let description = tx.description || null;
      let notes = tx.notes || null;

      if (account) {
        accountId = account.id;
      } else {
        const resolution = hasAccountInFile ? resolutions[rawAccountName] || null : null;

        if (resolution?.action === 'map' && resolution.accountId) {
          if (!validAccountIds.has(resolution.accountId)) {
            pushSkip({
              title: `Movimiento omitido — cuenta "${rawAccountName}"`,
              reason:
                'El mapeo apunta a una cuenta que ya no existe o fue desactivada; actualizá la revisión del import.',
              suggestion:
                'Volvé a previsualizar el archivo para refrescar la lista de cuentas y elegí otra cuenta, o creá la cuenta en Zarix antes de importar.',
              context: formatTxContext(tx),
            });
            continue;
          }
          accountId = resolution.accountId;
        } else if (resolution?.action === 'keep_name' || resolution?.action === 'none' || !hasAccountInFile) {
          pushSkip({
            title: `Movimiento omitido — ${tx.description || 'sin descripción'}`,
            reason: 'Sin cuenta válida: no se importan movimientos huérfanos (no impactan ningún saldo).',
            suggestion:
              'En la revisión del import, mapeá el nombre a una cuenta existente de Zarix.',
            context: formatTxContext(tx),
          });
          continue;
        } else {
          pushSkip({
            title: `Movimiento omitido — cuenta "${rawAccountName}"`,
            reason:
              'Ese nombre no coincide con ninguna cuenta en Zarix y no elegiste una acción en la pantalla de revisión (mapear, sin cuenta o nota).',
            suggestion:
              'Volvé a importar el archivo: en el paso de cuentas no reconocidas, asigná esta fila a una cuenta existente, o renombrá el texto en el CSV para que coincida con el nombre en Zarix (tildes no importan).',
            context: formatTxContext(tx),
          });
          continue;
        }
      }

      const category = tx.category
        ? categoryMap.get(normalizeImportMatchKey(tx.category))
        : null;

      try {
        if (tx.type === 'transfer') {
          pushSkip({
            title: 'Movimiento omitido — tipo transferencia en archivo de movimientos',
            reason:
              'Esta fila está marcada como transferencia; el import masivo de gastos/ingresos no crea transferencias entre cuentas.',
            suggestion:
              'Usá el formato de transferencias (columnas Origen y Destino) en otro CSV/Excel, o cambiá el tipo a Gasto/Ingreso si corresponde a un solo lado.',
            context: formatTxContext(tx),
          });
          continue;
        }

        if (!accountId) {
          pushSkip({
            title: `Movimiento omitido — ${tx.description || 'sin descripción'}`,
            reason: 'El movimiento no tiene cuenta.',
            suggestion: 'Mapeá la fila a una cuenta activa.',
            context: formatTxContext(tx),
          });
          continue;
        }

        if (tx.type === 'adjustment') {
          pushSkip({
            title: 'Movimiento omitido — ajuste de saldo',
            reason:
              'Esta fila es un ajuste de saldo; los ajustes se generan automáticamente al editar el saldo de una cuenta y no se importan como movimientos.',
            suggestion:
              'Si necesitás replicar ese saldo, editá el saldo de la cuenta en Zarix, o cambiá el tipo a Gasto/Ingreso si corresponde.',
            context: formatTxContext(tx),
          });
          continue;
        }

        // Moneda del movimiento distinta a la de la cuenta y sin equivalente en el
        // archivo: convertir con cotización de mercado (misma regla que
        // transactionsService.create). Nunca insertar 1:1 entre monedas distintas.
        let amountInAccountCurrency = tx.amountInAccountCurrency;
        let exchangeRate: number | null = null;
        const accountCurrency = accountId ? accountCurrencyById.get(accountId) : null;
        if (
          amountInAccountCurrency == null &&
          accountCurrency &&
          normalizeCurrency(tx.currency) !== normalizeCurrency(accountCurrency)
        ) {
          try {
            const rate = await cotizacionesService.getExchangeRate(tx.currency, accountCurrency);
            amountInAccountCurrency = tx.amount * rate;
            exchangeRate = rate !== 1 ? rate : null;
          } catch {
            // A retry may miss a still-running earlier write before FX fails.
            // Unlike immutable file validation, unavailable live data cannot
            // prove that the original same-ID operation did not commit.
            const previousPending = pending;
            await reconcileRow(identity);
            if (pending > previousPending) fxUnavailable = true;
            continue;
          }
        }

        await persistRow(identity, {
          user_id: user.id,
          type: tx.type,
          account_id: accountId,
          amount: tx.amount,
          currency: tx.currency,
          amount_in_account_currency: amountInAccountCurrency ?? tx.amount,
          exchange_rate: exchangeRate,
          category_id: category?.id || null,
          description,
          notes,
          transaction_date: tx.date,
        });

      } catch (e: unknown) {
        if (e instanceof ApiError) throw e;
        const errMsg = e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e);
        pushSkip({
          title: `Movimiento omitido — ${tx.description || 'sin descripción'}`,
          reason: `Error inesperado: ${errMsg}`,
          suggestion:
            'Verificá el formato del archivo y reintentá. Si persiste, exportá un CSV de ejemplo desde Zarix y compará columnas.',
          context: formatTxContext(tx),
        });
      }
    }

    const truncated = skipped > skippedDetails.length;
    const errorsLegacy = skippedDetails.map((d) => `${d.title}: ${d.reason}`);

    return NextResponse.json({
      success: pending === 0,
      status: pending > 0 ? 'pending' : 'completed',
      ...(pending > 0 ? {
        error: `${fxUnavailable ? 'Cotización no disponible, inválida o vencida para convertir los movimientos. ' : ''}Hay movimientos pendientes de confirmación. Reintentá el mismo lote con el archivo original sin editarlo; no inicies un lote nuevo.`,
      } : {}),
      batchId,
      imported,
      skipped,
      pending,
      // Only proven skips are omitted: imported + skipped + pending = total.
      total: totalCount + combined.skips.length,
      importKind: importKindPreview,
      /** @deprecated Preferir skippedDetails */
      errors: errorsLegacy,
      skippedDetails,
      skippedDetailsTruncated: truncated,
    }, { status: pending > 0 ? 503 : 200 });
  } catch (error) {
    console.error('Import error:', error);
    return errorResponse(error);
  }
}
