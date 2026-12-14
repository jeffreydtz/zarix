import { AmbiguousFinancialMutationError } from '@/lib/financial-mutation-error';
import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type Part,
} from '@google/genai';
import type { GeminiFunctionDeclaration } from '@/lib/ai/registry/gemini';
import { coerceToolAmount, normalizeRegistryToolArgs } from '@/lib/ai/registry/normalize-args';
import type { GeminiToolChoice } from '@/lib/ai/follow-up-write';

function liteModelName(): string {
  return process.env.GEMINI_MODEL_LITE || 'gemini-2.5-flash-lite';
}

function fullModelName(): string {
  return process.env.GEMINI_MODEL_FULL || 'gemini-2.5-flash';
}

/**
 * One-shot 429 fallback. Default is gemini-3.5-flash-lite (separate free-tier
 * quota). gemini-2.0-flash / gemini-2.0-flash-lite were shut down in 2026.
 * Empty string disables fallback.
 */
export function fallbackModelName(): string {
  const raw = process.env.GEMINI_MODEL_FALLBACK;
  if (raw === '') return '';
  return (raw ?? 'gemini-3.5-flash-lite').trim();
}

export type GeminiTier = 'lite' | 'full';

/** History turns we persist and replay. Text-only; thought signatures live only inside a tool round. */
export type GeminiContent = {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
};

export interface GeminiChatOptions {
  tier?: GeminiTier;
  history?: GeminiContent[];
  systemInstruction?: string;
  maxTokens?: number;
  json?: boolean;
  responseSchema?: Record<string, unknown>;
}

/** Structured receipt JSON for photo OCR. JSON-mode without a schema 400s on gemini-3.1-flash-lite. */
export const RECEIPT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['found'],
  properties: {
    found: { type: 'boolean' },
    amount: { type: 'number' },
    currency: { type: 'string' },
    merchant: { type: 'string' },
    date: { type: 'string' },
    category: { type: 'string' },
    suggestedAccount: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    description: { type: 'string' },
    message: { type: 'string' },
  },
};

export function modelNameForTier(tier: GeminiTier): string {
  return tier === 'lite' ? liteModelName() : fullModelName();
}

export function isGemini3Model(model: string): boolean {
  return /gemini-3/i.test(model);
}

export function isGeminiLiteModel(model: string): boolean {
  return /flash-lite/i.test(model);
}

/**
 * Per-model GenerateContent config. Cheap Gemini 3.x lite models reject or ignore
 * sampling params and require thought signatures on tool rounds; 2.5-flash-lite
 * eats the output budget if thinking stays on.
 */
export function buildGeminiGenerateConfig(input: {
  model: string;
  maxTokens: number;
  temperature?: number;
  json?: boolean;
  responseSchema?: Record<string, unknown>;
  systemInstruction?: string;
  tools?: GeminiFunctionDeclaration[];
  toolChoice?: GeminiToolChoice;
}): GenerateContentConfig {
  const config: GenerateContentConfig = {
    maxOutputTokens: input.maxTokens,
    automaticFunctionCalling: { disable: true },
  };

  if (isGemini3Model(input.model)) {
    config.thinkingConfig = { thinkingLevel: ThinkingLevel.MINIMAL, includeThoughts: false };
  } else {
    if (input.temperature != null) config.temperature = input.temperature;
    if (isGeminiLiteModel(input.model)) {
      config.thinkingConfig = { thinkingBudget: 0 };
    }
  }

  if (input.json) {
    config.responseMimeType = 'application/json';
    config.responseJsonSchema = input.responseSchema ?? { type: 'object' };
  }

  if (input.systemInstruction) config.systemInstruction = input.systemInstruction;
  if (input.tools?.length) {
    config.tools = [{ functionDeclarations: input.tools as FunctionDeclaration[] }];
    if (input.toolChoice) {
      const mode =
        input.toolChoice.mode === 'ANY'
          ? FunctionCallingConfigMode.ANY
          : input.toolChoice.mode === 'NONE'
            ? FunctionCallingConfigMode.NONE
            : FunctionCallingConfigMode.AUTO;
      config.toolConfig = {
        functionCallingConfig: {
          mode,
          ...(input.toolChoice.allowedFunctionNames?.length
            ? { allowedFunctionNames: input.toolChoice.allowedFunctionNames }
            : {}),
        },
      };
    }
  }

  return config;
}

