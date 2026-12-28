import { describe, expect, it } from 'vitest';
import { checkTarget, classifyAddress, normalizeAddress, ownSubnets, parseTargetPattern, policyAllowsAnything, type TargetPolicy } from './target-policy.js';

const policy = (over: Partial<TargetPolicy> = {}): TargetPolicy => ({ allowPublic: false, entries: [], ownSubnets: [], ...over });
const url = (u: string) => new URL(u);

describe('normalizeAddress', () => {
  it.each([
    ['127.0.0.1', '127.0.0.1', 'ipv4'],
    ['::ffff:127.0.0.1', '127.0.0.1', 'ipv4'],
    ['::ffff:7f00:1', '127.0.0.1', 'ipv4'],
    ['0:0:0:0:0:ffff:a9fe:a9fe', '169.254.169.254', 'ipv4'],
    ['[::ffff:10.0.0.1]', '10.0.0.1', 'ipv4'],
    ['2606:4700::1111', '2606:4700::1111', 'ipv6'],
    ['FE80::1', 'fe80::1', 'ipv6'],
  ])('%s -> %s', (input, address, family) => {
    expect(normalizeAddress(input)).toEqual({ address, family });
  });

  it('is null for non-addresses', () => {
    for (const s of ['example.com', '', '1.2.3', '999.1.1.1', '::g']) expect(normalizeAddress(s)).toBeNull();
  });
});

describe('classifyAddress', () => {
  it.each([
    // always refused
    ['0.0.0.0', 'always_refused'],
    ['0.1.2.3', 'always_refused'],
    ['127.0.0.1', 'always_refused'],
    ['127.255.255.254', 'always_refused'],
    ['169.254.169.254', 'always_refused'],
    ['224.0.0.1', 'always_refused'],
    ['239.255.255.250', 'always_refused'],
    ['255.255.255.255', 'always_refused'],
    ['::', 'always_refused'],
    ['::1', 'always_refused'],
    ['fe80::1', 'always_refused'],
    ['ff02::1', 'always_refused'],
    ['fd00:ec2::254', 'always_refused'],
    ['::ffff:127.0.0.1', 'always_refused'],
    ['::ffff:169.254.169.254', 'always_refused'],
    ['not an address', 'always_refused'],
    // private and special-purpose
    ['10.0.0.1', 'private'],
    ['100.64.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.10', 'private'],
    ['192.0.2.1', 'private'],
    ['198.18.0.1', 'private'],
    ['240.0.0.1', 'private'],
    ['fd12:3456::1', 'private'],
    ['fc00::1', 'private'],
    ['64:ff9b::7f00:1', 'private'],
    ['2002:7f00:1::', 'private'],
    ['2001:db8::1', 'private'],
    ['::7f00:1', 'private'],
    ['::ffff:10.1.2.3', 'private'],
    // public
    ['1.1.1.1', 'public'],
    ['8.8.8.8', 'public'],
    ['172.32.0.1', 'public'],
    ['100.128.0.1', 'public'],
    ['2606:4700:4700::1111', 'public'],
  ])('%s is %s', (address, cls) => {
    expect(classifyAddress(address)).toBe(cls);
  });
});

describe('parseTargetPattern', () => {
  it.each([
    ['ci.example.com', { kind: 'host', value: 'ci.example.com' }],
    ['CI.Example.COM.', { kind: 'host', value: 'ci.example.com' }],
    ['*.example.com', { kind: 'suffix', value: 'example.com' }],
    ['10.1.2.3', { kind: 'cidr', value: '10.1.2.3/32' }],
    ['10.1.0.0/16', { kind: 'cidr', value: '10.1.0.0/16' }],
    ['fd12::/48', { kind: 'cidr', value: 'fd12::/48' }],
    ['::ffff:10.0.0.1', { kind: 'cidr', value: '10.0.0.1/32' }],
  ])('%s', (pattern, entry) => {
    expect(parseTargetPattern(pattern)).toEqual(entry);
  });

  it.each([
    'localhost', // a single label
    '*.com', // a whole top-level domain
    '*', '*.', 'exa mple.com', '-bad.example.com', 'a..b',
    '10.0.0.0/4', // wider than /8
    '::/0', '10.0.0.0/33', '10.0.0.0/x', 'example.com/16',
    '127.0.0.1', '169.254.169.254', '::1', // only always-refused addresses
  ])('refuses %s', (pattern) => {
    expect(parseTargetPattern(pattern)).toBeNull();
  });
});

