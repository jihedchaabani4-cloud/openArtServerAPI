/**
 * System 4: Media & Storage — Assets Module Internal Service Accessor
 *
 * Configured by src/container.js at bootstrap via configureMedia() / configureAssets().
 */
const _services = {
    assetService: null,
    trashService: null,
    resolveProjectId: null,
    db: null,
};

export function setAssetsServices(services = {}) {
    for (const key of Object.keys(_services)) {
        if (key in services && services[key] !== undefined) {
            _services[key] = services[key];
        }
    }

    if (services.resolveProjectId !== undefined) {
        if (typeof _services.assetService?.setResolveProjectId === "function") {
            _services.assetService.setResolveProjectId(services.resolveProjectId);
        }
    }
}

export function getAssetsServices() {
    return _services;
}
