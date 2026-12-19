/**
 * Trash Peer Module — Internal Black-Box Entrypoint (Layer 4)
 */
import { TrashService } from "./services/TrashService.js";
import { setTrashServices, getTrashService } from "./services/serviceAccessor.js";
import { WorkspaceValidationError } from "../errors.js";

export function configureTrash(services = {}) {
    setTrashServices(services);
}

export async function moveItemToTrash({ userId, itemType = "asset", itemId, trash = true } = {}) {
    if (!userId) {
        throw new WorkspaceValidationError("User ID is required to move item to trash");
    }
    if (!itemId) {
        throw new WorkspaceValidationError("Item ID is required to move item to trash");
    }

    const svc = getTrashService();
    if (svc) {
        return await svc.requestDelete({
            kind: itemType,
            id: itemId,
            userId,
            trash,
        });
    }

    throw new WorkspaceValidationError(
        `TrashService must be configured to move ${itemType} items to trash (soft-delete lives on assets.deleted_at)`
    );
}

export { TrashService, getTrashService };
