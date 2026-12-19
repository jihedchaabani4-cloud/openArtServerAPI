/**
 * Workspace System Ownership Resolvers (`internal/ownershipResolvers.js`)
 *
 * Pure per-resource-type ownership resolvers for all workspace-owned tables:
 * `project`, `folder`, `asset`, `workflow`, `media`, `character`, and `element`.
 *
 * Consumed by:
 *   - `internal/bootstrap.js` (`createWorkspaceSystem`) for standalone hosts
 *   - `src/container.js` to populate the platform-wide `#identity/tools` registry
 */

export function createWorkspaceOwnershipResolvers(targetDb) {
    const getDb = () => targetDb || {};

    const resolveAsset = async (id, userId) => {
        const d = getDb();
        const assetRepo = d.assets || d.workflows;
        const assetMediaRepo = d.assetMedia || d.workflowMedia;

        const isOwnedAsset = async (record) => {
            if (!record) return false;
            if (record.user_id && record.user_id === userId) return true;
            if (record.project_id && d.projects?.findByUser) {
                const matches = await d.projects.findByUser(userId, record.project_id).catch(() => []);
                if (matches?.length) return true;
            }
            return false;
        };

        let assetRecord = null;
        if (assetRepo?.findById) {
            assetRecord = await assetRepo.findById(id).catch(() => null);
        }
        if (!assetRecord && assetRepo?.getWorkflow) {
            assetRecord = await assetRepo.getWorkflow(id).catch(() => null);
        }
        if (assetRecord) {
            return (await isOwnedAsset(assetRecord)) ? assetRecord : null;
        }

        if (assetMediaRepo?.findByMedia && (assetRepo?.findById || assetRepo?.getWorkflow)) {
            const links = await assetMediaRepo.findByMedia(id).catch(() => []);
            for (const link of Array.isArray(links) ? links : []) {
                const linkedAssetId = link?.asset_id || link?.assetId || link?.workflow_id || link?.workflowId;
                if (!linkedAssetId) continue;
                const candidate =
                    (await assetRepo.findById?.(linkedAssetId).catch(() => null)) ||
                    (await assetRepo.getWorkflow?.(linkedAssetId).catch(() => null));
                if (await isOwnedAsset(candidate)) {
                    return candidate;
                }
            }
        }
        return null;
    };

    return {
        async project(id, userId) {
            const d = getDb();
            if (d.projects?.findByUser) {
                const matches = await d.projects.findByUser(userId, id);
                return matches?.[0] || null;
            }
            if (d.projects?.findById) {
                const record = await d.projects.findById(id);
                if (record && record.user_id === userId) return record;
            }
            return null;
        },

        async character(id, userId) {
            const d = getDb();
            let charRecord = null;
            if (d.characters?.findByCharacterId) {
                charRecord = await d.characters.findByCharacterId(id).catch(() => null);
            }
            if (!charRecord && d.characters?.findById) {
                charRecord = await d.characters.findById(id).catch(() => null);
            }

            if (charRecord) {
                if (charRecord.user_id && charRecord.user_id === userId) return charRecord;

                const projectId = charRecord.project_id;
                if (projectId && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, projectId).catch(() => []);
                    if (matches?.length) return charRecord;
                }
            }
            return null;
        },

        async element(id, userId) {
            const d = getDb();
            let elemRecord = null;
            if (d.elements?.resolveRecord) {
                elemRecord = await d.elements.resolveRecord(id).catch(() => null);
            } else if (d.elements?.findById) {
                elemRecord = await d.elements.findById(id).catch(() => null);
            }

            if (elemRecord) {
                if (elemRecord.user_id && elemRecord.user_id === userId) return elemRecord;

                const projectId = elemRecord.project_id;
                if (projectId && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, projectId).catch(() => []);
                    if (matches?.length) return elemRecord;
                }
            }
            return null;
        },

        asset: resolveAsset,

        workflow: resolveAsset,

        async media(id, userId) {
            const d = getDb();
            const assetRepo = d.assets || d.workflows;
            const assetMediaRepo = d.assetMedia || d.workflowMedia;
            let mediaRecord = null;
            if (d.media?.findById) {
                mediaRecord = await d.media.findById(id).catch(() => null);
            }
            if (!mediaRecord) {
                if (typeof assetMediaRepo?.findLatestByAsset === "function") {
                    mediaRecord = await assetMediaRepo.findLatestByAsset(id).catch(() => null);
                } else if (typeof assetMediaRepo?.findMediaByIdOrAsset === "function") {
                    mediaRecord = await assetMediaRepo.findMediaByIdOrAsset(id, d.media).catch(() => null);
                } else if (typeof assetMediaRepo?.findLatestByWorkflow === "function") {
                    mediaRecord = await assetMediaRepo.findLatestByWorkflow(id).catch(() => null);
                } else if (typeof assetMediaRepo?.findMediaByIdOrWorkflow === "function") {
                    mediaRecord = await assetMediaRepo.findMediaByIdOrWorkflow(id, d.media).catch(() => null);
                }
            }

            if (mediaRecord) {
                if (mediaRecord.user_id && mediaRecord.user_id === userId) return mediaRecord;
                if (mediaRecord.project_id && d.projects?.findByUser) {
                    const matches = await d.projects.findByUser(userId, mediaRecord.project_id).catch(() => []);
                    if (matches?.length) return mediaRecord;
                }

                const targetMediaId = mediaRecord.id || id;

                if (assetMediaRepo?.findByMedia && (assetRepo?.findById || assetRepo?.getWorkflow)) {
                    const assetLinks = await assetMediaRepo.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(assetLinks) ? assetLinks : []) {
                        const linkedAssetId = link?.asset_id || link?.assetId || link?.workflow_id || link?.workflowId;
                        if (!linkedAssetId) continue;
                        const parentAsset =
                            (await assetRepo.findById?.(linkedAssetId).catch(() => null)) ||
                            (await assetRepo.getWorkflow?.(linkedAssetId).catch(() => null));
                        if (!parentAsset) continue;
                        if (parentAsset.user_id && parentAsset.user_id === userId) return mediaRecord;
                        if (parentAsset.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentAsset.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }

                if (d.characterMedia?.findByMedia && (d.characters?.findByCharacterId || d.characters?.findById)) {
                    const charLinks = await d.characterMedia.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(charLinks) ? charLinks : []) {
                        const linkedCharId = link?.character_id || link?.characterId;
                        if (!linkedCharId) continue;
                        const parentChar =
                            (await d.characters.findByCharacterId?.(linkedCharId).catch(() => null)) ||
                            (await d.characters.findById?.(linkedCharId).catch(() => null));
                        if (!parentChar) continue;
                        if (parentChar.user_id && parentChar.user_id === userId) return mediaRecord;
                        if (parentChar.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentChar.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }

                if (d.elementMedia?.findByMedia && (d.elements?.resolveRecord || d.elements?.findById)) {
                    const elemLinks = await d.elementMedia.findByMedia(targetMediaId).catch(() => []);
                    for (const link of Array.isArray(elemLinks) ? elemLinks : []) {
                        const linkedElemId = link?.element_id || link?.elementId;
                        if (!linkedElemId) continue;
                        const parentElem =
                            (await d.elements.resolveRecord?.(linkedElemId).catch(() => null)) ||
                            (await d.elements.findById?.(linkedElemId).catch(() => null));
                        if (!parentElem) continue;
                        if (parentElem.user_id && parentElem.user_id === userId) return mediaRecord;
                        if (parentElem.project_id && d.projects?.findByUser) {
                            const matches = await d.projects.findByUser(userId, parentElem.project_id).catch(() => []);
                            if (matches?.length) return mediaRecord;
                        }
                    }
                }
            }
            return null;
        },

        async folder(id, userId) {
            const d = getDb();
            if (d.folders?.findOwned) {
                const folder = await d.folders.findOwned(id, userId).catch(() => null);
                if (folder) {
                    if (folder.project_id && d.projects?.findByUser) {
                        const matches = await d.projects.findByUser(userId, folder.project_id).catch(() => []);
                        if (matches?.length) return folder;
                    } else {
                        return folder;
                    }
                }
            }
            return null;
        },
    };
}
