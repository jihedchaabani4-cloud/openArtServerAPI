/**
 * Trash Peer Module — Internal Service Accessor (Layer 4)
 */
let _trashService = null;

export function setTrashServices(services = {}) {
    if (!services || typeof services !== "object") return;
    if ("trashService" in services) _trashService = services.trashService || null;
}

export function getTrashService() {
    return _trashService;
}
