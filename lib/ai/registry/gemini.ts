import type { ZodTypeAny } from 'zod';
import {
  ZodArray,
  ZodBoolean,
  ZodDefault,
  ZodEffects,
  ZodEnum,
  ZodLazy,
  ZodLiteral,
  ZodNullable,
  ZodNumber,
  ZodObject,
  ZodOptional,
  ZodString,
  ZodUnion,
} from 'zod';
import { TOOL_CATALOG } from './catalog';

export type GeminiJsonSchema = Record<string, unknown>;

export type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parametersJsonSchema?: GeminiJsonSchema;
};

function unwrap(schema: ZodTypeAny): ZodTypeAny {
  let current: ZodTypeAny = schema;
  for (let i = 0; i < 8; i += 1) {
    if (current instanceof ZodOptional || current instanceof ZodNullable || current instanceof ZodDefault) {
      current = current._def.innerType as ZodTypeAny;
      continue;
    }
    if (current instanceof ZodEffects) {
      current = current._def.schema as ZodTypeAny;
      continue;
    }
    if (current instanceof ZodLazy) {
      current = current._def.getter() as ZodTypeAny;
      continue;
    }
    break;
  }
  return current;
}

function isOptionalParam(schema: ZodTypeAny): boolean {
  return (
    schema instanceof ZodOptional ||
    schema instanceof ZodDefault ||
    schema instanceof ZodNullable
  );
}

function isIntNumber(schema: ZodNumber): boolean {
  const checks = (schema._def as { checks?: Array<{ kind?: string }> }).checks ?? [];
  return checks.some((check) => check.kind === 'int');
}

/**
 * JSON Schema for Gemini function parameters.
 * Avoids the old SDK `format: "enum"` and empty `properties: {}` objects that
 * 400 on gemini-3.x-flash-lite. Nullable fields are advertised as their inner
 * type (they stay optional) so we never send `anyOf: [..., {type:null}]`.
 */
export function zodToGeminiJsonSchema(schema: ZodTypeAny): GeminiJsonSchema | undefined {
  const inner = unwrap(schema);
  if (inner instanceof ZodString) {
    return { type: 'string' };
  }
  if (inner instanceof ZodNumber) {
    return { type: isIntNumber(inner) ? 'integer' : 'number' };
  }
  if (inner instanceof ZodBoolean) {
    return { type: 'boolean' };
  }
  if (inner instanceof ZodEnum) {
    return { type: 'string', enum: inner._def.values as string[] };
  }
  if (inner instanceof ZodLiteral) {
    const value = inner._def.value;
    const literalType =
      typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
    return { type: literalType, enum: [value] };
  }
  if (inner instanceof ZodArray) {
    const items = zodToGeminiJsonSchema(inner._def.type as ZodTypeAny) ?? { type: 'object' };
    return { type: 'array', items };
  }
  if (inner instanceof ZodUnion) {
    return zodToGeminiJsonSchema((inner._def.options as ZodTypeAny[])[0]);
  }
  if (inner instanceof ZodObject) {
    const shape = inner._def.shape() as Record<string, ZodTypeAny>;
    const properties: Record<string, GeminiJsonSchema> = {};
    const required: string[] = [];
    for (const [key, child] of Object.entries(shape)) {
      const node = zodToGeminiJsonSchema(child);
      if (!node) continue;
      properties[key] = node;
      if (!isOptionalParam(child)) required.push(key);
    }
    if (Object.keys(properties).length === 0) return undefined;
    const obj: GeminiJsonSchema = { type: 'object', properties, additionalProperties: false };
    if (required.length) obj.required = required;
    return obj;
  }
  return undefined;
}

export function registryToolToGemini(name: string): GeminiFunctionDeclaration {
  const tool = TOOL_CATALOG.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown registry tool: ${name}`);
  const parametersJsonSchema = zodToGeminiJsonSchema(tool.schema);
  return {
    name: tool.name,
    description: tool.description,
    ...(parametersJsonSchema ? { parametersJsonSchema } : {}),
  };
}

export function geminiFunctionDeclarations(): GeminiFunctionDeclaration[] {
  return TOOL_CATALOG.map((tool) => registryToolToGemini(tool.name));
}
