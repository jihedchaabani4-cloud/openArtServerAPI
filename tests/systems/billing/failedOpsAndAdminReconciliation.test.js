import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
    FailedOpsService,
    FAILED_OPS_BACKOFF_BASE_MS,
    FAILED_OPS_BACKOFF_MULTIPLIER,
    FAILED_OPS_DEFAULT_MAX_RETRIES,
} from "../../../src/systems/billing/internal/services/FailedOpsService.js";

// ─── Source: failedOpsService.test.js ───
{
/**
 * Stateful in-memory repository double for FailedOpsRepository.
 * Emulates the persistence layer without mocking return values.
 */
class InMemoryFailedOpsRepository {
    constructor() {
        this.records = new Map();
        this.nextId = 1;
    }

    async findExisting(referenceId, operationType) {
        for (const rec of this.records.values()) {
            if (rec.reference_id === referenceId && rec.operation_type === operationType) {
                return { ...rec };
            }
        }
        return null;
    }

    async insertFailedOp(op) {
        const id = `op-${this.nextId++}`;
        const record = {
            id,
            retry_count: 0,
            max_retries: FAILED_OPS_DEFAULT_MAX_RETRIES,
            ...op,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        };
        this.records.set(id, record);
        return { data: record, error: null };
    }

    async getPendingOps() {
        const now = Date.now();
        const pending = [];
        for (const rec of this.records.values()) {
            if (rec.status === "PENDING") {
                if (!rec.next_retry_at || new Date(rec.next_retry_at).getTime() <= now) {
                    pending.push({ ...rec });
                }
            }
        }
        return pending;
    }

    async markCompleted(id) {
        const rec = this.records.get(id);
        if (rec) {
            rec.status = "COMPLETED";
            rec.updated_at = new Date().toISOString();
        }
    }

    async markRetryScheduled(id, retryCount, nextRetryAt) {
        const rec = this.records.get(id);
        if (rec) {
            rec.retry_count = retryCount;
            rec.next_retry_at = nextRetryAt;
            rec.updated_at = new Date().toISOString();
        }
    }

    async markAbandoned(id, reason) {
        const rec = this.records.get(id);
        if (rec) {
            rec.status = "ABANDONED";
            rec.failure_reason = reason;
            rec.updated_at = new Date().toISOString();
        }
    }
}

describe("Billing Business System — FailedOpsService Lifecycle", () => {
    let repo;
    let service;

    beforeEach(() => {
        repo = new InMemoryFailedOpsRepository();
        service = new FailedOpsService({ failedOpsRepo: repo });
    });

    describe("record()", () => {
        it("records a new failed operation with PENDING status", async () => {
            await service.record({
                operationType: "COMMIT",
                referenceId: "ref-101",
                userId: "user-1",
                amount: 15,
                failureReason: "Database timeout during commit",
            });

            assert.equal(repo.records.size, 1);
            const op = Array.from(repo.records.values())[0];
            assert.equal(op.operation_type, "COMMIT");
            assert.equal(op.reference_id, "ref-101");
            assert.equal(op.user_id, "user-1");
            assert.equal(op.amount, 15);
            assert.equal(op.status, "PENDING");
            assert.equal(op.retry_count, 0);
            assert.equal(op.failure_reason, "Database timeout during commit");
        });

        it("idempotently ignores recording duplicate (operationType, referenceId)", async () => {
            await service.record({
                operationType: "ROLLBACK",
                referenceId: "ref-dup-1",
                userId: "user-2",
                amount: 20,
            });
            assert.equal(repo.records.size, 1);

            // Replay same record call
            await service.record({
                operationType: "ROLLBACK",
                referenceId: "ref-dup-1",
                userId: "user-2",
                amount: 20,
            });
            assert.equal(repo.records.size, 1, "Duplicate failed op must not create second row");
        });

        it("handles repository errors gracefully without throwing (documents swallow-by-design behavior / G11)", async () => {
            const failingRepo = {
                async findExisting() {
                    throw new Error("Disk full");
                },
            };
            const failingService = new FailedOpsService({ failedOpsRepo: failingRepo });

            await assert.doesNotReject(async () => {
                await failingService.record({
                    operationType: "COMMIT",
                    referenceId: "ref-err",
                    userId: "user-3",
                });
            });
        });
    });

    describe("markRetryScheduled() & Backoff Calculation", () => {
        // Source of truth for backoff base and exponent: FailedOpsService.js:127
        // (const delayMs = FAILED_OPS_BACKOFF_BASE_MS * Math.pow(FAILED_OPS_BACKOFF_MULTIPLIER, retryCount))
        it("calculates exponential backoff delay based on retry_count using production constants", async () => {
            await service.record({
                operationType: "COMMIT",
                referenceId: "ref-backoff",
                userId: "user-4",
            });
            const op = (await service.getPendingOps())[0];

            const beforeTime = Date.now();
            await service.markRetryScheduled(op.id, 1);
            const updated1 = repo.records.get(op.id);
            assert.equal(updated1.retry_count, 1);

            // Retry 1: FAILED_OPS_BACKOFF_BASE_MS * FAILED_OPS_BACKOFF_MULTIPLIER^1 = 120,000 ms (+2 minutes)
            const scheduled1 = new Date(updated1.next_retry_at).getTime();
            const expectedDelay1 = FAILED_OPS_BACKOFF_BASE_MS * Math.pow(FAILED_OPS_BACKOFF_MULTIPLIER, 1);
            const delta1 = scheduled1 - beforeTime;
            assert.ok(Math.abs(delta1 - expectedDelay1) <= 5000, `Expected ~${expectedDelay1}ms delay, got ${delta1}ms`);

            // Retry 2: FAILED_OPS_BACKOFF_BASE_MS * FAILED_OPS_BACKOFF_MULTIPLIER^2 = 240,000 ms (+4 minutes)
            await service.markRetryScheduled(op.id, 2);
            const updated2 = repo.records.get(op.id);
            assert.equal(updated2.retry_count, 2);
            const scheduled2 = new Date(updated2.next_retry_at).getTime();
            const expectedDelay2 = FAILED_OPS_BACKOFF_BASE_MS * Math.pow(FAILED_OPS_BACKOFF_MULTIPLIER, 2);
            const delta2 = scheduled2 - beforeTime;
            assert.ok(Math.abs(delta2 - expectedDelay2) <= 5000, `Expected ~${expectedDelay2}ms delay, got ${delta2}ms`);

            // Retry 3: FAILED_OPS_BACKOFF_BASE_MS * FAILED_OPS_BACKOFF_MULTIPLIER^3 = 480,000 ms (+8 minutes)
            await service.markRetryScheduled(op.id, 3);
            const updated3 = repo.records.get(op.id);
            const scheduled3 = new Date(updated3.next_retry_at).getTime();
            const expectedDelay3 = FAILED_OPS_BACKOFF_BASE_MS * Math.pow(FAILED_OPS_BACKOFF_MULTIPLIER, 3);
            const delta3 = scheduled3 - beforeTime;
            assert.ok(Math.abs(delta3 - expectedDelay3) <= 5000, `Expected ~${expectedDelay3}ms delay, got ${delta3}ms`);
        });
    });

    describe("markAbandoned()", () => {
        it("transitions status to ABANDONED with failure reason", async () => {
            await service.record({
                operationType: "COMMIT",
                referenceId: "ref-abandon",
                userId: "user-5",
            });
            const op = (await service.getPendingOps())[0];

            await service.markAbandoned(op.id, "Max retries reached (5/5)");
            const abandoned = repo.records.get(op.id);
            assert.equal(abandoned.status, "ABANDONED");
            assert.equal(abandoned.failure_reason, "Max retries reached (5/5)");
        });
    });
});
}

// ─── Source: adminReconciliation.test.js ───
{
describe("Admin Removal Contract", () => {
    it("verifies admin routes, controllers, and requireAdmin middleware are completely removed", async () => {
        const billingApi = await import("#billing/api");
        const identityTools = await import("#identity/tools");

        assert.equal(billingApi.adminRouter, undefined, "adminRouter must not be exported");
        assert.equal(billingApi.adminCredit, undefined, "adminCredit must not be exported");
        assert.equal(billingApi.getAdminWallet, undefined, "getAdminWallet must not be exported");
        assert.equal(billingApi.getLatestReconciliation, undefined, "getLatestReconciliation must not be exported");
        assert.equal(billingApi.reloadModels, undefined, "reloadModels must not be exported");
        assert.equal(identityTools.requireAdmin, undefined, "requireAdmin must not be exported");
    });
});
}