const SECRET_FRAGMENT = /AIza[0-9A-Za-z_-]{8,}|key=[^&\s'"]+|Bearer\s+\S+|token=[^&\s'"]+/gi;
const URL_RE = /https?:\/\/[^\s"'\\]+/gi;
const GOOGLE_STATUS =
  /\b(INVALID_ARGUMENT|FAILED_PRECONDITION|RESOURCE_EXHAUSTED|PERMISSION_DENIED|NOT_FOUND|UNAVAILABLE|DEADLINE_EXCEEDED|MALFORMED_FUNCTION_CALL)\b/;

const DEFAULT_TEXT_TIMEOUT_MS = 20_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 25_000;
const MAX_TEXT_TIMEOUT_MS = 20_000;
const MAX_MEDIA_TIMEOUT_MS = 28_000;
const MAX_TOOLS_LOOP_MS = 55_000;
const DEFAULT_QUOTA_RETRY_MS = 1500;

export type GeminiAttemptKind = 'text' | 'media';

/** Fresh budget for one generateContent call. Media is sized for photo/voice. */
export function geminiAttemptTimeoutMs(kind: GeminiAttemptKind): number {
  if (kind === 'media') {
    const configured = Number(process.env.GEMINI_MEDIA_TIMEOUT_MS);
    const raw =
      Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MEDIA_TIMEOUT_MS;
    return Math.min(raw, MAX_MEDIA_TIMEOUT_MS);
  }
  const configured = Number(process.env.GEMINI_TIMEOUT_MS);
  const raw =
    Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TEXT_TIMEOUT_MS;
  return Math.min(raw, MAX_TEXT_TIMEOUT_MS);
}

function toolsLoopTimeoutMs(): number {
  const attempt = geminiAttemptTimeoutMs('text');
  return Math.min(MAX_TOOLS_LOOP_MS, attempt * 2 + Math.max(5_000, attempt));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quotaRetryDelayMs(): number {
  const configured = Number(process.env.GEMINI_QUOTA_RETRY_MS);
  if (Number.isFinite(configured) && configured >= 0) return Math.min(configured, 5_000);
  return DEFAULT_QUOTA_RETRY_MS;
}

function errorCause(error: unknown): unknown {
  if (!error || typeof error !== 'object' || !('cause' in error)) return undefined;
  return (error as { cause?: unknown }).cause;
}

function errorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error && typeof (error as { name?: unknown }).name === 'string') {
    return (error as { name: string }).name;
  }
  return '';
}

function looksLikeProviderApiError(text: string): boolean {
  return Boolean(
    GOOGLE_STATUS.test(text) ||
      /\[\d{3}\b/.test(text) ||
      /generativelanguage|thought_signature|function call|temperature|responseMimeType|quota|INVALID_/i.test(
        text
      )
  );
}

/**
 * Log-safe provider failure: message + HTTP status + model. Strips URLs/keys and
 * drops arbitrary Error.message that may contain user text or tokens.
 */
export function summarizeGeminiError(
  error: unknown,
  model?: string,
  seen: Set<unknown> = new Set()
): { message: string; status: number | null; model: string | null } {
  if (error == null || seen.has(error)) {
    return { message: 'provider_error', status: null, model: model ?? null };
  }
  seen.add(error);
  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    name?: unknown;
    model?: unknown;
  } | null;
  const numericStatus = [err?.status, err?.statusCode, err?.code]
    .map((value) => (typeof value === 'number' ? value : Number(value)))
    .find((value) => Number.isInteger(value) && value >= 400 && value < 600);
  const raw = typeof err?.message === 'string' && err.message.trim() ? err.message : '';
  const stripped = raw.replace(URL_RE, '[url]').replace(SECRET_FRAGMENT, '[redacted]');
  const http = stripped.match(/\[(\d{3})\b/);
  const google = stripped.match(GOOGLE_STATUS);
  const status = numericStatus ?? (http ? Number(http[1]) : null);
  const taggedModel =
    model ||
    (typeof err?.model === 'string' && err.model.trim() ? err.model : null);
  if (!looksLikeProviderApiError(stripped) && status == null) {
    const cause = errorCause(error);
    if (cause !== undefined && cause !== error) {
      const inner = summarizeGeminiError(cause, taggedModel ?? undefined, seen);
      if (inner.status != null || inner.message !== 'provider_error') {
        return { ...inner, model: taggedModel || inner.model };
      }
    }
    const name = typeof err?.name === 'string' && err.name.trim() && err.name !== 'Error' ? err.name : 'provider_error';
    return { message: name, status, model: taggedModel };
  }
  const afterStatus = stripped.match(/\]\s*(.+)$/);
  const reason = (afterStatus?.[1] || stripped).replace(/\s+/g, ' ').trim().slice(0, 180);
  const message = [google?.[1], reason].filter(Boolean).join(': ').slice(0, 240);
  return { message: message || 'provider_error', status, model: taggedModel };
}

export function isGeminiQuotaError(error: unknown): boolean {
  const summary = summarizeGeminiError(error);
  return summary.status === 429 || /RESOURCE_EXHAUSTED/i.test(summary.message);
}

export type GeminiQuotaWindow = 'day' | 'minute' | 'unknown';

export type GeminiQuotaInspection = {
  window: GeminiQuotaWindow;
  quotaId: string | null;
  quotaMetric: string | null;
  quotaValue: string | null;
  retryDelay: string | null;
  model: string | null;
};

function collectErrorText(error: unknown, seen: Set<unknown> = new Set()): string {
  if (error == null || seen.has(error)) return '';
  seen.add(error);
  if (typeof error === 'string') return error;
  if (typeof error !== 'object') return String(error);
  const err = error as Record<string, unknown>;
  const chunks: string[] = [];
  if (typeof err.message === 'string') chunks.push(err.message);
  if (typeof err.statusMessage === 'string') chunks.push(err.statusMessage);
  if (typeof err.status === 'string') chunks.push(err.status);
  if (err.error != null) chunks.push(collectErrorText(err.error, seen));
  if (err.cause != null) chunks.push(collectErrorText(err.cause, seen));
  if (Array.isArray(err.details)) {
    try {
      chunks.push(JSON.stringify(err.details));
    } catch {
      /* ignore */
    }
  }
  if (Array.isArray(err.violations)) {
    try {
      chunks.push(JSON.stringify(err.violations));
    } catch {
      /* ignore */
    }
  }
  return chunks.join('\n');
}

/** Read quotaId / violations from a Gemini 429 so we can tell RPD vs RPM. */
export function inspectGeminiQuota(error: unknown): GeminiQuotaInspection {
  const text = collectErrorText(error);
  const quotaId =
    text.match(/"quotaId"\s*:\s*"([^"]+)"/i)?.[1] ||
    text.match(/\bquotaId[=:]\s*([A-Za-z0-9_-]+)/i)?.[1] ||
    null;
  const quotaMetric = text.match(/"quotaMetric"\s*:\s*"([^"]+)"/i)?.[1] || null;
  const quotaValue = text.match(/"quotaValue"\s*:\s*"([^"]+)"/i)?.[1] || null;
  const retryDelay = text.match(/"retryDelay"\s*:\s*"([^"]+)"/i)?.[1] || null;
  const tagged =
    error && typeof error === 'object' && typeof (error as { model?: unknown }).model === 'string'
      ? (error as { model: string }).model
      : null;
  const model = text.match(/"model"\s*:\s*"(gemini-[^"]+)"/i)?.[1] || tagged;
  const hay = `${quotaId || ''} ${quotaMetric || ''} ${text}`;
  let window: GeminiQuotaWindow = 'unknown';
  if (/PerDay|RequestsPerDay|per[\s_-]*day|\bRPD\b/i.test(hay)) window = 'day';
  else if (/PerMinute|RequestsPerMinute|per[\s_-]*minute|\bRPM\b/i.test(hay)) window = 'minute';
  return { window, quotaId, quotaMetric, quotaValue, retryDelay, model };
}

