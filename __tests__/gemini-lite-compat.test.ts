import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiClient,
  RECEIPT_RESPONSE_SCHEMA,
  buildGeminiGenerateConfig,
  geminiAttemptTimeoutMs,
  geminiQuotaUserReply,
  inspectGeminiQuota,
  isGeminiQuotaError,
  isGeminiTimeoutError,
  isGeminiUnavailableError,
  summarizeGeminiError,
} from '@/lib/ai/gemini';
import { geminiFunctionDeclarations } from '@/lib/ai/registry/gemini';

const sdkResponse = (parts: unknown[], extras: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', ...extras }],
  }));

function requestBodies(): unknown[] {
  return vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit)?.body ?? '{}')));
}

function blob(value: unknown): string {
  return JSON.stringify(value);
}

describe('cheap Gemini model request config', () => {
  it('omits temperature on Gemini 3.x and sets MINIMAL thinking', () => {
    for (const model of ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']) {
      const config = buildGeminiGenerateConfig({ model, maxTokens: 2048, temperature: 0.3, tools: [] });
      expect(config.temperature).toBeUndefined();
      expect(config.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL', includeThoughts: false });
      expect(config.thinkingConfig?.thinkingLevel).toBe('MINIMAL');
      expect(config.automaticFunctionCalling).toEqual({ disable: true });
    }
  });

  it('sends functionCallingConfig ANY on write intents so lite models must call a tool', () => {
    const config = buildGeminiGenerateConfig({
      model: 'gemini-2.5-flash-lite',
      maxTokens: 2048,
      temperature: 0.3,
      tools: geminiFunctionDeclarations(),
      toolChoice: { mode: 'ANY', allowedFunctionNames: ['create_transaction'] },
    });
    expect(config.toolConfig).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['create_transaction'] },
    });
  });

  it('keeps temperature on 2.5-flash-lite and disables thinking so tool rounds are not truncated', () => {
    const config = buildGeminiGenerateConfig({
      model: 'gemini-2.5-flash-lite',
      maxTokens: 2048,
      temperature: 0.3,
    });
    expect(config.temperature).toBe(0.3);
    expect(config.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('does not disable thinking on default 2.5-flash', () => {
    const config = buildGeminiGenerateConfig({
      model: 'gemini-2.5-flash',
      maxTokens: 2048,
      temperature: 0.7,
    });
    expect(config.temperature).toBe(0.7);
    expect(config.thinkingConfig).toBeUndefined();
  });

  it('sends JSON mime type plus a schema so 3.1-flash-lite photo extraction does not 400', () => {
    const config = buildGeminiGenerateConfig({
      model: 'gemini-3.1-flash-lite',
      maxTokens: 1024,
      json: true,
      responseSchema: RECEIPT_RESPONSE_SCHEMA,
    });
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseJsonSchema).toEqual(RECEIPT_RESPONSE_SCHEMA);
  });
});

describe('Gemini function declarations for lite models', () => {
  const declarations = geminiFunctionDeclarations();

  it('omits parameters on empty read tools', () => {
    for (const name of ['get_budget_status', 'get_portfolio', 'get_net_worth', 'get_accounts', 'get_quotes', 'list_recurring']) {
      const decl = declarations.find((item) => item.name === name);
      expect(decl, name).toBeTruthy();
      expect(decl?.parametersJsonSchema).toBeUndefined();
    }
  });

  it('advertises enums without format:enum and forbids extra properties', () => {
    const create = declarations.find((item) => item.name === 'create_transaction');
    const schema = create?.parametersJsonSchema as {
      type: string;
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, { type?: string; enum?: string[]; format?: string }>;
    };
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(expect.arrayContaining(['type', 'amount']));
    expect(schema.properties.type).toEqual({ type: 'string', enum: ['expense', 'income', 'transfer'] });
    expect(schema.properties.type.format).toBeUndefined();
    expect(blob(schema)).not.toContain('"format":"enum"');
    expect(blob(schema)).not.toContain('{type:null}');
    expect(blob(schema)).not.toMatch(/"type":"null"/);
  });
});

