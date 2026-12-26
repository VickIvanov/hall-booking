/**
 * Webhook HTTP transport with the SSRF guard pinned to the connection (DNS-rebinding safe).
 *
 * A check-then-fetch guard resolves the host, approves the addresses and lets fetch() resolve it AGAIN — a hostile
 * DNS server (TTL 0) can answer a public address to the check and 127.0.0.1 / 10.x / 169.254.169.254 to the
 * connection. Here the socket's own `lookup` does the resolution: every resolved address is checked and the socket
 * connects to exactly the address that was approved; nothing is resolved twice. The DNS step runs under the same
 * deadline as the whole request (a hung resolver cannot stall the worker).
 */
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { isIP } from 'node:net';
import { isBlockedAddress, resolveHostDns, type ResolveHost } from './url-guard';

/** Destination refused by the guard (resolved to an internal address, or did not resolve). */
export class BlockedDestinationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'BlockedDestinationError';
  }
}

export class TransportTimeoutError extends Error {
  constructor(ms: number) {
    super(`timeout after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** Rejects after `ms` (the timer does not keep the process alive). */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TransportTimeoutError(ms)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * net/http `lookup` that resolves with `resolve`, refuses the destination when ANY address is internal (unless
 * `allowInternal`, for operator-allowlisted targets) and hands the socket the approved address.
 */
export function guardedLookup(opts: {
  resolve?: ResolveHost;
  allowInternal?: boolean;
  timeoutMs: number;
}): LookupFunction {
  const resolve = opts.resolve ?? resolveHostDns;
  return (hostname, options, callback) => {
    const host = hostname.replace(/^\[|\]$/g, '');
    const lookupOpts = (typeof options === 'object' && options) || {};
    withDeadline(isIP(host) ? Promise.resolve([host]) : resolve(host), opts.timeoutMs)
      .then((addresses) => {
        if (addresses.length === 0) throw new BlockedDestinationError('Адрес не найден (DNS)');
        if (!opts.allowInternal && addresses.some(isBlockedAddress)) {
          throw new BlockedDestinationError('Адрес указывает во внутреннюю сеть');
        }
        const all = addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
        if ((lookupOpts as { all?: boolean }).all) {
          (callback as unknown as (e: null, a: typeof all) => void)(null, all);
        } else {
          callback(null, all[0]!.address, all[0]!.family);
        }
      })
      .catch((err: unknown) => {
        const e =
          err instanceof BlockedDestinationError || err instanceof TransportTimeoutError
            ? err
            : new BlockedDestinationError('Адрес не найден (DNS)');
        callback(e as NodeJS.ErrnoException, '', 4);
      });
  };
}

export interface PostOptions {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  resolve?: ResolveHost;
  allowInternal?: boolean;
  /** Response bytes read (and discarded) at most. */
  maxResponseBytes?: number;
}

/**
 * POSTs `body` to `url` through the guarded lookup; resolves with the HTTP status (redirects are not followed — a
 * 3xx is just a non-2xx outcome). Rejects with BlockedDestinationError, TransportTimeoutError or a network error.
 */
export function postWebhook(url: string, opts: PostOptions): Promise<number> {
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;
  const maxBytes = opts.maxResponseBytes ?? 2048;
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, status?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(status!);
    };
    const req = client.request(
      target,
      {
        method: 'POST',
        headers: { ...opts.headers, 'content-length': Buffer.byteLength(opts.body) },
        lookup: guardedLookup({
          resolve: opts.resolve,
          allowInternal: opts.allowInternal,
          timeoutMs: opts.timeoutMs,
        }),
        // One connection per attempt: no pooled socket that was approved for another resolution.
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size >= maxBytes) {
            res.destroy();
            finish(null, status);
          }
        });
        res.on('end', () => finish(null, status));
        res.on('close', () => finish(null, status));
        res.on('error', () => finish(null, status));
      },
    );
    const timer = setTimeout(() => {
      const e = new TransportTimeoutError(opts.timeoutMs);
      req.destroy(e);
      finish(e);
    }, opts.timeoutMs);
    timer.unref?.();
    req.on('error', (err) => finish(err));
    req.end(opts.body);
  });
}
