/**
 * MediaMetadataExtractor.js
 * @owns System 4: Media & Storage — Server-side media metadata extraction.
 * - Images: uses `sharp` (width, height, format, file size)
 * - Videos: pure Node.js MP4/MOV ISO-BMFF & WebM/EBML parser (dimensions, duration, fps, has_audio, codec)
 * - Audio: pure Node.js WAV/FLAC/M4A/MP3/OGG/WebM parser (duration, sample_rate, channels, codec)
 */

import sharp from "sharp";
import { calculateAspectRatio, createLogger } from "#shared";

const logger = createLogger("media:metadata_extractor");

const VIDEO_CODEC_FOURCCS = new Set(["avc1", "avc3", "hvc1", "hev1", "mp4v", "vp09", "av01"]);
const EBML_MAX_SCAN_BYTES = 256 * 1024;

function getResolutionLabel(w, h) {
    const min = Math.min(w, h);
    if (min >= 2160) return "4K";
    if (min >= 1440) return "1440p";
    if (min >= 1080) return "1080p";
    if (min >= 720) return "720p";
    if (min >= 480) return "480p";
    return `${min}p`;
}

function buildFileSizeBase(buffer, fallbackFormat) {
    const fileSizeBytes = buffer.length;
    const fileSizeKB = Math.round(fileSizeBytes / 1024);
    const fileSizeMB = (fileSizeBytes / (1024 * 1024)).toFixed(2);
    return {
        file_size: fileSizeBytes,
        file_size_label: fileSizeKB >= 1024 ? `${fileSizeMB} MB` : `${fileSizeKB} KB`,
        format: fallbackFormat,
    };
}

