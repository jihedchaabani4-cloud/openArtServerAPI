/**
 * Pure SSRF-safe public HTTP(S) URL validator shared by media & workspace flow nodes.
 *
 * Strictly pure under Rule R21 (imports ONLY `#shared`).
 */
import { z } from "#shared";

function parseIpv6Hextets(raw) {
  if (!raw || raw.includes("%")) return null;
  let addr = raw;
  let v4Hextets = null;

  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr.slice(lastColon + 1));
    if (!v4Match) return null;
    const octets = v4Match.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return null;
    v4Hextets = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(":")) addr = `${addr}:`;
  }

  const doubleSplit = addr.split("::");
  if (doubleSplit.length > 2) return null;
  const parseSide = (part) => {
    if (!part) return [];
    const out = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  const left = parseSide(doubleSplit[0]);
  const right = doubleSplit.length === 2 ? parseSide(doubleSplit[1]) : null;
  if (!left || (doubleSplit.length === 2 && !right)) return null;

  const targetLen = v4Hextets ? 6 : 8;
  if (right !== null) {
    const fill = targetLen - (left.length + right.length);
    if (fill < 1) return null;
    const expanded = [...left, ...Array(fill).fill(0), ...right];
    return v4Hextets ? [...expanded, ...v4Hextets] : expanded;
  }
  if (left.length !== targetLen) return null;
  return v4Hextets ? [...left, ...v4Hextets] : left;
}

function isAllowedPublicGlobalIpv6(raw) {
  const h = parseIpv6Hextets(raw);
  if (!h) return false;
  const [h0, h1, h2] = h;
  // Allow ONLY IANA Global Unicast 2000::/3, minus special-purpose sub-blocks.
  if ((h0 & 0xe000) !== 0x2000) return false;
  if (h0 === 0x2002) return false; // 6to4 (2002::/16)
  if (h0 === 0x2001) {
    if (h1 === 0x0000) return false; // Teredo (2001:0000::/32)
    if (h1 === 0x0002 && h2 === 0x0000) return false; // Benchmarking (2001:0002::/48)
    if ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020) return false; // ORCHID / ORCHIDv2
    if (h1 === 0x0db8) return false; // Documentation (2001:0db8::/32)
  }
  return true;
}

export function isPrivateOrLocalHostname(rawHost) {
  if (!rawHost) return true;
  const host = rawHost.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 literal: allowlist ONLY global unicast 2000::/3 minus special-purpose sub-blocks.
  if (host.includes(":")) {
    return !isAllowedPublicGlobalIpv6(host);
  }

  // Pure integer / hex / octal IPv4 encodings (e.g., 2130706433, 0x7f000001) -> reject fail-closed
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  // Standard dotted IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b, c] = [Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  return false;
}

export function isSafePublicHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return !isPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function createPublicHttpUrlSchema(subject = "URL") {
  return z
    .string()
    .trim()
    .url(`${subject} must be a valid URL`)
    .refine(isSafePublicHttpUrl, `${subject} must be a public http(s) URL`);
}
