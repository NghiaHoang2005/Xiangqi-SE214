import { expect, it } from 'vitest';
import { ClientIpResolver, normalizePeerIp } from './client-ip';

it('defaults to transport addresses and ignores untrusted forwarded headers', () => {
  for (const config of ['', '10.0.0.1']) {
    const resolver = new ClientIpResolver(config);
    expect(resolver.resolve('192.0.2.1', '198.51.100.1')).toBe('192.0.2.1');
    expect(resolver.resolve('::ffff:192.0.2.1', '198.51.100.2')).toBe('192.0.2.1');
  }
});

it('walks right-to-left and stops at the first untrusted hop instead of trusting a spoofed prefix', () => {
  const resolver = new ClientIpResolver('10.0.0.1, 10.1.0.0/24, 2001:db8:1::/48');
  expect(resolver.resolve('10.0.0.1', '198.51.100.99, 192.0.2.1')).toBe('192.0.2.1');
  expect(resolver.resolve('::ffff:10.0.0.1', '198.51.100.99, 192.0.2.1, 10.1.0.5')).toBe(
    '192.0.2.1',
  );
  expect(resolver.resolve('10.0.0.1', '192.0.2.1, 10.1.1.5')).toBe('10.1.1.5');
  expect(resolver.resolve('2001:db8:1::1', '::ffff:192.0.2.1, 10.1.0.5')).toBe('192.0.2.1');
});

it('matches explicit mapped CIDRs and canonical IPv6 addresses', () => {
  const resolver = new ClientIpResolver('::ffff:10.1.0.0/120,2001:db8:2::1');
  expect(resolver.resolve('10.1.0.255', '::ffff:192.0.2.1')).toBe('192.0.2.1');
  expect(resolver.resolve('10.1.1.0', '192.0.2.1')).toBe('10.1.1.0');
  expect(resolver.resolve('2001:0db8:2:0:0:0:0:1', '2001:0db8:3:0:0:0:0:1')).toBe('2001:db8:3::1');
  expect(normalizePeerIp('bad address')).toBe('unknown-peer');
});

it.each([
  undefined,
  '',
  'unknown',
  '192.0.2.1:1234',
  '192.0.2.1,',
  ',192.0.2.1',
  'bad,192.0.2.1',
  '[2001:db8::1]',
  'fe80::1%eth0',
  ['192.0.2.1'],
  Array(17).fill('192.0.2.1').join(','),
  ' '.repeat(2049),
])('falls back to the peer for missing, malformed or excessive chains: %j', (header) => {
  const resolver = new ClientIpResolver('10.0.0.1');
  expect(resolver.resolve('10.0.0.1', header)).toBe('10.0.0.1');
});

it.each([
  '*',
  'true',
  'loopback',
  'private',
  '1',
  '10.1',
  '127.1',
  '010.0.0.1',
  '0.0.0.0/0',
  '::/0',
  '::ffff:0.0.0.0/96',
  '10.0.0.1/33',
  '::1/129',
  '10.0.0.1/-1',
  '10.0.0.1/',
  '10.0.0.1/no',
  '10.0.0.1/24/8',
  '10.0.0.1,',
  'fe80::1%eth0',
  Array(65).fill('10.0.0.1').join(','),
  'x'.repeat(4097),
])('rejects invalid or implicit trust configuration without echoing it: %s', (config) => {
  expect(() => new ClientIpResolver(config)).toThrow(
    'Invalid TRUSTED_PROXY_CIDRS: expected explicit IPs or nonzero CIDRs',
  );
});
