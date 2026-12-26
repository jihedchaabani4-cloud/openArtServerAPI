/**
 * Pure SSRF-safe public HTTP(S) URL validator shared by media & workspace flow nodes.
 *
 * Strictly pure under Rule R21 (imports ONLY `#shared`).
 */
import { z } from "#shared";

export function isPrivateOrLocalHostname(rawHost) {
  if (!rawHost) return true;
  const host = rawHost.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }

  // IPv6 unique local (fc00::/7 -> fc/fd), link-local (fe80::/10 -> fe8/fe9/fea/feb), or IPv4-mapped (::ffff:)
  if (host.includes(":")) {
    if (/^(fc|fd)/i.test(host) || /^fe[89ab]/i.test(host)) {
      return true;
    }
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mappedV4) {
      return isPrivateOrLocalHostname(mappedV4[1]);
    }
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(host)) {
      return true;
    }
    return false;
  }

  // Pure integer / hex / octal IPv4 encodings (e.g., 2130706433, 0x7f000001) -> reject fail-closed
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  // Standard dotted IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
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
