/**
 * Public-seam tests for `workspace.save_media@1` (Save Media System Base Node)
 * and `#workspace/tools` `saveMedia`.
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#workspace/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createWorkspaceSystem, saveMedia } from "#workspace/tools";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine, createFakeWorkspacePort } from "../../helpers/flowEngineFakes.js";
import { createInMemoryWorkspaceFake } from "../../helpers/inMemoryWorkspaceFake.js";

function makeSaveFlow(params, nodeId = "n_save") {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: nodeId,
        type: "workspace.save_media",
        typeVersion: 1,
        params,
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine — workspace.save_media@1 Base Node", () => {
  describe("1. Node catalog & direct open access", () => {
    it("exposes workspace.save_media directly in listNodeTypes() without any gating flag", async () => {
      const { engine } = createTestFlowEngine();

      const allNodes = await engine.listNodeTypes();
      const saveNode = allNodes.find((n) => n.name === "workspace.save_media");
      assert.ok(saveNode, "workspace.save_media must be registered directly in listNodeTypes()");
      assert.equal(saveNode.version, 1);
      assert.equal(saveNode.visibility, undefined);
      assert.equal(saveNode.layer, "base");
      assert.equal(saveNode.category, "workspace");
      assert.deepEqual(
        saveNode.properties.map((p) => p.key),
        ["url", "projectId", "folderId", "mediaId", "displayName"]
      );
      assert.equal(saveNode.properties[0].required, true);
      assert.equal(saveNode.properties[1].required, false);
      assert.equal(saveNode.properties[2].required, false);
      assert.equal(saveNode.properties[3].required, false);
    });

    it("validates and executes workspace.save_media directly without allowSystemNodes", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });
      const flow = makeSaveFlow({
        url: "https://provider.cdn/img.png",
        projectId: "proj-1",
      });

      const validated = await engine.validateFlow({ flow });
      assert.equal(validated.valid, true);

      const res = await engine.runFlow({ userId: "u-1", flow });
      assert.equal(res.status, "completed");
      assert.equal(workspace.calls.length, 1);
    });
  });

  describe("2. Node input contract, SSRF security, and mode routing", () => {
    it("create mode (no mediaId): requires explicit projectId, forwards optional folderId/displayName, returns { mediaId, assetId, url, status }", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      const res = await engine.runFlow({
        userId: "u-create",
        flow: makeSaveFlow({
          url: "https://provider.cdn/generated/cat.png",
          projectId: "proj-42",
          folderId: "folder-7",
          displayName: "Cat Poster",
        }),
      });

      assert.equal(res.status, "completed");
      assert.equal(workspace.calls.length, 1);
      assert.deepEqual(workspace.calls[0], {
        userId: "u-create",
        url: "https://provider.cdn/generated/cat.png",
        projectId: "proj-42",
        folderId: "folder-7",
        displayName: "Cat Poster",
      });
      assert.deepEqual(Object.keys(res.finalOutput.n_save).sort(), ["assetId", "mediaId", "status", "url"]);
      assert.equal(res.finalOutput.n_save.status, "completed");
      assert.ok(res.finalOutput.n_save.mediaId);
      assert.ok(res.finalOutput.n_save.assetId);
    });

    it("create mode rejects missing or blank projectId when mediaId is omitted (no hidden default project)", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      for (const badParams of [
        { url: "https://provider.cdn/a.png" },
        { url: "https://provider.cdn/a.png", projectId: "   " },
        { url: "https://provider.cdn/a.png", projectId: null, mediaId: "" },
        { url: "https://provider.cdn/a.png", folderId: "folder-only" },
      ]) {
        const res = await engine.runFlow({
          userId: "u-no-proj",
          allowSystemNodes: true,
          flow: makeSaveFlow(badParams),
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
        assert.equal(res.errorSummary.kind, "permanent");
        assert.match(res.errorSummary.message, /projectId is required when mediaId is not provided/i);
      }

      assert.equal(workspace.calls.length, 0);
    });

    it("update mode (mediaId provided): works without projectId and ignores projectId/folderId even if both are supplied", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      const resMinimal = await engine.runFlow({
        userId: "u-upd",
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/v2.png",
          mediaId: "media-existing-1",
        }),
      });
      assert.equal(resMinimal.status, "completed");
      assert.deepEqual(workspace.calls[0], {
        userId: "u-upd",
        url: "https://provider.cdn/v2.png",
        mediaId: "media-existing-1",
      });

      const resWithIgnored = await engine.runFlow({
        userId: "u-upd",
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/v3.png",
          mediaId: "media-existing-2",
          projectId: "proj-should-be-ignored",
          folderId: "folder-should-be-ignored",
        }),
      });
      assert.equal(resWithIgnored.status, "completed");
      assert.deepEqual(workspace.calls[1], {
        userId: "u-upd",
        url: "https://provider.cdn/v3.png",
        mediaId: "media-existing-2",
      });
      assert.equal("projectId" in workspace.calls[1], false);
      assert.equal("folderId" in workspace.calls[1], false);
    });

    it("blocks SSRF / private / non-HTTP URLs, missing userId, and missing workspace port", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      for (const badUrl of [
        "http://127.0.0.1/secret.png",
        "http://localhost:8080/a.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal.png",
        "http://[::1]/loopback.png",
        "file:///etc/passwd",
        "https://user:pass@cdn.example.com/a.png",
        "not-a-url",
      ]) {
        const res = await engine.runFlow({
          userId: "u-ssrf",
          allowSystemNodes: true,
          flow: makeSaveFlow({ url: badUrl, projectId: "proj-1" }),
        });
        assert.equal(res.status, "failed", `URL "${badUrl}" must be rejected`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Missing userId fails closed
      const noUser = await engine.runFlow({
        allowSystemNodes: true,
        flow: makeSaveFlow({ url: "https://cdn.example.com/ok.png", projectId: "proj-1" }),
      });
      assert.equal(noUser.status, "failed");
      assert.equal(noUser.errorSummary.code, "FLOW_USER_ID_REQUIRED");
      assert.equal(noUser.errorSummary.kind, "permanent");
      assert.equal(workspace.calls.length, 0);

      // Missing workspace port fails closed
      const { engine: noPortEngine } = createTestFlowEngine({ workspace: null });
      const noPort = await noPortEngine.runFlow({
        userId: "u-1",
        allowSystemNodes: true,
        flow: makeSaveFlow({ url: "https://cdn.example.com/ok.png", projectId: "proj-1" }),
      });
      assert.equal(noPort.status, "failed");
      assert.equal(noPort.errorSummary.code, "FLOW_WORKSPACE_PORT_UNAVAILABLE");
      assert.equal(noPort.errorSummary.kind, "permanent");
    });

    it("chains models.run@1 -> workspace.save_media@1 via expressions and maps 404/400/503 workspace errors cleanly", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({
        workspace,
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel() {
            return { images: [{ url: "https://provider.cdn/temp-output.webp" }], durationMs: 50 };
          },
        },
      });

      const pipeline = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_img",
            type: "models.run",
            typeVersion: 1,
            params: {
              model: "z_image_turbo",
              config: { prompt: "A futuristic lighthouse in Carthage" },
            },
          },
          {
            id: "n_save",
            type: "workspace.save_media",
            typeVersion: 1,
            params: {
              url: "{{ $json.result }}",
              projectId: "{{ $trigger.projectId }}",
              folderId: "{{ $trigger.folderId }}",
            },
          },
        ],
        connections: {
          n_img: { main: [[{ node: "n_save", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({
        userId: "u-pipe",
        allowSystemNodes: true,
        input: { projectId: "proj-9", folderId: "folder-3" },
        flow: pipeline,
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(workspace.calls[0], {
        userId: "u-pipe",
        url: "https://provider.cdn/temp-output.webp",
        projectId: "proj-9",
        folderId: "folder-3",
      });
      assert.equal(res.finalOutput.n_save.status, "completed");
      assert.match(res.finalOutput.n_save.url, /^https:\/\/storage\.test\//);

      // Error mapping: 404 -> permanent FLOW_SAVE_MEDIA_NOT_FOUND, 503 -> transient
      const { engine: errEngine } = createTestFlowEngine({
        workspace: createFakeWorkspacePort(async ({ projectId }) => {
          if (projectId === "foreign-proj") {
            throw Object.assign(new Error("Project not found"), { name: "WorkspaceNotFoundError", statusCode: 404 });
          }
          throw Object.assign(new Error("Storage temporarily unavailable"), { statusCode: 503 });
        }),
      });

      const foreignRes = await errEngine.runFlow({
        userId: "u-1",
        allowSystemNodes: true,
        flow: makeSaveFlow({ url: "https://cdn.example.com/a.png", projectId: "foreign-proj" }),
      });
      assert.equal(foreignRes.status, "failed");
      assert.equal(foreignRes.errorSummary.code, "FLOW_SAVE_MEDIA_NOT_FOUND");
      assert.equal(foreignRes.errorSummary.kind, "permanent");

      const transientRes = await errEngine.runFlow({
        userId: "u-1",
        allowSystemNodes: true,
        flow: makeSaveFlow({ url: "https://cdn.example.com/a.png", projectId: "proj-ok" }),
      });
      assert.equal(transientRes.status, "failed");
      assert.equal(transientRes.errorSummary.kind, "transient");
    });
  });

  describe("3. Real #workspace/tools saveMedia integration (in-memory relational Workspace DB)", () => {
    function setupWorkspaceAndEngine({ failUpload = false } = {}) {
      const aliceId = randomUUID();
      const bobId = randomUUID();
      const aliceProjectId = randomUUID();
      const aliceOtherProjectId = randomUUID();
      const bobProjectId = randomUUID();
      const aliceFolderId = randomUUID();
      const aliceOtherFolderId = randomUUID();

      const fake = createInMemoryWorkspaceFake({
        seed: {
          projects: [
            { id: aliceProjectId, user_id: aliceId, project_name: "Alice Project", is_default: false, create_time: "2026-01-01T00:00:00.000Z" },
            { id: aliceOtherProjectId, user_id: aliceId, project_name: "Alice Second", is_default: false, create_time: "2026-01-01T00:00:01.000Z" },
            { id: bobProjectId, user_id: bobId, project_name: "Bob Project", is_default: false, create_time: "2026-01-01T00:00:02.000Z" },
          ],
          folders: [
            { id: aliceFolderId, user_id: aliceId, project_id: aliceProjectId, name: "Campaigns", parent_id: null, deleted_at: null, created_at: "2026-01-01T00:00:00.000Z" },
            { id: aliceOtherFolderId, user_id: aliceId, project_id: aliceOtherProjectId, name: "Other", parent_id: null, deleted_at: null, created_at: "2026-01-01T00:00:00.000Z" },
          ],
        },
      });

      createWorkspaceSystem({
        db: fake.db,
        storageService: fake.storageService,
        configureSingletons: true,
      });

      let uploadSeq = 0;
      const uploadCalls = [];
      const fakeUploadService = {
        async upload({ files, userId, folder }) {
          uploadCalls.push({ files, userId, folder });
          if (failUpload) {
            throw Object.assign(new Error("Upstream storage timeout"), { statusCode: 503 });
          }
          uploadSeq += 1;
          const key = `${userId}/${folder}/saved-${uploadSeq}.png`;
          return {
            uploaded: [
              {
                url: `https://storage.test/object/public/generated_images/${key}`,
                storageKey: key,
                width: 1024,
                height: 768,
                ratio: "4:3",
                mime_type: "image/png",
                media_type: "image",
                file_size: 42_000,
              },
            ],
          };
        },
        async discard() {},
      };

      const boundSaveMedia = (args) =>
        saveMedia({
          ...args,
          uploadService: fakeUploadService,
          db: fake.db,
        });

      const { engine } = createTestFlowEngine({
        workspace: { saveMedia: boundSaveMedia },
      });

      return {
        fake,
        engine,
        uploadCalls,
        ids: {
          aliceId,
          bobId,
          aliceProjectId,
          aliceOtherProjectId,
          bobProjectId,
          aliceFolderId,
          aliceOtherFolderId,
        },
      };
    }

    it("create mode creates Asset + Media in project/folder, persists permanent URL, and rejects foreign project or cross-project folder", async () => {
      const { fake, engine, ids } = setupWorkspaceAndEngine();

      const res = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/fresh-render.png",
          projectId: ids.aliceProjectId,
          folderId: ids.aliceFolderId,
          displayName: "Hero Render",
        }),
      });

      assert.equal(res.status, "completed");
      const out = res.finalOutput.n_save;
      assert.equal(out.status, "completed");
      assert.ok(out.mediaId);
      assert.ok(out.assetId);
      assert.match(out.url, /^https:\/\/storage\.test\/object\/public\/generated_images\//);

      const savedAsset = fake.tables.assets.get(out.assetId);
      assert.ok(savedAsset, "Asset row must exist in DB");
      assert.equal(savedAsset.project_id, ids.aliceProjectId);
      assert.equal(savedAsset.folder_id, ids.aliceFolderId);
      assert.equal(savedAsset.user_id, ids.aliceId);
      assert.equal(savedAsset.display_name, "Hero Render");

      const savedMedia = fake.tables.media.get(out.mediaId);
      assert.ok(savedMedia, "Media row must exist in DB");
      assert.equal(savedMedia.project_id, ids.aliceProjectId);
      assert.equal(savedMedia.user_id, ids.aliceId);
      assert.equal(savedMedia.status, "success");
      assert.equal(savedMedia.url, out.url);
      assert.equal(savedMedia.metadata.width, 1024);
      assert.equal(savedMedia.metadata.height, 768);

      // Foreign project must fail closed (404)
      const foreignProj = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/a.png",
          projectId: ids.bobProjectId,
        }),
      });
      assert.equal(foreignProj.status, "failed");
      assert.equal(foreignProj.errorSummary.code, "FLOW_SAVE_MEDIA_NOT_FOUND");

      // Folder from another project must fail closed
      const wrongFolder = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/a.png",
          projectId: ids.aliceProjectId,
          folderId: ids.aliceOtherFolderId,
        }),
      });
      assert.equal(wrongFolder.status, "failed");
      assert.equal(wrongFolder.errorSummary.kind, "permanent");
    });

    it("update mode accepts ANY existing media status (pending, processing, success, failed), ignores projectId/folderId, and blocks foreign mediaId", async () => {
      const { fake, engine, ids } = setupWorkspaceAndEngine();

      const assetId = randomUUID();
      fake.tables.assets.set(assetId, {
        id: assetId,
        project_id: ids.aliceProjectId,
        user_id: ids.aliceId,
        folder_id: null,
        display_name: "Existing Asset",
        source_type: "generation",
        deleted_at: null,
        metadata: {},
        create_time: "2026-01-01T00:00:00.000Z",
      });

      const statuses = ["pending", "processing", "success", "failed"];
      for (const initialStatus of statuses) {
        const mediaId = randomUUID();
        fake.tables.media.set(mediaId, {
          id: mediaId,
          project_id: ids.aliceProjectId,
          user_id: ids.aliceId,
          step_id: "GEN",
          url: initialStatus === "success" ? "https://old.cdn/previous.png" : null,
          status: initialStatus,
          error_message: initialStatus === "failed" ? "old failure" : null,
          media_type: "image",
          metadata: {},
          create_time: "2026-01-01T00:00:00.000Z",
        });
        fake.tables.assetMedia.push({
          id: randomUUID(),
          asset_id: assetId,
          media_id: mediaId,
          role: "output",
          is_primary: true,
          version_number: statuses.indexOf(initialStatus) + 1,
          parent_media_id: null,
          metadata: {},
          created_at: "2026-01-01T00:00:00.000Z",
        });

        const assetCountBefore = fake.tables.assets.size;
        const mediaCountBefore = fake.tables.media.size;

        const res = await engine.runFlow({
          userId: ids.aliceId,
          allowSystemNodes: true,
          flow: makeSaveFlow({
            url: `https://provider.cdn/replacement-${initialStatus}.png`,
            mediaId,
            // Intentionally send invalid/foreign projectId & folderId — MUST be ignored when mediaId is set!
            projectId: ids.bobProjectId,
            folderId: "non-existent-folder",
          }),
        });

        assert.equal(res.status, "completed", `Must accept updating media row in status "${initialStatus}"`);
        assert.equal(fake.tables.assets.size, assetCountBefore, "Must NOT create a new asset row");
        assert.equal(fake.tables.media.size, mediaCountBefore, "Must NOT create a new media row");

        const out = res.finalOutput.n_save;
        assert.equal(out.mediaId, mediaId);
        assert.equal(out.assetId, assetId);
        assert.equal(out.status, "completed");

        const row = fake.tables.media.get(mediaId);
        assert.equal(row.status, "success");
        assert.equal(row.error_message, null);
        assert.equal(row.url, out.url);
      }

      // Security: Bob's mediaId cannot be overwritten by Alice
      const bobMediaId = randomUUID();
      fake.tables.media.set(bobMediaId, {
        id: bobMediaId,
        project_id: ids.bobProjectId,
        user_id: ids.bobId,
        step_id: "GEN",
        url: "https://bob.cdn/keep.png",
        status: "success",
        media_type: "image",
        metadata: {},
        create_time: "2026-01-01T00:00:00.000Z",
      });

      const foreignUpdate = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/hijack.png",
          mediaId: bobMediaId,
        }),
      });
      assert.equal(foreignUpdate.status, "failed");
      assert.equal(foreignUpdate.errorSummary.code, "FLOW_SAVE_MEDIA_NOT_FOUND");
      assert.equal(fake.tables.media.get(bobMediaId).url, "https://bob.cdn/keep.png");

      // Security: passing an assetId as mediaId must fail closed (404)
      const assetIdAsMedia = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/wrong-id.png",
          mediaId: assetId,
        }),
      });
      assert.equal(assetIdAsMedia.status, "failed");
      assert.equal(assetIdAsMedia.errorSummary.code, "FLOW_SAVE_MEDIA_NOT_FOUND");
    });

    it("marks newly created media placeholder as failed if storage upload throws in create mode", async () => {
      const { fake, engine, ids } = setupWorkspaceAndEngine({ failUpload: true });

      const res = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeSaveFlow({
          url: "https://provider.cdn/will-fail-upload.png",
          projectId: ids.aliceProjectId,
        }),
      });

      assert.equal(res.status, "failed");
      assert.equal(res.errorSummary.kind, "transient");
      assert.equal(fake.tables.media.size, 1);
      const [createdRow] = fake.tables.media.values();
      assert.equal(createdRow.status, "failed");
      assert.match(createdRow.error_message, /Upstream storage timeout/i);
    });

    it("blocks IPv6 6to4, Teredo, documentation, site-local, discard, and zero-prefix SSRF URLs while allowing public IPv6 (M8)", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      const blockedUrls = [
        "http://[2002:7f00:1::1]/a.png",
        "http://[2001::1]/a.png",
        "http://[2001:0:4136:e378::1]/a.png",
        "http://[2001:2::1]/a.png",
        "http://[2001:10::1]/a.png",
        "http://[2001:db8::1]/a.png",
        "http://[fec0::1]/a.png",
        "http://[fe00::1]/a.png",
        "http://[100:0:0:1::1]/a.png",
        "http://[0:0:0:0:0:ffff:7f00:1]/a.png",
        "http://[::ffff:0:0:127.0.0.1]/a.png",
        "http://[::1:2:3]/a.png",
      ];

      for (const badUrl of blockedUrls) {
        const res = await engine.runFlow({
          userId: "u-ipv6",
          flow: makeSaveFlow({ url: badUrl, projectId: "proj-1" }),
        });
        assert.equal(res.status, "failed", `Expected SSRF block for ${badUrl}`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
      assert.equal(workspace.calls.length, 0);

      // Real public IPv6 address remains allowed
      const publicIpv6Res = await engine.runFlow({
        userId: "u-ipv6",
        flow: makeSaveFlow({ url: "https://[2001:4860:4860::8888]/img.png", projectId: "proj-1" }),
      });
      assert.equal(publicIpv6Res.status, "completed");
      assert.equal(workspace.calls.length, 1);
    });
  });
});