function formatDuration(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// ── ISO-BMFF Box Helpers (MP4 / MOV / M4A) ───────────────────────────────────

function readIsoBox(buffer, offset, limit) {
    if (offset + 8 > limit) return null;
    let size = buffer.readUInt32BE(offset);
    const type = buffer.slice(offset + 4, offset + 8).toString("ascii");
    let headerSize = 8;

    if (size === 1) {
        if (offset + 16 > limit) return null;
        size = Number(buffer.readBigUInt64BE(offset + 8));
        headerSize = 16;
    } else if (size === 0) {
        size = limit - offset;
    }

    if (!Number.isFinite(size) || size < headerSize) return null;
    const end = Math.min(offset + size, limit);
    return { offset, size, headerSize, dataStart: offset + headerSize, end, type };
}

function findIsoBox(buffer, start, limit, targetType) {
    let offset = start;
    while (offset + 8 <= limit) {
        const box = readIsoBox(buffer, offset, limit);
        if (!box) break;
        if (box.type === targetType) return box;
        if (box.end <= offset) break;
        offset = box.end;
    }
    return null;
}

function parseMvhdBox(buffer, box) {
    if (box.dataStart + 1 > box.end) return null;
    const version = buffer.readUInt8(box.dataStart);
    let timescale = 0;
    let duration = 0;

    if (version === 1) {
        if (box.dataStart + 32 > box.end) return null;
        timescale = buffer.readUInt32BE(box.dataStart + 20);
        duration = Number(buffer.readBigUInt64BE(box.dataStart + 24));
    } else {
        if (box.dataStart + 20 > box.end) return null;
        timescale = buffer.readUInt32BE(box.dataStart + 12);
        duration = buffer.readUInt32BE(box.dataStart + 16);
    }

    if (timescale > 0 && duration > 0) {
        return { timescale, duration, exactSec: duration / timescale };
    }
    return null;
}

function parseTkhdDimensions(buffer, box) {
    if (box.dataStart + 1 > box.end) return null;
    const version = buffer.readUInt8(box.dataStart);
    const wOffset = version === 1 ? box.dataStart + 88 : box.dataStart + 76;
    if (wOffset + 8 > box.end) return null;

    const width = buffer.readUInt32BE(wOffset) >>> 16;
    const height = buffer.readUInt32BE(wOffset + 4) >>> 16;
    if (width > 0 && height > 0) return { width, height };
    return null;
}

function parseMdhdTimescale(buffer, box) {
    if (box.dataStart + 1 > box.end) return null;
    const version = buffer.readUInt8(box.dataStart);
    const tsOffset = version === 1 ? box.dataStart + 20 : box.dataStart + 12;
    if (tsOffset + 4 > box.end) return null;
    const timescale = buffer.readUInt32BE(tsOffset);
    return timescale > 0 ? timescale : null;
}

function parseHdlrType(buffer, box) {
    // FullBox: version/flags (4) + pre_defined (4) + handler_type (4)
    if (box.dataStart + 12 > box.end) return null;
    return buffer.slice(box.dataStart + 8, box.dataStart + 12).toString("ascii");
}

function parseSttsBox(buffer, box) {
    if (box.dataStart + 8 > box.end) return null;
    const entryCount = buffer.readUInt32BE(box.dataStart + 4);
    const maxEntries = Math.min(entryCount, 10000);
    let totalSamples = 0;
    let totalDelta = 0;
    let pos = box.dataStart + 8;

    for (let i = 0; i < maxEntries && pos + 8 <= box.end; i++) {
        const count = buffer.readUInt32BE(pos);
        const delta = buffer.readUInt32BE(pos + 4);
        totalSamples += count;
        totalDelta += count * delta;
        pos += 8;
    }

    if (totalSamples > 0 && totalDelta > 0) {
        return { totalSamples, totalDelta };
    }
    return null;
}

function parseStsdEntry(buffer, box) {
    // FullBox: version/flags (4) + entry_count (4) + SampleEntry (size 4 + format 4 + ...)
    if (box.dataStart + 16 > box.end) return null;
    const entryCount = buffer.readUInt32BE(box.dataStart + 4);
    if (entryCount < 1) return null;

    const entryStart = box.dataStart + 8;
    const entrySize = buffer.readUInt32BE(entryStart);
    const fourcc = buffer.slice(entryStart + 4, entryStart + 8).toString("ascii");
    const entryEnd = Math.min(entryStart + Math.max(entrySize, 8), box.end);

    let channels = null;
    let sampleRate = null;
    if (fourcc === "mp4a" && entryStart + 36 <= entryEnd) {
        // AudioSampleEntry: header(8) + reserved(6) + data_ref_idx(2) + reserved(8) + channelcount(2) + samplesize(2) + pre_defined(2) + reserved(2) + samplerate(4 fixed 16.16)
        channels = buffer.readUInt16BE(entryStart + 24) || null;
        sampleRate = (buffer.readUInt32BE(entryStart + 32) >>> 16) || null;
    }

    return { fourcc, channels, sampleRate };
}

function inspectIsoStbl(buffer, stblBox) {
    let codec = null;
    let stts = null;
    let audioChannels = null;
    let audioSampleRate = null;

    let pos = stblBox.dataStart;
    while (pos + 8 <= stblBox.end) {
        const box = readIsoBox(buffer, pos, stblBox.end);
        if (!box) break;

        if (box.type === "stsd") {
            const entry = parseStsdEntry(buffer, box);
            if (entry) {
                if (VIDEO_CODEC_FOURCCS.has(entry.fourcc)) codec = entry.fourcc;
                if (entry.channels) audioChannels = entry.channels;
                if (entry.sampleRate) audioSampleRate = entry.sampleRate;
            }
        } else if (box.type === "stts") {
            stts = parseSttsBox(buffer, box);
        }

        if (box.end <= pos) break;
        pos = box.end;
    }

    return { codec, stts, audioChannels, audioSampleRate };
}

function inspectIsoTrack(buffer, trakBox) {
    let width = null;
    let height = null;
    let handlerType = null;
    let mdhdTimescale = null;
    let codec = null;
    let stts = null;
    let audioChannels = null;
    let audioSampleRate = null;

    let pos = trakBox.dataStart;
    while (pos + 8 <= trakBox.end) {
        const box = readIsoBox(buffer, pos, trakBox.end);
        if (!box) break;

        if (box.type === "tkhd") {
            const dims = parseTkhdDimensions(buffer, box);
            if (dims) {
                width = dims.width;
                height = dims.height;
            }
        } else if (box.type === "mdia") {
            let mPos = box.dataStart;
            while (mPos + 8 <= box.end) {
                const mBox = readIsoBox(buffer, mPos, box.end);
                if (!mBox) break;

                if (mBox.type === "mdhd") {
                    mdhdTimescale = parseMdhdTimescale(buffer, mBox);
                } else if (mBox.type === "hdlr") {
                    handlerType = parseHdlrType(buffer, mBox);
                } else if (mBox.type === "minf") {
                    const stbl = findIsoBox(buffer, mBox.dataStart, mBox.end, "stbl");
                    if (stbl) {
                        const info = inspectIsoStbl(buffer, stbl);
                        if (info.codec) codec = info.codec;
                        if (info.stts) stts = info.stts;
                        if (info.audioChannels) audioChannels = info.audioChannels;
                        if (info.audioSampleRate) audioSampleRate = info.audioSampleRate;
                    }
                }

                if (mBox.end <= mPos) break;
                mPos = mBox.end;
            }
        } else if (box.type === "hdlr") {
            handlerType = parseHdlrType(buffer, box);
        }

        if (box.end <= pos) break;
        pos = box.end;
    }

    return { width, height, handlerType, mdhdTimescale, codec, stts, audioChannels, audioSampleRate };
}

function parseMp4VideoMetadata(buffer) {
    const moov = findIsoBox(buffer, 0, buffer.length, "moov");
    if (!moov) return null;

    let exactSec = null;
    let width = null;
    let height = null;
    let hasAudio = false;
    let fps = null;
    let codec = null;

    let inner = moov.dataStart;
    while (inner + 8 <= moov.end) {
        const box = readIsoBox(buffer, inner, moov.end);
        if (!box) break;

        if (box.type === "mvhd") {
            const mvhd = parseMvhdBox(buffer, box);
            if (mvhd) exactSec = mvhd.exactSec;
        } else if (box.type === "hdlr") {
            if (parseHdlrType(buffer, box) === "soun") hasAudio = true;
        } else if (box.type === "trak") {
            const track = inspectIsoTrack(buffer, box);
            if (track.handlerType === "soun") {
                hasAudio = true;
            }
            if (track.width && track.height && (!width || !height)) {
                width = track.width;
                height = track.height;
            }
            if (track.codec && !codec) {
                codec = track.codec;
            }
            const isVideoTrack = track.handlerType === "vide" || (track.width && track.height);
            if (isVideoTrack && track.mdhdTimescale && track.stts && fps === null) {
                fps = Math.round(((track.stts.totalSamples * track.mdhdTimescale) / track.stts.totalDelta) * 100) / 100;
            }
        }

        if (box.end <= inner) break;
        inner = box.end;
    }

    const durationSec = exactSec !== null ? Math.round(exactSec * 100) / 100 : null;
    const durationMs =
        durationSec !== null
            ? (durationSec > 0 ? Math.round(durationSec * 1000) : Math.round(exactSec * 1000))
            : null;

    return { width, height, durationSec, durationMs, hasAudio, fps, codec };
}

// ── WebM / EBML Pure-JS Parser ───────────────────────────────────────────────

function readEbmlVint(buffer, offset, limit, keepMarker) {
    if (offset >= limit) return null;
    const first = buffer[offset];
    if (first === 0) return null;

    let length = 1;
    let mask = 0x80;
    while (length <= 8 && (first & mask) === 0) {
        length += 1;
        mask >>= 1;
    }
    if (length > 8 || offset + length > limit) return null;

    const firstPayload = keepMarker ? first : first & (mask - 1);
    let value = firstPayload;
    let allOnes = !keepMarker && firstPayload === (mask - 1);

    for (let i = 1; i < length; i++) {
        const b = buffer[offset + i];
        if (!keepMarker && b !== 0xff) allOnes = false;
        value = value * 256 + b;
    }

    return { value: (!keepMarker && allOnes) ? null : value, length };
}

function readEbmlUint(buffer, offset, length) {
    if (length <= 0 || length > 8 || offset + length > buffer.length) return null;
    let value = 0;
    for (let i = 0; i < length; i++) {
        value = value * 256 + buffer[offset + i];
    }
    return value;
}

function readEbmlFloat(buffer, offset, length) {
    if (length === 4 && offset + 4 <= buffer.length) return buffer.readFloatBE(offset);
    if (length === 8 && offset + 8 <= buffer.length) return buffer.readDoubleBE(offset);
    return null;
}

function normalizeEbmlCodec(codecId) {
    const normalized = String(codecId || "").trim().toUpperCase();
    if (normalized === "V_VP8") return "vp8";
    if (normalized === "V_VP9") return "vp9";
    if (normalized === "V_AV1") return "av1";
    if (normalized === "A_OPUS") return "opus";
    if (normalized === "A_VORBIS") return "vorbis";
    return normalized ? normalized.toLowerCase() : null;
}

const EBML_CONTAINERS = new Set([0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0]);

function walkEbmlElements(buffer, start, limit, state, depth = 0) {
    if (depth > 8) return;
    let pos = start;

    while (pos < limit) {
        const idInfo = readEbmlVint(buffer, pos, limit, true);
        if (!idInfo) break;
        pos += idInfo.length;

        const sizeInfo = readEbmlVint(buffer, pos, limit, false);
        if (!sizeInfo) break;
        pos += sizeInfo.length;

        const elemEnd = sizeInfo.value === null ? limit : Math.min(pos + sizeInfo.value, limit);
        const elemLen = elemEnd - pos;

        // Stop scanning once media clusters begin
        if (idInfo.value === 0x1f43b675) break;

        if (EBML_CONTAINERS.has(idInfo.value)) {
            walkEbmlElements(buffer, pos, elemEnd, state, depth + 1);
        } else if (idInfo.value === 0x2ad7b1) {
            const ts = readEbmlUint(buffer, pos, elemLen);
            if (ts && ts > 0) state.timecodeScale = ts;
        } else if (idInfo.value === 0x4489) {
            const dur = readEbmlFloat(buffer, pos, elemLen);
            if (dur !== null && Number.isFinite(dur) && dur > 0) state.rawDuration = dur;
        } else if (idInfo.value === 0xb0) {
            const w = readEbmlUint(buffer, pos, elemLen);
            if (w && w > 0 && !state.width) state.width = w;
        } else if (idInfo.value === 0xba) {
            const h = readEbmlUint(buffer, pos, elemLen);
            if (h && h > 0 && !state.height) state.height = h;
        } else if (idInfo.value === 0x83) {
            const trackType = readEbmlUint(buffer, pos, elemLen);
            if (trackType === 2) state.hasAudio = true;
        } else if (idInfo.value === 0x86 && elemLen > 0 && elemLen <= 64) {
            const codecStr = buffer.slice(pos, elemEnd).toString("ascii").replace(/\0+$/, "");
            const normalized = normalizeEbmlCodec(codecStr);
            if (normalized) {
                if (codecStr.startsWith("V_") && !state.videoCodec) state.videoCodec = normalized;
                if (codecStr.startsWith("A_") && !state.audioCodec) state.audioCodec = normalized;
            }
        }

        if (elemEnd <= pos && sizeInfo.value !== 0) break;
        pos = elemEnd;
    }
}

function parseWebmMetadata(buffer) {
    if (
        buffer.length < 4 ||
        buffer[0] !== 0x1a ||
        buffer[1] !== 0x45 ||
        buffer[2] !== 0xdf ||
        buffer[3] !== 0xa3
    ) {
        return null;
    }

    const scanLimit = Math.min(buffer.length, EBML_MAX_SCAN_BYTES);
    const state = {
        timecodeScale: 1000000,
        rawDuration: null,
        width: null,
        height: null,
        hasAudio: false,
        videoCodec: null,
        audioCodec: null,
    };

    walkEbmlElements(buffer, 0, scanLimit, state, 0);

    let durationSec = null;
    let durationMs = null;
    if (state.rawDuration !== null) {
        const exactSec = (state.rawDuration * state.timecodeScale) / 1e9;
        if (exactSec > 0) {
            durationSec = Math.round(exactSec * 100) / 100;
            durationMs = Math.round(exactSec * 1000);
        }
    }

    return {
        width: state.width,
        height: state.height,
        durationSec,
        durationMs,
        hasAudio: state.hasAudio,
        codec: state.videoCodec || state.audioCodec || null,
        audioCodec: state.audioCodec,
    };
}

// ── Audio Parsers (WAV, FLAC, M4A, MP3/OGG/AAC/WebM) ─────────────────────────

function parseWavMetadata(buffer) {
    if (
        buffer.length < 12 ||
        buffer.slice(0, 4).toString("ascii") !== "RIFF" ||
        buffer.slice(8, 12).toString("ascii") !== "WAVE"
    ) {
        return { codec: "pcm", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
    }

    let channels = null;
    let sampleRate = null;
    let byteRate = null;
    let bitsPerSample = null;
    let dataSize = null;

    let offset = 12;
    while (offset + 8 <= buffer.length) {
        const chunkId = buffer.slice(offset, offset + 4).toString("ascii");
        const chunkSize = buffer.readUInt32LE(offset + 4);
        const dataStart = offset + 8;

        if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= buffer.length) {
            channels = buffer.readUInt16LE(dataStart + 2) || null;
            sampleRate = buffer.readUInt32LE(dataStart + 4) || null;
            byteRate = buffer.readUInt32LE(dataStart + 8) || null;
            bitsPerSample = buffer.readUInt16LE(dataStart + 14) || null;
        } else if (chunkId === "data") {
            dataSize = chunkSize === 0xffffffff ? Math.max(0, buffer.length - dataStart) : chunkSize;
        }

        const padded = chunkSize + (chunkSize % 2);
        const nextOffset = dataStart + padded;
        if (nextOffset <= offset) break;
        offset = nextOffset;
    }

    if ((!byteRate || byteRate <= 0) && sampleRate && channels && bitsPerSample) {
        byteRate = sampleRate * channels * (bitsPerSample / 8);
    }

    let durationSec = null;
    let durationMs = null;
    if (byteRate && byteRate > 0 && dataSize && dataSize > 0) {
        const exactSec = dataSize / byteRate;
        durationMs = Math.round(exactSec * 1000);
        durationSec = Math.round(exactSec * 1000) / 1000;
    }

    return {
        codec: "pcm",
        sample_rate: sampleRate,
        channels,
        duration_sec: durationSec,
        duration_ms: durationMs,
    };
}

function parseFlacMetadata(buffer) {
    if (buffer.length < 42 || buffer.slice(0, 4).toString("ascii") !== "fLaC") {
        return { codec: "flac", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
    }

    let offset = 4;
    while (offset + 4 <= buffer.length) {
        const headerByte = buffer.readUInt8(offset);
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLen = (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3];
        const dataStart = offset + 4;

        if (blockType === 0 && blockLen >= 34 && dataStart + 18 <= buffer.length) {
            const b10 = buffer[dataStart + 10];
            const b11 = buffer[dataStart + 11];
            const b12 = buffer[dataStart + 12];
            const b13 = buffer[dataStart + 13];

            const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
            const channels = ((b12 >> 1) & 0x07) + 1;
            const totalSamplesHigh = b13 & 0x0f;
            const totalSamplesLow = buffer.readUInt32BE(dataStart + 14);
            const totalSamples = totalSamplesHigh * 0x100000000 + totalSamplesLow;

            let durationSec = null;
            let durationMs = null;
            if (sampleRate > 0 && totalSamples > 0) {
                const exactSec = totalSamples / sampleRate;
                durationMs = Math.round(exactSec * 1000);
                durationSec = Math.round(exactSec * 1000) / 1000;
            }

            return {
                codec: "flac",
                sample_rate: sampleRate || null,
                channels: channels || null,
                duration_sec: durationSec,
                duration_ms: durationMs,
            };
        }

        if (isLast || blockLen === 0) break;
        offset = dataStart + blockLen;
    }

    return { codec: "flac", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
}

function parseM4aMetadata(buffer) {
    const moov = findIsoBox(buffer, 0, buffer.length, "moov");
    let durationSec = null;
    let durationMs = null;
    let sampleRate = null;
    let channels = null;

    if (moov) {
        let pos = moov.dataStart;
        while (pos + 8 <= moov.end) {
            const box = readIsoBox(buffer, pos, moov.end);
            if (!box) break;

            if (box.type === "mvhd") {
                const mvhd = parseMvhdBox(buffer, box);
                if (mvhd) {
                    durationMs = Math.round(mvhd.exactSec * 1000);
                    durationSec = Math.round(mvhd.exactSec * 1000) / 1000;
                }
            } else if (box.type === "trak") {
                const track = inspectIsoTrack(buffer, box);
                if (track.audioSampleRate && !sampleRate) sampleRate = track.audioSampleRate;
                if (track.audioChannels && !channels) channels = track.audioChannels;
            }

            if (box.end <= pos) break;
            pos = box.end;
        }
    }

    return {
        codec: "aac",
        sample_rate: sampleRate,
        channels,
        duration_sec: durationSec,
        duration_ms: durationMs,
    };
}

// ── Image Metadata (via sharp) ───────────────────────────────────────────────
export async function extractImageMetadata(buffer, mime) {
    try {
        const meta = await sharp(buffer).metadata();
        let w = meta.width;
        let h = meta.height;

        // Handle EXIF orientation: orientations 5, 6, 7, 8 rotate 90 or 270 degrees,
        // which flips width and height in the browser.
        if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8) {
            w = meta.height;
            h = meta.width;
        }

        const base = buildFileSizeBase(buffer, meta.format?.toUpperCase() || mime?.split("/")[1]?.toUpperCase());

        return {
            width:      w,
            height:     h,
            ratio:      calculateAspectRatio(w, h),
            resolution: getResolutionLabel(w, h),
            size:       `${w}x${h}`,
            ...base,
        };
    } catch (err) {
        logger.warn({ err: err.message }, "[MetadataExtractor] Image parsing failed");
        return null;
    }
}

// ── Audio Metadata (pure Node.js binary parsers) ─────────────────────────────
export function extractAudioMetadata(buffer, mime) {
    try {
        const normalizedMime = String(mime || "").trim().toLowerCase();
        const fallbackFormat = normalizedMime.split("/")[1]?.toUpperCase() || "AUDIO";
        const base = buildFileSizeBase(buffer, fallbackFormat);

        let parsed;
        let format = fallbackFormat;

        if (normalizedMime === "audio/wav" || normalizedMime === "audio/x-wav") {
            format = "WAV";
            parsed = parseWavMetadata(buffer);
        } else if (normalizedMime === "audio/flac") {
            format = "FLAC";
            parsed = parseFlacMetadata(buffer);
        } else if (normalizedMime === "audio/mp4" || normalizedMime === "audio/x-m4a") {
            format = "M4A";
            parsed = parseM4aMetadata(buffer);
        } else if (normalizedMime === "audio/mpeg") {
            format = "MP3";
            parsed = { codec: "mp3", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
        } else if (normalizedMime === "audio/ogg") {
            format = "OGG";
            parsed = { codec: "ogg", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
        } else if (normalizedMime === "audio/aac") {
            format = "AAC";
            parsed = { codec: "aac", sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
        } else if (normalizedMime === "audio/webm") {
            format = "WEBM";
            const webm = parseWebmMetadata(buffer);
            parsed = {
                codec: webm?.audioCodec || webm?.codec || "opus",
                sample_rate: null,
                channels: null,
                duration_sec: webm?.durationSec ?? null,
                duration_ms: webm?.durationMs ?? null,
            };
        } else {
            parsed = { codec: null, sample_rate: null, channels: null, duration_sec: null, duration_ms: null };
        }

        return {
            ...base,
            format,
            has_audio: true,
            codec: parsed.codec,
            sample_rate: parsed.sample_rate,
            channels: parsed.channels,
            duration_sec: parsed.duration_sec,
            duration_ms: parsed.duration_ms,
            ...(parsed.duration_sec !== null ? { duration_label: formatDuration(parsed.duration_sec) } : {}),
        };
    } catch (err) {
        logger.warn({ err: err.message }, "[MetadataExtractor] Audio parsing failed");
        return null;
    }
}

// ── Video Metadata (pure Node.js MP4/MOV & WebM/EBML parser) ─────────────────
/**
 * Parses an MP4/MOV or WebM buffer to extract width, height, duration, fps, has_audio, and codec.
 */
export function extractVideoMetadata(buffer, mime) {
    try {
        const base = buildFileSizeBase(buffer, mime?.split("/")[1]?.toUpperCase() || "VIDEO");

        let parsed = null;
        if (mime === "video/mp4" || mime === "video/quicktime") {
            parsed = parseMp4VideoMetadata(buffer);
        } else if (mime === "video/webm") {
            parsed = parseWebmMetadata(buffer);
        }

        if (!parsed) return base;

        const { width, height, durationSec, durationMs, hasAudio, fps, codec } = parsed;

        return {
            ...base,
            ...(width && height ? {
                width,
                height,
                ratio: calculateAspectRatio(width, height),
                resolution: getResolutionLabel(width, height),
                size: `${width}x${height}`,
            } : {}),
            ...(durationSec !== null ? {
                duration_sec:   durationSec,
                duration_ms:    durationMs ?? Math.round(durationSec * 1000),
                duration_label: formatDuration(durationSec),
            } : {}),
            ...(typeof hasAudio === "boolean" ? { has_audio: hasAudio } : {}),
            ...(fps !== null && fps !== undefined ? { fps } : {}),
            ...(codec ? { codec } : {}),
        };
    } catch (err) {
        logger.warn({ err: err.message }, "[MetadataExtractor] Video parsing failed");
        return null;
    }
}

// ── Router: dispatch to correct extractor ────────────────────────────────────
export async function extractMediaMetadata(buffer, mime) {
    if (!buffer || !mime) return null;
    if (mime.startsWith("image/")) return await extractImageMetadata(buffer, mime);
    if (mime.startsWith("video/")) return extractVideoMetadata(buffer, mime);
    if (mime.startsWith("audio/")) return extractAudioMetadata(buffer, mime);
    return null;
}
