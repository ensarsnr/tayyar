import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/**
 * Which addresses a webhook may be delivered to (ADR-087 §3).
 *
 * Three classes of address:
 * - **always refused**: loopback, link-local (cloud metadata included),
 *   unspecified, multicast, broadcast, and the subnets of this process's own
 *   network interfaces. No setting can allow them.
 * - **private**: RFC 1918, shared (CGNAT), unique local, documentation,
 *   benchmark and other special-purpose ranges. Allowed only through an
 *   administrator's target entry.
 * - **public**: everything else. Allowed over https when the administrator
 *   switched public targets on, or through a target entry.
 *
 * The check runs on the address the connection is actually made to (after
 * name resolution), so a name that resolves to an internal address does not
 * get through (DNS rebinding).
 */

export type TargetEntry =
  | { kind: 'host'; value: string; allowHttp: boolean }
  | { kind: 'suffix'; value: string; allowHttp: boolean }
  | { kind: 'cidr'; value: string; allowHttp: boolean };

export interface TargetPolicy {
  allowPublic: boolean;
  entries: readonly TargetEntry[];
  /** Subnets of this process's interfaces; `ownSubnets()` in production. */
  ownSubnets: readonly Subnet[];
}

export interface Subnet {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

export type TargetRefusal =
  | 'scheme_not_allowed'
  | 'address_always_refused'
  | 'address_own_network'
  | 'address_not_allowed'
  | 'http_not_allowed';

export type TargetVerdict = { ok: true } | { ok: false; reason: TargetRefusal };

const ALWAYS_REFUSED: readonly Subnet[] = [
  { address: '0.0.0.0', prefix: 8, family: 'ipv4' }, // "this network", unspecified
  { address: '127.0.0.0', prefix: 8, family: 'ipv4' }, // loopback
  { address: '169.254.0.0', prefix: 16, family: 'ipv4' }, // link-local, cloud metadata
  { address: '224.0.0.0', prefix: 4, family: 'ipv4' }, // multicast
  { address: '255.255.255.255', prefix: 32, family: 'ipv4' }, // broadcast
  { address: '::', prefix: 128, family: 'ipv6' }, // unspecified
  { address: '::1', prefix: 128, family: 'ipv6' }, // loopback
  { address: 'fe80::', prefix: 10, family: 'ipv6' }, // link-local
  { address: 'ff00::', prefix: 8, family: 'ipv6' }, // multicast
  { address: 'fd00:ec2::254', prefix: 128, family: 'ipv6' }, // AWS metadata over IPv6 (inside fc00::/7, refused outright)
];

const PRIVATE: readonly Subnet[] = [
  { address: '10.0.0.0', prefix: 8, family: 'ipv4' },
  { address: '100.64.0.0', prefix: 10, family: 'ipv4' }, // shared address space (CGNAT)
  { address: '172.16.0.0', prefix: 12, family: 'ipv4' },
  { address: '192.0.0.0', prefix: 24, family: 'ipv4' }, // IETF protocol assignments
  { address: '192.0.2.0', prefix: 24, family: 'ipv4' }, // documentation
  { address: '192.88.99.0', prefix: 24, family: 'ipv4' }, // 6to4 relay anycast
  { address: '192.168.0.0', prefix: 16, family: 'ipv4' },
  { address: '198.18.0.0', prefix: 15, family: 'ipv4' }, // benchmarking
  { address: '198.51.100.0', prefix: 24, family: 'ipv4' }, // documentation
  { address: '203.0.113.0', prefix: 24, family: 'ipv4' }, // documentation
  { address: '240.0.0.0', prefix: 4, family: 'ipv4' }, // reserved
  { address: '::', prefix: 96, family: 'ipv6' }, // IPv4-compatible (deprecated)
  { address: '64:ff9b::', prefix: 96, family: 'ipv6' }, // NAT64: may lead to any IPv4 address
  { address: '64:ff9b:1::', prefix: 48, family: 'ipv6' }, // local-use NAT64
  { address: '100::', prefix: 64, family: 'ipv6' }, // discard
  { address: '2001::', prefix: 32, family: 'ipv6' }, // Teredo
  { address: '2001:db8::', prefix: 32, family: 'ipv6' }, // documentation
  { address: '2002::', prefix: 16, family: 'ipv6' }, // 6to4: embeds an IPv4 address
  { address: 'fc00::', prefix: 7, family: 'ipv6' }, // unique local
];

function blockList(subnets: readonly Subnet[]): BlockList {
  const list = new BlockList();
  for (const s of subnets) list.addSubnet(s.address, s.prefix, s.family);
  return list;
}

const alwaysRefused = blockList(ALWAYS_REFUSED);
const privateRanges = blockList(PRIVATE);

/** Expands an IPv6 address into its 8 groups; null for anything else. */
function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, -v4[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::') as [string, string | undefined];
  const parse = (part: string): number[] => (part === '' ? [] : part.split(':').map((g) => Number.parseInt(g, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array.from({ length: zeros }, () => 0), ...right];
}

/**
 * An address in the form the checks use: IPv4 stays IPv4, an IPv4-mapped
 * IPv6 address (`::ffff:a.b.c.d`, in any spelling) becomes the IPv4 address,
 * other IPv6 addresses stay IPv6. Null when it is not an IP address.
 */
export function normalizeAddress(address: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  const version = isIP(bare);
  if (version === 4) return { address: bare, family: 'ipv4' };
  if (version !== 6) return null;
  const groups = ipv6Groups(bare);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return { address: `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`, family: 'ipv4' };
  }
  return { address: bare.toLowerCase(), family: 'ipv6' };
}

export type AddressClass = 'always_refused' | 'private' | 'public';

export function classifyAddress(address: string): AddressClass {
  const n = normalizeAddress(address);
  if (!n) return 'always_refused';
  if (alwaysRefused.check(n.address, n.family)) return 'always_refused';
  if (privateRanges.check(n.address, n.family)) return 'private';
  return 'public';
}

/** Subnets of this process's network interfaces (database and internal networks in a container). */
export function ownSubnets(): Subnet[] {
  const out: Subnet[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (!i.cidr) continue;
      const [address, prefix] = i.cidr.split('/') as [string, string];
      out.push({ address, prefix: Number(prefix), family: i.family === 'IPv4' ? 'ipv4' : 'ipv6' });
    }
  }
  return out;
}

/** Lower case, without a trailing dot; null when it is not a usable host name. */
export function normalizeHost(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h.length === 0 || h.length > 253) return null;
  const labels = h.split('.');
  return labels.every((l) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(l)) ? h : null;
}