describe('summarizeGeminiError', () => {
  it('keeps Google status/model and strips URLs and API keys', () => {
    const error = Object.assign(
      new Error('[400 Bad Request] https://generativelanguage.googleapis.com/v1beta/models/x?key=AIzaSySecret12 Function call is missing a thought_signature'),
      { status: 400, model: 'gemini-3.5-flash-lite' }
    );
    const summary = summarizeGeminiError(error);
    expect(summary).toEqual({
      message: expect.stringMatching(/thought_signature/i),
      status: 400,
      model: 'gemini-3.5-flash-lite',
    });
    expect(summary.message).not.toContain('AIza');
    expect(summary.message).not.toContain('http');
  });

  it('does not forward arbitrary Error.message that may contain user text or tokens', () => {
    const summary = summarizeGeminiError(new Error('cnf10-error-private-canary secret-token user-text'));
    expect(summary.message).toBe('provider_error');
    expect(summary.message).not.toContain('canary');
    expect(summary.status).toBeNull();
  });

  it('walks Error.cause so wrapped 429s still show RESOURCE_EXHAUSTED', () => {
    const inner = Object.assign(new Error('[429 Too Many Requests] RESOURCE_EXHAUSTED'), {
      status: 429,
      model: 'gemini-2.5-flash-lite',
    });
    const wrapped = Object.assign(new Error('No se pudo confirmar el resultado.'), {
      name: 'AmbiguousPlanWorkError',
      cause: inner,
    });
    const summary = summarizeGeminiError(wrapped);
    expect(summary.status).toBe(429);
    expect(summary.message).toMatch(/RESOURCE_EXHAUSTED/);
    expect(summary.model).toBe('gemini-2.5-flash-lite');
  });

  it('detects AbortError timeouts', () => {
    expect(isGeminiTimeoutError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(true);
    expect(isGeminiTimeoutError(new Error('account 404 not found'))).toBe(false);
  });
});

describe('Gemini 503 UNAVAILABLE', () => {
  it('detects high-demand 503 payloads', () => {
    const error = Object.assign(
      new Error(
        'UNAVAILABLE: {"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'
      ),
      { status: 503, model: 'gemini-3.5-flash-lite' }
    );
    expect(isGeminiUnavailableError(error)).toBe(true);
    expect(isGeminiQuotaError(error)).toBe(false);
    expect(isGeminiTimeoutError(error)).toBe(false);
  });
});

describe('Gemini 429 quota inspection', () => {
  const dayPayload = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [{
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{
          quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
          quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
          quotaDimensions: { location: 'global', model: 'gemini-2.5-flash-lite' },
          quotaValue: '20',
        }],
      }],
    },
  });
  const minutePayload = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [{
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{
          quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
          quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
          quotaDimensions: { location: 'global', model: 'gemini-2.5-flash-lite' },
          quotaValue: '10',
        }],
      }],
    },
  });

  it('reads PerDay vs PerMinute quotaId from the 429 body', () => {
    const day = inspectGeminiQuota(Object.assign(new Error(dayPayload), { status: 429 }));
    expect(day).toMatchObject({
      window: 'day',
      quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
      model: 'gemini-2.5-flash-lite',
      quotaValue: '20',
    });
    expect(geminiQuotaUserReply(Object.assign(new Error(dayPayload), { status: 429 }))).toMatch(/por hoy/);

    const minute = inspectGeminiQuota(Object.assign(new Error(minutePayload), { status: 429 }));
    expect(minute.window).toBe('minute');
    expect(minute.quotaId).toBe('GenerateRequestsPerMinutePerProjectPerModel-FreeTier');
    expect(geminiQuotaUserReply(Object.assign(new Error(minutePayload), { status: 429 }))).toMatch(/este minuto/);
  });
});

