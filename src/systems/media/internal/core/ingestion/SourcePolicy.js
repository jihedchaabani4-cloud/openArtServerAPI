/**
 * SourcePolicy
 * Security rules, SSRF defense engine, and purpose-based media policies.
 */

import dns from "node:dns/promises";
import net from "node:net";
import { ValidationError, createPayloadTooLargeError } from "../../errors.js";

function resolveInspectedType(inspected) {
    return inspected.type || inspected.mediaType || null;
}

function resolveInspectedMime(inspected) {
    return inspected.detectedMime || inspected.mime || null;
}

function validateAllowedTypeAndMime(inspected, profile) {
    const mediaType = resolveInspectedType(inspected);
    const detectedMime = resolveInspectedMime(inspected);

    if (Array.isArray(profile.allowedTypes) && profile.allowedTypes.length > 0 && !profile.allowedTypes.includes(mediaType)) {
        throw new ValidationError(
            `[SourcePolicy] Media type "${mediaType}" is not allowed. Allowed types: ${profile.allowedTypes.join(", ")}.`,
            { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE" }
        );
    }

    if (profile.allowedMimeTypes && !profile.allowedMimeTypes.includes(detectedMime)) {
        throw new ValidationError(
            `[SourcePolicy] File format "${detectedMime}" is not allowed for this operation. Allowed: ${profile.allowedMimeTypes.join(", ")}`,
            { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE" }
        );
    }
}

function validateByteSizeCaps(inspected, profile) {
    const mediaType = resolveInspectedType(inspected);
    const imageLimit = profile.maxImageSize ?? profile.imageLimit ?? 0;
    const videoLimit = profile.maxVideoSize ?? profile.videoLimit ?? 0;
    const audioLimit = profile.maxAudioSize ?? profile.audioLimit ?? 0;
    const outerLimit = profile.maxSizeBytes ?? Math.max(imageLimit, videoLimit, audioLimit);

    if (mediaType === "image" && imageLimit && inspected.sizeBytes > imageLimit) {
        throw createPayloadTooLargeError(inspected.sizeBytes, imageLimit, "[SourcePolicy] Image file");
    }
    if (mediaType === "video" && videoLimit && inspected.sizeBytes > videoLimit) {
        throw createPayloadTooLargeError(inspected.sizeBytes, videoLimit, "[SourcePolicy] Video file");
    }
    if (mediaType === "audio" && audioLimit && inspected.sizeBytes > audioLimit) {
        throw createPayloadTooLargeError(inspected.sizeBytes, audioLimit, "[SourcePolicy] Audio file");
    }
    if (inspected.sizeBytes && outerLimit && inspected.sizeBytes > outerLimit) {
        throw createPayloadTooLargeError(inspected.sizeBytes, outerLimit, "[SourcePolicy] File");
    }
}

function validateDimensionAndDurationCaps(inspected, profile) {
    const mediaType = resolveInspectedType(inspected);

    if (mediaType === "image" && profile.maxImagePixels && inspected.width && inspected.height) {
        const pixels = inspected.width * inspected.height;
        if (pixels > profile.maxImagePixels) {
            const mp = (pixels / 1000000).toFixed(1);
            const maxMp = (profile.maxImagePixels / 1000000).toFixed(1);
            throw new ValidationError(`[SourcePolicy] Image resolution is too high (${mp}MP). Maximum allowed is ${maxMp}MP.`);
        }
    }

    if (mediaType === "video") {
        if (profile.maxVideoDurationSec && inspected.durationSec && inspected.durationSec > profile.maxVideoDurationSec) {
            throw new ValidationError(
                `[SourcePolicy] Video duration (${inspected.durationSec}s) exceeds maximum allowed ${profile.maxVideoDurationSec}s.`
            );
        }
        if (profile.maxVideoPixels && inspected.width && inspected.height) {
            const pixels = inspected.width * inspected.height;
            if (pixels > profile.maxVideoPixels) {
                const mp = (pixels / 1000000).toFixed(1);
                const maxMp = (profile.maxVideoPixels / 1000000).toFixed(1);
                throw new ValidationError(`[SourcePolicy] Video resolution is too high (${mp}MP). Maximum allowed is ${maxMp}MP.`);
            }
        }
    }

    if (mediaType === "audio") {
        if (profile.maxAudioDurationSec && inspected.durationSec && inspected.durationSec > profile.maxAudioDurationSec) {
            throw new ValidationError(
                `[SourcePolicy] Audio duration (${inspected.durationSec}s) exceeds maximum allowed ${profile.maxAudioDurationSec}s.`
            );
        }
    }
}

export class SourcePolicy {
    /**
     * Checks if an IP address belongs to a prohibited/internal range (SSRF defense).
     */
    static isPrivateOrRestrictedIp(ip) {
        if (!ip || !net.isIP(ip)) return true;

        if (ip === "::1" || ip === "::") return true;
        if (ip.startsWith("fe80:") || ip.startsWith("fc00:") || ip.startsWith("fd00:")) return true;

        if (ip.startsWith("::ffff:")) {
            return this.isPrivateOrRestrictedIp(ip.substring(7));
        }

        if (net.isIPv4(ip)) {
            const [a, b] = ip.split(".").map(Number);
            if (a === 0 || a === 127 || a === 10 || a >= 224) return true;
            if (a === 172 && b >= 16 && b <= 31) return true;
            if (a === 192 && b === 168) return true;
            if (a === 169 && b === 254) return true;
            if (a === 100 && b >= 64 && b <= 127) return true;
        }

        return false;
    }

    /**
     * Validates a target URL against SSRF attack vectors.
     * Resolves DNS to ensure no private IPs or cloud metadata endpoints are targeted.
     */
    static async validateUrl(urlString) {
        let parsed;
        try {
            parsed = new URL(urlString);
        } catch {
            throw new ValidationError(`[SourcePolicy] Invalid URL format: "${urlString}"`);
        }

        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new ValidationError(`[SourcePolicy] Prohibited URL protocol: "${parsed.protocol}". Only HTTP and HTTPS are allowed.`);
        }

        const hostname = parsed.hostname.toLowerCase();
        if (
            hostname === "localhost" ||
            hostname.endsWith(".localhost") ||
            hostname.endsWith(".local") ||
            hostname.endsWith(".internal")
        ) {
            throw new ValidationError(`[SourcePolicy] Access to local or internal domain "${hostname}" is forbidden (SSRF protection).`);
        }

        if (net.isIP(hostname)) {
            if (this.isPrivateOrRestrictedIp(hostname)) {
                throw new ValidationError(`[SourcePolicy] Access to private/internal IP address "${hostname}" is forbidden (SSRF protection).`);
            }
            return parsed;
        }

        await this._verifyResolvedDnsRecords(hostname);
        return parsed;
    }

    static async _verifyResolvedDnsRecords(hostname) {
        try {
            const records = await dns.lookup(hostname, { all: true });
            if (!records || !records.length) {
                throw new ValidationError(`[SourcePolicy] Could not resolve host "${hostname}".`);
            }

            for (const { address } of records) {
                if (this.isPrivateOrRestrictedIp(address)) {
                    throw new ValidationError(
                        `[SourcePolicy] Target host "${hostname}" resolves to restricted IP "${address}" (SSRF protection).`
                    );
                }
            }
        } catch (err) {
            if (err.message?.includes("SSRF protection")) throw err;
            throw new ValidationError(`[SourcePolicy] DNS resolution failed for "${hostname}": ${err.message}`);
        }
    }

    /**
     * Validates inspected media metadata against the policy/profile limits.
     */
    static validateMetadata(inspected, profile) {
        if (!inspected) {
            throw new ValidationError("[SourcePolicy] Media inspection failed: no metadata returned.");
        }

        validateAllowedTypeAndMime(inspected, profile);
        validateByteSizeCaps(inspected, profile);
        validateDimensionAndDurationCaps(inspected, profile);
        return true;
    }
}

export default SourcePolicy;
