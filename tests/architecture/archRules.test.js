import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// ─── Source: archRuleR10.test.js ───
{
const require = createRequire(import.meta.url);
const { checkRuleR10, isKnownSystem, LEGACY_NAMESPACES } = require("../../scripts/arch-check.cjs");

describe("Architecture Ratchet Rule R10: Modular Monolith System Boundaries", () => {
    function makeFile(relPath, content) {
        return {
            rel: relPath,
            text: content,
            lines: content.split(/\r?\n/),
        };
    }

    describe("1. General System Seam Resolution", () => {
        it("recognizes storage and any new system name as a system seam", () => {
            assert.equal(isKnownSystem("storage"), true);
            assert.equal(isKnownSystem("workspace"), true);
            assert.equal(isKnownSystem("billing"), true);
            assert.equal(isKnownSystem("arbitrary-new-system"), true);
        });

        it("excludes legacy infrastructure namespaces from system seam checks", () => {
            const expectedLegacy = ["lib", "utils", "db", "queue", "infrastructure", "platform", "domain"];
            for (const ns of expectedLegacy) {
                assert.ok(LEGACY_NAMESPACES.has(ns), `Missing legacy namespace: ${ns}`);
                assert.equal(isKnownSystem(ns), false, `Legacy namespace ${ns} should not be treated as a system`);
            }
        });
    });

    describe("2. Allowed / Passing Imports (0 Violations)", () => {
        it("allows external controller to import system public API via alias #workspace", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `import { createWorkspace, getWorkspace } from "#workspace";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows external controller to import system public API via alias #storage", () => {
            const file = makeFile(
                "src/controllers/mediaController.js",
                `import { uploadFile } from "#storage";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows external controller to import system public API via #workspace/index.js", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `import { createWorkspace } from "#workspace/index.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows external route to import system public API via relative path ../systems/workspace/index.js", () => {
            const file = makeFile(
                "src/routes/workspaceRoutes.js",
                `const workspace = require("../systems/workspace/index.js");\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows external route to import storage public API via relative path ../systems/storage/index.js", () => {
            const file = makeFile(
                "src/routes/mediaRoutes.js",
                `const storage = require("../systems/storage/index.js");\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows external route to import any new system public API via relative path ../systems/any-new-system", () => {
            const file = makeFile(
                "src/routes/newRoutes.js",
                `const newSys = require("../systems/any-new-system");\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows internal relative imports within the same system", () => {
            const file = makeFile(
                "src/systems/workspace/services/folderService.js",
                `import { FolderRepo } from "../repositories/folderRepo.js";\n` +
                `import { sanitizeName } from "./helpers.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("allows cross-system call to another system's public API alias #billing", () => {
            const file = makeFile(
                "src/systems/identity/services/userService.js",
                `import { ensureWallet } from "#billing";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("ignores commented-out deep imports", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `// const FolderService = require("#workspace/services/FolderService.js");\n` +
                `/* import { FolderService } from "../systems/workspace/services/FolderService.js"; */\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });

        it("ignores standard non-system package imports and legacy aliases", () => {
            const file = makeFile(
                "src/controllers/testController.js",
                `import express from "express";\n` +
                `import { logger } from "#utils/logger.js";\n` +
                `import { AppError } from "../errors/AppError.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 0);
        });
    });

    describe("3. Forbidden Deep Imports (Must Fail)", () => {
        it("flags require() of internal file via alias #workspace/services/folderService.js", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `const FolderService = require("#workspace/services/folderService.js");\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
            assert.ok(hits[0].text.includes("#workspace/services/folderService.js"));
        });

        it("flags import { ... } from internal file via alias #storage/services/storageService.js", () => {
            const file = makeFile(
                "src/controllers/mediaController.js",
                `import { StorageService } from "#storage/services/storageService.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
            assert.ok(hits[0].text.includes("#storage/services/storageService.js"));
        });

        it("flags export { ... } from internal file via alias for arbitrary new system", () => {
            const file = makeFile(
                "src/controllers/index.js",
                `export { internalThing } from "#arbitrary-new-system/services/internal.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
        });

        it("flags dynamic import() of internal system file", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `const mod = await import("#workspace/services/folderService.js");\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
        });

        it("flags bare side-effect import of internal system file", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `import "#workspace/services/init.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
        });

        it("flags external relative deep import into src/systems/workspace/services/folderService.js", () => {
            const file = makeFile(
                "src/controllers/workspaceController.js",
                `import { FolderService } from "../systems/workspace/services/folderService.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
        });

        it("flags external relative deep import into src/systems/storage/services/storageService.js", () => {
            const file = makeFile(
                "src/controllers/mediaController.js",
                `import { StorageService } from "../systems/storage/services/storageService.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
        });

        it("flags external relative deep import into src/systems/any-new-system/services/foo.js", () => {
            const file = makeFile(
                "src/controllers/fooController.js",
                `import { foo } from "../systems/any-new-system/services/foo.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
        });

        it("flags cross-system deep relative import from identity to workspace internals", () => {
            const file = makeFile(
                "src/systems/identity/services/userService.js",
                `import { FolderRepo } from "../../workspace/repositories/folderRepo.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
            assert.equal(hits[0].line, 1);
        });

        it("flags cross-system alias deep import from billing to workspace internals", () => {
            const file = makeFile(
                "src/systems/billing/services/chargeService.js",
                `import { FolderService } from "#workspace/services/folderService.js";\n`
            );
            const hits = checkRuleR10(file);
            assert.equal(hits.length, 1);
        });
    });

    describe("4. Temporary Exceptions via arch-exceptions.json", () => {
        it("suppresses violation when matching an active exception entry", () => {
            const file = makeFile(
                "src/systems/workflow-container/index.js",
                `import { legacyService } from "#workspace/services/internalLegacy.js";\n`
            );
            const customExceptions = [
                {
                    rule: "R10",
                    from: "src/systems/workflow-container/index.js",
                    specifierPattern: "^#workspace/services/internalLegacy\\.js$",
                    adr: "ADR-0020",
                    reason: "Temporary Facade-First test hook",
                    eliminateInPhase: "Phase 7",
                },
            ];

            const hits = checkRuleR10(file, customExceptions);
            assert.equal(hits.length, 0, "Exception should have suppressed violation");
        });

        it("does NOT suppress violation if caller file does not match exception 'from'", () => {
            const unauthorizedFile = makeFile(
                "src/controllers/unauthorizedController.js",
                `import { legacyService } from "#workspace/services/internalLegacy.js";\n`
            );
            const customExceptions = [
                {
                    rule: "R10",
                    from: "src/systems/workflow-container/index.js",
                    specifierPattern: "^#workspace/services/internalLegacy\\.js$",
                    adr: "ADR-0020",
                },
            ];

            const hits = checkRuleR10(unauthorizedFile, customExceptions);
            assert.equal(hits.length, 1, "Non-exempt caller must be flagged");
        });
    });
});
}

// ─── Source: archSystemsRules.test.js ───
{
const require = createRequire(import.meta.url);
const {
  checkRuleR10,
  checkRuleR11,
  checkRuleR12,
  checkRuleR13,
  checkRuleR15,
  checkRuleR16,
  checkRuleR18,
  checkRuleR19,
  checkRuleR21,
  findImportCycles,
  collect,
} = require("../../scripts/arch-check.cjs");

describe("Ticket 0.4 Architecture Rules R10-R16 and Cycle Detector", () => {
  function makeFile(relPath, content) {
    return {
      rel: relPath,
      text: content,
      lines: content.split(/\r?\n/),
    };
  }

  describe("Rule R10: System gateways", () => {
    it("allows public/api and public/tools access", () => {
      const file = makeFile(
        "src/controllers/orderController.js",
        `import { billingTools } from "#billing/tools";\nimport { identityRouter } from "#identity/api";\n`
      );
      const hits = checkRuleR10(file);
      assert.equal(hits.length, 0);
    });

    it("flags deep internal imports from another system", () => {
      const file = makeFile(
        "src/controllers/orderController.js",
        `import { walletRepo } from "#billing/internal/db/walletRepo.js";\n`
      );
      const hits = checkRuleR10(file);
      assert.equal(hits.length, 1);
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
      // Layer 2 peer modules cannot cross-import each other
      const crossSibling = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { ElementService } from "../../elements/services/ElementService.js";\n`
      );
      assert.equal(checkRuleR10(crossSibling).length, 1);

      const crossSiblingTools = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { getElementById } from "../../elements/tools.js";\n`
      );
      assert.equal(checkRuleR10(crossSiblingTools).length, 1);

      // Layer 0 (media) cannot import any sibling module
      const mediaToFeature = makeFile(
        "src/systems/workspace/internal/media/services/MediaService.js",
        [
          `import { CharacterService } from "../../characters/services/CharacterService.js";`,
          `import { getAssetMediaRepository } from "../../assets/tools.js";`,
          `import { ProjectRepository } from "../../projects/tools.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(mediaToFeature).length, 3);

      // Layer 2 (folders) cannot import Layer 3 (assets) or Layer 4 (trash)
      const folderUpward = makeFile(
        "src/systems/workspace/internal/folders/services/FolderService.js",
        [
          `import { deleteAsset } from "../../assets/tools.js";`,
          `import { TrashService } from "../../trash/tools.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(folderUpward).length, 2);

      // Deep imports into allowed lower-layer siblings are forbidden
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

      // Peer modules are blocked from importing root aggregators (bootstrap.js, ownershipResolvers.js, httpAuth.js)
      const peerImportsAggregator = makeFile(
        "src/systems/workspace/internal/assets/services/AssetService.js",
        [
          `import { createWorkspaceSystem } from "../../bootstrap.js";`,
          `import { createWorkspaceOwnershipResolvers } from "../../ownershipResolvers.js";`,
          `import { requireAuth } from "../../httpAuth.js";`,
        ].join("\n")
      );
      assert.equal(checkRuleR10(peerImportsAggregator).length, 3);

      // Allowed lower-layer tools + leaf root files (errors.js, ownership.js) + own files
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

      // Root aggregators & public/tools.js: allowed tools.js, blocked deep subpaths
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

    it("allows #shared/db/supabase.js inside nested internal/<module>/db/ and blocks it in internal/<module>/services/", () => {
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
    it("flags internal file importing its own system public gateway", () => {
      const file = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import { billingTools } from "#billing/tools";\n`
      );
      const hits = checkRuleR11(file);
      assert.equal(hits.length, 1);
      assert.ok(hits[0].text.includes("#billing/tools"));
    });

    it("allows internal file importing sibling internal file", () => {
      const file = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import { walletRepo } from "../db/walletRepo.js";\n`
      );
      const hits = checkRuleR11(file);
      assert.equal(hits.length, 0);
    });
  });

  describe("Rule R12: DB & SDK client isolation", () => {
    it("flags supabase import outside internal/db/ or internal/storage/", () => {
      const file = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import { createClient } from "@supabase/supabase-js";\n`
      );
      const hits = checkRuleR12(file);
      assert.equal(hits.length, 1);
    });

    it("flags supabase import in legacy folders outside src/systems/", () => {
      const file = makeFile(
        "src/domain/project/ProjectService.js",
        `import { supabase } from "#lib/supabase.js";\n`
      );
      const hits = checkRuleR12(file);
      assert.equal(hits.length, 1);
    });

    it("allows supabase import inside internal/db/", () => {
      const file = makeFile(
        "src/systems/billing/internal/db/walletRepo.js",
        `import { createClient } from "@supabase/supabase-js";\n`
      );
      const hits = checkRuleR12(file);
      assert.equal(hits.length, 0);
    });

    it("allows supabase and storage SDK imports inside nested internal/<module>/db/ and internal/<module>/storage/", () => {
      const nestedDb = makeFile(
        "src/systems/workspace/internal/characters/db/CharacterRepository.js",
        `import { supabase } from "#shared/db/supabase.js";\nimport { createClient } from "@supabase/supabase-js";\n`
      );
      assert.equal(checkRuleR12(nestedDb).length, 0);

      const nestedStorage = makeFile(
        "src/systems/workspace/internal/media/storage/providers/SupabaseStorageProvider.js",
        `import { createClient } from "@supabase/supabase-js";\n`
      );
      assert.equal(checkRuleR12(nestedStorage).length, 0);
    });

    it("flags supabase/DB client imports inside nested internal/<module>/services/ and controllers/", () => {
      const nestedService = makeFile(
        "src/systems/workspace/internal/characters/services/CharacterService.js",
        `import { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR12(nestedService).length, 1);

      const nestedController = makeFile(
        "src/systems/workspace/internal/media/controllers/mediaController.js",
        `import { mediaClient } from "../db/mediaClient.js";\n`
      );
      assert.equal(checkRuleR12(nestedController).length, 1);

      const sneakyServicesDb = makeFile(
        "src/systems/workspace/internal/services/db/sneakyRepo.js",
        `import { supabase } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR12(sneakyServicesDb).length, 1);
    });
  });

  describe("Rule R13: Web framework isolation", () => {
    it("flags express in internal services", () => {
      const file = makeFile(
        "src/systems/billing/internal/services/walletService.js",
        `import express from "express";\n`
      );
      const hits = checkRuleR13(file);
      assert.equal(hits.length, 1);
    });

    it("allows express in public/api.js", () => {
      const file = makeFile(
        "src/systems/billing/public/api.js",
        `import express from "express";\n`
      );
      const hits = checkRuleR13(file);
      assert.equal(hits.length, 0);
    });

    it("allows multer/express in internal/(<module>/)?middleware/ and blocks them in tools.js and services/", () => {
      const nestedMiddleware = makeFile(
        "src/systems/workspace/internal/media/middleware/uploadMiddleware.js",
        `import multer from "multer";\n`
      );
      assert.equal(checkRuleR13(nestedMiddleware).length, 0);

      const directMiddleware = makeFile(
        "src/systems/identity/internal/middleware/authMiddleware.js",
        `import express from "express";\n`
      );
      assert.equal(checkRuleR13(directMiddleware).length, 0);

      const peerTools = makeFile(
        "src/systems/workspace/internal/media/tools.js",
        `import multer from "multer";\n`
      );
      assert.equal(checkRuleR13(peerTools).length, 1);

      const peerService = makeFile(
        "src/systems/workspace/internal/media/services/MediaUploadService.js",
        `import multer from "multer";\n`
      );
      assert.equal(checkRuleR13(peerService).length, 1);
    });
  });

  describe("Rule R16: Zero outbound legacy imports from src/systems/ or src/shared/", () => {
    it("flags relative outbound imports to legacy src/domain/ or controllers/", () => {
      const file = makeFile(
        "src/systems/workspace/public/tools.js",
        `import { ProjectService } from "../../../domain/project/ProjectService.js";\n`
      );
      const hits = checkRuleR16(file);
      assert.equal(hits.length, 1);
    });

    it("flags legacy #alias imports from src/systems/", () => {
      const file = makeFile(
        "src/systems/identity/internal/services/AuthService.js",
        `const container = await import("#container.js");\n`
      );
      const hits = checkRuleR16(file);
      assert.equal(hits.length, 1);
    });

    it("allows #shared and #system/tools imports inside src/systems/", () => {
      const file = makeFile(
        "src/systems/workspace/internal/services/ProjectService.js",
        `import { createLogger } from "#shared";\nimport { getWalletService } from "#billing/tools";\n`
      );
      const hits = checkRuleR16(file);
      assert.equal(hits.length, 0);
    });
  });

  describe("Rule R14: Cycle detector algorithm", () => {
    it("detects a synthetic 2-file circular dependency", () => {
      const syntheticFiles = [
        makeFile("src/modA.js", `import { b } from "./modB.js";\n`),
        makeFile("src/modB.js", `import { a } from "./modA.js";\n`),
      ];
      const cycles = findImportCycles(syntheticFiles, {});
      assert.equal(cycles.length, 1);
      assert.equal(cycles[0].length, 2);
    });

    it("does not flag acyclic dependencies", () => {
      const syntheticFiles = [
        makeFile("src/modA.js", `import { b } from "./modB.js";\n`),
        makeFile("src/modB.js", `export const b = 42;\n`),
      ];
      const cycles = findImportCycles(syntheticFiles, {});
      assert.equal(cycles.length, 0);
    });

    it("verifies the 3 Partie 00 circular pairs are resolved", () => {
      const { files } = collect();

      // Pair 1: WorkflowExecutor -> circular dependency check (must not import runners)
      const workflowExec = files.find((f) => f.rel === "src/systems/workflow-engine/internal/core/WorkflowExecutor.js");
      assert.ok(workflowExec);
      assert.ok(!workflowExec.text.includes("workflowRunner.js"));

      // Pair 2: promptBuilderProService retired in ADR-0018 (must not exist)
      const promptBuilder = files.find((f) => f.rel === "src/systems/workspace/internal/elements/services/promptBuilderProService.js");
      assert.equal(promptBuilder, undefined);

      // Pair 3: catalogPresentation -> models/index.js (must not exist)
      const catalogPres = files.find((f) => f.rel === "src/systems/models/internal/services/catalogPresentation.js");
      assert.ok(catalogPres);
      assert.ok(!catalogPres.text.includes("./index.js"));
    });
  });

  describe("Rule R18: Standalone workflow-engine closed allowlist", () => {
    it("allows #shared, node:*, and intra-system relative imports in internal/core/**", () => {
      const file = makeFile(
        "src/systems/workflow-engine/internal/core/ExecutionEngine.js",
        `import { randomUUID } from "node:crypto";\nimport { createLogger } from "#shared";\nimport { GraphCompiler } from "./GraphCompiler.js";\n`
      );
      assert.equal(checkRuleR18(file).length, 0);
    });

    it("forbids #models/tools, #shared/redis, bullmq, ioredis, and peer systems in internal/core/**", () => {
      const file = makeFile(
        "src/systems/workflow-engine/internal/core/ExecutionEngine.js",
        [
          `import { executeLLM } from "#models/tools";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { Queue } from "bullmq";`,
          `import Redis from "ioredis";`,
          `import { markMediaFailed } from "#workspace/tools";`,
        ].join("\n")
      );
      assert.equal(checkRuleR18(file).length, 5);
    });

    it("allows #shared and #models/tools in Base Nodes, but forbids peer systems and third-party SDKs", () => {
      const okNode = makeFile(
        "src/systems/workflow-engine/internal/nodes/base/llmNode.js",
        `import { executeLLM } from "#models/tools";\nimport { createLogger } from "#shared";\nimport { WorkflowSafetyError } from "../../errors.js";\n`
      );
      assert.equal(checkRuleR18(okNode).length, 0);

      const badNode = makeFile(
        "src/systems/workflow-engine/internal/nodes/base/resolveRefsNode.js",
        [
          `import { getCharacterPromptContext } from "#workspace/tools";`,
          `import { Redis } from "@upstash/redis";`,
          `import OpenAI from "openai";`,
        ].join("\n")
      );
      assert.equal(checkRuleR18(badNode).length, 3);
    });

    it('allows "yaml" only inside internal/skills/** and blocks it elsewhere', () => {
      const okSkill = makeFile(
        "src/systems/workflow-engine/internal/skills/index.js",
        `import { readFileSync } from "node:fs";\nimport { parse } from "yaml";\nimport { WorkflowValidationError } from "../errors.js";\n`
      );
      assert.equal(checkRuleR18(okSkill).length, 0);

      const badYamlInCore = makeFile(
        "src/systems/workflow-engine/internal/core/GraphCompiler.js",
        `import { parse } from "yaml";\n`
      );
      assert.equal(checkRuleR18(badYamlInCore).length, 1);
    });
  });

  describe("Rule R19: Standalone workspace closed allowlist (ADR-0019)", () => {
    it("allows node:*, intra-system relative paths, #shared, db supabase, express in public/api.js, multer in media/middleware, and sharp in media/ingestion", () => {
      const okApi = makeFile(
        "src/systems/workspace/public/api.js",
        `import express from "express";\nimport { requireAuth } from "../internal/httpAuth.js";\n`
      );
      assert.equal(checkRuleR19(okApi).length, 0);

      const okDb = makeFile(
        "src/systems/workspace/internal/projects/db/projectClient.js",
        `import { supabase, supabaseAdmin } from "#shared/db/supabase.js";\n`
      );
      assert.equal(checkRuleR19(okDb).length, 0);

      const okMiddleware = makeFile(
        "src/systems/workspace/internal/media/middleware/uploadMiddleware.js",
        `import multer from "multer";\nimport { createLogger } from "#shared";\n`
      );
      assert.equal(checkRuleR19(okMiddleware).length, 0);

      const okIngestion = makeFile(
        "src/systems/workspace/internal/media/ingestion/MediaInspector.js",
        `import sharp from "sharp";\nimport { randomUUID } from "node:crypto";\n`
      );
      assert.equal(checkRuleR19(okIngestion).length, 0);
    });

    it("forbids #identity/*, #models/*, #generation/*, #billing/*, #workflow-engine/*, #shared/redis, and external SDKs inside src/systems/workspace/**", () => {
      const badService = makeFile(
        "src/systems/workspace/internal/elements/services/ElementAnalysisService.js",
        [
          `import { executeLLM } from "#models/tools";`,
          `import { assertOwns } from "#identity/tools";`,
          `import { redisConnection } from "#shared/redis";`,
          `import { supabase } from "#shared/db/supabase.js";`,
          `import { Queue } from "bullmq";`,
          `import OpenAI from "openai";`,
        ].join("\n")
      );
      assert.equal(checkRuleR19(badService).length, 6);

      const badApi = makeFile(
        "src/systems/workspace/public/api.js",
        `import { requireAuth } from "#identity/tools";\n`
      );
      assert.equal(checkRuleR19(badApi).length, 1);

      const badExpressInService = makeFile(
        "src/systems/workspace/internal/projects/services/ProjectService.js",
        `import express from "express";\nimport sharp from "sharp";\n`
      );
      assert.equal(checkRuleR19(badExpressInService).length, 2);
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
          `import { executeLLM } from "#models/tools";`,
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
          `import { executeLLM } from "#models/tools";`,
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
      // (a) Closed DB allowlist: arbitrary new service importing internal/db/** must fail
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

      // (b) Ban any public/<non-tools> file and internal/middleware/**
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

      // (c) Multi-line dynamic import(...) and require(...) inside internal/core/** and services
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
});
}
