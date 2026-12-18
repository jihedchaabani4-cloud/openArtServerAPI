import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createWalletService, WalletError, BillingError, BillingNotFoundError, BillingValidationError } from "#billing/tools";
import { encodeCursor, decodeCursor } from "#shared";
import { WalletService } from "../../../src/systems/billing/internal/services/WalletService.js";
import { WalletRepository } from "../../../src/systems/billing/internal/db/WalletRepository.js";
import { TransactionRepository } from "../../../src/systems/billing/internal/db/TransactionRepository.js";
import { FailedOpsRepository } from "../../../src/systems/billing/internal/db/FailedOpsRepository.js";
import { CreditPackageRepository } from "../../../src/systems/billing/internal/db/CreditPackageRepository.js";
import { createBillingRepositories } from "../../../src/systems/billing/internal/db/billingRepositoryFactory.js";

// ─── Source: atomicWalletHoldRPCsBoundary.test.js ───
{
describe("Ticket 06: Atomic Wallet Hold RPCs Boundary Tests (Hardened)", () => {

  // ─────────────────────────────────────────────────────────────────────────
  // SEAM 1: extendHold RPC Integration, Validation & Expiration Boundary
  // ─────────────────────────────────────────────────────────────────────────

  it("TEST 1: extendHold invokes extend_hold RPC with normalized parameters and returns updated record", async () => {
    const rpcCalls = [];
    const mockSupabase = {
      rpc: async (fnName, params) => {
        rpcCalls.push({ fnName, params });
        if (fnName === "extend_hold") {
          return {
            data: {
              id: "tx-uuid-1",
              reference_id: params.p_reference_id,
              status: "PENDING",
              expires_at: new Date(Date.now() + params.p_additional_seconds * 1000).toISOString(),
            },
            error: null,
          };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const res = await wallet.extendHold("hold-ref-123", 600);

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].fnName, "extend_hold");
    assert.equal(rpcCalls[0].params.p_reference_id, "hold-ref-123");
    assert.equal(rpcCalls[0].params.p_additional_seconds, 600);
    assert.equal(res.reference_id, "hold-ref-123");
    assert.equal(res.status, "PENDING");
  });

  it("TEST 2: extendHold rejects empty referenceId before calling RPC", async () => {
    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    const res = await wallet.extendHold(null, 300);
    assert.equal(res, null);

    const res2 = await wallet.extendHold("", 300);
    assert.equal(res2, null);

    const res3 = await wallet.extendHold("   ", 300);
    assert.equal(res3, null);
  });

  it("TEST 3: extendHold surfaces database error when RPC raises non-pending or not-found exception", async () => {
    const mockSupabase = {
      rpc: async () => ({
        data: null,
        error: { message: "Cannot extend transaction with status COMPLETED", code: "P0001" },
      }),
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    await assert.rejects(
      async () => wallet.extendHold("hold-completed-1", 300),
      (err) => {
        assert.match(err.message, /Cannot extend transaction with status COMPLETED/);
        return true;
      }
    );
  });

  it("TEST 4: extendHold rejects attempts to resurrect already expired holds (expires_at <= now())", async () => {
    const mockSupabase = {
      rpc: async (fnName, params) => {
        return {
          data: null,
          error: {
            message: `Cannot extend expired transaction ${params.p_reference_id} (expired at 2026-10-18T16:00:00.000Z)`,
            code: "P0001",
          },
        };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    await assert.rejects(
      async () => wallet.extendHold("hold-expired-earlier", 300),
      (err) => {
        assert.match(err.message, /Cannot extend expired transaction/);
        return true;
      }
    );
  });

  it("TEST 5: extendHold surfaces ambiguous match error if duplicate matches are detected", async () => {
    const mockSupabase = {
      rpc: async () => ({
        data: null,
        error: {
          message: "Ambiguous transaction match: multiple records found for reference_id hold-dup",
          code: "P0003",
        },
      }),
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    await assert.rejects(
      async () => wallet.extendHold("hold-dup", 300),
      /Ambiguous transaction match/
    );
  });

  // ─────────────────────────────────────────────────────────────────────────
  // SEAM 2: expireStaleHolds RPC Integration, Predicates & Subtransactions
  // ─────────────────────────────────────────────────────────────────────────

  it("TEST 6: expireStaleHolds invokes expire_stale_holds RPC and returns count of expired records", async () => {
    const rpcCalls = [];
    const mockRecords = [
      { id: "tx-1", reference_id: "ref-1", amount: 10, status: "FAILED", wallet_id: "w-1" },
      { id: "tx-2", reference_id: "ref-2", amount: 20, status: "FAILED", wallet_id: "w-2" },
    ];

    const mockSupabase = {
      rpc: async (fnName) => {
        rpcCalls.push(fnName);
        if (fnName === "expire_stale_holds") {
          return { data: mockRecords, error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const count = await wallet.expireStaleHolds();

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0], "expire_stale_holds");
    assert.equal(count, 2, "expireStaleHolds must return the numeric count of expired holds");
  });

  it("TEST 7: expireStaleHolds returns 0 when no holds expired (empty array from RPC)", async () => {
    const mockSupabase = {
      rpc: async (fnName) => {
        if (fnName === "expire_stale_holds") {
          return { data: [], error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const count = await wallet.expireStaleHolds();
    assert.equal(count, 0);
  });

  it("TEST 8: Subtransaction error isolation: malformed row in batch does not block valid refunds", async () => {
    // In SQL, row 1 succeeds, row 2 hits missing wallet (caught in subtransaction), row 3 succeeds.
    // RPC returns only the successfully refunded transactions (rows 1 and 3).
    const mockRecords = [
      { id: "tx-good-1", reference_id: "ref-good-1", amount: 10, status: "FAILED", wallet_id: "w-1" },
      { id: "tx-good-3", reference_id: "ref-good-3", amount: 25, status: "FAILED", wallet_id: "w-3" },
    ];

    const mockSupabase = {
      rpc: async (fnName) => {
        if (fnName === "expire_stale_holds") {
          return { data: mockRecords, error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const count = await wallet.expireStaleHolds();
    assert.equal(count, 2, "Valid holds in batch must succeed despite malformed siblings");
  });

  // ─────────────────────────────────────────────────────────────────────────
  // SEAM 3: reapExpiredHolds Structured Reconciliation
  // ─────────────────────────────────────────────────────────────────────────

  it("TEST 9: reapExpiredHolds uses atomic RPC and extracts correlation IDs for domain reconciliation", async () => {
    const mockRecords = [
      {
        id: "tx-reap-1",
        reference_id: "hold-user-1",
        wallet_id: "wallet-1",
        amount: 30,
        status: "FAILED",
        metadata: { workflowId: "wf-reap-100", mediaId: "media-reap-200" },
      },
    ];

    const mockSupabase = {
      rpc: async (fnName) => {
        if (fnName === "expire_stale_holds") {
          return { data: mockRecords, error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const reaped = await wallet.reapExpiredHolds();

    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].holdId, "hold-user-1");
    assert.equal(reaped[0].workflowId, "wf-reap-100");
    assert.equal(reaped[0].mediaId, "media-reap-200");
    assert.equal(reaped[0].amount, 30);
    assert.equal(reaped[0].walletId, "wallet-1");
    assert.equal(reaped[0].transactionId, "tx-reap-1");
  });

  // ─────────────────────────────────────────────────────────────────────────
  // SEAM 4: Concurrency & Race Scenarios (Simulation)
  // ─────────────────────────────────────────────────────────────────────────

  it("TEST 10: Concurrent workers running expireStaleHolds do not double-process (SKIP LOCKED simulation)", async () => {
    let callCount = 0;
    const mockSupabase = {
      rpc: async (fnName) => {
        if (fnName === "expire_stale_holds") {
          callCount++;
          if (callCount === 1) {
            return {
              data: [
                { id: "tx-c1", reference_id: "ref-c1", amount: 10, status: "FAILED", wallet_id: "w-1" },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet1 = new WalletService("https://mock.supabase.co", "mock-key");
    wallet1.supabase = mockSupabase;

    const wallet2 = new WalletService("https://mock.supabase.co", "mock-key");
    wallet2.supabase = mockSupabase;

    const [result1, result2] = await Promise.all([
      wallet1.expireStaleHolds(),
      wallet2.expireStaleHolds(),
    ]);

    assert.equal(result1 + result2, 1, "Exactly 1 hold must be claimed across both concurrent workers");
    assert.equal(callCount, 2);
  });

  it("TEST 11: Race between extendHold and reaper: if reaper marks hold FAILED first, extendHold rejects", async () => {
    let holdStatus = "PENDING";

    const mockSupabase = {
      rpc: async (fnName, params) => {
        if (fnName === "expire_stale_holds") {
          holdStatus = "FAILED";
          return {
            data: [{ id: "tx-race-1", reference_id: "hold-race-1", status: "FAILED", amount: 10 }],
            error: null,
          };
        }
        if (fnName === "extend_hold") {
          if (holdStatus !== "PENDING") {
            return {
              data: null,
              error: { message: `Cannot extend transaction with status ${holdStatus}`, code: "P0001" },
            };
          }
          return {
            data: { id: "tx-race-1", reference_id: params.p_reference_id, status: "PENDING" },
            error: null,
          };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const expiredCount = await wallet.expireStaleHolds();
    assert.equal(expiredCount, 1);

    await assert.rejects(
      async () => wallet.extendHold("hold-race-1", 300),
      /Cannot extend transaction with status FAILED/
    );
  });

  it("TEST 12: RPC fallback: when RPC is missing from PostgREST schema cache (PGRST202), gracefully falls back", async () => {
    let fallbackUsed = false;
    const mockSupabase = {
      rpc: async (fnName) => {
        return {
          data: null,
          error: { message: `function ${fnName} not found in schema cache`, code: "PGRST202" },
        };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    wallet.expireStaleHoldsFallback = async () => {
      fallbackUsed = true;
      return 0;
    };

    const count = await wallet.expireStaleHolds();
    assert.equal(fallbackUsed, true, "Fallback must be called when RPC returns PGRST202");
    assert.equal(count, 0);
  });

  it("TEST 13: extendHold surfaces error when transaction is quarantined", async () => {
    const mockSupabase = {
      rpc: async (fnName, params) => {
        if (fnName === "extend_hold") {
          return {
            data: null,
            error: {
              message: `Cannot extend quarantined transaction ${params.p_reference_id}`,
              code: "P0001",
            },
          };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    await assert.rejects(
      async () => wallet.extendHold("hold-quarantined", 300),
      /Cannot extend quarantined transaction hold-quarantined/
    );
  });

  it("TEST 14: reapExpiredHolds skips holds when all are quarantined or in retry backoff", async () => {
    const mockSupabase = {
      rpc: async (fnName) => {
        if (fnName === "expire_stale_holds") {
          return { data: [], error: null };
        }
        return { data: null, error: { message: "unknown rpc" } };
      },
    };

    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    wallet.supabase = mockSupabase;

    const reaped = await wallet.reapExpiredHolds();
    assert.deepEqual(reaped, []);
  });
});
}

// ─── Source: walletServiceIdempotency.test.js ───
{
/**
 * Stateful repository test double emulating the exact PostgreSQL RPC behaviors
 * from supabase/migrations/20261018161500_baseline.sql:
 * - commit_transaction (baseline.sql:84)
 * - rollback_transaction (baseline.sql:237)
 */
class RpcEmulatingTransactionRepository {
    constructor() {
        this.transactions = new Map();
        this.shouldThrowOnFind = false;
    }

    async resolveTransactionRpc(fnName, referenceId) {
        const tx = this.transactions.get(referenceId);
        if (!tx) {
            return {
                tx: null,
                error: { message: `Transaction ${referenceId} not found` },
            };
        }
        if (tx.status !== "PENDING") {
            // Emulates Postgres RPC commit_transaction (baseline.sql:84) and rollback_transaction (baseline.sql:237):
            // RAISE EXCEPTION 'Transaction is not PENDING (current status: %)', v_transaction.status;
            return {
                tx: null,
                error: { message: `Transaction is not PENDING (current status: ${tx.status})` },
            };
        }
        const nextStatus = fnName === "commit_transaction" ? "COMPLETED" : "FAILED";
        tx.status = nextStatus;
        tx.updated_at = new Date().toISOString();
        return { tx: { ...tx }, error: null };
    }

    async findByReference(referenceId) {
        if (this.shouldThrowOnFind) {
            throw new WalletError("Simulated DB connection failure in findByReference", "DB_ERROR");
        }
        const tx = this.transactions.get(referenceId);
        return tx ? { ...tx } : null;
    }

    async mergeMetadata(referenceId, extraMetadata) {
        const tx = this.transactions.get(referenceId);
        if (tx) {
            tx.metadata = { ...(tx.metadata || {}), ...extraMetadata };
        }
    }
}

describe("Billing Business System — WalletService Idempotency & Conflict Contract", () => {
    let repo;
    let service;

    beforeEach(() => {
        repo = new RpcEmulatingTransactionRepository();
        // Uses createWalletService verifying the injected transactionRepo parameter
        service = createWalletService({ transactionRepo: repo });
    });

    describe("commitHoldIdempotent()", () => {
        it("first call commits PENDING hold; second call recovers idempotently after RPC throws", async () => {
            repo.transactions.set("ref-c1", { id: "tx-1", status: "PENDING", reference_id: "ref-c1" });

            // 1st call: transitions PENDING -> COMPLETED
            const first = await service.commitHoldIdempotent("ref-c1");
            assert.equal(first.status, "COMPLETED");
            assert.equal(first.reference_id, "ref-c1");

            // 2nd call: RPC throws 'Transaction is not PENDING (current status: COMPLETED)'
            // WalletService catches the error, inspects repo state via findByReference, and recovers
            const second = await service.commitHoldIdempotent("ref-c1");
            assert.equal(second.status, "COMPLETED");
            assert.equal(second.reference_id, "ref-c1");
        });

        it("rethrows error when hold was previously FAILED (conflicting terminal state)", async () => {
            repo.transactions.set("ref-c2", { id: "tx-2", status: "FAILED", reference_id: "ref-c2" });

            await assert.rejects(
                async () => {
                    await service.commitHoldIdempotent("ref-c2");
                },
                (err) => {
                    assert.match(err.message, /Transaction is not PENDING \(current status: FAILED\)/);
                    return true;
                }
            );
        });

        it("rethrows error when hold record does not exist in repository", async () => {
            await assert.rejects(
                async () => {
                    await service.commitHoldIdempotent("ref-nonexistent");
                },
                (err) => {
                    assert.match(err.message, /Transaction ref-nonexistent not found/);
                    return true;
                }
            );
        });
        it("rethrows original RPC error when findByReference fails with DB error during commit idempotency check", async () => {
            repo.transactions.set("ref-c3", { id: "tx-5", status: "COMPLETED", reference_id: "ref-c3" });
            repo.shouldThrowOnFind = true;

            await assert.rejects(
                async () => {
                    await service.commitHoldIdempotent("ref-c3");
                },
                (err) => {
                    assert.match(err.message, /Transaction is not PENDING \(current status: COMPLETED\)/);
                    return true;
                }
            );
        });
    });

    describe("rollbackHoldIdempotent()", () => {
        it("first call rolls back PENDING hold; second call recovers idempotently after RPC throws", async () => {
            repo.transactions.set("ref-r1", { id: "tx-3", status: "PENDING", reference_id: "ref-r1" });

            // 1st call: transitions PENDING -> FAILED
            const first = await service.rollbackHoldIdempotent("ref-r1", { reason: "User cancelled" });
            assert.equal(first.status, "FAILED");
            assert.equal(first.reference_id, "ref-r1");

            // 2nd call: RPC throws 'Transaction is not PENDING (current status: FAILED)'
            // WalletService catches the error, inspects repo state via findByReference, and recovers
            const second = await service.rollbackHoldIdempotent("ref-r1", { reason: "Worker retry" });
            assert.equal(second.status, "FAILED");
            assert.equal(second.reference_id, "ref-r1");
        });

        it("rethrows error when hold was previously COMPLETED (financial state conflict)", async () => {
            repo.transactions.set("ref-r2", { id: "tx-4", status: "COMPLETED", reference_id: "ref-r2" });

            await assert.rejects(
                async () => {
                    await service.rollbackHoldIdempotent("ref-r2", { reason: "Late error" });
                },
                (err) => {
                    assert.match(err.message, /Transaction is not PENDING \(current status: COMPLETED\)/);
                    return true;
                }
            );
        });

        it("rethrows original RPC error when findByReference fails with DB error during rollback idempotency check", async () => {
            repo.transactions.set("ref-r3", { id: "tx-6", status: "FAILED", reference_id: "ref-r3" });
            repo.shouldThrowOnFind = true;

            await assert.rejects(
                async () => {
                    await service.rollbackHoldIdempotent("ref-r3");
                },
                (err) => {
                    assert.match(err.message, /Transaction is not PENDING \(current status: FAILED\)/);
                    return true;
                }
            );
        });
    });
});
}

// ─── Source: billingRepositories.test.js ───
{
process.env.NODE_ENV = "test";


function makeMockSupabase() {
    const rpcCalls = [];
    const tables = {
        wallets: new Map(),
        transactions: new Map(),
        failed_wallet_operations: new Map(),
        credit_packages: new Map(),
    };

    const client = {
        rpcCalls,
        tables,
        async rpc(fnName, params) {
            rpcCalls.push({ fnName, params });
            if (fnName === "hold_credits") {
                return {
                    data: {
                        id: `tx_${params.p_reference_id}`,
                        wallet_id: params.p_wallet_id,
                        amount: params.p_amount,
                        status: "PENDING",
                    },
                    error: null,
                };
            }
            if (fnName === "extend_hold") {
                return {
                    data: {
                        reference_id: params.p_reference_id,
                        status: "PENDING",
                        additional_seconds: params.p_additional_seconds,
                    },
                    error: null,
                };
            }
            if (fnName === "credit_wallet") {
                return {
                    data: {
                        id: `tx_${params.p_reference_id}`,
                        wallet_id: params.p_wallet_id,
                        amount: params.p_amount,
                        status: "COMPLETED",
                    },
                    error: null,
                };
            }
            if (fnName === "expire_stale_holds") {
                return {
                    data: 2,
                    error: null,
                };
            }
            if (fnName === "commit_transaction" || fnName === "rollback_transaction") {
                return {
                    data: { reference_id: params.p_reference_id, status: fnName === "commit_transaction" ? "COMPLETED" : "FAILED" },
                    error: null,
                };
            }
            return { data: null, error: null };
        },
        from(tableName) {
            const table = tables[tableName] || new Map();
            let query = {
                table,
                filters: {},
                inserted: null,
                updated: null,
                selected: "*",
                isSingle: false,
                isMaybeSingle: false,
                isDelete: false,
                orderBy: [],
                limitCount: null,
                orClause: null,
            };

            const builder = {
                select(fields = "*") {
                    query.selected = fields;
                    return builder;
                },
                insert(record) {
                    query.inserted = record;
                    return builder;
                },
                update(fields) {
                    query.updated = fields;
                    return builder;
                },
                delete() {
                    query.isDelete = true;
                    return builder;
                },
                eq(field, value) {
                    query.filters[field] = value;
                    return builder;
                },
                lt(field, value) {
                    query.filters[`${field}_lt`] = value;
                    return builder;
                },
                order(field, { ascending = true } = {}) {
                    query.orderBy.push({ field, ascending });
                    return builder;
                },
                limit(n) {
                    query.limitCount = n;
                    return builder;
                },
                or(clause) {
                    query.orClause = clause;
                    return builder;
                },
                single() {
                    query.isSingle = true;
                    return builder._execute();
                },
                maybeSingle() {
                    query.isMaybeSingle = true;
                    return builder._execute();
                },
                async then(resolve, reject) {
                    try {
                        const result = await builder._execute();
                        resolve(result);
                    } catch (e) {
                        reject(e);
                    }
                },
                async _execute() {
                    if (query.inserted) {
                        const record = { id: `id_${Date.now()}_${Math.random()}`, ...query.inserted };
                        table.set(record.id, record);
                        return { data: record, error: null };
                    }
                    if (query.updated) {
                        let matches = [...table.values()];
                        for (const [k, v] of Object.entries(query.filters)) {
                            matches = matches.filter((r) => r[k] === v);
                        }
                        for (const match of matches) {
                            Object.assign(match, query.updated);
                        }
                        if (query.isMaybeSingle || query.isSingle) {
                            return { data: matches[0] || null, error: null, count: matches.length };
                        }
                        return { data: matches, error: null, count: matches.length };
                    }
                    if (query.isDelete) {
                        for (const [k, v] of Object.entries(query.filters)) {
                            for (const [id, r] of table.entries()) {
                                if (r[k] === v) table.delete(id);
                            }
                        }
                        return { data: null, error: null };
                    }

                    let matches = [...table.values()];
                    for (const [k, v] of Object.entries(query.filters)) {
                        matches = matches.filter((r) => r[k] === v);
                    }
                    if (query.limitCount) {
                        matches = matches.slice(0, query.limitCount);
                    }
                    if (query.isMaybeSingle || query.isSingle) {
                        return { data: matches[0] || null, error: null };
                    }
                    return { data: matches, error: null };
                },
            };
            return builder;
        },
    };
    return client;
}

describe("Billing Business System — Private Repositories (Phase 2.2 & 2.4)", () => {
    describe("WalletRepository", () => {
        it("fails closed on missing supabaseClient", () => {
            assert.throws(() => new WalletRepository(), /supabaseClient is required/);
        });

        it("creates a wallet and queries by user_id and id", async () => {
            const client = makeMockSupabase();
            const repo = new WalletRepository(client);

            const wallet = await repo.createOrEnsureWallet("user-100", 50);
            assert.equal(wallet.user_id, "user-100");
            assert.equal(wallet.balance, 50);

            const byUser = await repo.findByUserId("user-100");
            assert.equal(byUser.id, wallet.id);

            const byId = await repo.findById(wallet.id);
            assert.equal(byId.user_id, "user-100");
        });

        it("executes credit_wallet RPC", async () => {
            const client = makeMockSupabase();
            const repo = new WalletRepository(client);

            const { tx, error } = await repo.creditWalletRpc({
                walletId: "w-1",
                amount: 100,
                referenceId: "ref-credit-1",
            });

            assert.equal(error, null);
            assert.equal(tx.amount, 100);
            assert.equal(client.rpcCalls.length, 1);
            assert.equal(client.rpcCalls[0].fnName, "credit_wallet");
        });

        it("supports optimistic increment and decrement balance updates", async () => {
            const client = makeMockSupabase();
            const repo = new WalletRepository(client);

            const w = await repo.createOrEnsureWallet("user-200", 100);

            const decResult = await repo.decrementBalanceOptimistic(w.id, 30, 100);
            assert.equal(decResult.ok, true);
            assert.equal(decResult.newBalance, 70);

            const incResult = await repo.incrementBalanceOptimistic(w.id, 20, 70);
            assert.equal(incResult.ok, true);
            assert.equal(incResult.newBalance, 90);
        });
    });

    describe("TransactionRepository", () => {
        it("fails closed on missing supabaseClient", () => {
            assert.throws(() => new TransactionRepository(), /supabaseClient is required/);
        });

        it("executes hold_credits and extend_hold RPCs with exact parameters", async () => {
            const client = makeMockSupabase();
            const repo = new TransactionRepository(client);

            const { tx, error } = await repo.holdCreditsRpc({
                walletId: "w-10",
                amount: 25,
                referenceId: "ref-hold-1",
                expiresAt: "2026-11-02T22:00:00Z",
            });

            assert.equal(error, null);
            assert.equal(tx.status, "PENDING");
            assert.equal(client.rpcCalls[0].fnName, "hold_credits");
            assert.equal(client.rpcCalls[0].params.p_amount, 25);

            const ext = await repo.extendHoldRpc({
                referenceId: "ref-hold-1",
                additionalSeconds: 120,
            });
            assert.equal(ext.error, null);
            assert.equal(client.rpcCalls[1].fnName, "extend_hold");
            assert.equal(client.rpcCalls[1].params.p_additional_seconds, 120);
        });

        it("executes expire_stale_holds RPC", async () => {
            const client = makeMockSupabase();
            const repo = new TransactionRepository(client);

            const res = await repo.expireStaleHoldsRpc();
            assert.equal(res.error, null);
            assert.equal(res.data, 2);
        });

        it("inserts, updates and queries transactions", async () => {
            const client = makeMockSupabase();
            const repo = new TransactionRepository(client);

            const { tx } = await repo.insertTransaction({
                wallet_id: "w-50",
                amount: 15,
                type: "DEBIT",
                status: "PENDING",
                reference_id: "ref-custom-1",
            });
            assert.equal(tx.amount, 15);

            const found = await repo.findByReference("ref-custom-1");
            assert.equal(found.reference_id, "ref-custom-1");

            const lockRes = await repo.updateStatusWithOptimisticLock({
                id: tx.id,
                fromStatus: "PENDING",
                toStatus: "COMPLETED",
            });
            assert.equal(lockRes.data.status, "COMPLETED");
        });
    });

    describe("FailedOpsRepository", () => {
        it("fails closed on missing supabaseClient", () => {
            assert.throws(() => new FailedOpsRepository(), /supabaseClient is required/);
        });

        it("inserts failed op, marks completed and marks abandoned", async () => {
            const client = makeMockSupabase();
            const repo = new FailedOpsRepository(client);

            const existingNone = await repo.findExisting("ref-failed-1", "COMMIT");
            assert.equal(existingNone, null);

            await repo.insertFailedOp({
                operation_type: "COMMIT",
                reference_id: "ref-failed-1",
                user_id: "u-1",
                amount: 10,
                status: "PENDING",
            });

            const existing = await repo.findExisting("ref-failed-1", "COMMIT");
            assert.ok(existing);

            await repo.markCompleted(existing.id);
            const table = client.tables.failed_wallet_operations;
            assert.equal(table.get(existing.id).status, "COMPLETED");

            await repo.markAbandoned(existing.id, "Max retries reached");
            assert.equal(table.get(existing.id).status, "ABANDONED");
        });
    });

    describe("CreditPackageRepository", () => {
        it("returns empty array or package list on active query", async () => {
            const client = makeMockSupabase();
            const repo = new CreditPackageRepository(client);

            const empty = await repo.listActivePackages();
            assert.deepEqual(empty, []);

            const table = client.tables.credit_packages;
            table.set("pkg-1", {
                id: "pkg-1",
                label: "Starter",
                credits: 100,
                price: 10,
                variant_id: "var-100",
                is_active: true,
                sort_order: 1,
            });
            table.set("pkg-2", {
                id: "pkg-2",
                label: "Pro",
                credits: 500,
                price: 45,
                variant_id: "var-500",
                is_active: false,
                sort_order: 2,
            });

            const active = await repo.listActivePackages();
            assert.equal(active.length, 1);
            assert.equal(active[0].id, "pkg-1");
        });

        it("finds active package by id", async () => {
            const client = makeMockSupabase();
            const repo = new CreditPackageRepository(client);

            const table = client.tables.credit_packages;
            table.set("pkg-100", { id: "pkg-100", credits: 100, is_active: true });

            const found = await repo.findActiveById("pkg-100");
            assert.ok(found);
            assert.equal(found.credits, 100);

            const missing = await repo.findActiveById("non-existent");
            assert.equal(missing, null);
        });

        it("finds credits amount by variant ID and package ID", async () => {
            const client = makeMockSupabase();
            const repo = new CreditPackageRepository(client);

            const table = client.tables.credit_packages;
            table.set("pkg-100", { id: "pkg-100", variant_id: "v-100", credits: 100, is_active: true });

            const creditsByVar = await repo.findCreditsByVariantId("v-100");
            assert.equal(creditsByVar, 100);

            const creditsById = await repo.findCreditsById("pkg-100");
            assert.equal(creditsById, 100);

            const missing = await repo.findCreditsByVariantId("v-unknown");
            assert.equal(missing, null);
        });

        it("fails closed when instantiated without supabaseClient", () => {
            assert.throws(
                () => new CreditPackageRepository(),
                (err) => err instanceof BillingError && /supabaseClient is required/.test(err.message)
            );
        });
    });

    describe("createBillingRepositories (Factory Wiring)", () => {
        it("returns null when admin client is missing", () => {
            assert.equal(createBillingRepositories(null), null);
        });

        it("throws BillingError fail-closed when catalogClient is missing", () => {
            const adminClient = makeMockSupabase();
            assert.throws(
                () => createBillingRepositories(adminClient),
                (err) => err instanceof BillingError && /catalogClient is required/.test(err.message)
            );
        });

        it("wires catalogClient to CreditPackageRepository and returns both transactionRepo and txRepo alias", () => {
            const adminClient = makeMockSupabase();
            const catalogClient = makeMockSupabase();

            const repos = createBillingRepositories(adminClient, { catalogClient });
            assert.ok(repos.creditPackageRepo instanceof CreditPackageRepository);
            assert.equal(repos.creditPackageRepo._client, catalogClient, "CreditPackageRepository must be wired with the catalogClient");
            assert.equal(repos.walletRepo.supabase, adminClient, "WalletRepository must be wired with admin client");
            assert.ok(repos.transactionRepo instanceof TransactionRepository);
            assert.equal(repos.txRepo, repos.transactionRepo, "txRepo alias must strictly match transactionRepo");
        });
    });

    describe("P1-6 & P1-1: Atomic commit/rollback metadata & single-hop hold_credits_for_user", () => {
        it("commit() and rollback() pass p_extra_metadata atomically into RPC with ZERO extra SELECT/UPDATE hops", async () => {
            const rpcCalls = [];
            const fromCalls = [];
            const mockSupabase = {
                rpc: async (fnName, params) => {
                    rpcCalls.push({ fnName, params });
                    return {
                        data: {
                            reference_id: params.p_reference_id,
                            status: fnName === "commit_transaction" ? "COMPLETED" : "FAILED",
                            metadata: params.p_extra_metadata || {},
                        },
                        error: null,
                    };
                },
                from: (table) => {
                    fromCalls.push(table);
                    throw new Error(`Unexpected extra PostgREST hop on table "${table}"`);
                },
            };

            const wallet = createWalletService({ supabase: mockSupabase });

            const committed = await wallet.commit("ref-atomic-commit", { totalCost: 12, runId: "run-1" });
            assert.equal(committed.status, "COMPLETED");

            const rolledBack = await wallet.rollback("ref-atomic-rollback", { reason: "provider_timeout" });
            assert.equal(rolledBack.status, "FAILED");

            assert.equal(fromCalls.length, 0, "Must NOT perform any extra SELECT or UPDATE table queries");
            assert.deepEqual(rpcCalls, [
                {
                    fnName: "commit_transaction",
                    params: { p_reference_id: "ref-atomic-commit", p_extra_metadata: { totalCost: 12, runId: "run-1" } },
                },
                {
                    fnName: "rollback_transaction",
                    params: { p_reference_id: "ref-atomic-rollback", p_extra_metadata: { reason: "provider_timeout" } },
                },
            ]);
        });

        it("commit() falls back cleanly to 1-arg RPC + mergeMetadata if DB schema cache returns PGRST202", async () => {
            const rpcCalls = [];
            let mergeUpdated = null;
            const mockSupabase = {
                rpc: async (fnName, params) => {
                    rpcCalls.push({ fnName, params });
                    if ("p_extra_metadata" in params) {
                        return { data: null, error: { code: "PGRST202", message: "Could not find function in schema cache" } };
                    }
                    return { data: { reference_id: params.p_reference_id, status: "COMPLETED" }, error: null };
                },
                from: () => ({
                    select: () => ({
                        eq: () => ({
                            maybeSingle: async () => ({ data: { metadata: { existing: true } }, error: null }),
                        }),
                    }),
                    update: (fields) => {
                        mergeUpdated = fields;
                        return { eq: async () => ({ error: null }) };
                    },
                }),
            };

            const wallet = createWalletService({ supabase: mockSupabase });
            const res = await wallet.commit("ref-legacy-rpc", { settledBy: "worker" });

            assert.equal(res.status, "COMPLETED");
            assert.equal(rpcCalls.length, 2);
            assert.deepEqual(rpcCalls[1].params, { p_reference_id: "ref-legacy-rpc" });
            assert.deepEqual(mergeUpdated, { metadata: { existing: true, settledBy: "worker" } });
        });

        it("reserve() uses single-hop hold_credits_for_user RPC without redundant wallet SELECT", async () => {
            const rpcCalls = [];
            let walletSelectCalled = false;

            const mockSupabase = {
                rpc: async (fnName, params) => {
                    rpcCalls.push({ fnName, params });
                    if (fnName === "hold_credits_for_user") {
                        return {
                            data: {
                                id: "tx-1hop-1",
                                wallet_id: "wallet-u1",
                                amount: params.p_amount,
                                reference_id: params.p_reference_id,
                                status: "PENDING",
                                metadata: params.p_metadata,
                            },
                            error: null,
                        };
                    }
                    return { data: null, error: { message: `unexpected rpc ${fnName}` } };
                },
                from: () => {
                    walletSelectCalled = true;
                    throw new Error("Should not SELECT from wallets on single-hop hold_credits_for_user");
                },
            };

            const wallet = createWalletService({ supabase: mockSupabase });
            const res = await wallet.reserve({
                userId: "user-1hop",
                amount: 15,
                referenceId: "ref-1hop-1",
                metadata: { workflowId: "wf-1hop" },
            });

            assert.equal(walletSelectCalled, false, "getWalletOrThrow SELECT must be bypassed on single-hop RPC");
            assert.equal(rpcCalls.length, 1);
            assert.equal(rpcCalls[0].fnName, "hold_credits_for_user");
            assert.equal(rpcCalls[0].params.p_user_id, "user-1hop");
            assert.equal(rpcCalls[0].params.p_amount, 15);
            assert.equal(rpcCalls[0].params.p_reference_id, "ref-1hop-1");
            assert.equal(res.kind, "CHARGEABLE");
            assert.equal(res.status, "HELD");
            assert.equal(res.walletId, "wallet-u1");
            assert.equal(res.amount, 15);
        });

        it("hold_credits_for_user maps insufficient funds and missing wallet errors to typed WalletError codes", async () => {
            const mockInsufficient = {
                rpc: async () => ({
                    data: null,
                    error: { message: "Insufficient funds: need 50, have 12" },
                }),
            };
            const wallet1 = createWalletService({ supabase: mockInsufficient });
            await assert.rejects(
                () => wallet1.reserve({ userId: "u-poor", amount: 50, referenceId: "ref-poor" }),
                (err) => err instanceof WalletError && err.code === "INSUFFICIENT_FUNDS" && err.available === 12
            );

            const mockMissing = {
                rpc: async () => ({
                    data: null,
                    error: { message: "Wallet not found for user u-ghost" },
                }),
            };
            const wallet2 = createWalletService({ supabase: mockMissing });
            await assert.rejects(
                () => wallet2.reserve({ userId: "u-ghost", amount: 10, referenceId: "ref-ghost" }),
                (err) => err instanceof WalletError && err.code === "WALLET_NOT_FOUND"
            );
        });

        it("reserve() falls back to 2-hop getWalletOrThrow + hold_credits when hold_credits_for_user returns PGRST202", async () => {
            const rpcCalls = [];
            let findByUserCalled = false;

            const mockWalletRepo = {
                findByUserId: async (userId) => {
                    findByUserCalled = true;
                    return { id: "wallet-fb-1", user_id: userId, balance: 100 };
                },
            };
            const mockTxRepo = {
                holdCreditsForUserRpc: async () => {
                    rpcCalls.push("hold_credits_for_user");
                    return { tx: null, error: { code: "PGRST202", message: "schema cache miss" } };
                },
                holdCreditsRpc: async ({ walletId, amount, referenceId }) => {
                    rpcCalls.push("hold_credits");
                    return {
                        tx: { id: "tx-fb-1", wallet_id: walletId, amount, reference_id: referenceId, status: "PENDING" },
                        error: null,
                    };
                },
            };

            const wallet = new WalletService({ walletRepo: mockWalletRepo, txRepo: mockTxRepo });
            const res = await wallet.reserve({ userId: "u-fb", amount: 25, referenceId: "ref-fb-1" });

            assert.equal(findByUserCalled, true);
            assert.deepEqual(rpcCalls, ["hold_credits_for_user", "hold_credits"]);
            assert.equal(res.walletId, "wallet-fb-1");
            assert.equal(res.status, "HELD");
        });
    });

    describe("P2-T4: TransactionRepository & WalletService /v1 Queries (held_credits, keyset cursor, ownership, purchases)", () => {
        function makeRichMockSupabase(initialRows = []) {
            const wallets = new Map();
            const transactions = [...initialRows];

            function matchesOrClause(row, clause) {
                // Supports `created_at.lt.<t>,and(created_at.eq.<t>,id.lt.<id>)`
                const match = /^created_at\.lt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.lt\.([^)]+)\)$/.exec(clause);
                if (!match) return true;
                const [, t1, t2, idLt] = match;
                if (row.created_at < t1) return true;
                if (row.created_at === t2 && row.id < idLt) return true;
                return false;
            }

            return {
                wallets,
                transactions,
                from(tableName) {
                    const state = {
                        filters: [],
                        orClause: null,
                        orders: [],
                        limitCount: null,
                        inserted: null,
                    };
                    const builder = {
                        select() { return builder; },
                        insert(record) { state.inserted = record; return builder; },
                        eq(field, value) { state.filters.push({ field, value }); return builder; },
                        or(clause) { state.orClause = clause; return builder; },
                        order(field, { ascending = true } = {}) { state.orders.push({ field, ascending }); return builder; },
                        limit(n) { state.limitCount = n; return builder; },
                        async maybeSingle() {
                            const { data, error } = await builder._run();
                            if (error) return { data: null, error };
                            return { data: Array.isArray(data) ? (data[0] ?? null) : data, error: null };
                        },
                        async single() {
                            const { data, error } = await builder._run();
                            if (error) return { data: null, error };
                            return { data: Array.isArray(data) ? (data[0] ?? null) : data, error: null };
                        },
                        async then(resolve, reject) {
                            try { resolve(await builder._run()); } catch (e) { reject(e); }
                        },
                        async _run() {
                            if (tableName === "wallets") {
                                if (state.inserted) {
                                    const row = {
                                        id: `wallet-${wallets.size + 1}`,
                                        updated_at: "2026-12-18T00:00:00.000Z",
                                        ...state.inserted,
                                    };
                                    wallets.set(row.user_id, row);
                                    return { data: row, error: null };
                                }
                                let rows = [...wallets.values()];
                                for (const f of state.filters) {
                                    rows = rows.filter((r) => r[f.field] === f.value);
                                }
                                return { data: rows, error: null };
                            }

                            let rows = [...transactions];
                            for (const f of state.filters) {
                                if (f.field === "metadata->>source") {
                                    rows = rows.filter((r) => r.metadata?.source === f.value);
                                } else {
                                    rows = rows.filter((r) => r[f.field] === f.value);
                                }
                            }
                            if (state.orClause) {
                                rows = rows.filter((r) => matchesOrClause(r, state.orClause));
                            }
                            if (state.orders.length > 0) {
                                rows.sort((a, b) => {
                                    for (const o of state.orders) {
                                        const av = String(a[o.field] ?? "");
                                        const bv = String(b[o.field] ?? "");
                                        if (av !== bv) {
                                            return o.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
                                        }
                                    }
                                    return 0;
                                });
                            }
                            if (state.limitCount !== null) {
                                rows = rows.slice(0, state.limitCount);
                            }
                            return { data: rows, error: null };
                        },
                    };
                    return builder;
                },
            };
        }

        const WALLET_A = "11111111-1111-4111-8111-111111111111";
        const WALLET_B = "22222222-2222-4222-8222-222222222222";
        const TX_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
        const TX_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
        const TX_3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
        const TX_4 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";
        const TX_5 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5";
        const TX_FOREIGN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

        function seedTransactions() {
            return [
                {
                    id: TX_1,
                    wallet_id: WALLET_A,
                    type: "DEBIT",
                    status: "PENDING",
                    amount: "12.50",
                    reference_id: "gen_hold_1",
                    metadata: { generation_id: "g1" },
                    expires_at: "2026-12-18T10:10:00.000Z",
                    created_at: "2026-12-18T10:00:00.000Z",
                    updated_at: "2026-12-18T10:00:00.000Z",
                },
                {
                    id: TX_2,
                    wallet_id: WALLET_A,
                    type: "DEBIT",
                    status: "PENDING",
                    amount: "7.50",
                    reference_id: "gen_hold_2",
                    metadata: { generation_id: "g2" },
                    expires_at: "2026-12-18T10:09:00.000Z",
                    created_at: "2026-12-18T09:59:00.000Z",
                    updated_at: "2026-12-18T09:59:00.000Z",
                },
                {
                    id: TX_3,
                    wallet_id: WALLET_A,
                    type: "DEBIT",
                    status: "COMPLETED",
                    amount: "30.00",
                    reference_id: "gen_done_3",
                    metadata: { generation_id: "g3" },
                    expires_at: "2026-12-18T09:55:00.000Z",
                    created_at: "2026-12-18T09:50:00.000Z",
                    updated_at: "2026-12-18T09:51:00.000Z",
                },
                {
                    id: TX_4,
                    wallet_id: WALLET_A,
                    type: "CREDIT",
                    status: "COMPLETED",
                    amount: "100.00",
                    reference_id: "ls_order_1001",
                    metadata: { source: "lemon_squeezy", orderId: "1001", packageId: "pack_100" },
                    expires_at: null,
                    created_at: "2026-12-18T09:40:00.000Z",
                    updated_at: "2026-12-18T09:40:00.000Z",
                },
                {
                    id: TX_5,
                    wallet_id: WALLET_A,
                    type: "CREDIT",
                    status: "COMPLETED",
                    amount: "50.00",
                    reference_id: "promo_signup_1",
                    metadata: { source: "promo" },
                    expires_at: null,
                    created_at: "2026-12-18T09:30:00.000Z",
                    updated_at: "2026-12-18T09:30:00.000Z",
                },
                {
                    id: TX_FOREIGN,
                    wallet_id: WALLET_B,
                    type: "DEBIT",
                    status: "PENDING",
                    amount: "99.00",
                    reference_id: "foreign_ref_1",
                    metadata: {},
                    expires_at: "2026-12-18T11:00:00.000Z",
                    created_at: "2026-12-18T10:05:00.000Z",
                    updated_at: "2026-12-18T10:05:00.000Z",
                },
            ];
        }

        it("TransactionRepository.getHeldCreditsByWalletId sums ONLY PENDING DEBIT holds for that wallet", async () => {
            const mockDb = makeRichMockSupabase(seedTransactions());
            const txRepo = new TransactionRepository(mockDb);

            const heldA = await txRepo.getHeldCreditsByWalletId(WALLET_A);
            assert.equal(heldA, 20, "Must sum 12.50 + 7.50 = 20 and ignore COMPLETED DEBIT, CREDIT, and foreign wallets");

            const heldEmpty = await txRepo.getHeldCreditsByWalletId("33333333-3333-4333-8333-333333333333");
            assert.equal(heldEmpty, 0);
        });

        it("TransactionRepository.findOwnedByIdOrReference resolves UUID id or reference_id and denies foreign rows", async () => {
            const mockDb = makeRichMockSupabase(seedTransactions());
            const txRepo = new TransactionRepository(mockDb);

            const byUuid = await txRepo.findOwnedByIdOrReference(WALLET_A, TX_1);
            assert.equal(byUuid?.id, TX_1);

            const byRef = await txRepo.findOwnedByIdOrReference(WALLET_A, "ls_order_1001");
            assert.equal(byRef?.id, TX_4);

            const foreignByUuid = await txRepo.findOwnedByIdOrReference(WALLET_A, TX_FOREIGN);
            assert.equal(foreignByUuid, null);

            const foreignByRef = await txRepo.findOwnedByIdOrReference(WALLET_A, "foreign_ref_1");
            assert.equal(foreignByRef, null);
        });

        it("TransactionRepository.listPaginated filters by type/status/source and paginates via opaque keyset cursor", async () => {
            const mockDb = makeRichMockSupabase(seedTransactions());
            const txRepo = new TransactionRepository(mockDb);

            const page1 = await txRepo.listPaginated(WALLET_A, { limit: 2 });
            assert.equal(page1.items.length, 2);
            assert.equal(page1.hasMore, true);
            assert.ok(typeof page1.nextCursor === "string");
            assert.deepEqual(page1.items.map((r) => r.id), [TX_1, TX_2]);

            const decoded1 = decodeCursor(page1.nextCursor);
            const page2 = await txRepo.listPaginated({ walletId: WALLET_A, limit: 2, decodedCursor: decoded1 });
            assert.equal(page2.items.length, 2);
            assert.equal(page2.hasMore, true);
            assert.deepEqual(page2.items.map((r) => r.id), [TX_3, TX_4]);

            const decoded2 = decodeCursor(page2.nextCursor);
            const page3 = await txRepo.listPaginated(WALLET_A, { limit: 2, decodedCursor: decoded2 });
            assert.equal(page3.items.length, 1);
            assert.equal(page3.hasMore, false);
            assert.equal(page3.nextCursor, null);
            assert.deepEqual(page3.items.map((r) => r.id), [TX_5]);

            const purchases = await txRepo.listPaginated(WALLET_A, {
                type: "CREDIT",
                source: "lemon_squeezy",
                limit: 20,
            });
            assert.equal(purchases.items.length, 1);
            assert.equal(purchases.items[0].id, TX_4);
            assert.equal(purchases.hasMore, false);
        });

        it("WalletService.getWalletSummary returns available_credits + held_credits and auto-ensures missing wallet", async () => {
            const mockDb = makeRichMockSupabase(seedTransactions());
            mockDb.wallets.set("user-a", {
                id: WALLET_A,
                user_id: "user-a",
                balance: 80,
                updated_at: "2026-12-18T10:00:00.000Z",
            });
            const walletSvc = createWalletService({ supabase: mockDb, defaultInitialBalance: 10 });

            const summary = await walletSvc.getWalletSummary("user-a");
            assert.deepEqual(summary, {
                wallet_id: WALLET_A,
                user_id: "user-a",
                available_credits: 80,
                held_credits: 20,
                currency: "credits",
                updated_at: "2026-12-18T10:00:00.000Z",
            });

            // Auto-ensures new user wallet with 0 held_credits
            const ensured = await walletSvc.getWalletSummary("user-brand-new");
            assert.equal(ensured.user_id, "user-brand-new");
            assert.equal(ensured.available_credits, 10);
            assert.equal(ensured.held_credits, 0);
            assert.equal(ensured.currency, "credits");
        });

        it("WalletService.listTransactionsV1, getTransactionV1, and listPurchasesV1 return snake_case DTOs and 404 on foreign lookup", async () => {
            const mockDb = makeRichMockSupabase(seedTransactions());
            mockDb.wallets.set("user-a", {
                id: WALLET_A,
                user_id: "user-a",
                balance: 80,
                updated_at: "2026-12-18T10:00:00.000Z",
            });
            const walletSvc = createWalletService({ supabase: mockDb });

            const txPage = await walletSvc.listTransactionsV1({
                userId: "user-a",
                type: "debit",
                status: "pending",
                limit: 10,
            });
            assert.equal(txPage.data.length, 2);
            assert.equal(txPage.data[0].type, "debit");
            assert.equal(txPage.data[0].status, "pending");
            assert.equal(txPage.data[0].amount, 12.5);
            assert.equal(txPage.data[0].reference_id, "gen_hold_1");
            assert.deepEqual(txPage.meta, { limit: 10, has_more: false, next_cursor: null });

            const single = await walletSvc.getTransactionV1({ userId: "user-a", idOrReference: "gen_hold_1" });
            assert.equal(single.id, TX_1);
            assert.equal(single.type, "debit");

            await assert.rejects(
                () => walletSvc.getTransactionV1({ userId: "user-a", idOrReference: TX_FOREIGN }),
                (err) => err instanceof BillingNotFoundError && err.statusCode === 404 && err.code === "transaction_not_found"
            );

            await assert.rejects(
                () => walletSvc.listTransactionsV1({ userId: "user-a", type: "invalid" }),
                (err) => err instanceof BillingValidationError && err.statusCode === 400 && err.param === "type"
            );

            // listPurchasesV1 fixes the legacy `.filter is not a function` bug
            const purchases = await walletSvc.listPurchasesV1({ userId: "user-a", limit: 20 });
            assert.equal(purchases.data.length, 1);
            assert.deepEqual(purchases.data[0], {
                id: TX_4,
                credits: 100,
                order_id: "1001",
                package_id: "pack_100",
                status: "completed",
                created_at: "2026-12-18T09:40:00.000Z",
            });
            assert.deepEqual(purchases.meta, { limit: 20, has_more: false, next_cursor: null });

            // Tampered cursor rejects cleanly
            const badCursor = encodeCursor({ v: 1, t: "not-a-date", id: TX_1 });
            await assert.rejects(
                () => walletSvc.listTransactionsV1({ userId: "user-a", cursor: badCursor }),
                (err) => err.statusCode === 400 && err.code === "invalid_cursor"
            );
        });
    });
});
}
after(() => {
  setTimeout(() => process.exit(0), 100);
});
