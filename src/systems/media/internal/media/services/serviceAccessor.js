import { MediaRepository } from "../db/MediaRepository.js";
import { MediaService } from "./MediaService.js";

let _db = null;
let _mediaRepo = null;
let _mediaService = null;

export function setMediaServices({ db, mediaRepo, mediaService } = {}) {
    if (db) _db = db;
    if (mediaRepo) _mediaRepo = mediaRepo;
    else if (db?.media) _mediaRepo = db.media;
    if (mediaService) _mediaService = mediaService;
}

export function getMediaRepository() {
    if (!_mediaRepo) {
        _mediaRepo = new MediaRepository();
    }
    return _mediaRepo;
}

export function getMediaService() {
    if (!_mediaService) {
        _mediaService = new MediaService({ mediaRepo: getMediaRepository(), db: _db });
    }
    return _mediaService;
}
