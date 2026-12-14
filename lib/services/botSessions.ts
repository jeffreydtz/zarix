import type { GeminiContent } from '@/lib/ai/gemini';
import { createServiceClientSync } from '@/lib/supabase/server';

/** Turnos guardados para reconstruir historial de Gemini (user/model alternados). */
export type StoredBotTurn = { role: 'user' | 'model'; text: string };

/** Structured OCR/ask draft. A short reply must resolve this without Gemini. */
export type PendingBotDraft = Record<string, unknown>;

export type BotSessionState = {
  turns: StoredBotTurn[];
  pendingDraft: PendingBotDraft | null;
};

const MAX_STORED_MESSAGES = 24; /** Máximo de mensajes user+model (≈12 intercambios). */

export function storedTurnsToGeminiHistory(turns: StoredBotTurn[]): GeminiContent[] {
  return turns.map((t) => ({
    role: t.role === 'user' ? 'user' : 'model',
    parts: [{ text: t.text }],
  }));
}

export function parseBotSessionContext(raw: unknown): BotSessionState {
  if (Array.isArray(raw)) {
    return { turns: parseStoredContext(raw), pendingDraft: null };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { turns?: unknown; pendingDraft?: unknown };
    return {
      turns: parseStoredContext(obj.turns),
      pendingDraft: isPendingDraft(obj.pendingDraft) ? { ...obj.pendingDraft } : null,
    };
  }
  return { turns: [], pendingDraft: null };
}

function isPendingDraft(value: unknown): value is PendingBotDraft {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as { amount?: unknown }).amount === 'number'
  );
}

function serializeSession(state: BotSessionState): unknown {
  if (!state.pendingDraft) return state.turns;
  return { turns: state.turns, pendingDraft: state.pendingDraft };
}

function capTurns(turns: StoredBotTurn[]): StoredBotTurn[] {
  return turns.length > MAX_STORED_MESSAGES ? turns.slice(-MAX_STORED_MESSAGES) : turns;
}

export async function getBotSession(
  userId: string,
  telegramChatId: number
): Promise<BotSessionState> {
  const supabase = createServiceClientSync();
  const { data, error } = await supabase
    .from('bot_sessions')
    .select('context')
    .eq('telegram_chat_id', telegramChatId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw error;
  return parseBotSessionContext(data?.context);
}

export async function getStoredTurns(
  userId: string,
  telegramChatId: number
): Promise<StoredBotTurn[]> {
  return (await getBotSession(userId, telegramChatId)).turns;
}

function parseStoredContext(raw: unknown): StoredBotTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (t): t is StoredBotTurn =>
      t &&
      typeof t === 'object' &&
      (t.role === 'user' || t.role === 'model') &&
      typeof t.text === 'string'
  );
}

async function readSessionRow(
  userId: string,
  telegramChatId: number
): Promise<{ id?: string; context?: unknown }> {
  const supabase = createServiceClientSync();
  const { data: row, error: readError } = await supabase
    .from('bot_sessions')
    .select('id, context')
    .eq('telegram_chat_id', telegramChatId)
    .eq('user_id', userId)
    .maybeSingle();

  if (readError) throw readError;
  return row || {};
}

async function writeSession(
  userId: string,
  telegramChatId: number,
  rowId: string | undefined,
  state: BotSessionState
): Promise<void> {
  const supabase = createServiceClientSync();
  const now = new Date().toISOString();
  const context = serializeSession(state);

  if (rowId) {
    const { error } = await supabase
      .from('bot_sessions')
      .update({ context, last_message_at: now })
      .eq('id', rowId)
      .eq('user_id', userId);
    if (error) throw error;
    return;
  }

  const { error } = await supabase.from('bot_sessions').insert({
    user_id: userId,
    telegram_chat_id: telegramChatId,
    context,
    last_message_at: now,
  });
  if (error) throw error;
}

/**
 * Persist a user/model exchange. `pendingDraft` undefined keeps the previous
 * draft; `null` clears it; an object replaces it.
 */
export async function persistBotExchange(
  userId: string,
  telegramChatId: number,
  userText: string,
  modelText: string,
  pendingDraft?: PendingBotDraft | null
): Promise<void> {
  const row = await readSessionRow(userId, telegramChatId);
  const prev = parseBotSessionContext(row.context);
  const next: BotSessionState = {
    turns: capTurns([
      ...prev.turns,
      { role: 'user', text: userText },
      { role: 'model', text: modelText },
    ]),
    pendingDraft: pendingDraft === undefined ? prev.pendingDraft : pendingDraft,
  };
  await writeSession(userId, telegramChatId, row.id, next);
}

export async function appendBotTurn(
  userId: string,
  telegramChatId: number,
  userText: string,
  modelText: string
): Promise<void> {
  await persistBotExchange(userId, telegramChatId, userText, modelText);
}

export async function setPendingDraft(
  userId: string,
  telegramChatId: number,
  pendingDraft: PendingBotDraft | null
): Promise<void> {
  const row = await readSessionRow(userId, telegramChatId);
  const prev = parseBotSessionContext(row.context);
  await writeSession(userId, telegramChatId, row.id, { ...prev, pendingDraft });
}

export async function clearBotSession(userId: string, telegramChatId: number): Promise<void> {
  const supabase = createServiceClientSync();
  const { data: row, error: readError } = await supabase
    .from('bot_sessions')
    .select('id')
    .eq('telegram_chat_id', telegramChatId)
    .eq('user_id', userId)
    .maybeSingle();

  if (readError) throw readError;
  if (row?.id) {
    const { error } = await supabase
      .from('bot_sessions')
      .update({ context: [], last_message_at: new Date().toISOString() })
      .eq('id', row.id)
      .eq('user_id', userId);
    if (error) throw error;
  }
}
