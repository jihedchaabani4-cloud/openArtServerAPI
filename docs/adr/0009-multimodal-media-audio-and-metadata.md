---
status: accepted
---

# Multimodal Media (Audio & Video), Metadata Extraction & Terminal-Success Safety (`media`)

- **Status:** Accepted

## Context

With Base 1 (`docs/adr/0008-declarative-workflow-rules-and-media-resolution.md`) introducing declarative workflow rules and generic `mediaParameters` resolution (including `audio_url`, `audio_urls`, and `reference_video`) across System 9 (`src/systems/workflow-engine/`) and System 1 (`src/systems/generation/`), System 4 (`src/systems/media/`) still had four structural gaps that prevented it from serving as a true multimodal (`image` / `video` / `audio`) asset layer: <!-- no-check -->

1. **Image/video-only ingestion and storage:** `src/shared/utils/mediaTypeUtils.js` and the ingestion pipeline (`src/systems/media/internal/media/ingestion/UploadPolicy.js`, `MediaInspector.js`, `MediaMetadataExtractor.js`, `SourceReader.js`, `SourcePolicy.js`) treated media as a binary `video` vs. `image` split. Audio assets had no magic-byte sniffing, no pure-JS metadata extraction, no audio upload/duration limits, and would be rejected or misrouted into image inspection (`sharp`). Similarly, `src/systems/media/internal/media/storage/StoragePathResolver.js`, `StorageService.js`, `src/systems/media/internal/media/services/MediaUploadService.js`, and `persistExternalMedia()` in `src/systems/media/public/tools.js` lacked dedicated audio folder allowlists (`audio_uploads`, `audio_outputs`, `thumbnails`, `exports`), audio MIME-to-extension mappings, and `saveType`-aware audio persistence. <!-- no-check -->
2. **Rigid visual-only database schema and discarded technical metadata:** `public.media` previously forced `width integer NOT NULL CHECK (width > 0)` and `height integer NOT NULL CHECK (height > 0)` top-level columns with no fields for `media_type`, `duration_ms`, `fps`, `has_audio`, `codec`, `mime_type`, `file_size`, `sample_rate`, `channels`, or `thumbnail_url`. Audio-only rows could not be stored without fabricating fake dimensions (such as `1024x1024`), and adding future modalities (3D, subtitles, LUTs) would continually bloat top-level sparse columns on `public.media`.
3. **Hermetic testability constraint:** Relying on external native binaries (such as `ffprobe`) inside `MediaMetadataExtractor.js` would break hermetic unit/integration tests and complicate container builds across environments.
4. **Multi-output failure corruption risk:** In `src/systems/media/public/tools.js` and `src/systems/media/internal/media/services/MediaLifecycleService.js`, `markMediaFailed` could overwrite a media row that had already reached terminal `status = 'success'`, risking silent corruption of completed outputs in multi-output or chained DAG workflows if a later node failed. <!-- no-check -->

## Decision

System 4 (`src/systems/media/`) and `public.media` adopt first-class multimodal (`image` / `video` / `audio`) support with pure-JS inspection, universal columns paired with a unified `metadata jsonb` column, updated placeholder RPCs, and terminal-success write protection: <!-- no-check -->

1. **First-Class 3-Way Multimodal Support (`image` / `video` / `audio`):**
   - `src/shared/utils/mediaTypeUtils.js` adds audio extension and MIME detection (`mp3`, `wav`, `m4a`, `ogg`, `flac`, `aac`, `opus`, `weba`; `audio/*`) while keeping existing `image` and `video` classification intact.
   - `src/systems/media/internal/media/ingestion/UploadPolicy.js` defines `DEFAULT_AUDIO_MIMES`, `DEFAULT_MAX_AUDIO_SIZE` (50MB), and `DEFAULT_MAX_AUDIO_DURATION_SEC` (600s), enabling `audio` alongside `image` and `video` on general and generated-output policies while keeping character and element policies strictly image-only. <!-- no-check -->
   - `src/systems/media/internal/media/ingestion/SourceReader.js` and `src/systems/media/internal/media/ingestion/SourcePolicy.js` replace binary image/video branching with 3-way `audio` / `video` / `image` classification and validate audio size and duration limits alongside image and video limits. <!-- no-check -->
   - `src/systems/media/internal/media/storage/StoragePathResolver.js` allowlists `audio_uploads`, `audio_outputs`, `thumbnails`, and `exports`; `src/systems/media/internal/media/storage/StorageService.js` and `src/systems/media/internal/media/services/MediaUploadService.js` add audio magic-byte detection and MIME-to-extension mappings; `persistExternalMedia()` in `src/systems/media/public/tools.js` honors `saveType` (including `audio_output`, `video_output`, and `workflow_output`) via `src/systems/media/internal/media/services/saveTypes.js` without breaking the existing `#media/tools` export surface. <!-- no-check -->
