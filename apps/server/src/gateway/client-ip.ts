import { isIP } from 'node:net';
import * as ipaddr from 'ipaddr.js';

const MAX_HEADER_LENGTH = 2048;
const MAX_HOPS = 16;
const MAX_PROXIES = 64;

/** Strict IP literals only; mapped IPv6 and IPv4 must share a quota and trust policy. */
export function normalizePeerIp(address: string | undefined): string {
  if (!address || !isIP(address)) return 'unknown-peer';
  return ipaddr.process(address.split('%')[0]).toString();
}

type Network = [ipaddr.IPv4 | ipaddr.IPv6, number];

/** Explicit proxy allowlist, compiled once at gateway construction; never trusts by hop count. */
export class ClientIpResolver {
  private readonly networks: Network[];

  constructor(config = '') {
    if (!config.trim()) {
      this.networks = [];
      return;
    }
    try {
      const entries = config.split(',');
      if (config.length > 4096 || entries.length > MAX_PROXIES) throw new Error();
      this.networks = entries.map((entry): Network => {
        const parts = entry.trim().split('/');
        const [literal, prefix] = parts;
        if (parts.length > 2 || !isIP(literal) || literal.includes('%')) throw new Error();
        let address = ipaddr.parse(literal);
        let bits = address.kind() === 'ipv4' ? 32 : 128;
        if (prefix !== undefined) {
          if (!/^\d+$/.test(prefix)) throw new Error();
          bits = Number(prefix);
          if (bits < 1 || bits > (address.kind() === 'ipv4' ? 32 : 128)) throw new Error();
        }
        if (address instanceof ipaddr.IPv6 && address.isIPv4MappedAddress()) {
          if (bits <= 96) throw new Error();
          address = address.toIPv4Address();
          bits -= 96;
        }
        return [address, bits];
      });
    } catch {
      // Do not echo configuration values or silently fall back to an unsafe trust policy.
      throw new Error('Invalid TRUSTED_PROXY_CIDRS: expected explicit IPs or nonzero CIDRs');
    }
  }

  resolve(peerAddress: string | undefined, forwardedFor: string | string[] | undefined): string {
    const peer = normalizePeerIp(peerAddress);
    if (!this.isTrusted(peer)) return peer;
    if (typeof forwardedFor !== 'string' || forwardedFor.length > MAX_HEADER_LENGTH) return peer;
    const hops = forwardedFor.split(',').map((hop) => hop.trim());
    // Reject the entire chain on invalid input; skipping a bad hop could cross a trust boundary.
    if (hops.length > MAX_HOPS || hops.some((hop) => !isIP(hop) || hop.includes('%'))) return peer;
    let current = peer;
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!this.isTrusted(current)) break;
      current = normalizePeerIp(hops[i]);
    }
    return current;
  }

  private isTrusted(address: string): boolean {
    if (address === 'unknown-peer') return false;
    const ip = ipaddr.parse(address);
    return this.networks.some(([network, bits]) => {
      if (ip instanceof ipaddr.IPv4 && network instanceof ipaddr.IPv4)
        return ip.match(network, bits);
      if (ip instanceof ipaddr.IPv6 && network instanceof ipaddr.IPv6)
        return ip.match(network, bits);
      return false;
    });
  }
}