export function logGeminiQuota(error: unknown, model: string): void {
  if (!isGeminiQuotaError(error)) return;
  const info = inspectGeminiQuota(error);
  console.error('[gemini] quota exhausted', {
    model: info.model || model,
    window: info.window,
    quotaId: info.quotaId,
    quotaMetric: info.quotaMetric,
    quotaValue: info.quotaValue,
    retryDelay: info.retryDelay,
  });
}

export function geminiQuotaUserReply(error?: unknown): string {
  const window = error ? inspectGeminiQuota(error).window : 'unknown';
  if (window === 'day') {
    return 'Google se quedó sin cupo del modelo por hoy. Reintentá mañana.';
  }
  if (window === 'minute') {
    return 'Google se quedó sin cupo del modelo en este minuto. Reintentá en un rato.';
  }
  return 'Google se quedó sin cupo del modelo. Reintentá más tarde (puede ser el cupo del día o de este minuto).';
}

export function isGeminiTimeoutError(error: unknown, seen: Set<unknown> = new Set()): boolean {
  if (error == null || seen.has(error)) return false;
  seen.add(error);
  if (errorName(error) === 'AbortError') return true;
  const summary = summarizeGeminiError(error);
  if (/aborted|timeout|DEADLINE_EXCEEDED/i.test(summary.message)) return true;
  return isGeminiTimeoutError(errorCause(error), seen);
}

