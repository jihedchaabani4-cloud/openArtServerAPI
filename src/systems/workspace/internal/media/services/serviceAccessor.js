import { MediaRepository } from "../db/MediaRepository.js";
import { MediaService } from "./MediaService.js";

let _db = null;
let _mediaRepo = null;
let _mediaService = null;
let _storageService = null;
let _mediaUploadService = null;
let _resolveProjectId = null;
let _assertOwnsFn = null;

export function setMediaServices({
    db,
    mediaRepo,
    mediaService,
    storageService,
    mediaUploadService,
    resolveProjectId,
    assertOwnsFn,
} = {}) {
    if (db !== undefined) _db = db;
    if (mediaRepo !== undefined) _mediaRepo = mediaRepo;
    else if (db?.media) _mediaRepo = db.media;
    if (storageService !== undefined) _storageService = storageService;
    if (mediaUploadService !== undefined) _mediaUploadService = mediaUploadService;
    if (resolveProjectId !== undefined) _resolveProjectId = resolveProjectId;
    if (assertOwnsFn !== undefined) _assertOwnsFn = assertOwnsFn;
    if (mediaService !== undefined) _mediaService = mediaService;

    if (_mediaService) {
        if (resolveProjectId !== undefined && typeof _mediaService.setResolveProjectId === "function") {
            _mediaService.setResolveProjectId(resolveProjectId);
        }
        if (mediaUploadService !== undefined && !_mediaService.mediaUploadService) {
            _mediaService.mediaUploadService = mediaUploadService;
        }
        if (storageService !== undefined && !_mediaService.storageService) {
            _mediaService.storageService = storageService;
        }
    }
}

export function getMediaRepository() {
    if (!_mediaRepo) {
        _mediaRepo = new MediaRepository();
    }
    return _mediaRepo;
}

export function getMediaService() {
    if (!_mediaService) {
        _mediaService = new MediaService({
            mediaRepo: getMediaRepository(),
            db: _db,
            storageService: _storageService,
            mediaUploadService: _mediaUploadService,
            resolveProjectId: _resolveProjectId,
            assertOwnsFn: _assertOwnsFn,
        });
    }
    return _mediaService;
}