describe('GeminiClient tool loop on @google/genai', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_MODEL_FULL', 'gemini-3.5-flash-lite');
    vi.stubEnv('GEMINI_MODEL_LITE', 'gemini-3.5-flash-lite');
    vi.stubEnv('GEMINI_TIMEOUT_MS', '500');
    vi.stubEnv('GEMINI_MEDIA_TIMEOUT_MS', '40');
    vi.stubEnv('GEMINI_QUOTA_RETRY_MS', '0');
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('replays thought signatures and function call ids on the tool-response turn', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(sdkResponse([{
        thoughtSignature: 'sig-lite-1',
        functionCall: { id: 'call-1', name: 'create_transaction', args: { type: 'expense', amount: '80' } },
      }]))
      .mockResolvedValueOnce(sdkResponse([{ text: 'Listo, lo registré.' }]));

    const onToolCall = vi.fn().mockResolvedValue({ success: true });
    const result = await new GeminiClient('isolated-test-key').chatWithTools('sí', {
      functionDeclarations: geminiFunctionDeclarations(),
      onToolCall,
    });

    expect(onToolCall).toHaveBeenCalledWith('create_transaction', { type: 'expense', amount: 80 });
    expect(result.text).toMatch(/Listo/);
    expect(fetch).toHaveBeenCalledTimes(2);
    const second = blob(requestBodies()[1]);
    expect(second).toMatch(/thoughtSignature|thought_signature/);
    expect(second).toContain('sig-lite-1');
    expect(second).toContain('call-1');
    expect(second).toMatch(/functionResponse|function_response/);
  });

  it('photo or voice chatWithImage makes exactly one generateContent call', async () => {
    vi.mocked(fetch).mockResolvedValue(sdkResponse([{ text: 'ok' }]));
    const text = await new GeminiClient('isolated-test-key').chatWithImage(
      'ticket',
      'ZmFrZQ==',
      'image/jpeg',
      { json: false }
    );
    expect(text).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives photo/voice 25s per attempt by default', () => {
    vi.unstubAllEnvs();
    expect(geminiAttemptTimeoutMs('media')).toBe(25_000);
    expect(geminiAttemptTimeoutMs('text')).toBe(20_000);
    vi.stubEnv('GEMINI_MODEL_FULL', 'gemini-3.5-flash-lite');
    vi.stubEnv('GEMINI_MODEL_LITE', 'gemini-3.5-flash-lite');
    vi.stubEnv('GEMINI_TIMEOUT_MS', '500');
    vi.stubEnv('GEMINI_MEDIA_TIMEOUT_MS', '40');
    vi.stubEnv('GEMINI_QUOTA_RETRY_MS', '0');
  });

  it('falls back after a primary timeout on a fresh abort signal', async () => {
    vi.stubEnv('GEMINI_MODEL_LITE', 'gemini-2.5-flash-lite');
    vi.stubEnv('GEMINI_MODEL_FALLBACK', 'gemini-3.5-flash-lite');
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const signal = options?.signal as AbortSignal;
      signals.push(signal);
      if (signals.length === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      return sdkResponse([{ text: 'ok' }]);
    });

    const text = await new GeminiClient('isolated-test-key').chatWithImage(
      'ticket',
      'ZmFrZQ==',
      'audio/ogg',
      { json: false }
    );
    expect(text).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('gemini-2.5-flash-lite');
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain('gemini-3.5-flash-lite');
  });

  it('retries a 503 on the fallback model after a daily 429', async () => {
    vi.stubEnv('GEMINI_MODEL_LITE', 'gemini-2.5-flash-lite');
    vi.stubEnv('GEMINI_MODEL_FALLBACK', 'gemini-3.5-flash-lite');
    const busy = new Response(
      JSON.stringify({
        error: {
          code: 503,
          message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
          status: 'UNAVAILABLE',
        },
      }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED', status: 'RESOURCE_EXHAUSTED', code: 429 } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(busy)
      .mockResolvedValueOnce(sdkResponse([{ text: '{"found":true,"amount":27200}' }]));

    const text = await new GeminiClient('isolated-test-key').chatWithImage(
      'ticket',
      'ZmFrZQ==',
      'image/jpeg',
      { json: false }
    );
    expect(text).toContain('27200');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('gemini-2.5-flash-lite');
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain('gemini-3.5-flash-lite');
    expect(String(vi.mocked(fetch).mock.calls[2][0])).toContain('gemini-3.5-flash-lite');
  });

  it('falls back once to GEMINI_MODEL_FALLBACK after a 429', async () => {
    vi.stubEnv('GEMINI_MODEL_LITE', 'gemini-2.5-flash-lite');
    vi.stubEnv('GEMINI_MODEL_FALLBACK', 'gemini-3.5-flash-lite');
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED', status: 'RESOURCE_EXHAUSTED', code: 429 } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(sdkResponse([{ text: 'ok' }]));

    const text = await new GeminiClient('isolated-test-key').chat('hola', { json: false, tier: 'lite' });
    expect(text).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('gemini-2.5-flash-lite');
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain('gemini-3.5-flash-lite');
  });

  it('retries generateContent once on HTTP 429', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED', status: 'RESOURCE_EXHAUSTED', code: 429 } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(sdkResponse([{ text: 'ok' }]));

    const text = await new GeminiClient('isolated-test-key').chat('hola', { json: false });
    expect(text).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('skips the follow-up generate when stopAfterTools is set', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(sdkResponse([{
      functionCall: { id: 'call-1', name: 'create_transaction', args: { type: 'expense', amount: 80 } },
    }]));

    const onToolCall = vi.fn().mockResolvedValue({ success: true });
    const result = await new GeminiClient('isolated-test-key').chatWithTools('gasté 80', {
      functionDeclarations: geminiFunctionDeclarations(),
      onToolCall,
      stopAfterTools: true,
    });

    expect(onToolCall).toHaveBeenCalledOnce();
    expect(result.toolsUsed).toEqual(['create_transaction']);
    expect(result.text).toBe('');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends a receipt JSON schema on photo extraction', async () => {
    vi.mocked(fetch).mockResolvedValue(sdkResponse([{ text: '{"found":true,"amount":1}' }]));
    await new GeminiClient('isolated-test-key').chatWithImage('ticket', 'ZmFrZQ==', 'image/jpeg', {
      responseSchema: RECEIPT_RESPONSE_SCHEMA,
    });
    const body = blob(requestBodies()[0]);
    expect(body).toContain('application/json');
    expect(body).toContain('"found"');
    expect(body).not.toMatch(/"temperature"\s*:\s*0\.7/);
  });
});