/** 503 UNAVAILABLE / "high demand" — not quota, not a timeout. */
export function isGeminiUnavailableError(error: unknown, seen: Set<unknown> = new Set()): boolean {
  if (error == null || seen.has(error)) return false;
  seen.add(error);
  const summary = summarizeGeminiError(error);
  if (summary.status === 503 || /UNAVAILABLE|high demand/i.test(summary.message)) return true;
  return isGeminiUnavailableError(errorCause(error), seen);
}

export const GEMINI_QUOTA_USER_REPLY = geminiQuotaUserReply();

export const GEMINI_TIMEOUT_USER_REPLY =
  'Google tardó demasiado. Reintentá en un toque o escribime el gasto.';

export const GEMINI_UNAVAILABLE_USER_REPLY =
  'Google está saturado en este momento. Reintentá en un toque o escribime el gasto.';

function tagErrorModel(error: unknown, model: string): void {
  if (error && typeof error === 'object' && !('model' in error)) {
    Object.defineProperty(error, 'model', { value: model, enumerable: false, configurable: true });
  }
}

function coerceToolArgs(args: unknown): Record<string, unknown> {
  let obj: Record<string, unknown> = {};
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  } else if (args && typeof args === 'object' && !Array.isArray(args)) {
    obj = { ...(args as Record<string, unknown>) };
  }

  for (const key of ['amount', 'limit', 'installments']) {
    if (key in obj) obj[key] = coerceToolAmount(obj[key]);
  }
  if (Array.isArray(obj.transactions)) {
    obj.transactions = obj.transactions.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const tx = { ...(item as Record<string, unknown>) };
      if ('amount' in tx) tx.amount = coerceToolAmount(tx.amount);
      if ('installments' in tx) tx.installments = coerceToolAmount(tx.installments);
      return tx;
    });
  }
  return obj;
}

function modelContentFromResponse(response: { candidates?: Array<{ content?: Content }> }): Content | null {
  const content = response.candidates?.[0]?.content;
  if (!content?.parts?.length) return null;
  return {
    role: content.role === 'user' ? 'user' : 'model',
    parts: content.parts as Part[],
  };
}

function extractText(response: { text?: string }): string {
  const text = response.text;
  return typeof text === 'string' ? text.trim() : '';
}

// Gemini exige que el historial empiece con un turno `user` (y alterne).
function trimHistoryToUserStart(history: GeminiContent[]): GeminiContent[] {
  const firstUser = history.findIndex((c) => c.role === 'user');
  return firstUser === -1 ? [] : history.slice(firstUser);
}

export class GeminiMissingKeyError extends Error {
  constructor() {
    super('missing_gemini_api_key');
    this.name = 'GeminiMissingKeyError';
  }
}

export function getTierForRequest(message: string, hasMedia: boolean): GeminiTier {
  if (hasMedia) return 'full';

  const expensiveKeywords = [
    'analis',
    'análisis',
    'insight',
    'proyecc',
    'compara',
    'sugiere',
    'sugerencia',
    'anomal',
    'tendencia',
    'resumen mensual',
    'resumen semanal',
  ];

  const lowerMessage = message.toLowerCase();
  const shouldUseLite = !expensiveKeywords.some((keyword) => lowerMessage.includes(keyword));
  return shouldUseLite ? 'lite' : 'full';
}

export class GeminiClient {
  private readonly genAI: GoogleGenAI;

  constructor(apiKey: string) {
    if (!apiKey?.trim()) {
      throw new Error('GeminiClient: empty API key');
    }
    this.genAI = new GoogleGenAI({ apiKey: apiKey.trim() });
  }

  private async withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private async withAttemptDeadline<T>(
    ms: number,
    parent: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (parent?.aborted) {
      const reason = parent.reason instanceof Error ? parent.reason : new Error('aborted');
      reason.name = 'AbortError';
      throw reason;
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    }
  }

