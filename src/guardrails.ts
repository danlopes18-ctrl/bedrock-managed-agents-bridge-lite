import { AsyncLocalStorage } from 'node:async_hooks';
import net from 'node:net';
import { StorageNotReadyError } from '@anthropic-ai/sdk/resources/shared';

export const MAX_TOOL_OUTPUT_CHARS = 30_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const HARD_MAX_TOOL_TIMEOUT_MS = 295_000;

const heldSemaphores = new AsyncLocalStorage<ReadonlySet<AsyncSemaphore>>();

export class ConfigurationError extends Error {
  readonly code = 'CONFIGURATION_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED';
  readonly targetUrl: string;
  constructor(message: string, targetUrl: string) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.targetUrl = targetUrl;
  }
}

export function validateMaxConcurrentCalls(value: number | null | undefined): number | null {
  if (value === undefined) return 1;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`maxConcurrentCalls must be an integer >= 1 or null (got ${String(value)})`);
  }
  return value;
}

export class AsyncSemaphore {
  readonly limit: number | null;
  private active = 0;
  private peak = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (err: unknown) => void; cleanup: () => void }> = [];

  constructor(limit: number | null) {
    this.limit = validateMaxConcurrentCalls(limit);
  }

  get maxObservedConcurrency(): number {
    return this.peak;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
    if (signal?.aborted) throw toAbortError(signal.reason);

    const currentHeld = heldSemaphores.getStore();
    if (currentHeld?.has(this)) {
      return await fn();
    }

    if (this.limit !== null && this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          resolve: () => {
            entry.cleanup();
            resolve();
          },
          reject: (err: unknown) => {
            entry.cleanup();
            reject(err);
          },
          cleanup: () => {
            if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          },
        };
        const onAbort = signal
          ? () => {
              const idx = this.waiters.indexOf(entry);
              if (idx >= 0) this.waiters.splice(idx, 1);
              entry.reject(toAbortError(signal.reason));
            }
          : null;
        if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(entry);
      });

      if (signal?.aborted) {
        const next = this.waiters.shift();
        if (next) next.resolve();
        else this.active--;
        throw toAbortError(signal.reason);
      }
    } else {
      this.active++;
      this.peak = Math.max(this.peak, this.active);
    }

    const nextHeld = new Set(currentHeld);
    nextHeld.add(this);
    try {
      return await heldSemaphores.run(nextHeld, fn);
    } finally {
      const next = this.waiters.shift();
      if (next) {
        next.resolve();
      } else {
        this.active--;
      }
    }
  }
}

export interface StorageNotReadyRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  signal?: AbortSignal | null;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

export function isStorageNotReadyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof StorageNotReadyError) return true;
  const candidate = error as {
    status?: unknown;
    errorCode?: unknown;
    details?: { error_code?: unknown } | null;
    message?: unknown;
  };
  if (candidate.status !== 503) return false;
  return (
    candidate.errorCode === 'storage_not_ready' ||
    candidate.details?.error_code === 'storage_not_ready' ||
    (typeof candidate.message === 'string' && candidate.message.includes('storage_not_ready'))
  );
}

export async function withStorageNotReadyRetry<T>(
  operation: () => Promise<T>,
  options: StorageNotReadyRetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const jitterRatio = options.jitterRatio ?? 0.5;

  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) throw toAbortError(options.signal.reason);
    try {
      return await operation();
    } catch (error) {
      if (!isStorageNotReadyError(error) || attempt >= maxRetries) throw error;
      const exp = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      const delayMs = Math.round(exp * (1 - jitterRatio + jitterRatio * Math.random()));
      attempt++;
      options.onRetry?.({ attempt, delayMs, error });
      await abortableSleep(delayMs, options.signal);
    }
  }
}

export function truncateToolOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n...[truncated ${text.length - maxChars} chars; max ${maxChars}]`;
  let cut = Math.max(0, maxChars - suffix.length);
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  const out = `${text.slice(0, cut)}\n...[truncated ${text.length - cut} chars; max ${maxChars}]`;
  return out.length <= maxChars ? out : out.slice(0, maxChars);
}

export function createToolTimeoutSignal(timeoutMs: number, parentSignal?: AbortSignal | null): AbortSignal {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs >= 300_000) {
    throw new RangeError(`timeoutMs must be > 0 and < 300000ms (got ${timeoutMs})`);
  }
  const timer = AbortSignal.timeout(Math.min(Math.floor(timeoutMs), HARD_MAX_TOOL_TIMEOUT_MS));
  return parentSignal ? AbortSignal.any([parentSignal, timer]) : timer;
}

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isPrivateIpv4(ip: string): boolean {
  const nums = ip.split('.').map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const g1 = ((octets[0]! << 8) | octets[1]!).toString(16);
    const g2 = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${g1}:${g2}`;
  }

  const parts = normalized.split('::');
  if (parts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (parts.length === 1) {
    const groups = parseSide(parts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(parts[0]!);
  const right = parseSide(parts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!ip) return true;

  const groups = expandIpv6(ip);
  if (!groups) return true;

  if (groups.every((g) => g === 0)) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1

  // RFC 2765 / RFC 6890 SIIT IPv4-translated: ::ffff:0:0/96
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0
  ) {
    return true;
  }

  // RFC 8215 Local-Use NAT64: 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
    return true;
  }

  // RFC 4380 Teredo: 2001:0000::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    return true;
  }

  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), Well-Known NAT64 (64:ff9b::/96)
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    (groups[5] === 0xffff || groups[5] === 0);
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;

  if (isV4Mapped || isNat64) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // 6to4 (2002::/16)
  if (groups[0] === 0x2002) {
    const hi = groups[1]!;
    const lo = groups[2]!;
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    if (isPrivateIpv4(v4)) return true;
  }

  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // 100::/64 discard
  return false;
}

function looksLikeNumericIpv4Literal(host: string): boolean {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4) {
    if (parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(p))) return true;
  }
  return false;
}

export function assertSafePublicUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new SsrfBlockedError('URL must be a non-empty string.', String(rawUrl));
  }
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new SsrfBlockedError(`Only http:// and https:// URLs are allowed.`, trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfBlockedError(`Invalid URL: ${trimmed}`, trimmed);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('URLs with embedded credentials are blocked.', trimmed);
  }
  if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
    throw new SsrfBlockedError(`Blocked non-standard port ${parsed.port}.`, trimmed);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new SsrfBlockedError(`Blocked internal hostname: ${host}`, trimmed);
  }

  const unbracketed = host.replace(/^\[|\]$/g, '');
  const ver = net.isIP(unbracketed);
  if (ver === 4) {
    if (isPrivateIpv4(unbracketed)) throw new SsrfBlockedError(`Blocked private IPv4: ${unbracketed}`, trimmed);
    return parsed;
  }
  if (ver === 6) {
    if (isPrivateIpv6(unbracketed)) throw new SsrfBlockedError(`Blocked private IPv6: ${unbracketed}`, trimmed);
    return parsed;
  }

  if (looksLikeNumericIpv4Literal(host)) {
    throw new SsrfBlockedError(`Blocked numeric IP literal: ${host}`, trimmed);
  }
  if (!host.includes('.')) {
    throw new SsrfBlockedError(`Invalid public hostname: ${host}`, trimmed);
  }
  return parsed;
}

function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = signal
      ? () => {
          clearTimeout(timer);
          reject(toAbortError(signal.reason));
        }
      : null;
    if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}