2. **Pure-JS Magic-Byte Sniffing & Metadata Extraction (Zero External Binary Dependency):**
   - `src/systems/media/internal/media/ingestion/MediaInspector.js` sniffs audio container magic bytes in pure JS: WAV (`RIFF....WAVE`), MP3 (`ID3` / MPEG sync), OGG (`OggS`), FLAC (`fLaC`), and M4A (`ftypM4A ` / `ftypM4B `, explicitly distinguished from MP4 video brands like `ftypisom` and `ftypmp42`). <!-- no-check -->
   - `MediaInspector.inspect()` branches cleanly across `audio`, `video`, and `image` â€” never passing audio buffers into `sharp` â€” and returns `width: null`, `height: null`, and `aspectRatio: null` for audio alongside `durationMs`, `hasAudio: true`, `codec`, `sampleRate`, `channels`, and `sizeBytes`.
   - `src/systems/media/internal/media/ingestion/MediaMetadataExtractor.js` parses WAV (`fmt ` + `data` chunks), FLAC (`STREAMINFO`), and M4A (`mvhd`) headers in pure JS (with graceful codec fallback for MP3/OGG), and extends MP4/MOV (`moov` `soun` track detection, `stts`/`mdhd` FPS, codec atom, `duration_ms`) and WebM (EBML) extraction for video. <!-- no-check -->
3. **Universal Columns + Unified `metadata jsonb` Schema & Updated RPCs:**
   - `supabase/migrations/20261205081500_baseline.sql` (consolidated baseline) keeps `public.media` strictly to universal cross-modality columns (`media_type text NOT NULL DEFAULT 'image'`, `mime_type text`, `file_size bigint`) plus `metadata jsonb NOT NULL DEFAULT '{}'::jsonb` with named `CHECK` constraints (`media_media_type_check`, `media_file_size_check`, `media_metadata_object_check`, `media_metadata_dimensions_check`) and composite index `idx_media_project_media_type (project_id, media_type)`.
   - All existing `width`/`height` rows are backfilled into `metadata` (`{"width": ..., "height": ...}`), existing video rows (from URL extension or `video` `step_id`) are backfilled to `media_type = 'video'`, and the rigid top-level `width` / `height` columns are dropped.
   - Placeholder RPCs (`create_generation_placeholder_atomic` and `create_workflow_with_placeholder_media`) write `media_type` + `metadata jsonb` directly instead of dropped `width`/`height` columns.
   - `src/systems/media/internal/media/db/MediaRepository.js` and `AssetMediaRepository.js` (formerly WorkflowMediaRepository.js, renamed in ADR-0015) act as the persistence seam: packing modality-specific fields (`width`, `height`, `duration_ms`, `fps`, `has_audio`, `codec`, `sample_rate`, `channels`, `thumbnail_url`) into `metadata jsonb` on writes (never fabricating `width`/`height` for audio) and hydrating normalized DTO fields on reads for backward compatibility with `src/systems/workspace/internal/services/ProjectReadService.js`, `src/systems/generation/internal/services/GenerationService.js`, and `#media/tools`. <!-- no-check -->
4. **Terminal-Success Protection in `markMediaFailed`:**
   - `markMediaFailed` in `src/systems/media/public/tools.js` and `src/systems/media/internal/media/services/MediaLifecycleService.js` refuses to overwrite any media row already in terminal `status = 'success'`, ensuring downstream failures in multi-output or chained DAG workflows cannot corrupt already-committed media. <!-- no-check -->

## Alternatives Considered

1. **Shell out to `ffprobe` for audio/video inspection:** Rejected. Introduces an external OS binary dependency, slows down upload inspection, and breaks hermetic test execution in CI and local Node environments.
2. **Store audio dimensions as dummy `1x1` or `1024x1024` integers on top-level columns:** Rejected. Leaks nonsensical visual dimensions into API DTOs and forces every asset type to carry visual columns.
3. **Add separate top-level nullable columns (`width`, `height`, `duration_ms`, `fps`, `has_audio`, `codec`, `thumbnail_url`, `sample_rate`, `channels`) on `public.media`:** Rejected. Audio rows do not have `width`/`height`, image rows do not have `fps`/`sample_rate`, and future asset modalities (3D, captions, LUTs) would continually require sparse schema alterations instead of living cleanly inside a constraint-checked `metadata jsonb` object paired with indexed universal columns (`media_type`, `mime_type`, `file_size`).

## Consequences

- **Unified multimodal asset pipeline:** Audio uploads, generated audio outputs, videos, and images share one validation, storage, `metadata jsonb` persistence, and DTO contract inside `src/systems/media/`. <!-- no-check -->
- **Clean, extensible `public.media` schema:** Every row carries only universal relational columns (`media_type`, `mime_type`, `file_size`) and a JSON-object-validated `metadata jsonb` column without sparse per-modality columns or dummy dimensions for audio.
- **Zero native dependency overhead:** Pure-JS header inspection keeps tests fast, deterministic, and hermetic under `npm test`.
- **Safe multi-output failure semantics:** Already-succeeded media rows are immutable with respect to `markMediaFailed`, preventing partial-failure corruption as multi-output and audio/video workflows expand.
