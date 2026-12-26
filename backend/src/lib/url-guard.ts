/**
 * SSRF guard for tenant-controlled webhook URLs. Webhooks are sent from inside our network, so a URL must not point
 * at it: loopback, private (RFC 1918 / ULA), link-local (incl. the 169.254.169.254 metadata address), CGNAT, reserved
 * and multicast addresses, bare service names (`postgres`, `backend`) and internal suffixes are refused.
 *
 *  - on create / update: a syntactic check (scheme, host shape, IP literals) — no DNS, so the API stays fast;
 *  - in the worker right before each send: the host is resolved and every address is checked again, which also
 *    catches public names resolving to private addresses (DNS rebinding between create and send).
 *
 * Operators can allow specific internal targets with WEBHOOK_ALLOWED_URL_PREFIXES (by default only the demo mock
 * CRM webhook URL): a prefix allows its exact scheme + host + port and paths under its path — e.g.
 * `http://mock-crm:4000/webhooks/` does NOT allow `http://mock-crm:4000/api/reset`.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.localdomain',
  '.intranet',
];

/** IPv4 embedded in an IPv4-mapped (::ffff:a.b.c.d / ::ffff:xxxx:xxxx) or NAT64 (64:ff9b::/96) IPv6 address. */
function embeddedIpv4(ip: string): string | null {
  const m = /^(?:::ffff:|64:ff9b::)(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(ip);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16);
  const lo = parseInt(m[3]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** True for any address a webhook must never be sent to. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(ip.toLowerCase());
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all
}

/** URL.hostname without IPv6 brackets, lower case, no trailing dot. */
function hostOf(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

export interface UrlPolicy {
  /** Allowed internal URL prefixes (see module doc). */
  allowedPrefixes: readonly string[];
  /** Require https (production) for everything not explicitly allowed. */
  requireHttps: boolean;
}

/**
 * `prefixes`: URL prefixes; `:*` as the port allows any port of that host (e.g. a test mock CRM listening on a
 * random port of the docker host: `http://host.docker.internal:*` followed by the `/webhooks/` path).
 */
const ANY_PORT_RE = new RegExp('^[a-z]+://[^/]+:\\*(/|$)', 'i');

export function isAllowlisted(url: URL, prefixes: readonly string[]): boolean {
  return prefixes.some((raw) => {
    const anyPort = ANY_PORT_RE.test(raw);
    let p: URL;
    try {
      p = new URL(anyPort ? raw.replace(':*', '') : raw);
    } catch {
      return false;
    }
    const sameHost = anyPort ? p.hostname === url.hostname : p.host === url.host;
    if (p.protocol !== url.protocol || !sameHost || url.username || url.password) return false;
    const base = p.pathname.endsWith('/') ? p.pathname : `${p.pathname}/`;
    return url.pathname === p.pathname || url.pathname.startsWith(base);
  });
}

/** Syntactic check (no DNS). Returns a user-facing reason, or null when the URL may be stored. */
export function webhookUrlProblem(raw: string, policy: UrlPolicy): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Некорректный URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Допускаются только http(s) адреса';
  if (isAllowlisted(url, policy.allowedPrefixes)) return null;
  if (policy.requireHttps && url.protocol !== 'https:') return 'Допускаются только https-адреса';
  const host = hostOf(url);
  if (isIP(host)) return isBlockedAddress(host) ? 'Адреса внутренних сетей запрещены' : null;
  if (host === 'localhost' || INTERNAL_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes('.')) {
    return 'Адреса внутренних сетей запрещены';
  }
  return null;
}

export type ResolveHost = (host: string) => Promise<string[]>;

export const resolveHostDns: ResolveHost = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Send-time check: the syntactic rules plus DNS resolution of the host — every resolved address must be public.
 * Returns the reason when the destination is refused, null when it may be called.
 */
export async function webhookDestinationProblem(
  raw: string,
  policy: UrlPolicy,
  resolve: ResolveHost = resolveHostDns,
): Promise<string | null> {
  const problem = webhookUrlProblem(raw, policy);
  if (problem) return problem;
  const url = new URL(raw);
  if (isAllowlisted(url, policy.allowedPrefixes)) return null;
  const host = hostOf(url);
  if (isIP(host)) return null; // literal already checked
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return 'Адрес не найден (DNS)';
  }
  if (addresses.length === 0) return 'Адрес не найден (DNS)';
  return addresses.some(isBlockedAddress) ? 'Адрес указывает во внутреннюю сеть' : null;
}
