import { timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

/** Default cap for an HTTP request body: 10 MiB. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** Alias for {@link MAX_BODY_BYTES}. */
export const DEFAULT_MAX_BODY_BYTES = MAX_BODY_BYTES;

/** Raised when a request body exceeds the configured size cap. */
export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;

  constructor(maxBytes: number) {
    super(`Request body exceeds the maximum size of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Parses the optional `ACTUAL_MCP_MAX_BODY_BYTES` override. An unset,
 * invalid, or non-positive value falls back to {@link MAX_BODY_BYTES} so a
 * typo cannot disable the cap.
 */
export function getMaxBodyBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.ACTUAL_MCP_MAX_BODY_BYTES?.trim();
  if (!raw) {
    return MAX_BODY_BYTES;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return MAX_BODY_BYTES;
  }
  return parsed;
}

/**
 * Returns the HTTP bearer token from `ACTUAL_MCP_HTTP_TOKEN`.
 *
 * HTTP mode fails closed: without a token the server refuses to start,
 * because an unauthenticated HTTP transport would give anyone who can reach
 * the port full read/write access to the budget.
 */
export function requireHttpToken(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const token = env.ACTUAL_MCP_HTTP_TOKEN?.trim();
  if (!token) {
    throw new Error(
      'ACTUAL_MCP_HTTP_TOKEN is required when HTTP mode is enabled ' +
        '(--http-port or ACTUAL_MCP_HTTP_PORT): refusing to start an ' +
        'unauthenticated HTTP MCP server. Set ACTUAL_MCP_HTTP_TOKEN to a ' +
        'secret bearer token and send it as "Authorization: Bearer <token>".',
    );
  }
  return token;
}

/**
 * Constant-time check of an `Authorization` header against the expected
 * bearer token. The scheme is case-insensitive; a missing header, a
 * non-Bearer scheme, or a length mismatch is rejected without letting
 * `timingSafeEqual` throw.
 */
export function isValidBearerToken(
  authorization: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (!authorization || typeof authorization !== 'string' || !expectedToken) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match) {
    return false;
  }
  const provided = Buffer.from(match[1].trim(), 'utf-8');
  const expected = Buffer.from(expectedToken, 'utf-8');
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

/**
 * Reads a request body, rejecting with {@link PayloadTooLargeError} as soon
 * as more than `maxBytes` have been received (or when a declared
 * `Content-Length` already exceeds the cap) instead of buffering unbounded
 * input.
 */
export function readBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf-8'));
      }
    });
    req.on('error', error => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}
