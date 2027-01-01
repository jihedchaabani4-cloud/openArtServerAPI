/**
 * Public-seam tests for the 2-node reference & prompt preparation pipeline:
 *   1. `workspace.resolve_media@1` (system base node calling separate `#workspace/tools` getters)
 *   2. `core.prepare_prompt@1` (pure DB-free public base node)
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `#workspace/tools`, `#models/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createWorkspaceSystem,
  assertWorkspaceOwns,
  getMediaById,
  getAssetPrimaryMedia,
  saveMedia,
} from "#workspace/tools";
import { getCatalog, getModelSchema, validateModelInputs } from "#models/tools";
import { createTestFlowEngine, createFakeWorkspacePort } from "../../helpers/flowEngineFakes.js";
import { createInMemoryWorkspaceFake } from "../../helpers/inMemoryWorkspaceFake.js";

function makeResolveFlow(params, nodeId = "n_resolve") {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: nodeId,
        type: "workspace.resolve_media",
        typeVersion: 1,
        params,
      },
    ],
    connections: {},
  };
}

function makePrepareFlow(params, nodeId = "n_prep") {
  return {
    schemaVersion: 1,
    nodes: [
      {
        id: nodeId,
        type: "core.prepare_prompt",
        typeVersion: 1,
        params,
      },
    ],
    connections: {},
  };
}

describe("System 7: Flow Engine — workspace.resolve_media@1 & core.prepare_prompt@1", () => {
  describe("1. Node catalog & open access", () => {
    it("exposes both workspace.resolve_media and core.prepare_prompt directly in listNodeTypes() and validateFlow() without any gating flag", async () => {
      const { engine } = createTestFlowEngine();

      const allNodes = await engine.listNodeTypes();

      const prepNode = allNodes.find((n) => n.name === "core.prepare_prompt");
      assert.ok(prepNode, "core.prepare_prompt must be exposed directly");
      assert.equal(prepNode.visibility, undefined);
      assert.equal(prepNode.layer, "base");
      assert.deepEqual(
        prepNode.properties.map((p) => p.key),
        ["prompt", "characters", "elements", "media", "maxMedia"]
      );

      const resNode = allNodes.find((n) => n.name === "workspace.resolve_media");
      assert.ok(resNode, "workspace.resolve_media must be exposed directly");
      assert.equal(resNode.visibility, undefined);
      assert.equal(resNode.layer, "base");
      assert.deepEqual(
        resNode.properties.map((p) => p.key),
        ["references", "slots"]
      );

      assert.equal(
        (await engine.validateFlow({ flow: makeResolveFlow({ references: { mediaIds: ["m1"] } }) })).valid,
        true
      );
    });
  });

  describe("2. workspace.resolve_media@1 symmetric contract (references + open slots)", () => {
    it("resolves references and open named slots (single, null, array) via separate getters without mixing slots into references.media[]", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      const res = await engine.runFlow({
        userId: "u-res",
        flow: makeResolveFlow({
          references: {
            characterIds: ["c1", "c2", "c1"],
            elementIds: ["e1", "e2", "e1"],
            mediaIds: ["m1", "m1"],
            assetIds: ["a1", "a1"],
          },
          slots: {
            input_image: { mediaId: "m_start" },
            last_frame: { assetId: "a_end" },
            mask_image: null,
            audio_urls: [{ mediaId: "aud_1" }, { assetId: "aud_2" }],
          },
        }),
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(
        workspace.getterCalls.getCharacterPromptContext.map((c) => c.characterId),
        ["c1", "c2"]
      );
      assert.deepEqual(workspace.getterCalls.getElementPromptContext[0].elementIds, ["e1", "e2"]);
      assert.deepEqual(workspace.getterCalls.getMediaById.sort(), ["aud_1", "m1", "m_start"].sort());
      assert.deepEqual(workspace.getterCalls.getAssetPrimaryMedia.sort(), ["a1", "a_end", "aud_2"].sort());

      const out = res.finalOutput.n_resolve;
      assert.deepEqual(Object.keys(out).sort(), ["references", "slots", "status"]);
      assert.equal(out.status, "completed");
      assert.deepEqual(out.references.characters.map((c) => c.id), ["c1", "c2"]);
      assert.deepEqual(out.references.elements.map((e) => e.id), ["e1", "e2"]);
      // Only reference media/assets appear in references.media[] — slots NEVER leak into references.media[]
      assert.deepEqual(out.references.media.map((m) => m.id), ["m1", "a1"]);

      assert.deepEqual(out.slots, {
        input_image: "https://storage.test/object/public/generated_images/media/m_start.png",
        last_frame: "https://storage.test/object/public/generated_images/assets/a_end.png",
        mask_image: null,
        audio_urls: [
          "https://storage.test/object/public/generated_images/media/aud_1.png",
          "https://storage.test/object/public/generated_images/assets/aud_2.png",
        ],
      });

      // Strict contract: extra unknown top-level param or invalid slot descriptor is rejected
      for (const badParams of [
        { references: { characterIds: ["c1"] }, prompt: "must-be-rejected" },
        { slots: { input_image: { mediaId: "m1", assetId: "a1" } } },
        { slots: { input_image: {} } },
      ]) {
        const badRes = await engine.runFlow({
          userId: "u-res",
          allowSystemNodes: true,
          flow: makeResolveFlow(badParams),
        });
        assert.equal(badRes.status, "failed");
        assert.equal(badRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
    });

    it("rejects all 7 forbidden prototype keys (including __defineGetter__ / __lookupGetter__ / __defineSetter__ / __lookupSetter__) as slot names", async () => {
      const workspace = createFakeWorkspacePort();
      const { engine } = createTestFlowEngine({ workspace });

      for (const badKey of [
        "__proto__",
        "constructor",
        "prototype",
        "__defineGetter__",
        "__lookupGetter__",
        "__defineSetter__",
        "__lookupSetter__",
        " __proto__ ",
        " __defineGetter__ ",
      ]) {
        const slots = {};
        Object.defineProperty(slots, badKey, {
          value: { mediaId: "m1" },
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const badRes = await engine.runFlow({
          userId: "u-res",
          allowSystemNodes: true,
          flow: makeResolveFlow({ slots }),
        });
        assert.equal(badRes.status, "failed", `slot key "${badKey}" must be rejected`);
        assert.equal(badRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      for (const nonPlainSlots of [[], "str", 123]) {
        const badRes = await engine.runFlow({
          userId: "u-res",
          allowSystemNodes: true,
          flow: makeResolveFlow({ slots: nonPlainSlots }),
        });
        assert.equal(badRes.status, "failed", `non-plain slots ${JSON.stringify(nonPlainSlots)} must be rejected`);
        assert.equal(badRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
    });

    it("short-circuits without DB/workspace/userId when references and slots have no IDs, and fails closed when IDs exist without userId or port", async () => {
      const { engine: noPortEngine } = createTestFlowEngine({ workspace: null });

      const emptyRes = await noPortEngine.runFlow({
        allowSystemNodes: true,
        flow: makeResolveFlow({ slots: { input_image: null, audio_urls: [] } }),
      });
      assert.equal(emptyRes.status, "completed");
      assert.deepEqual(emptyRes.finalOutput.n_resolve, {
        references: { characters: [], elements: [], media: [] },
        slots: { input_image: null, audio_urls: [] },
        status: "completed",
      });

      const noPortRes = await noPortEngine.runFlow({
        userId: "u-1",
        allowSystemNodes: true,
        flow: makeResolveFlow({ slots: { last_frame: { assetId: "a1" } } }),
      });
      assert.equal(noPortRes.status, "failed");
      assert.equal(noPortRes.errorSummary.code, "FLOW_WORKSPACE_PORT_UNAVAILABLE");

      const { engine } = createTestFlowEngine();
      const noUserRes = await engine.runFlow({
        allowSystemNodes: true,
        flow: makeResolveFlow({ references: { mediaIds: ["m1"] } }),
      });
      assert.equal(noUserRes.status, "failed");
      assert.equal(noUserRes.errorSummary.code, "FLOW_USER_ID_REQUIRED");
    });
  });

  describe("3. core.prepare_prompt@1 pure DB-free prompt formatting & SSRF guards", () => {
    it("organizes unique URLs into images[] (@image1..N), videos[] (@video1..M), and audio[] (@audio1..K), removes unknown tags, shares deduplicated refs, disambiguates duplicate names, and formats clean Reference Guide lines", async () => {
      const { engine } = createTestFlowEngine({ workspace: null });

      const res = await engine.runFlow({
        flow: makePrepareFlow({
          prompt: "<character:c1> standing in front of <media:m1> holding <element:e1> with motion <media:m3> and track <media:m4> <character:unknown-id>",
          characters: [
            {
              id: "c1",
              name: "Alice",
              description: "Young Tunisian explorer",
              traits: ["curly hair", "blue jacket"],
              media: ["https://cdn.example.com/alice-sheet.png", "https://cdn.example.com/shared.png"],
            },
            {
              id: "c2",
              name: "Karim",
              description: "Pilot companion",
              traits: { outfit: "leather vest" },
              media: ["https://cdn.example.com/karim.png"],
            },
          ],
          elements: [
            {
              id: "e1",
              name: "Bronze Sword",
              description: "Ancient engraved blade",
              guidelines: "Keep warm bronze glow",
              // Shares https://cdn.example.com/shared.png with Alice -> must reuse @image2 under BOTH!
              media: ["https://cdn.example.com/shared.png", "https://cdn.example.com/sword.png"],
            },
          ],
          media: [
            {
              id: "m1",
              url: "https://cdn.example.com/carthage-bg.png",
              name: "Carthage Ruins",
            },
            // Already owned by Alice & Bronze Sword -> must NOT emit duplicate standalone Reference Guide line
            {
              id: "m2",
              url: "https://cdn.example.com/shared.png",
            },
            {
              id: "m3",
              url: "https://cdn.example.com/clip.mp4",
              mediaType: "video",
            },
            {
              id: "m4",
              url: "https://cdn.example.com/voice.mp3",
            },
            // Unnamed image -> must render clean "@image6 (image reference)" without repetition
            "https://cdn.example.com/style.png",
          ],
        }),
      });

      assert.equal(res.status, "completed");
      const out = res.finalOutput.n_prep;
      assert.deepEqual(Object.keys(out).sort(), ["audio", "images", "prompt", "status", "videos"]);
      assert.equal(out.status, "completed");
      assert.deepEqual(out.images, [
        "https://cdn.example.com/alice-sheet.png",
        "https://cdn.example.com/shared.png",
        "https://cdn.example.com/karim.png",
        "https://cdn.example.com/sword.png",
        "https://cdn.example.com/carthage-bg.png",
        "https://cdn.example.com/style.png",
      ]);
      assert.deepEqual(out.videos, ["https://cdn.example.com/clip.mp4"]);
      assert.deepEqual(out.audio, ["https://cdn.example.com/voice.mp3"]);

      // Preserves user's prompt text cleanly (unknown tag stripped; image/video/audio tags resolved accurately)
      assert.match(
        out.prompt,
        /^@Alice standing in front of @image5 holding @Bronze Sword with motion @video1 and track @audio1\n\n\[Reference Guide\]/
      );
      assert.match(out.prompt, /@Alice \(character\)[\s\S]*visual references: @image1, @image2/);
      assert.match(out.prompt, /@Karim \(character\)[\s\S]*traits: outfit: leather vest[\s\S]*visual references: @image3/);
      assert.match(out.prompt, /@Bronze Sword \(element\)[\s\S]*guidelines: Keep warm bronze glow[\s\S]*visual references: @image2, @image4/);
      assert.match(out.prompt, /Carthage Ruins \(image reference\) — @image5/);
      assert.match(out.prompt, /@image6 \(image reference\)/);
      assert.match(out.prompt, /@video1 \(video reference\)/);
      assert.match(out.prompt, /@audio1 \(audio reference\)/);
      assert.equal(out.prompt.includes("Image Reference (image reference)"), false);
      assert.equal(out.prompt.includes("@image2 (image reference)"), false);

      // Duplicate character names are disambiguated cleanly by unique ID
      const dupNames = await engine.runFlow({
        flow: makePrepareFlow({
          prompt: "<character:j1> talking with <character:j2>",
          characters: [
            { id: "j1", name: "Jihed", description: "Young Jihed", media: ["https://cdn.example.com/j1.png"] },
            { id: "j2", name: "Jihed", description: "Future Jihed", media: ["https://cdn.example.com/j2.png"] },
          ],
        }),
      });
      assert.equal(dupNames.status, "completed");
      assert.match(dupNames.finalOutput.n_prep.prompt, /^@Jihed #1 talking with @Jihed #2\n\n\[Reference Guide\]/);
      assert.match(dupNames.finalOutput.n_prep.prompt, /@Jihed #1 \(character\)[\s\S]*visual references: @image1/);
      assert.match(dupNames.finalOutput.n_prep.prompt, /@Jihed #2 \(character\)[\s\S]*visual references: @image2/);

      const capped = await engine.runFlow({
        flow: makePrepareFlow({
          prompt: "Simple scene",
          media: [
            "https://cdn.example.com/1.png",
            "https://cdn.example.com/2.mp4",
            "https://cdn.example.com/3.png",
          ],
          maxMedia: 2,
        }),
      });
      assert.equal(capped.status, "completed");
      assert.deepEqual(capped.finalOutput.n_prep.images, ["https://cdn.example.com/1.png"]);
      assert.deepEqual(capped.finalOutput.n_prep.videos, ["https://cdn.example.com/2.mp4"]);

      for (const badParams of [
        { prompt: "hi", media: ["http://127.0.0.1/secret.png"] },
        { prompt: "hi", characters: [{ name: "Evil", media: ["http://169.254.169.254/meta"] }] },
        { prompt: "hi", elements: [{ name: "Evil", media: ["file:///etc/passwd"] }] },
      ]) {
        const badRes = await engine.runFlow({ flow: makePrepareFlow(badParams) });
        assert.equal(badRes.status, "failed");
        assert.equal(badRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
    });
  });

  describe("4. Real #workspace/tools separate getters integration (media, assets, ownership, 4-node flow)", () => {
    function setupWorkspaceAndEngine() {
      const aliceId = randomUUID();
      const bobId = randomUUID();
      const aliceProjectId = randomUUID();
      const bobProjectId = randomUUID();
      const aliceFolderId = randomUUID();

      const charAliceId = randomUUID();
      const elemSwordId = randomUUID();
      const directMediaId = randomUUID();
      const assetPrimaryMediaId = randomUUID();
      const assetBgId = randomUUID();
      const pendingMediaId = randomUUID();
      const bobMediaId = randomUUID();
      const bobAssetId = randomUUID();

      const fake = createInMemoryWorkspaceFake({
        seed: {
          projects: [
            { id: aliceProjectId, user_id: aliceId, project_name: "Alice Project", is_default: false, create_time: "2026-01-01T00:00:00.000Z" },
            { id: bobProjectId, user_id: bobId, project_name: "Bob Project", is_default: false, create_time: "2026-01-01T00:00:01.000Z" },
          ],
          folders: [
            { id: aliceFolderId, user_id: aliceId, project_id: aliceProjectId, name: "Renders", parent_id: null, deleted_at: null, created_at: "2026-01-01T00:00:00.000Z" },
          ],
          assets: [
            {
              id: assetBgId,
              user_id: aliceId,
              project_id: aliceProjectId,
              folder_id: null,
              display_name: "Background Asset",
              source_type: "upload",
              deleted_at: null,
              metadata: {},
              create_time: "2026-01-01T00:00:00.000Z",
            },
            {
              id: bobAssetId,
              user_id: bobId,
              project_id: bobProjectId,
              folder_id: null,
              display_name: "Bob Asset",
              source_type: "upload",
              deleted_at: null,
              metadata: {},
              create_time: "2026-01-01T00:00:01.000Z",
            },
          ],
          media: [
            { id: directMediaId, user_id: aliceId, project_id: aliceProjectId, step_id: "upload", url: "https://storage.test/object/public/generated_images/alice/direct.png", status: "success", media_type: "image", metadata: {}, create_time: "2026-01-01T00:00:00.000Z" },
            { id: assetPrimaryMediaId, user_id: aliceId, project_id: aliceProjectId, step_id: "upload", url: "https://storage.test/object/public/generated_images/alice/bg.png", status: "success", media_type: "image", metadata: {}, create_time: "2026-01-01T00:00:01.000Z" },
            { id: pendingMediaId, user_id: aliceId, project_id: aliceProjectId, step_id: "gen", url: null, status: "processing", media_type: "image", metadata: {}, create_time: "2026-01-01T00:00:02.000Z" },
            { id: bobMediaId, user_id: bobId, project_id: bobProjectId, step_id: "upload", url: "https://storage.test/object/public/generated_images/bob/secret.png", status: "success", media_type: "image", metadata: {}, create_time: "2026-01-01T00:00:03.000Z" },
          ],
          assetMedia: [
            { id: randomUUID(), asset_id: assetBgId, media_id: assetPrimaryMediaId, role: "original", is_primary: true, version_number: 1, parent_media_id: null, metadata: {}, created_at: "2026-01-01T00:00:01.000Z" },
            { id: randomUUID(), asset_id: bobAssetId, media_id: bobMediaId, role: "original", is_primary: true, version_number: 1, parent_media_id: null, metadata: {}, created_at: "2026-01-01T00:00:03.000Z" },
          ],
        },
      });

      createWorkspaceSystem({
        db: fake.db,
        storageService: fake.storageService,
        configureSingletons: true,
      });

      const fakeUploadService = {
        async upload({ userId, folder }) {
          const key = `${userId}/${folder}/generated-final.png`;
          return {
            uploaded: [
              {
                url: `https://storage.test/object/public/generated_images/${key}`,
                storageKey: key,
                width: 1024,
                height: 1024,
                ratio: "1:1",
                mime_type: "image/png",
                media_type: "image",
                file_size: 55_000,
              },
            ],
          };
        },
        async discard() {},
      };

      const imageCalls = [];
      const { engine } = createTestFlowEngine({
        workspace: {
          assertWorkspaceOwns,
          getMediaById: (id) => getMediaById(id, { mediaRepository: fake.db.media }),
          getAssetPrimaryMedia: (id) =>
            getAssetPrimaryMedia(id, { assetMediaRepository: fake.db.assetMedia, mediaRepository: fake.db.media }),
          async getCharacterPromptContext({ characterId, userId }) {
            if (characterId === charAliceId && userId === aliceId) {
              return {
                id: charAliceId,
                name: "Alice",
                description: "Heroic explorer",
                traits: { hair: "curly dark", jacket: "blue" },
                referenceMediaUrls: [
                  "https://storage.test/object/public/generated_images/alice/sheet.png",
                  "https://storage.test/object/public/generated_images/alice/detail.png",
                ],
              };
            }
            throw Object.assign(new Error("Character not found"), { name: "CharactersNotFoundError", statusCode: 404 });
          },
          async getElementPromptContext({ elementIds, userId }) {
            if (userId === aliceId && elementIds.every((id) => id === elemSwordId)) {
              return {
                elements: [
                  {
                    id: elemSwordId,
                    name: "Bronze Sword",
                    description: "Ancient engraved sword",
                    guidelines: "Preserve golden patina",
                    referenceMediaUrls: ["https://storage.test/object/public/generated_images/alice/sword.png"],
                  },
                ],
                referenceMediaUrls: ["https://storage.test/object/public/generated_images/alice/sword.png"],
              };
            }
            throw Object.assign(new Error("Element not found"), { name: "ElementsNotFoundError", statusCode: 404 });
          },
          saveMedia: (args) => saveMedia({ ...args, uploadService: fakeUploadService, db: fake.db }),
        },
        models: {
          getCatalog,
          getModelSchema,
          validateModelInputs,
          async runModel(req) {
            imageCalls.push(req);
            return { images: [{ url: "https://provider.cdn/out/final-scene.png" }], durationMs: 180 };
          },
        },
      });

      return {
        fake,
        engine,
        imageCalls,
        ids: {
          aliceId,
          bobId,
          aliceProjectId,
          aliceFolderId,
          charAliceId,
          elemSwordId,
          directMediaId,
          assetBgId,
          pendingMediaId,
          bobMediaId,
          bobAssetId,
        },
      };
    }

    it("runs full 4-node flow resolving mediaIds + assetIds separately into media[], preparing prompt, generating image, and saving", async () => {
      const { fake, engine, imageCalls, ids } = setupWorkspaceAndEngine();

      const rawPrompt = `<character:${ids.charAliceId}> holding <element:${ids.elemSwordId}> using <media:${ids.directMediaId}> in front of <asset:${ids.assetBgId}>`;

      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_resolve",
            type: "workspace.resolve_media",
            typeVersion: 1,
            params: {
              references: {
                characterIds: "{{ $trigger.characterIds }}",
                elementIds: "{{ $trigger.elementIds }}",
                mediaIds: "{{ $trigger.mediaIds }}",
                assetIds: "{{ $trigger.assetIds }}",
              },
              slots: {
                input_image: { mediaId: "{{ $trigger.startFrameMediaId }}" },
                last_frame: { assetId: "{{ $trigger.endFrameAssetId }}" },
              },
            },
          },
          {
            id: "n_prep",
            type: "core.prepare_prompt",
            typeVersion: 1,
            params: {
              prompt: "{{ $trigger.prompt }}",
              characters: "{{ $json.references.characters }}",
              elements: "{{ $json.references.elements }}",
              media: "{{ $json.references.media }}",
              maxMedia: 14,
            },
          },
          {
            id: "n_img",
            type: "models.run",
            typeVersion: 1,
            params: {
              model: "seedream_5_5",
              config: {
                prompt: "{{ $json.prompt }}",
                images: "{{ $json.images }}",
                aspect_ratio: "16:9",
                resolution: "2k",
              },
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
              displayName: "Alice Scene",
            },
          },
        ],
        connections: {
          n_resolve: { main: [[{ node: "n_prep", type: "main", index: 0 }]] },
          n_prep: { main: [[{ node: "n_img", type: "main", index: 0 }]] },
          n_img: { main: [[{ node: "n_save", type: "main", index: 0 }]] },
        },
      };

      const res = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        input: {
          prompt: rawPrompt,
          characterIds: [ids.charAliceId],
          elementIds: [ids.elemSwordId],
          mediaIds: [ids.directMediaId],
          assetIds: [ids.assetBgId],
          startFrameMediaId: ids.directMediaId,
          endFrameAssetId: ids.assetBgId,
          projectId: ids.aliceProjectId,
          folderId: ids.aliceFolderId,
        },
        flow,
      });

      assert.equal(res.status, "completed");
      assert.equal(imageCalls.length, 1);
      assert.match(imageCalls[0].prompt, /^@Alice holding @Bronze Sword using @image4 in front of @image5/);
      assert.match(imageCalls[0].prompt, /\[Reference Guide\]/);
      assert.deepEqual(imageCalls[0].images, [
        "https://storage.test/object/public/generated_images/alice/sheet.png",
        "https://storage.test/object/public/generated_images/alice/detail.png",
        "https://storage.test/object/public/generated_images/alice/sword.png",
        "https://storage.test/object/public/generated_images/alice/direct.png",
        "https://storage.test/object/public/generated_images/alice/bg.png",
      ]);

      const saved = res.finalOutput.n_save;
      assert.equal(saved.status, "completed");
      assert.equal(fake.tables.assets.get(saved.assetId).folder_id, ids.aliceFolderId);
      assert.equal(fake.tables.media.get(saved.mediaId).status, "success");
    });

    it("enforces strict type separation (assetId rejected in mediaIds), fail-closed 404 on foreign media/assets, and rejects non-ready processing media", async () => {
      const { engine, ids } = setupWorkspaceAndEngine();

      // Strict separation: passing an assetId inside references.mediaIds fails closed (404)
      const assetInMediaIds = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeResolveFlow({ references: { mediaIds: [ids.assetBgId] } }),
      });
      assert.equal(assetInMediaIds.status, "failed");
      assert.equal(assetInMediaIds.errorSummary.code, "FLOW_RESOLVE_MEDIA_NOT_FOUND");

      // Foreign media in references
      const foreignMedia = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeResolveFlow({ references: { mediaIds: [ids.bobMediaId] } }),
      });
      assert.equal(foreignMedia.status, "failed");
      assert.equal(foreignMedia.errorSummary.code, "FLOW_RESOLVE_MEDIA_NOT_FOUND");

      // Foreign asset in slots
      const foreignAsset = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeResolveFlow({ slots: { last_frame: { assetId: ids.bobAssetId } } }),
      });
      assert.equal(foreignAsset.status, "failed");
      assert.equal(foreignAsset.errorSummary.code, "FLOW_RESOLVE_MEDIA_NOT_FOUND");

      // Non-ready processing media in slots
      const notReady = await engine.runFlow({
        userId: ids.aliceId,
        allowSystemNodes: true,
        flow: makeResolveFlow({ slots: { input_image: { mediaId: ids.pendingMediaId } } }),
      });
      assert.equal(notReady.status, "failed");
      assert.equal(notReady.errorSummary.code, "FLOW_RESOLVE_MEDIA_INVALID");
    });

    it("rejects private, loopback, and special IPv6 SSRF URLs returned by workspace media/character getters (M8)", async () => {
      const ssrfUrls = [
        "http://127.0.0.1/secret.png",
        "http://169.254.169.254/latest/meta-data",
        "http://[2002:7f00:1::1]/a.png",
        "http://[2001::1]/a.png",
        "http://[2001:0:4136:e378::1]/a.png",
      ];

      for (const badUrl of ssrfUrls) {
        const workspace = createFakeWorkspacePort({
          async getMediaById(id) {
            return { id, url: badUrl, status: "success", mediaType: "image" };
          },
          async getCharacterPromptContext({ characterId }) {
            return {
              id: characterId,
              name: "BadChar",
              description: "",
              traits: [],
              referenceMediaUrls: [badUrl, "https://cdn.example.com/public.png"],
            };
          },
        });
        const { engine } = createTestFlowEngine({ workspace });

        // Unsafe URL in slot media fails closed with FLOW_RESOLVE_MEDIA_INVALID
        const slotRes = await engine.runFlow({
          userId: "u-ssrf",
          flow: makeResolveFlow({ slots: { input_image: { mediaId: "m-bad" } } }),
        });
        assert.equal(slotRes.status, "failed", `Expected SSRF block for slot URL ${badUrl}`);
        assert.equal(slotRes.errorSummary.code, "FLOW_RESOLVE_MEDIA_INVALID");

        // Unsafe URL inside character referenceMediaUrls is filtered out while public URL survives
        const charRes = await engine.runFlow({
          userId: "u-ssrf",
          flow: makeResolveFlow({ references: { characterIds: ["c-1"] } }),
        });
        assert.equal(charRes.status, "completed");
        assert.deepEqual(charRes.finalOutput.n_resolve.references.characters[0].media, [
          "https://cdn.example.com/public.png",
        ]);
      }
    });
  });
});
