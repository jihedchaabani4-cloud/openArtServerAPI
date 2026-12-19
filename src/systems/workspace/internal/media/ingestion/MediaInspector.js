/**
 * MediaInspector
 * Deep content inspection, magic-bytes sniffing, and metadata extraction.
 * Never trusts remote server claims or browser headers.
 */

import sharp from "sharp";
import { extractAudioMetadata, extractVideoMetadata } from "./MediaMetadataExtractor.js";
import { calculateAspectRatio } from "#shared";

function getResolutionLabel(w, h) {
    if (!w || !h) return null;
    const min = Math.min(w, h);
    if (min >= 2160) return "4K";
    if (min >= 1440) return "1440p";
    if (min >= 1080) return "1080p";
    if (min >= 720) return "720p";
    if (min >= 480) return "480p";
    return `${min}p`;
}

export class MediaInspector {
    /**
     * Sniffs magic bytes to determine the true content type.
     *
     * @param {Buffer} buffer
     * @returns {string | null} Detected MIME type
     */
    static sniffMagicBytes(buffer) {
        if (!buffer || buffer.length < 4) return null;

        // 1. Dangerous signatures detection
        // Windows PE (MZ)
        if (buffer[0] === 0x4d && buffer[1] === 0x5a) {
            throw new Error("[MediaInspector] Executable binary payload (MZ) detected. Ingestion rejected.");
        }
        // Linux ELF
        if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
            throw new Error("[MediaInspector] Executable ELF binary detected. Ingestion rejected.");
        }
        // HTML / Script sniffing (XSS payload in image disguise)
        const headerText = buffer.slice(0, 256).toString("utf8").toLowerCase();
        if (
            headerText.includes("<!doctype") ||
            headerText.includes("<html") ||
            headerText.includes("<script") ||
            headerText.includes("<?php")
        ) {
            throw new Error("[MediaInspector] HTML / Script markup payload detected. Ingestion rejected.");
        }
        // SVG / XML sniffing
        if (
            headerText.includes("<svg") ||
            headerText.includes("<?xml") ||
            headerText.includes("<xml") ||
            headerText.includes("xmlns=\"http://www.w3.org/2000/svg\"")
        ) {
            throw new Error("[MediaInspector] SVG / XML markup payload detected. Vector graphics and scriptable XML are not permitted in raster image ingestion.");
        }
        // ZIP archive signatures (PK\x03\x04, PK\x05\x06, PK\x07\x08)
        if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
            throw new Error("[MediaInspector] ZIP archive payload (PK) detected. Ingestion rejected.");
        }

        // 2. Image Signatures
        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if (
            buffer[0] === 0x89 &&
            buffer[1] === 0x50 &&
            buffer[2] === 0x4e &&
            buffer[3] === 0x47 &&
            buffer[4] === 0x0d &&
            buffer[5] === 0x0a &&
            buffer[6] === 0x1a &&
            buffer[7] === 0x0a
        ) {
            return "image/png";
        }

        // JPEG: FF D8 FF
        if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
            return "image/jpeg";
        }

        // GIF: GIF87a or GIF89a
        if (
            buffer[0] === 0x47 &&
            buffer[1] === 0x49 &&
            buffer[2] === 0x46 &&
            buffer[3] === 0x38
        ) {
            return "image/gif";
        }

        // WebP: RIFF....WEBP
        if (
            buffer.length >= 12 &&
            buffer.slice(0, 4).toString("ascii") === "RIFF" &&
            buffer.slice(8, 12).toString("ascii") === "WEBP"
        ) {
            return "image/webp";
        }

        // 3. Audio Signatures
        // WAV: RIFF....WAVE
        if (
            buffer.length >= 12 &&
            buffer.slice(0, 4).toString("ascii") === "RIFF" &&
            buffer.slice(8, 12).toString("ascii") === "WAVE"
        ) {
            return "audio/wav";
        }

        // MP3: ID3v2 header ("ID3") or raw MPEG audio frame sync
        if (
            (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) ||
            (buffer[0] === 0xff &&
                (buffer[1] === 0xfb || buffer[1] === 0xfa || buffer[1] === 0xf3 || buffer[1] === 0xf2))
        ) {
            return "audio/mpeg";
        }

        // AAC (ADTS): FF F1 or FF F9
        if (buffer[0] === 0xff && (buffer[1] === 0xf1 || buffer[1] === 0xf9)) {
            return "audio/aac";
        }

        // OGG: OggS
        if (
            buffer[0] === 0x4f &&
            buffer[1] === 0x67 &&
            buffer[2] === 0x67 &&
            buffer[3] === 0x53
        ) {
            return "audio/ogg";
        }

        // FLAC: fLaC
        if (
            buffer[0] === 0x66 &&
            buffer[1] === 0x4c &&
            buffer[2] === 0x61 &&
            buffer[3] === 0x43
        ) {
            return "audio/flac";
        }

        // 4. Video / Audio / Image ISO Box Signatures (MP4, MOV, M4A, AVIF, HEIC)
        if (buffer.length >= 8) {
            const box = buffer.slice(4, 8).toString("ascii").toLowerCase();
            if (box === "moov" || box === "wide") {
                return "video/quicktime";
            }
        }
        if (buffer.length >= 12 && buffer.slice(4, 8).toString("ascii") === "ftyp") {
            const brand = buffer.slice(8, 12).toString("ascii").toLowerCase();
            if (brand.includes("avif") || brand.includes("avis")) {
                return "image/avif";
            }
            if (
                brand.includes("heic") ||
                brand.includes("heix") ||
                brand.includes("heim") ||
                brand.includes("heis") ||
                brand.includes("mif1") ||
                brand.includes("msf1")
            ) {
                return "image/heic";
            }
            if (brand.startsWith("m4a") || brand.startsWith("m4b")) {
                return "audio/mp4";
            }
            if (brand.includes("qt")) {
                return "video/quicktime";
            }
            return "video/mp4";
        }

        // WebM / Matroska: 1A 45 DF A3
        if (
            buffer[0] === 0x1a &&
            buffer[1] === 0x45 &&
            buffer[2] === 0xdf &&
            buffer[3] === 0xa3
        ) {
            return "video/webm";
        }

        return null;
    }

    /**
     * Deeply inspects the buffer, verifies claimed vs detected format,
     * and extracts exact dimensions, duration, resolution, and audio/video metadata.
     *
     * @param {Buffer} buffer
     * @param {string | null} [claimedMime]
     * @returns {Promise<Object>}
     */
    static async inspect(buffer, claimedMime = null) {
        if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
            throw new Error("[MediaInspector] Buffer is empty or invalid.");
        }

        const detectedMime = this.sniffMagicBytes(buffer);
        if (!detectedMime) {
            throw new Error(
                `[MediaInspector] Unrecognized or unsupported file format (detected: null, claimed: "${claimedMime}").`
            );
        }

        const normalizedClaimed = typeof claimedMime === "string" ? claimedMime.trim().toLowerCase() : null;
        const webmAudioMatch = normalizedClaimed === "audio/webm" && detectedMime === "video/webm";

        if (
            normalizedClaimed &&
            !normalizedClaimed.startsWith("multipart/") &&
            !normalizedClaimed.startsWith("application/octet-stream")
        ) {
            const bothVideo = normalizedClaimed.startsWith("video/") && detectedMime.startsWith("video/");
            const bothImage = normalizedClaimed.startsWith("image/") && detectedMime.startsWith("image/");
            const bothAudio = normalizedClaimed.startsWith("audio/") && detectedMime.startsWith("audio/");
            if (!bothVideo && !bothImage && !bothAudio && !webmAudioMatch && normalizedClaimed !== detectedMime) {
                throw new Error(
                    `[MediaInspector] Content inspection failed: declared MIME "${claimedMime}" does not match file bytes ("${detectedMime}").`
                );
            }
        }

        const effectiveMime = webmAudioMatch ? "audio/webm" : detectedMime;
        const isAudio = effectiveMime.startsWith("audio/");
        const isVideo = effectiveMime.startsWith("video/");
        const isImage = effectiveMime.startsWith("image/");
        const sizeBytes = buffer.length;

        // ── Audio Inspection (pure JS — NEVER passed to Sharp) ────────────────
        if (isAudio) {
            const audioMeta = extractAudioMetadata(buffer, effectiveMime) || {};
            const durationSec = audioMeta.duration_sec ?? null;
            const durationMs =
                audioMeta.duration_ms ??
                (durationSec !== null ? Math.round(durationSec * 1000) : null);

            return {
                isValid: true,
                detectedMime: effectiveMime,
                mime: effectiveMime,
                type: "audio",
                mediaType: "audio",
                format: audioMeta.format || effectiveMime.split("/")[1]?.toUpperCase() || "AUDIO",
                width: null,
                height: null,
                ratio: null,
                aspectRatio: null,
                resolution: null,
                durationSec,
                durationMs,
                hasAudio: true,
                codec: audioMeta.codec ?? null,
                sampleRate: audioMeta.sample_rate ?? null,
                channels: audioMeta.channels ?? null,
                sizeBytes,
            };
        }

        // ── Video Inspection ──────────────────────────────────────────────────
        if (isVideo) {
            const videoMeta = extractVideoMetadata(buffer, effectiveMime) || {};
            const width = videoMeta.width || null;
            const height = videoMeta.height || null;
            const durationSec = videoMeta.duration_sec ?? null;
            const durationMs =
                videoMeta.duration_ms ??
                (durationSec !== null ? Math.round(durationSec * 1000) : null);
            const ratio = width && height ? calculateAspectRatio(width, height) : "16:9";

            return {
                isValid: true,
                detectedMime: effectiveMime,
                mime: effectiveMime,
                type: "video",
                mediaType: "video",
                format: videoMeta.format || "MP4",
                width: width || 1920,
                height: height || 1080,
                durationSec,
                durationMs,
                fps: videoMeta.fps ?? null,
                hasAudio: videoMeta.has_audio ?? null,
                codec: videoMeta.codec ?? null,
                ratio,
                aspectRatio: ratio,
                resolution: width && height ? getResolutionLabel(width, height) : null,
                sizeBytes,
            };
        }

        if (!isImage) {
            throw new Error(
                `[MediaInspector] Unsupported media MIME "${effectiveMime}" (claimed "${claimedMime}").`
            );
        }

        // ── Image Inspection (via Sharp) ──────────────────────────────────────
        try {
            const meta = await sharp(buffer).metadata();
            if (!meta || !meta.width || !meta.height) {
                throw new Error("Sharp could not decode image headers.");
            }

            let width = meta.width;
            let height = meta.height;

            // Handle EXIF orientation: orientations 5, 6, 7, 8 rotate 90 or 270 degrees,
            // which flips width and height in the browser.
            if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8) {
                width = meta.height;
                height = meta.width;
            }

            const format = (meta.format || effectiveMime.split("/")[1] || "JPEG").toUpperCase();

            // Canonicalize detected MIME based on sharp's decoded format if magic bytes were ambiguous
            let finalMime = effectiveMime;
            if (meta.format === "jpeg") finalMime = "image/jpeg";
            else if (meta.format === "png") finalMime = "image/png";
            else if (meta.format === "webp") finalMime = "image/webp";
            else if (meta.format === "avif") finalMime = "image/avif";
            else if (meta.format === "gif") finalMime = "image/gif";

            const ratio = calculateAspectRatio(width, height);

            return {
                isValid: true,
                detectedMime: finalMime,
                mime: finalMime,
                type: "image",
                mediaType: "image",
                format,
                width,
                height,
                durationSec: null,
                durationMs: null,
                ratio,
                aspectRatio: ratio,
                resolution: getResolutionLabel(width, height),
                sizeBytes,
            };
        } catch (sharpErr) {
            throw new Error(
                `[MediaInspector] Image content inspection failed (claimed "${claimedMime}", detected "${detectedMime}"): ${sharpErr.message}`
            );
        }
    }
}

export default MediaInspector;
