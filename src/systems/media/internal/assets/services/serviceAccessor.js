/**
 * System 4: Media & Storage — Assets Module Internal Service Accessor
 *
 * Configured by src/container.js at bootstrap via configureMedia() / configureAssets()
 * (and forwarded by configureGeneration() during expand).
 */
const _services = {
    workflowService: null,
    assetUploadService: null,
    trashService: null,
    projectReadService: null,
    db: null,
};

export function setAssetsServices(services = {}) {
    for (const key of Object.keys(_services)) {
        if (key in services && services[key] !== undefined) {
            _services[key] = services[key];
        }
    }
}

export function getAssetsServices() {
    return _services;
}
