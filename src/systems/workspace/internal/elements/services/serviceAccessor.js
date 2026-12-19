import defaultInstance from "./ElementService.js";

let _elementService = null;
let _elementMediaService = null;

export function setElementServices({ elementService, elementMediaService } = {}) {
    if (elementService !== undefined) _elementService = elementService;
    if (elementMediaService !== undefined) _elementMediaService = elementMediaService;
}

export function getElementService() {
    return _elementService || defaultInstance;
}

export function getElementMediaService() {
    return _elementMediaService || _elementService?.mediaService || defaultInstance.mediaService;
}
