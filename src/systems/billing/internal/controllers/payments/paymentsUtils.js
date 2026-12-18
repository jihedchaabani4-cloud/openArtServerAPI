import crypto from "crypto";
import { getCatalog, calculateCost } from "#models/tools";
import { createLogger, envConfig } from "#shared";
import { listCreditPackages } from "../../services/serviceAccessor.js";

const logger = createLogger("payments_utils");

/**
 * Explicit allowlist of safe public fields for credit packages.
 * Any new public columns added to credit_packages in Postgres must be added here explicitly.
 * Sensitive fields (variant_id, checkout_url) or future internal administrative metadata
 * are dropped by default to prevent leakage to public/client consumers.
 */
export const PUBLIC_PACKAGE_FIELDS = Object.freeze([
    "id",
    "label",
    "credits",
    "price",
    "currency",
    "popular",
    "is_trial",
    "is_active",
    "sort_order",
    "description",
    "features",
    "plan_type",
    "created_at",
    "updated_at",
]);

export function verifyWebhookSignature(rawBody, signature) {
    const secret = envConfig.lemonWebhookSecret;

    if (!secret) {
        logger.error({ event: "payments.missing_webhook_secret" }, "LEMON_WEBHOOK_SECRET is not set");
        return false;
    }

    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") {
        return false;
    }

    if (!signature || typeof signature !== "string") {
        return false;
    }

    const trimmedSig = signature.trim();
    if (!/^[0-9a-f]+$/i.test(trimmedSig) || trimmedSig.length % 2 !== 0) {
        return false;
    }

    const hmac = crypto
        .createHmac("sha256", secret)
        .update(rawBody)
        .digest("hex");

    const hmacBuffer = Buffer.from(hmac, "hex");
    const sigBuffer = Buffer.from(trimmedSig, "hex");

    if (hmacBuffer.length !== sigBuffer.length) {
        return false;
    }

    return crypto.timingSafeEqual(hmacBuffer, sigBuffer);
}

export async function fetchPackagesFromDB() {
    try {
        const packages = await listCreditPackages();
        return packages ?? [];
    } catch (err) {
        logger.error({ event: "payments.fetch_packages_error", err: err?.message }, "Failed to fetch packages from Billing");
        return null;
    }
}

export function toPublicPackage(pkg = {}) {
    if (!pkg || typeof pkg !== "object") return {};
    const result = {};
    for (const field of PUBLIC_PACKAGE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(pkg, field)) {
            result[field] = pkg[field];
        }
    }
    return result;
}

function floorMediaCount(packageCredits, modelCredits) {
    const credits = Number(packageCredits) || 0;
    const cost = Number(modelCredits) || 0;

    if (cost <= 0) {
        return 0;
    }

    return Math.floor(credits / cost);
}

export function buildDomainComparison({ domain, defaultParams, defaultCost, unitLabel, basis, packages = [] }) {
    const targetTask = domain === "video" ? "video_generation" : "image_generation";
    const taskCatalog = getCatalog({ task: targetTask });
    const catalog =
        Array.isArray(taskCatalog) && taskCatalog.length > 0
            ? taskCatalog
            : getCatalog({ domain });
    const safePackages = Array.isArray(packages) ? packages : [];

    return catalog
        .map((entry) => {
            let creditsPerGeneration = defaultCost;
            if (
                typeof entry.defaultCost === "number" &&
                Number.isFinite(entry.defaultCost) &&
                entry.defaultCost > 0
            ) {
                creditsPerGeneration = entry.defaultCost;
            } else {
                try {
                    const cost = calculateCost(entry.modelFamily, defaultParams);
                    creditsPerGeneration =
                        typeof cost === "number" && Number.isFinite(cost) && cost > 0
                            ? cost
                            : defaultCost;
                } catch {
                    creditsPerGeneration = defaultCost;
                }
            }

            return {
                key: entry.modelFamily,
                display_name: entry.displayName || entry.modelFamily,
                icon: entry.iconUrl || "",
                category: domain,
                credits_per_generation: creditsPerGeneration,
                unit_label: unitLabel,
                basis,
                package_counts: safePackages.map((pkg) => ({
                    package_id: pkg.id,
                    credits: pkg.credits,
                    count: floorMediaCount(pkg.credits, creditsPerGeneration),
                })),
            };
        })
        .sort((a, b) => a.credits_per_generation - b.credits_per_generation);
}

function buildImageComparison(packages) {
    return buildDomainComparison({
        domain: "image",
        defaultParams: { quality: "standard" },
        defaultCost: 10,
        unitLabel: "image",
        basis: { operation: "generated", quality: "standard" },
        packages,
    });
}

function buildVideoComparison(packages) {
    return buildDomainComparison({
        domain: "video",
        defaultParams: { duration: 5, resolution: "720p" },
        defaultCost: 20,
        unitLabel: "video",
        basis: { duration_seconds: 5, resolution: "720p" },
        packages,
    });
}

export function buildModelsComparison(packages) {
    return {
        image: buildImageComparison(packages),
        video: buildVideoComparison(packages),
    };
}
