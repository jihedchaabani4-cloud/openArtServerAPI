/**
 * System 3: Billing & Wallet — /v1/billing Controller (Internal)
 *
 * Pure HTTP adapter for credit packages, Lemon Squeezy checkout creation,
 * cursor-paginated purchases, and raw-buffer HMAC-verified Lemon Squeezy webhooks.
 * Emits canonical /v1 { data } / { data, meta } envelopes in 100% snake_case and
 * forwards all errors to Express error middleware via next(err).
 */
import { createLogger, validateSchema, z } from "#shared";
import { getAuthUserById } from "#identity/tools";
import { getWalletService, getCreditPackage, resolvePackageCredits } from "../services/serviceAccessor.js";
import {
    BillingError,
    BillingValidationError,
    BillingNotFoundError,
} from "../errors.js";
import {
    buildModelsComparison,
    fetchPackagesFromDB,
    toPublicPackage,
    verifyWebhookSignature,
} from "./payments/paymentsUtils.js";

const paymentsLogger = createLogger("payments_controller");

const CheckoutBodySchema = z
    .object({
        package_id: z.string().trim().min(1, "package_id is required.").max(128),
    })
    .strict();

function parseIncludeComparison(rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
        return false;
    }
    if (typeof rawValue === "boolean") {
        return rawValue;
    }
    if (typeof rawValue === "string") {
        const lower = rawValue.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
    }
    throw new BillingValidationError("include_comparison must be a boolean ('true' or 'false').", {
        code: "invalid_parameter",
        param: "include_comparison",
    });
}

/**
 * GET /v1/billing/packages
 * Public catalog of active credit packages (PUBLIC_PACKAGE_FIELDS only).
 * Sets Cache-Control: public, max-age=300 on 200 responses.
 * Omits meta.models_comparison unless `?include_comparison=true`.
 */
export async function getCreditPackages(req, res, next) {
    try {
        const includeComparison = parseIncludeComparison(req.query?.include_comparison);
        const packages = await fetchPackagesFromDB();

        if (!packages) {
            throw new BillingError("SERVICE_UNAVAILABLE", "Could not load credit packages.", {
                statusCode: 503,
                retryable: true,
            });
        }

        const data = packages.map(toPublicPackage);
        res.setHeader("Cache-Control", "public, max-age=300");

        if (includeComparison) {
            const models_comparison = buildModelsComparison(data);
            return res.status(200).json({
                data,
                meta: { models_comparison },
            });
        }

        return res.status(200).json({ data });
    } catch (err) {
        paymentsLogger.error(
            { event: "payments.getCreditPackages_error", err: err?.message || String(err) },
            "getCreditPackages error"
        );
        return next(err);
    }
}

/**
 * POST /v1/billing/checkout
 * Validates strict snake_case `{ package_id }` and returns 201 Created with the
 * Lemon Squeezy checkout URL embedding user_id, package_id, and email.
 */
export async function createCheckout(req, res, next) {
    try {
        const userId = req.user?.id;
        const { package_id: packageId } = validateSchema(CheckoutBodySchema, req.body ?? {}, "body");

        const pkg = await getCreditPackage(packageId);
        if (!pkg) {
            throw new BillingNotFoundError("Credit package not found or inactive.", {
                code: "package_not_found",
                context: { packageId },
            });
        }

        if (!pkg.checkout_url) {
            throw new BillingError("SERVICE_UNAVAILABLE", "Checkout URL not configured for this package.", {
                statusCode: 503,
                retryable: true,
                context: { packageId },
            });
        }

        const user = req.user?.email
            ? { id: userId, email: req.user.email }
            : await getAuthUserById(userId);

        if (!user) {
            throw new BillingValidationError("Could not resolve authenticated user.", {
                code: "user_not_resolved",
            });
        }

        const url = new URL(pkg.checkout_url);
        if (user.email) url.searchParams.set("checkout[email]", user.email);
        url.searchParams.set("checkout[custom][user_id]", userId);
        url.searchParams.set("checkout[custom][package_id]", pkg.id);

        paymentsLogger.info(
            { event: "payments.checkout_url_generated", userId, packageId: pkg.id },
            "Checkout URL generated"
        );

        return res.status(201).json({
            data: {
                checkout_url: url.toString(),
                package: {
                    id: pkg.id,
                    label: pkg.label,
                    credits: Number(pkg.credits),
                    price: Number(pkg.price),
                    currency: pkg.currency ?? "USD",
                },
            },
        });
    } catch (err) {
        paymentsLogger.error(
            { event: "payments.createCheckout_error", err: err?.message || String(err) },
            "createCheckout error"
        );
        return next(err);
    }
}

/**
 * GET /v1/billing/purchases
 * Returns cursor-paginated Lemon Squeezy credit purchases for the authenticated user.
 */
export async function listPurchases(req, res, next) {
    try {
        const userId = req.user?.id;
        const walletService = req.walletService || getWalletService();
        const result = await walletService.listPurchasesV1({
            userId,
            limit: req.query?.limit,
            cursor: req.query?.cursor ?? null,
        });

        return res.status(200).json({
            data: result.data,
            meta: result.meta,
        });
    } catch (err) {
        paymentsLogger.error(
            { event: "payments.listPurchases_error", err: err?.message || String(err) },
            "listPurchases error"
        );
        return next(err);
    }
}