/**
 * Validates and normalizes an administrator's target pattern: a host name
 * (`ci.example.com`), a suffix (`*.example.com`, which matches names below it
 * but not `example.com` itself) or an address or subnet (`10.1.2.3`,
 * `10.1.0.0/16`, `fd12::/48`). Null when the pattern is invalid or would only
 * cover always-refused addresses.
 */
export function parseTargetPattern(pattern: string): Omit<TargetEntry, 'allowHttp'> | null {
  const p = pattern.trim();
  if (p.startsWith('*.')) {
    const host = normalizeHost(p.slice(2));
    return host && host.includes('.') ? { kind: 'suffix', value: host } : null;
  }
  const slash = p.indexOf('/');
  const addressPart = slash === -1 ? p : p.slice(0, slash);
  const n = normalizeAddress(addressPart);
  if (n) {
    const max = n.family === 'ipv4' ? 32 : 128;
    const prefixText = slash === -1 ? String(max) : p.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixText)) return null;
    const prefix = Number(prefixText);
    // A subnet wider than /8 (IPv4) or /16 (IPv6) is almost certainly a mistake.
    if (prefix > max || prefix < (n.family === 'ipv4' ? 8 : 16)) return null;
    if (prefix === max && classifyAddress(n.address) === 'always_refused') return null;
    return { kind: 'cidr', value: `${n.address}/${prefix}` };
  }
  if (slash !== -1) return null;
  const host = normalizeHost(p);
  return host && host.includes('.') ? { kind: 'host', value: host } : null;
}

function entryMatches(entry: TargetEntry, host: string | null, address: { address: string; family: 'ipv4' | 'ipv6' }): boolean {
  switch (entry.kind) {
    case 'host':
      return host === entry.value;
    case 'suffix':
      return host !== null && host.endsWith(`.${entry.value}`);
    case 'cidr': {
      const [a, prefix] = entry.value.split('/') as [string, string];
      const family = isIP(a) === 4 ? 'ipv4' : 'ipv6';
      if (family !== address.family) return false;
      const list = new BlockList();
      list.addSubnet(a, Number(prefix), family);
      return list.check(address.address, address.family);
    }
  }
}

/**
 * Whether a request to `url` may connect to `address` (one resolved address
 * of the URL's host, or the host itself when it is a literal address).
 */
export function checkTarget(url: URL, address: string, policy: TargetPolicy): TargetVerdict {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: 'scheme_not_allowed' };
  const n = normalizeAddress(address);
  if (!n) return { ok: false, reason: 'address_always_refused' };
  const cls = classifyAddress(n.address);
  if (cls === 'always_refused') return { ok: false, reason: 'address_always_refused' };
  if (blockList(policy.ownSubnets).check(n.address, n.family)) return { ok: false, reason: 'address_own_network' };

  const rawHost = url.hostname.startsWith('[') ? null : url.hostname;
  const host = rawHost && isIP(rawHost) === 0 ? normalizeHost(rawHost) : null;
  const https = url.protocol === 'https:';

  const matching = policy.entries.filter((e) => entryMatches(e, host, n));
  if (matching.length > 0) {
    return https || matching.some((e) => e.allowHttp) ? { ok: true } : { ok: false, reason: 'http_not_allowed' };
  }
  if (cls === 'public' && policy.allowPublic) return https ? { ok: true } : { ok: false, reason: 'http_not_allowed' };
  return { ok: false, reason: 'address_not_allowed' };
}

/** True when the administrator allowed anything at all (otherwise no webhook can be added). */
export function policyAllowsAnything(policy: Pick<TargetPolicy, 'allowPublic' | 'entries'>): boolean {
  return policy.allowPublic || policy.entries.length > 0;
}