  private async generateWithFallback(
    primaryModel: string,
    contents: Content[],
    makeConfig: (model: string) => GenerateContentConfig,
    attemptMs: number,
    parent?: AbortSignal
  ) {
    const run = (model: string, signal: AbortSignal) =>
      this.genAI.models.generateContent({
        model,
        contents,
        config: { ...makeConfig(model), abortSignal: signal },
      });
    const attempt = (model: string) =>
      this.withAttemptDeadline(attemptMs, parent, (signal) => run(model, signal));
    const note = (error: unknown, model: string) => {
      tagErrorModel(error, model);
      if (isGeminiQuotaError(error)) logGeminiQuota(error, model);
      else if (isGeminiTimeoutError(error)) {
        console.error('[gemini] attempt timeout', { model, timeoutMs: attemptMs });
      } else if (isGeminiUnavailableError(error)) {
        console.error('[gemini] unavailable', { model, status: 503 });
      }
    };
    const attemptWithBusyRetry = async (model: string) => {
      try {
        return await attempt(model);
      } catch (error) {
        note(error, model);
        if (!isGeminiUnavailableError(error) || parent?.aborted) throw error;
        const wait = quotaRetryDelayMs();
        if (wait > 0) await sleep(wait);
        if (parent?.aborted) throw error;
        try {
          return await attempt(model);
        } catch (retryError) {
          note(retryError, model);
          throw retryError;
        }
      }
    };
    const retryable = (error: unknown) =>
      isGeminiQuotaError(error) || isGeminiTimeoutError(error) || isGeminiUnavailableError(error);
    try {
      return await attemptWithBusyRetry(primaryModel);
    } catch (error) {
      const fallback = fallbackModelName();
      if (parent?.aborted || !retryable(error)) throw error;
      if (fallback && fallback !== primaryModel) {
        return await attemptWithBusyRetry(fallback);
      }
      if (!isGeminiQuotaError(error)) throw error;
      const wait = quotaRetryDelayMs();
      if (wait > 0) await sleep(wait);
      if (parent?.aborted) throw error;
      try {
        return await attempt(primaryModel);
      } catch (retryError) {
        note(retryError, primaryModel);
        throw retryError;
      }
    }
  }

  async chat(message: string, options: GeminiChatOptions = {}): Promise<string> {
    const {
      tier = 'lite',
      history = [],
      systemInstruction,
      maxTokens = 2048,
      json = true,
      responseSchema,
    } = options;

    const model = modelNameForTier(tier);
    const contents: Content[] = [
      ...trimHistoryToUserStart(history),
      { role: 'user', parts: [{ text: message }] },
    ];

    const result = await this.generateWithFallback(
      model,
      contents,
      (activeModel) =>
        buildGeminiGenerateConfig({
          model: activeModel,
          maxTokens,
          temperature: 0.7,
          json,
          responseSchema,
          systemInstruction,
        }),
      geminiAttemptTimeoutMs('text')
    );
    return extractText(result);
  }

