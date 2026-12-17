import type http from 'node:http';
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_BODY_BYTES,
  getMaxBodyBytes,
  isValidBearerToken,
  MAX_BODY_BYTES,
  PayloadTooLargeError,
  readBody,
  requireHttpToken,
} from './http-auth';

function fakeRequest(
  chunks: Buffer[],
  headers: Record<string, string> = {},
): http.IncomingMessage {
  const req = Readable.from(chunks) as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = headers;
  return req;
}

describe('HTTP bearer token config', () => {
  it('refuses to start HTTP mode without ACTUAL_MCP_HTTP_TOKEN', () => {
    expect(() => requireHttpToken({})).toThrow(/ACTUAL_MCP_HTTP_TOKEN/);
    expect(() => requireHttpToken({ ACTUAL_MCP_HTTP_TOKEN: '' })).toThrow(
      /ACTUAL_MCP_HTTP_TOKEN/,
    );
    expect(() => requireHttpToken({ ACTUAL_MCP_HTTP_TOKEN: '   ' })).toThrow(
      /ACTUAL_MCP_HTTP_TOKEN/,
    );
  });

  it('returns the configured token', () => {
    expect(requireHttpToken({ ACTUAL_MCP_HTTP_TOKEN: 's3cret' })).toBe(
      's3cret',
    );
  });
});

describe('isValidBearerToken', () => {
  const token = 's3cret-token';

  it('accepts the correct bearer token', () => {
    expect(isValidBearerToken(`Bearer ${token}`, token)).toBe(true);
    expect(isValidBearerToken(`bearer ${token}`, token)).toBe(true);
  });

  it('rejects missing, malformed, and wrong tokens', () => {
    expect(isValidBearerToken(undefined, token)).toBe(false);
    expect(isValidBearerToken('', token)).toBe(false);
    expect(isValidBearerToken(token, token)).toBe(false);
    expect(isValidBearerToken('Bearer wrong-token', token)).toBe(false);
    expect(isValidBearerToken('Bearer s3cret-tokex', token)).toBe(false);
    expect(isValidBearerToken(`Bearer ${token}`, '')).toBe(false);
  });

  it('does not throw on a different-length token', () => {
    expect(() => isValidBearerToken('Bearer x', token)).not.toThrow();
    expect(isValidBearerToken('Bearer x', token)).toBe(false);
  });
});

describe('getMaxBodyBytes', () => {
  it('defaults to 10 MiB', () => {
    expect(MAX_BODY_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_MAX_BODY_BYTES).toBe(MAX_BODY_BYTES);
    expect(getMaxBodyBytes({})).toBe(MAX_BODY_BYTES);
  });

  it('honours a valid override', () => {
    expect(getMaxBodyBytes({ ACTUAL_MCP_MAX_BODY_BYTES: '1024' })).toBe(1024);
  });

  it('falls back to the default for invalid values', () => {
    expect(getMaxBodyBytes({ ACTUAL_MCP_MAX_BODY_BYTES: 'nope' })).toBe(
      MAX_BODY_BYTES,
    );
    expect(getMaxBodyBytes({ ACTUAL_MCP_MAX_BODY_BYTES: '-1' })).toBe(
      MAX_BODY_BYTES,
    );
    expect(getMaxBodyBytes({ ACTUAL_MCP_MAX_BODY_BYTES: '0' })).toBe(
      MAX_BODY_BYTES,
    );
  });
});

describe('readBody size cap', () => {
  it('reads a body within the cap', async () => {
    const body = await readBody(
      fakeRequest([Buffer.from('hello '), Buffer.from('world')]),
      1024,
    );
    expect(body).toBe('hello world');
  });

  it('rejects a streamed body over the cap with a 413 error', async () => {
    await expect(
      readBody(
        fakeRequest([Buffer.alloc(600), Buffer.alloc(600)]),
        1000,
      ),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(
      readBody(fakeRequest([Buffer.alloc(2000)]), 1000),
    ).rejects.toMatchObject({ statusCode: 413 });
  });

  it('rejects a declared Content-Length over the cap', async () => {
    await expect(
      readBody(fakeRequest([], { 'content-length': '99999' }), 1000),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
  });
});
