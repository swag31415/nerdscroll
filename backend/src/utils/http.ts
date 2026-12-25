import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** An expected failure with a stable machine-readable code. */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export function invalid(message: string) {
  return new ApiError(400, 'INVALID_INPUT', message);
}

export type JsonObject = Record<string, unknown>;

export async function readJson(c: Context): Promise<JsonObject> {
  const type = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json');
  }
  let body: unknown;
  try {
    body = JSON.parse(await c.req.text());
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiError(400, 'INVALID_JSON', 'Body is not valid JSON');
    throw error;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('Body must be a JSON object');
  }
  return body as JsonObject;
}

export function stringField(body: JsonObject, name: string, options: { min?: number; max: number; optional?: boolean }) {
  const value = body[name];
  if (value === undefined && options.optional) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const text = value.trim();
  const min = options.optional ? 0 : options.min ?? 1;
  if (text.length < min || text.length > options.max) {
    throw invalid(`${name} must be ${min}-${options.max} characters`);
  }
  return text;
}

/** A display name on one line, or null when empty. */
export function nameField(body: JsonObject, optional: boolean) {
  const { name } = body;
  if (typeof name !== 'string') {
    if (optional && (name === undefined || name === null)) return null;
    throw invalid('name must be a string');
  }
  const text = name.normalize('NFC').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  if (text.length > 60) throw invalid('name must be at most 60 characters');
  return text || null;
}

export function numberField(body: JsonObject, name: string, min: number, max: number) {
  const value = body[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalid(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

/** Integers outside 1..30 are clamped; anything that is not an integer is a 400. */
export function countParam(c: Context, fallback: number, max = 30) {
  const raw = c.req.query('count');
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d{1,9}$/.test(raw)) throw invalid('count must be an integer');
  return Math.min(max, Math.max(1, Number(raw)));
}

export function encodeCursor(parts: Array<string | number>) {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

export function decodeCursor(cursor: string, types: Array<'string' | 'number'>): Array<string | number> {
  try {
    const parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      cursor.length <= 300 && Array.isArray(parts) && parts.length === types.length &&
      parts.every((part, index) => typeof part === types[index] && (typeof part === 'string' || (Number.isSafeInteger(part) && part >= 0)))
    ) {
      return parts;
    }
  } catch {
    // Fall through to the shared error.
  }
  throw new ApiError(400, 'INVALID_CURSOR', 'cursor is not valid');
}