  /**
   * Chat con function calling. El modelo decide qué tools llamar; ejecutamos cada
   * una con `onToolCall` y le devolvemos el resultado, en loop, hasta que produzca
   * texto final (o se agoten las rondas). No usa responseMimeType JSON: el output
   * final es prosa en rioplatense.
   *
   * Replays the full model content (including thought signatures) and echoes
   * functionCall.id on each FunctionResponse — required by Gemini 3.x lite.
   */
  async chatWithTools(
    message: string,
    options: {
      tier?: GeminiTier;
      history?: GeminiContent[];
      systemInstruction?: string;
      functionDeclarations: GeminiFunctionDeclaration[];
      allowedToolNames?: ReadonlySet<string>;
      onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
      maxTokens?: number;
      maxRounds?: number;
      toolChoice?: GeminiToolChoice;
      /** After tools run, skip the extra generate. Confirmation is built in code. */
      stopAfterTools?: boolean;
    }
  ): Promise<{ text: string; toolsUsed: string[] }> {
    const {
      tier = 'lite',
      history = [],
      systemInstruction,
      functionDeclarations,
      allowedToolNames,
      onToolCall,
      maxTokens = 2048,
      maxRounds = 8,
      toolChoice,
      stopAfterTools = false,
    } = options;

    const model = modelNameForTier(tier);
    const makeToolConfig = (activeModel: string) =>
      buildGeminiGenerateConfig({
        model: activeModel,
        maxTokens,
        temperature: 0.3,
        systemInstruction,
        tools: functionDeclarations,
        toolChoice,
      });
    const makeFollowupConfig = (activeModel: string) =>
      buildGeminiGenerateConfig({
        model: activeModel,
        maxTokens,
        temperature: 0.3,
        systemInstruction,
        tools: functionDeclarations,
      });

    const contents: Content[] = [
      ...trimHistoryToUserStart(history),
      { role: 'user', parts: [{ text: message }] },
    ];

    const attemptMs = geminiAttemptTimeoutMs('text');
    return this.withDeadline(toolsLoopTimeoutMs(), async (signal) => {
      const toolsUsed: string[] = [];
      let result = await this.generateWithFallback(model, contents, makeToolConfig, attemptMs, signal);

      for (let round = 0; round < maxRounds; round++) {
        signal.throwIfAborted();
        const calls = result.functionCalls;
        if (!calls || calls.length === 0) break;

        const modelContent = modelContentFromResponse(result);
        if (modelContent) contents.push(modelContent);

        const responseParts: Part[] = [];
        for (const call of calls) {
          signal.throwIfAborted();
          const name = call.name || '';
          toolsUsed.push(name);
          let toolResult: Record<string, unknown>;
          if (!name || (allowedToolNames && !allowedToolNames.has(name))) {
            toolResult = { error: 'Herramienta no permitida.' };
          } else {
            try {
              toolResult = await onToolCall(name, normalizeRegistryToolArgs(name, coerceToolArgs(call.args)));
            } catch (e) {
              if (e instanceof AmbiguousFinancialMutationError) throw e;
              console.error('[gemini] tool error', name, summarizeGeminiError(e, model));
              toolResult = { error: 'No pude completar esa acción.' };
            }
          }
          responseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name,
              response: toolResult ?? {},
            },
          });
        }

        contents.push({ role: 'user', parts: responseParts });
        if (stopAfterTools) {
          return { text: '', toolsUsed };
        }
        signal.throwIfAborted();
        result = await this.generateWithFallback(model, contents, makeFollowupConfig, attemptMs, signal);
      }

      const leftover = result.functionCalls;
      if (leftover && leftover.length > 0) {
        return {
          text: 'No pude terminar de procesar el pedido. ¿Lo reintentamos en partes más chicas?',
          toolsUsed,
        };
      }

      return { text: extractText(result), toolsUsed };
    });
  }

  async chatWithImage(
    message: string,
    imageBase64: string,
    mimeType: string,
    options: Omit<GeminiChatOptions, 'tier'> & { json?: boolean } = {}
  ): Promise<string> {
    const {
      history = [],
      systemInstruction,
      maxTokens = 2048,
      json = true,
      responseSchema,
    } = options;

    const model = liteModelName();
    const contents: Content[] = [
      ...trimHistoryToUserStart(history),
      {
        role: 'user',
        parts: [
          { text: message },
          { inlineData: { mimeType, data: imageBase64 } },
        ],
      },
    ];

    const result = await this.generateWithFallback(
      model,
      contents,
      (activeModel) =>
        buildGeminiGenerateConfig({
          model: activeModel,
          maxTokens,
          temperature: 0.7,
          json,
          responseSchema: json ? responseSchema ?? { type: 'object' } : undefined,
          systemInstruction,
        }),
      geminiAttemptTimeoutMs('media')
    );
    return extractText(result);
  }

  shouldUseLiteTier(message: string, hasMedia: boolean): boolean {
    return getTierForRequest(message, hasMedia) === 'lite';
  }

  getTierForRequest(message: string, hasMedia: boolean): GeminiTier {
    return getTierForRequest(message, hasMedia);
  }
}

export function createGeminiClient(apiKey: string): GeminiClient {
  return new GeminiClient(apiKey);
}

/**
 * Resolves API key: user row first, then server env (hosting default).
 */
export async function getGeminiForUser(userId: string): Promise<GeminiClient> {
  const { getUserGeminiApiKey } = await import('@/lib/secrets/user-secrets');
  let fromStore = '';
  try {
    fromStore = (await getUserGeminiApiKey(userId))?.trim() || '';
  } catch {
    fromStore = '';
  }

  const key =
    fromStore ||
    (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) ||
    '';

  if (!key) {
    throw new GeminiMissingKeyError();
  }

  return createGeminiClient(key);
}
