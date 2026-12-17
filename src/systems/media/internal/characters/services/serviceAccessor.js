let _characterService = null;
let _characterMediaService = null;
let _trashService = null;

export function setCharacterServices({ characterService, characterMediaService, trashService } = {}) {
    if (characterService !== undefined) _characterService = characterService;
    if (characterMediaService !== undefined) _characterMediaService = characterMediaService;
    if (trashService !== undefined) _trashService = trashService;
}

export function getCharacterService() {
    return _characterService;
}

export function getCharacterMediaService() {
    return _characterMediaService || _characterService?.mediaService || null;
}

export function getTrashService() {
    return _trashService;
}