/**
 * POST /v1/billing/webhooks/lemonsqueezy
 * Receives Lemon Squeezy order events with strict raw Buffer HMAC-SHA256 verification
 * (`X-Signature`, timingSafeEqual) and idempotent crediting via `ls_order_<orderId>`.
 */
export async function handleWebhook(req, res, next) {
    try {
        if (!Buffer.isBuffer(req.body)) {
            paymentsLogger.warn(
                { event: "payments.webhook_rejected", reason: "not_raw_buffer" },
                "Webhook rejected: body is not a raw Buffer"
            );
            throw new BillingValidationError("Raw body buffer required.", {
                code: "raw_body_required",
            });
        }

        const signature = req.headers?.["x-signature"];
        const isValid = verifyWebhookSignature(req.body, signature);
        if (!isValid) {
            paymentsLogger.warn(
                { event: "payments.webhook_rejected", reason: "invalid_signature" },
                "Webhook rejected: invalid signature"
            );
            throw new BillingError("invalid_signature", "Invalid webhook signature.", {
                statusCode: 401,
                category: "USER_FAULT",
            });
        }

        let event;
        try {
            event = JSON.parse(req.body.toString("utf8"));
        } catch {
            throw new BillingValidationError("Invalid JSON body.", {
                code: "invalid_json",
            });
        }

        const eventName = event?.meta?.event_name;
        paymentsLogger.info({ event: "payments.webhook_received", eventName }, "Webhook received");

        if (eventName !== "order_created") {
            return res.status(200).json({
                data: {
                    received: true,
                    ignored: true,
                    event_name: eventName ?? null,
                },
            });
        }

        const customData = event?.meta?.custom_data || {};
        const userId = typeof customData.user_id === "string" ? customData.user_id.trim() : "";
        const packageId = typeof customData.package_id === "string" ? customData.package_id.trim() : "";
        const rawOrderId = event?.data?.id;
        const orderId = rawOrderId !== undefined && rawOrderId !== null ? String(rawOrderId).trim() : "";
        const rawVariantId = event?.data?.attributes?.first_order_item?.variant_id;
        const variantId = rawVariantId !== undefined && rawVariantId !== null ? String(rawVariantId).trim() : "";
        const orderStatus = event?.data?.attributes?.status;

        if (orderStatus !== "paid") {
            paymentsLogger.info({ event: "payments.order_skipped", orderId, orderStatus }, "Order not paid, skipping");
            return res.status(200).json({
                data: {
                    received: true,
                    skipped: true,
                    order_id: orderId || null,
                    status: orderStatus ?? null,
                },
            });
        }

        if (!userId) {
            paymentsLogger.error(
                { event: "payments.webhook_missing_user_id", orderId },
                "Webhook missing user_id in custom_data"
            );
            throw new BillingValidationError("Missing user_id in webhook custom_data.", {
                code: "missing_user_id",
                param: "meta.custom_data.user_id",
            });
        }

        if (!orderId) {
            paymentsLogger.error({ event: "payments.webhook_missing_order_id" }, "Webhook missing order id");
            throw new BillingValidationError("Missing order id in webhook payload.", {
                code: "missing_order_id",
                param: "data.id",
            });
        }

        const creditsToAdd = await resolvePackageCredits({ variantId, packageId });
        if (!creditsToAdd) {
            paymentsLogger.error(
                { event: "payments.unknown_variant", variantId, packageId },
                "Unknown product variant"
            );
            throw new BillingValidationError("Unknown product variant.", {
                code: "unknown_variant",
                param: "data.attributes.first_order_item.variant_id",
            });
        }

        const referenceId = `ls_order_${orderId}`;
        const walletService = req.walletService || getWalletService();

        try {
            await walletService.credit({
                userId,
                amount: creditsToAdd,
                referenceId,
                metadata: {
                    source: "lemon_squeezy",
                    order_id: orderId,
                    variant_id: variantId || null,
                    package_id: packageId || null,
                },
            });
        } catch (creditErr) {
            if (creditErr?.code === "DUPLICATE_TRANSACTION") {
                paymentsLogger.info(
                    { event: "payments.webhook_duplicate", orderId, referenceId, err: creditErr.message },
                    "Webhook replayed, already processed"
                );
                return res.status(200).json({
                    data: {
                        received: true,
                        duplicate: true,
                    },
                });
            }
            throw creditErr;
        }

        paymentsLogger.info(
            { event: "payments.credits_credited", userId, creditsToAdd, orderId },
            "Credits added to wallet"
        );

        return res.status(200).json({
            data: {
                received: true,
                credited: true,
                order_id: orderId,
                credits: Number(creditsToAdd),
            },
        });
    } catch (err) {
        paymentsLogger.error(
            { event: "payments.webhook_error", err: err?.message || String(err) },
            "Webhook processing error"
        );
        return next(err);
    }
}
