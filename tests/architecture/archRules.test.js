import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  checkRuleR10,
  checkRuleR11,
  checkRuleR12,
  checkRuleR13,
  checkRuleR15,
  checkRuleR16,
  checkRuleR17,
  checkRuleR18,
  checkRuleR19,
  checkRuleR20,
  checkRuleR21,
  checkRuleR22,
  findImportCycles,
} = require("../../scripts/arch-check.cjs");

describe("Architecture Rules R10-R22 and Cycle Detector", () => {
  function makeFile(relPath, content) {
    return {
      rel: relPath,
      text: content,
      lines: content.split(/\r?\n/),
    };
  }

  describe("Rule R10: System gateways & workspace 7-module DAG", () => {
    it("allows public/api and public/tools access and flags deep internal imports from another system", () => {
      const okFile = makeFile(
        "src/api/v1/routes.js",
        `import { billingTools } from "#billing/tools";\nimport { identityRouter } from "#identity/api";\n`
      );
      assert.equal(checkRuleR10(okFile).length, 0);

      const badFile = makeFile(
        "src/systems/generation/internal/services/GenService.js",
        `import { walletRepo } from "#billing/internal/db/walletRepo.js";\n`
      );
      assert.equal(checkRuleR10(badFile).length, 1);
    });

    it("allows #shared/redis outside workflow-engine and blocks it inside workflow-engine", () => {
      const workerFile = makeFile(
        "src/systems/generation/internal/workers/useCaseWorker.js",
        `import { workerRedisConnection } from "#shared/redis";\n`
      );
      assert.equal(checkRuleR10(workerFile).length, 0);

      const engineFile = makeFile(
        "src/systems/workflow-engine/internal/core/ExecutionEngine.js",
        `import { redisConnection } from "#shared/redis";\n`
      );
      assert.equal(checkRuleR10(engineFile).length, 1);
    });

    it("enforces 7-module 5-layer DAG & root-aggregator seal inside src/systems/workspace/", () => {
      const crossSibling = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { ElementService } from "../../elements/services/ElementService.js";\nimport { getElementById } from "../../elements/tools.js";\n`
      );
      assert.equal(checkRuleR10(crossSibling).length, 2);

      const mediaToFeature = makeFile(
        "src/systems/workspace/internal/media/services/MediaService.js",
        [
          `import { CharacterService } from "../../characters/services/CharacterService.js";`,
          `import { getAssetMediaRepository } from "../../assets/tools.js";`,
          `import { ProjectRepository } from "../../projects/tools.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(mediaToFeature).length, 3);

      const folderUpward = makeFile(
        "src/systems/workspace/internal/folders/services/FolderService.js",
        [
          `import { deleteAsset } from "../../assets/tools.js";`,
          `import { TrashService } from "../../trash/tools.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(folderUpward).length, 2);

      const forbiddenDeepMedia = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        [
          `import { MediaUploadService } from "../../media/services/MediaUploadService.js";`,
          `import { MediaRepository } from "../../media/db/MediaRepository.js";`,
          `import { DEFAULT_UPLOAD_POLICY } from "../../media/ingestion/UploadPolicy.js";`,
          `import { StorageService } from "../../media/storage/StorageService.js";`,
          `import { createUploadMiddleware } from "../../media/middleware/uploadMiddleware.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(forbiddenDeepMedia).length, 5);

      const peerImportsAggregator = makeFile(
        "src/systems/workspace/internal/assets/services/AssetService.js",
        [
          `import { createWorkspaceSystem } from "../../bootstrap.js";`,
          `import { createWorkspaceOwnershipResolvers } from "../../ownershipResolvers.js";`,
          `import { requireAuth } from "../../httpAuth.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(peerImportsAggregator).length, 3);

      const allowedPeerImports = makeFile(
        "src/systems/workspace/internal/assets/services/AssetService.js",
        [
          `import { MediaUploadService } from "../../media/tools.js";`,
          `import { resolveProjectId } from "../../projects/tools.js";`,
          `import { createFolderQueryPort } from "../../folders/tools.js";`,
          `import { AssetRepository } from "../db/AssetRepository.js";`,
          `import { MediaValidationError } from "../../errors.js";`,
          `import { assertWorkspaceOwns } from "../../ownership.js";`,
          `import { createLogger } from "#shared";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(allowedPeerImports).length, 0);

      const allowedPublicGateway = makeFile(
        "src/systems/workspace/public/tools.js",
        [
          `import { MediaRepository } from "../internal/media/tools.js";`,
          `import { CharacterService } from "../internal/characters/tools.js";`,
          `import { createWorkspaceSystem } from "../internal/bootstrap.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(allowedPublicGateway).length, 0);

      const forbiddenBootstrapDeep = makeFile(
        "src/systems/workspace/internal/bootstrap.js",
        [
          `import { AssetService } from "./assets/services/AssetService.js";`,
          `import { FolderRepository } from "./folders/db/FolderRepository.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(forbiddenBootstrapDeep).length, 2);
    });

    it("allows #shared/db/supabase.js inside nested internal/<module>/db/ and blocks it in services/", () => {
      const nestedDb = makeFile(
        "src/systems/workspace/internal/media/db/mediaClient.js",
        `import { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR10(nestedDb).length, 0);

      const nestedService = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR10(nestedService).length, 1);
    });
  });

  describe("Rule R11: Internal cannot import own public gateways", () => {
    it("flags internal file importing own public gateway and allows sibling internal imports", () => {
      const bad = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import { billingTools } from "#billing/tools";\n`
      );
      assert.equal(checkRuleR11(bad).length, 1);

      const ok = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import { walletRepo } from "../db/walletRepo.js";\n`
      );
      assert.equal(checkRuleR11(ok).length, 0);
    });
  });

  describe("Rule R12: DB & SDK client isolation", () => {
    it("allows supabase/storage SDKs inside internal/(<module>/)?(db|storage)/ and flags services/controllers", () => {
      const okDb = makeFile(
        "src/systems/workspace/internal/characters/db/CharacterRepository.js",
        `import { supabase } from "#shared/db/supabase.js";\nimport { createClient } from "@supabase/supabase-js";\n`
      );
      assert.equal(checkRuleR12(okDb).length, 0);

      const okStorage = makeFile(
        "src/systems/workspace/internal/media/storage/providers/SupabaseStorageProvider.js",
        `import { createClient } from "@supabase/supabase-js";\n`
      );
      assert.equal(checkRuleR12(okStorage).length, 0);

      const badService = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR12(badService).length, 1);

      const badController = makeFile(
        "src/systems/workspace/internal/media/controllers/mediaController.js",
        `import { mediaClient } from "../db/mediaClient.js";\n`
      );
      assert.equal(checkRuleR12(badController).length, 1);
    });
  });

  describe("Rule R13: Web framework isolation", () => {
    it("allows express/multer in public/api.js and internal/(<module>/)?middleware/ and blocks services/tools", () => {
      const okApi = makeFile("src/systems/billing/public/api.js", `import express from "express";\n`);
      const okMw = makeFile("src/systems/workspace/internal/media/middleware/uploadMiddleware.js", `import multer from "multer";\n`);
      assert.equal(checkRuleR13(okApi).length, 0);
      assert.equal(checkRuleR13(okMw).length, 0);

      const badTools = makeFile("src/systems/workspace/internal/media/tools.js", `import multer from "multer";\n`);
      const badSvc = makeFile("src/systems/billing/internal/services/walletService.js", `import express from "express";\n`);
      assert.equal(checkRuleR13(badTools).length, 1);
      assert.equal(checkRuleR13(badSvc).length, 1);
    });
  });

  describe("Rules R14, R15, R16, R17: Cycles, package #imports, zero legacy outbound, directory lock", () => {
    it("detects synthetic cycles and passes acyclic graphs (R14)", () => {
      const cyclic = [
        makeFile("src/modA.js", `import { b } from "./modB.js";\n`),
        makeFile("src/modB.js", `import { a } from "./modA.js";\n`),
      ];
      assert.equal(findImportCycles(cyclic, {}).length, 1);

      const acyclic = [
        makeFile("src/modA.js", `import { b } from "./modB.js";\n`),
        makeFile("src/modB.js", `export const b = 42;\n`),
      ];
      assert.equal(findImportCycles(acyclic, {}).length, 0);
    });

    it("passes R15 (package.json #imports) and R17 (canonical directory lock) on live repo", () => {
      assert.deepEqual(checkRuleR15(), []);
      assert.deepEqual(checkRuleR17(), []);
    });

    it("flags legacy outbound imports from src/systems/ and allows #shared/#<sys>/tools (R16)", () => {
      const bad = makeFile(
        "src/systems/workspace/public/tools.js",
        `import { ProjectService } from "../../../domain/project/ProjectService.js";\nconst c = await import("#container.js");\n`
      );
      assert.equal(checkRuleR16(bad).length, 2);

      const ok = makeFile(
        "src/systems/workspace/internal/projects/services/ProjectService.js",
        `import { createLogger } from "#shared";\n`
      );
      assert.equal(checkRuleR16(ok).length, 0);
    });
  });

  describe("Rule R18: Standalone workflow-engine closed allowlist", () => {
    it("enforces core, nodes, and skills allowlists", () => {
      const okCore = makeFile(
        "src/systems/workflow-engine/internal/core/ExecutionEngine.js",
        `import { randomUUID } from "node:crypto";\nimport { createLogger } from "#shared";\nimport { GraphCompiler } from "./GraphCompiler.js";\n`
      );
      assert.equal(checkRuleR18(okCore).length, 0);

      const badCore = makeFile(
        "src/systems/workflow-engine/internal/core/ExecutionEngine.js",
        [
          `import { runModel } from "#models/tools";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { Queue } from "bullmq";`,
          `import Redis from "ioredis";`,
          `import { markMediaFailed } from "#workspace/tools";`,
        ].join("\n")
      );
      assert.equal(checkRuleR18(badCore).length, 5);

      const okSkill = makeFile(
        "src/systems/workflow-engine/internal/skills/index.js",
        `import { readFileSync } from "node:fs";\nimport { parse } from "yaml";\n`
      );
      assert.equal(checkRuleR18(okSkill).length, 0);

      const badYaml = makeFile(
        "src/systems/workflow-engine/internal/core/GraphCompiler.js",
        `import { parse } from "yaml";\n`
      );
      assert.equal(checkRuleR18(badYaml).length, 1);
    });
  });

  describe("Rule R19: Standalone workspace closed allowlist (ADR-0019)", () => {
    it("allows sanctioned workspace imports and forbids peer systems, Redis, and external SDKs", () => {
      assert.equal(
        checkRuleR19(
          makeFile("src/systems/workspace/public/api.js", `import express from "express";\nimport { requireAuth } from "../internal/httpAuth.js";\n`)
        ).length,
        0
      );
      assert.equal(
        checkRuleR19(
          makeFile("src/systems/workspace/internal/media/ingestion/MediaInspector.js", `import sharp from "sharp";\nimport { randomUUID } from "node:crypto";\n`)
        ).length,
        0
      );

      const badService = makeFile(
        "src/systems/workspace/internal/elements/services/ElementAnalysisService.js",
        [
          `import { runModel } from "#models/tools";`,
          `import { assertOwns } from "#identity/tools";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { supabase } from "#shared/db/supabase.js";`,
          `import { Queue } from "bullmq";`,
          `import OpenAI from "openai";`,
        ].join("\n")
      );
      assert.equal(checkRuleR19(badService).length, 6);
    });
  });

  describe("Rule R20: Public-seam-only system tests (ADR-0020)", () => {
    it("allows public #system/api, #system/tools, #shared, and tests/helpers imports", () => {
      const clean = makeFile(
        "tests/systems/models/modelsHttpApi.test.js",
        [
          `import { modelsRouter } from "#models/api";`,
          `import { getCatalog } from "#models/tools";`,
          `import { startTestServer } from "../../helpers/testHttpServer.js";`,
        ].join("\n")
      );
      assert.deepEqual(checkRuleR20([clean], { pendingSystems: new Set() }), []);
    });

    it("flags internal imports, src/container.js, readFileSync/readFile, and process.exit in active system tests", () => {
      const dirty = makeFile(
        "tests/systems/generation/bad.test.js",
        [
          `import { useCaseWorker } from "../../../src/systems/generation/internal/workers/useCaseWorker.js";`,
          `import "../../../src/container.js";`,
          `const txt = fs.readFileSync("foo.js", "utf8");`,
          `setTimeout(() => process.exit(0), 100);`,
        ].join("\n")
      );
      assert.equal(checkRuleR20([dirty], { pendingSystems: new Set() }).length, 4);
    });

    it("skips dormant billing tests while ADR-0018 holds", () => {
      const dormant = makeFile(
        "tests/systems/billing/walletServiceAndHolds.test.js",
        `import { WalletService } from "../../../src/systems/billing/internal/services/WalletService.js";\nprocess.exit(0);\n`
      );
      assert.deepEqual(checkRuleR20([dormant], { pendingSystems: new Set() }), []);
    });
  });

  describe("Rule R21: Isolated tools-only flow-engine purity & DB boundary (ADR-0021)", () => {
    it("forbids public/api.js and internal/controllers/** anywhere inside flow-engine", () => {
      const apiFile = makeFile("src/systems/flow-engine/public/api.js", `export default {};\n`);
      assert.equal(checkRuleR21(apiFile).length, 1);

      const ctrlFile = makeFile(
        "src/systems/flow-engine/internal/controllers/flowController.js",
        `export function startFlow() {}\n`
      );
      assert.equal(checkRuleR21(ctrlFile).length, 1);
    });

    it("forbids express, multer, cookie-parser, and static peer-system imports anywhere inside flow-engine", () => {
      const badTools = makeFile(
        "src/systems/flow-engine/public/tools.js",
        [
          `import express from "express";`,
          `import multer from "multer";`,
          `import cookieParser from "cookie-parser";`,
          `import { runModel } from "#models/tools";`,
          `import { requireAuth } from "#identity/tools";`,
          `import { createMedia } from "#workspace/tools";`,
          `import { runWorkflow } from "#workflow-engine/tools";`,
          `import { getWalletService } from "#billing/tools";`,
          `import { startWorker } from "#generation/tools";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(badTools).length, 9);
    });

    it("enforces closed purity allowlists on internal/schema/**, internal/core/**, and internal/nodes/**", () => {
      const okSchema = makeFile(
        "src/systems/flow-engine/internal/schema/flowSchema.js",
        [
          `import { z } from "zod";`,
          `import { createLogger } from "#shared";`,
          `import { FlowValidationError } from "../errors.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(okSchema).length, 0);

      const badSchema = makeFile(
        "src/systems/flow-engine/internal/schema/flowSchema.js",
        [
          `import { FlowExecutor } from "../core/FlowExecutor.js";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { Queue } from "bullmq";`,
          `import { supabase } from "#shared/db/supabase.js";`,
          `import { createClient } from "@supabase/supabase-js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(badSchema).length, 5);

      const okCore = makeFile(
        "src/systems/flow-engine/internal/core/FlowExecutor.js",
        [
          `import { randomUUID } from "node:crypto";`,
          `import { createLogger } from "#shared";`,
          `import { parseFlowDocument } from "../schema/flowSchema.js";`,
          `import { createNodeExecutionContext } from "./NodeExecutionContext.js";`,
          `import { FlowExecutionError } from "../errors.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(okCore).length, 0);

      const badCore = makeFile(
        "src/systems/flow-engine/internal/core/FlowExecutor.js",
        [
          `import { redisConnection } from "#shared/redis";`,
          `import Redis from "ioredis";`,
          `import { Worker } from "bullmq";`,
          `import { FlowRunRepository } from "../db/flowRunRepository.js";`,
          `import { RunHistoryService } from "../services/RunHistoryService.js";`,
          `import { textNode } from "../nodes/textNode.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(badCore).length, 6);

      const okNode = makeFile(
        "src/systems/flow-engine/internal/nodes/textNode.js",
        [
          `import { z } from "#shared";`,
          `import { FlowValidationError } from "../errors.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(okNode).length, 0);

      const badNode = makeFile(
        "src/systems/flow-engine/internal/nodes/llmNode.js",
        [
          `import { runModel } from "#models/tools";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { FlowRunRepository } from "../db/flowRunRepository.js";`,
          `import { RunHistoryService } from "../services/RunHistoryService.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(badNode).length, 4);
    });

    it("forbids direct internal/db/** imports from FlowManagerService, StuckRunSweeperService, and workers while allowing RunHistoryService and internal/db/**", () => {
      const badManager = makeFile(
        "src/systems/flow-engine/internal/services/FlowManagerService.js",
        `import { FlowRunRepository } from "../db/flowRunRepository.js";\nimport { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR21(badManager).length, 2);

      const badSweeper = makeFile(
        "src/systems/flow-engine/internal/services/StuckRunSweeperService.js",
        `import { FlowRunRepository } from "../db/flowRunRepository.js";\n`
      );
      assert.equal(checkRuleR21(badSweeper).length, 1);

      const badWorker = makeFile(
        "src/systems/flow-engine/internal/workers/flowWorker.js",
        `import { FlowRunRepository } from "../db/flowRunRepository.js";\n`
      );
      assert.equal(checkRuleR21(badWorker).length, 1);

      const okHistoryService = makeFile(
        "src/systems/flow-engine/internal/services/RunHistoryService.js",
        `import { createLogger } from "#shared";\nimport { FlowRunRepository } from "../db/flowRunRepository.js";\n`
      );
      assert.equal(checkRuleR21(okHistoryService).length, 0);

      const okFlowStoreService = makeFile(
        "src/systems/flow-engine/internal/services/FlowStoreService.js",
        `import { parsePaginationParams } from "#shared";\nimport { SupabaseFlowStoreRepository } from "../db/flowStoreRepository.js";\n`
      );
      assert.equal(checkRuleR21(okFlowStoreService).length, 0);

      const okDb = makeFile(
        "src/systems/flow-engine/internal/db/flowRunClient.js",
        `import { supabase, supabaseAdmin } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR21(okDb).length, 0);

      const okWorker = makeFile(
        "src/systems/flow-engine/internal/workers/flowWorker.js",
        `import { Worker } from "bullmq";\nimport { workerRedisConnection } from "#shared/redis";\nimport { createLogger } from "#shared";\nimport { FlowExecutor } from "../core/FlowExecutor.js";\n`
      );
      assert.equal(checkRuleR21(okWorker).length, 0);
    });

    it("enforces closed DB allowlist, bans non-tools public files and internal/middleware/**, and catches multi-line dynamic import()/require()", () => {
      const newServiceImportingDb = makeFile(
        "src/systems/flow-engine/internal/services/MetricsService.js",
        `import { SupabaseFlowRunRepository } from "../db/flowRunRepository.js";\n`
      );
      assert.equal(checkRuleR21(newServiceImportingDb).length, 1);

      const okPublicToolsImportingDb = makeFile(
        "src/systems/flow-engine/public/tools.js",
        `import { SupabaseFlowRunRepository } from "../internal/db/flowRunRepository.js";\n`
      );
      assert.equal(checkRuleR21(okPublicToolsImportingDb).length, 0);

      const extraPublicFile = makeFile(
        "src/systems/flow-engine/public/routes.js",
        `export default {};\n`
      );
      assert.equal(checkRuleR21(extraPublicFile).length, 1);

      const middlewareFile = makeFile(
        "src/systems/flow-engine/internal/middleware/flowAuth.js",
        `export function guard() {}\n`
      );
      assert.equal(checkRuleR21(middlewareFile).length, 1);

      const multilineBadCore = makeFile(
        "src/systems/flow-engine/internal/core/FlowExecutor.js",
        [
          `const m = await import(`,
          `  "#models/tools"`,
          `);`,
          `const r = await import(`,
          `  '#shared/redis'`,
          `);`,
          `const db = require(`,
          `  "../db/flowRunRepository.js"`,
          `);`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(multilineBadCore).length, 3);

      const multilineBadServiceDb = makeFile(
        "src/systems/flow-engine/internal/services/SneakyService.js",
        [
          `const db = await import(`,
          `  "../db/flowRunRepository.js"`,
          `);`,
        ].join("\n")
      );
      assert.equal(checkRuleR21(multilineBadServiceDb).length, 1);
    });
  });

  describe("Rule R22: flow-engine anti-bloat canonical leaf guardrail", () => {
    it("blocks duplicate object/path/prototype and cursor helpers outside canonical leaves while allowing canonical leaves", () => {
      const badNode = makeFile(
        "src/systems/flow-engine/internal/nodes/someNode.js",
        `const BAD_KEYS = new Set([\n  "__proto__",\n  "constructor",\n]);\nfunction isPlainObject(v) { return Boolean(v); }\n`
      );
      assert.equal(checkRuleR22(badNode).length, 2);

      const badRepo = makeFile(
        "src/systems/flow-engine/internal/db/otherRepo.js",
        `const STRICT_ISO_UTC_RE = /^\\d+$/;\nfunction normalizeCursorTimestamp(v) { return v; }\n`
      );
      assert.equal(checkRuleR22(badRepo).length, 2);

      const okObjectUtils = makeFile(
        "src/systems/flow-engine/internal/schema/objectUtils.js",
        `export const FORBIDDEN_PROTOTYPE_KEYS = new Set(["__proto__"]);\nexport function isPlainObject(v) { return Boolean(v); }\n`
      );
      assert.equal(checkRuleR22(okObjectUtils).length, 0);

      const okCursorUtils = makeFile(
        "src/systems/flow-engine/internal/db/cursorUtils.js",
        `const STRICT_ISO_UTC_RE = /^\\d+$/;\nexport function normalizeCursorTimestamp(v) { return v; }\n`
      );
      assert.equal(checkRuleR22(okCursorUtils).length, 0);
    });

    it("catches arrow/const helpers, reordered/backtick prototype Sets, public/tools.js, and .mjs/.cjs without string/comment false positives", () => {
      const badArrowsAndSets = makeFile(
        "src/systems/flow-engine/internal/nodes/sneakyNode.mjs",
        [
          `const isPlainObject = (v) => Boolean(v);`,
          `let findForbiddenKeyOrDepth = v => null;`,
          `var assertNoForbiddenKeys = function (v) {};`,
          `/* ok */ function getByPath(o, p) { return o; }`,
          `const S1 = new Set(["constructor", "__proto__"]);`,
          "const S2 = new Set([/* comment */ `__proto__`]);",
        ].join("\n")
      );
      assert.equal(checkRuleR22(badArrowsAndSets).length, 6);

      const badPublicTools = makeFile(
        "src/systems/flow-engine/public/tools.js",
        `const normalizeCursorTimestamp = (r) => r;\n`
      );
      assert.equal(checkRuleR22(badPublicTools).length, 1);

      const badCjs = makeFile(
        "src/systems/flow-engine/internal/core/helper.cjs",
        `const setOwnProp = (t, k, v) => { t[k] = v; };\n`
      );
      assert.equal(checkRuleR22(badCjs).length, 1);

      const safeCommentsAndStrings = makeFile(
        "src/systems/flow-engine/internal/nodes/safeNode.js",
        [
          `/*`,
          `  function isPlainObject(v) {}`,
          `  const normalizeCursorTimestamp = (r) => r;`,
          `  new Set(["constructor", "__proto__"]);`,
          `*/`,
          `const doc1 = "function isPlainObject(v) {}";`,
          `const doc2 = 'const setOwnProp = (t, k, v) => {};';`,
          `const doc3 = 'new Set(["__proto__"])';`,
          `const re = /['"\`]/;`,
          `export const ok = 1;`,
        ].join("\n")
      );
      assert.equal(checkRuleR22(safeCommentsAndStrings).length, 0);
    });
  });
});
