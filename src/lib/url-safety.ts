/**
 * Shared SSRF protection helpers for WarpBay server routes and scrapers.
 */

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (mapped.includes(".")) return isPrivateOrReservedIp(mapped);
    const hex = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hex) return true;
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return isPrivateOrReservedIp(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
  }

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (ip.includes(":")) {
    if (ip === "::1" || ip === "::" || ip === "0:0:0:0:0:0:0:1") return true;
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }

  const n = ipv4ToInt(ip);
  if (n === null) return true;

  const first = (n >>> 24) & 255;
  const second = (n >>> 16) & 255;

  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first >= 224) return true; // multicast & reserved
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!h || BLOCKED_HOSTNAMES.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  // Literal IP check
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) {
    return isPrivateOrReservedIp(h);
  }
  return false;
}

import { promises as dns } from "node:dns";
import { isIP } from "node:net";

const ALLOWED_SHEETS_HOSTS = new Set([
  "script.google.com",
  "script.googleusercontent.com",
]);

export function isSafeWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_SHEETS_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: (host: string) => Promise<Array<{ address: string }>> = (h) =>
    dns.lookup(h, { all: true })
): Promise<URL> {
  return (await resolveSafePublicUrl(rawUrl, lookupFn)).url;
}

export async function resolveSafePublicUrl(
  rawUrl: string,
  lookupFn: (host: string) => Promise<Array<{ address: string }>> = (h) =>
    dns.lookup(h, { all: true })
): Promise<{ url: URL; address: string; family: 4 | 6 }> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Blocked non-HTTP scheme");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedHostname(hostname)) {
    throw new Error("Blocked private or local address");
  }
  const records = await lookupFn(hostname);
  if (!records || records.length === 0) {
    throw new Error("DNS not found (ENOTFOUND)");
  }
  if (records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error("Blocked private or reserved IP");
  }
  const address = records[0].address;
  const family = isIP(address);
  if (family !== 4 && family !== 6) throw new Error("Invalid DNS address");
  return { url: parsed, address, family };
}