describe('checkTarget', () => {
  it('refuses everything while nothing is allowed', () => {
    const p = policy();
    expect(policyAllowsAnything(p)).toBe(false);
    expect(checkTarget(url('https://hooks.example.net/x'), '93.184.215.14', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
    expect(checkTarget(url('https://ci.internal/x'), '10.0.0.5', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
  });

  it('allows public https with the switch on, never http, never private', () => {
    const p = policy({ allowPublic: true });
    expect(policyAllowsAnything(p)).toBe(true);
    expect(checkTarget(url('https://hooks.example.net/x'), '93.184.215.14', p)).toEqual({ ok: true });
    expect(checkTarget(url('http://hooks.example.net/x'), '93.184.215.14', p)).toEqual({ ok: false, reason: 'http_not_allowed' });
    // a public name that resolves to a private address (DNS rebinding) is not public
    expect(checkTarget(url('https://hooks.example.net/x'), '10.0.0.5', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
    expect(checkTarget(url('https://hooks.example.net/x'), '127.0.0.1', p)).toEqual({ ok: false, reason: 'address_always_refused' });
  });

  it('never allows always-refused addresses, whatever the entries say', () => {
    const p = policy({
      allowPublic: true,
      entries: [
        { kind: 'host', value: 'metadata.example.com', allowHttp: true },
        { kind: 'suffix', value: 'example.com', allowHttp: true },
        { kind: 'cidr', value: '10.0.0.0/8', allowHttp: true },
      ],
    });
    for (const a of ['127.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', '0.0.0.0', 'fe80::1', '224.0.0.1']) {
      expect(checkTarget(url('http://metadata.example.com/'), a, p)).toEqual({ ok: false, reason: 'address_always_refused' });
    }
  });

  it('refuses the subnets of the own interfaces', () => {
    const p = policy({ entries: [{ kind: 'cidr', value: '172.20.0.0/16', allowHttp: true }], ownSubnets: [{ address: '172.20.0.0', prefix: 16, family: 'ipv4' }] });
    expect(checkTarget(url('http://172.20.0.5/'), '172.20.0.5', p)).toEqual({ ok: false, reason: 'address_own_network' });
  });

  it('allows private targets through host, suffix and cidr entries', () => {
    const p = policy({
      entries: [
        { kind: 'host', value: 'jenkins.corp.example', allowHttp: false },
        { kind: 'suffix', value: 'apps.corp.example', allowHttp: true },
        { kind: 'cidr', value: '10.20.0.0/16', allowHttp: false },
      ],
    });
    expect(checkTarget(url('https://jenkins.corp.example/hook'), '10.9.9.9', p)).toEqual({ ok: true });
    expect(checkTarget(url('https://JENKINS.corp.example./hook'), '10.9.9.9', p)).toEqual({ ok: true });
    expect(checkTarget(url('http://jenkins.corp.example/hook'), '10.9.9.9', p)).toEqual({ ok: false, reason: 'http_not_allowed' });
    expect(checkTarget(url('http://chat.apps.corp.example/hook'), '10.9.9.9', p)).toEqual({ ok: true });
    expect(checkTarget(url('https://a.b.apps.corp.example/'), '10.9.9.9', p)).toEqual({ ok: true });
    // the suffix does not cover the name itself or look-alikes
    expect(checkTarget(url('https://apps.corp.example/'), '10.9.9.9', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
    expect(checkTarget(url('https://evilapps.corp.example/'), '10.9.9.9', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
    // any name that resolves into the allowed subnet
    expect(checkTarget(url('https://whatever.example/'), '10.20.3.4', p)).toEqual({ ok: true });
    expect(checkTarget(url('https://[::ffff:10.20.3.4]/'), '::ffff:10.20.3.4', p)).toEqual({ ok: true });
    expect(checkTarget(url('https://whatever.example/'), '10.21.0.1', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
    // a public address that is not on the list, with the switch off
    expect(checkTarget(url('https://hooks.example.net/'), '93.184.215.14', p)).toEqual({ ok: false, reason: 'address_not_allowed' });
  });

  it('allows http to a public address only through an entry that says so', () => {
    const p = policy({ allowPublic: true, entries: [{ kind: 'host', value: 'legacy.example.org', allowHttp: true }] });
    expect(checkTarget(url('http://legacy.example.org/'), '93.184.215.14', p)).toEqual({ ok: true });
    expect(checkTarget(url('http://other.example.org/'), '93.184.215.14', p)).toEqual({ ok: false, reason: 'http_not_allowed' });
  });

  it('refuses other schemes', () => {
    expect(checkTarget(url('ftp://example.com/'), '93.184.215.14', policy({ allowPublic: true }))).toEqual({ ok: false, reason: 'scheme_not_allowed' });
  });
});

describe('ownSubnets', () => {
  it('includes loopback with a prefix', () => {
    const subnets = ownSubnets();
    expect(subnets.some((s) => s.address === '127.0.0.1' && s.prefix === 8 && s.family === 'ipv4')).toBe(true);
  });
});
