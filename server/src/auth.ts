import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppConfig } from './types.js';

interface FailureRecord {
  count: number;
  resetAt: number;
}

const failuresByIp = new Map<string, FailureRecord>();
const MAX_FAILURES = 20;
const WINDOW_MS = 5 * 60 * 1000;

export function getClientIp(req: IncomingMessage): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip: string): boolean {
  const rec = failuresByIp.get(ip);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    failuresByIp.delete(ip);
    return false;
  }
  return rec.count >= MAX_FAILURES;
}

function recordFailure(ip: string): void {
  const now = Date.now();
  const rec = failuresByIp.get(ip);
  if (!rec || now > rec.resetAt) {
    failuresByIp.set(ip, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

function clearFailures(ip: string): void {
  failuresByIp.delete(ip);
}

export function safeCompareToken(provided: string | null | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractTokenFromRequest(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }

  const headerToken = req.headers['x-bridge-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  // Cookie fallback
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    for (const pair of cookieHeader.split(';')) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      if (key === 'bridge_token' && val) {
        return decodeURIComponent(val);
      }
    }
  }

  // Query param (for WebSocket upgrade or initial QR load)
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const qToken = url.searchParams.get('token');
    if (qToken) return qToken.trim();
  } catch {
    // ignore
  }

  return null;
}

export function verifyRequestAuth(req: IncomingMessage, config: AppConfig): { ok: boolean; status: number; error?: string } {
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    return { ok: false, status: 429, error: 'Too many failed auth attempts. Please wait a few minutes.' };
  }
  const provided = extractTokenFromRequest(req);
  if (safeCompareToken(provided, config.accessToken)) {
    clearFailures(ip);
    return { ok: true, status: 200 };
  }
  recordFailure(ip);
  return { ok: false, status: 401, error: 'Unauthorized: invalid or missing access token.' };
}

export function sendUnauthorized(res: ServerResponse, status = 401, error = 'Unauthorized'): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error }));
}
