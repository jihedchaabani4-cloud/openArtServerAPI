/**
 * System 4: Media & Storage — Pure Media Controller
 */
import { safePublicRouteError } from "#shared";
import { getMediaService } from "../services/serviceAccessor.js";

export async function handleGetMedia(req, res) {
    try {
        const { id } = req.params;
        const userId = req.user?.id;
        const media = await getMediaService().getOwnedMedia({ mediaId: id, userId });
        return res.json({ ok: true, media });
    } catch (err) {
        const { statusCode, errorCode, publicMessage } = safePublicRouteError(err);
        return res.status(statusCode).json({ ok: false, errorCode, error: publicMessage });
    }
}
