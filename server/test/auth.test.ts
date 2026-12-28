import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import { extractTokenFromRequest, safeCompareToken, verifyRequestAuth } from '../src/auth.js';
import type { AppConfig } from '../src/types.js';

function fakeReq(headers: Record<string, string>, url = '/api/status', ip = '10.0.0.1'): IncomingMessage {
  return {
    headers,
    url,
    socket: { remoteAddress: ip }
  } as unknown as IncomingMessage;
}

const dummyConfig = {
  accessToken: 'super-secret-token-1234567890'
} as AppConfig;

describe('auth', () => {
  it('compares tokens safely in constant time', () => {
    assert.equal(safeCompareToken('abc123', 'abc123'), true);
    assert.equal(safeCompareToken('abc124', 'abc123'), false);
    assert.equal(safeCompareToken('short', 'longer-token'), false);
    assert.equal(safeCompareToken(null, 'abc123'), false);
  });

  it('extracts tokens from Bearer header, custom header, cookie, and query string', () => {
    assert.equal(
      extractTokenFromRequest(fakeReq({ authorization: 'Bearer tok-1' })),
      'tok-1'
    );
    assert.equal(
      extractTokenFromRequest(fakeReq({ 'x-bridge-token': 'tok-2' })),
      'tok-2'
    );
    assert.equal(
      extractTokenFromRequest(fakeReq({ cookie: 'foo=bar; bridge_token=tok-3' })),
      'tok-3'
    );
    assert.equal(
      extractTokenFromRequest(fakeReq({}, '/ws?token=tok-4')),
      'tok-4'
    );
  });

  it('accepts valid tokens and rate-limits repeated invalid attempts', () => {
    const okRes = verifyRequestAuth(
      fakeReq({ authorization: `Bearer ${dummyConfig.accessToken}` }, '/api/status', '192.0.2.10'),
      dummyConfig
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 200);

    const attackerIp = '192.0.2.99';
    let lastStatus = 0;
    for (let i = 0; i < 21; i += 1) {
      const res = verifyRequestAuth(
        fakeReq({ authorization: 'Bearer wrong' }, '/api/status', attackerIp),
        dummyConfig
      );
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
  });
});
