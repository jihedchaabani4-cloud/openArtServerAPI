import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runWorkflow,
  calculateCost,
  WorkflowEngineError,
  WorkflowValidationError,
  WorkflowUpstreamError,
  WorkflowSafetyError,
} from "#workflow-engine/tools";

function sinkSaveNode(outputBinding, extraInputs = {}) {
  return {
    id: "save_media",
    type: "base.save_media",
    inputs: {
      media_id: "m-sink",
      asset_url: "https://cdn.example.com/sink.png",
      ...(outputBinding ? { metadata: outputBinding } : {}),
      ...extraInputs,
    },
  };
}

function makeSingleNodeBlueprint(nodeType, inputs, opts = {}) {
  const defaultPort =
    nodeType === "base.text_template" || nodeType === "base.extract" ? "text" : "status";
  const outputBinding = { fromNode: "target", output: opts.outputPort || defaultPort };
  const saveNode = opts.saveNode || sinkSaveNode(undefined, { final_prompt: outputBinding });
  return {
    id: opts.id || `test-${nodeType.replace(".", "-")}`,
    nodes: [{ id: "target", type: nodeType, inputs }, saveNode],
  };
}

const sinkAdapter = { completeMedia: async (args) => ({ id: args.mediaId, url: args.url, status: "success" }) };

describe("Base Nodes Behavioral Suite (via #workflow-engine/tools)", () => {
  describe("base.resolve_references", () => {
    it("replaces inline tags, deduplicates mixed references against source_image_url, and preserves @image1", async () => {
      const sourceUrl = "https://cdn.example.com/workflows/wf-target/primary.png";
      const adapters = {
        ...sinkAdapter,
        assertOwnsAny: async () => true,
        getMediaById: async () => null,
        getMediaUrls: async (ids) =>
          ids.includes("media-direct-1")
            ? [{ mediaId: "media-direct-1", url: "https://cdn.example.com/media-direct-1.png", status: "success" }]
            : [],
        getCharacterPromptContext: async ({ characterId }) => {
          if (characterId === "char-ref-3") {
            return {
              id: "char-ref-3",
              workflowId: "wf-char-ref-3",
              name: "Lyra",
              description: "Silver-armored pilot",
              traits: { hair: "indigo" },
              referenceMediaUrls: [
                "https://cdn.example.com/lyra-sheet.png",
                sourceUrl,
                "https://cdn.example.com/lyra-detail.png",
              ],
            };
          }
          throw new Error("Character not found");
        },
        getElementPromptContext: async ({ elementIds }) => {
          if (elementIds.includes("elem-ref-4")) {
            return {
              elements: [
                {
                  id: "elem-ref-4",
                  workflowId: "wf-elem-ref-4",
                  name: "Runeblade",
                  description: "Glowing cyan sword",
                  guidelines: "Keep glowing runes",
                  referenceMediaUrls: [
                    "https://cdn.example.com/runeblade-cover.png",
                    "https://cdn.example.com/lyra-detail.png",
                  ],
                },
              ],
            };
          }
          throw new Error("Element not found");
        },
        getAssetPrimaryMedia: async (wfId) => {
          if (wfId === "wf-ref-2") return { mediaId: "m-wf-2", url: "https://cdn.example.com/wf-ref-2.png", status: "success" };
          if (wfId === "wf-dup-src") return { mediaId: "m-dup", url: sourceUrl, status: "success" };
          return null;
        },
      };

      const bp = makeSingleNodeBlueprint("base.resolve_references", {
        prompt: "Place <character:char-ref-3> holding <element:elem-ref-4> at night",
        media_id: sourceUrl,
        references: [
          "media-direct-1",
          "wf-ref-2",
          "char-ref-3",
          "elem-ref-4",
          sourceUrl,
          { type: "workflow", id: "wf-dup-src" },
          { type: "media", id: "media-direct-1" },
        ],
        verify_ownership: true,
      });

      const res = await runWorkflow(bp, {}, { userId: "u-multi", adapters });
      const out = res.nodeOutputs.target;

      assert.equal(out.status, "success");
      assert.equal(out.media_url, sourceUrl);
      assert.deepEqual(out.reference_urls, [
        sourceUrl,
        "https://cdn.example.com/lyra-sheet.png",
        "https://cdn.example.com/lyra-detail.png",
        "https://cdn.example.com/runeblade-cover.png",
        "https://cdn.example.com/media-direct-1.png",
        "https://cdn.example.com/wf-ref-2.png",
      ]);
      assert.match(out.prepared_prompt, /@Lyra/);
      assert.match(out.prepared_prompt, /@Runeblade/);
      assert.equal(out.prepared_prompt.includes("<character:char-ref-3>"), false);
      assert.equal(out.prepared_prompt.includes("<element:elem-ref-4>"), false);
      assert.match(out.prepared_prompt, /Source Image \(image reference\) — @image1/);
      assert.match(out.prepared_prompt, /\[Reference Guide\]/);
    });

    it("batches media lookups, caps maxReferences before [Reference Guide], skips ownership when verify_ownership=false, and propagates 5xx errors", async () => {
      let batchCalls = 0;
      const capturedUserIds = [];
      const baseAdapters = {
        ...sinkAdapter,
        assertOwnsAny: async () => true,
        getMediaById: async () => null,
        getAssetPrimaryMedia: async () => null,
        getCharacterPromptContext: async ({ userId }) => {
          capturedUserIds.push({ kind: "character", userId });
          return { name: "Hero", referenceMediaUrls: ["https://cdn.example.com/hero.png"] };
        },
        getElementPromptContext: async ({ userId }) => {
          capturedUserIds.push({ kind: "element", userId });
          return { elements: [{ id: "e-1", name: "Shield", referenceMediaUrls: ["https://cdn.example.com/shield.png"] }] };
        },
        getMediaUrls: async (ids) => {
          batchCalls += 1;
          assert.deepEqual(ids, ["m-1", "m-2", "m-3", "m-4"]);
          return ids.map((id) => ({ mediaId: id, url: `https://cdn.example.com/${id}.png`, status: "success" }));
        },
      };

      const capRes = await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Combine",
          media_id: "https://cdn.example.com/src.png",
          references: ["m-1", "m-2", "m-3", "m-4"],
          maxReferences: 3,
          verify_ownership: false,
        }),
        {},
        { userId: "u-cap", adapters: baseAdapters }
      );
      assert.equal(batchCalls, 1);
      assert.deepEqual(capRes.nodeOutputs.target.reference_urls, [
        "https://cdn.example.com/src.png",
        "https://cdn.example.com/m-1.png",
        "https://cdn.example.com/m-2.png",
      ]);
      assert.equal(capRes.nodeOutputs.target.prepared_prompt.includes("@image4"), false);

      await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Scene",
          characters: ["c-1"],
          elements: ["e-1"],
          verify_ownership: false,
        }),
        {},
        { userId: "u-admin", adapters: baseAdapters }
      );
      assert.deepEqual(capturedUserIds, [
        { kind: "character", userId: null },
        { kind: "element", userId: null },
      ]);

      // 5xx DB error must propagate instead of silently dropping refs
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", {
              prompt: "Scene",
              references: ["m-db-err"],
              verify_ownership: false,
            }),
            {},
            {
              adapters: {
                ...baseAdapters,
                getMediaUrls: async () => {
                  const err = new Error("Supabase connection timeout");
                  err.statusCode = 503;
                  throw err;
                },
              },
            }
          ),
        /Supabase connection timeout/
      );
    });

    it("enforces allowedMediaTypes for both image and video with non-retryable UNSUPPORTED_MEDIA_TYPE", async () => {
      const baseAdapters = {
        ...sinkAdapter,
        assertOwnsAny: async () => true,
        getMediaById: async () => null,
        getCharacterPromptContext: async () => null,
        getElementPromptContext: async () => ({ elements: [] }),
        getMediaUrls: async () => [],
        getAssetPrimaryMedia: async () => null,
      };

      // Accepts image
      const okImg = await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Relight",
          media_id: "https://cdn.example.com/photo.png",
          references: ["https://cdn.example.com/style.webp"],
          allowedMediaTypes: ["image"],
        }),
        {},
        { userId: "u-img", adapters: baseAdapters }
      );
      assert.equal(okImg.nodeOutputs.target.reference_urls.length, 2);

      // Rejects video URLs when allowedMediaTypes is ["image"]
      for (const badUrl of [
        "https://cdn.example.com/clip.mp4?token=abc",
        "https://cdn.example.com/clip.webm",
        "https://cdn.example.com/clip.mov",
        "https://cdn.example.com/clip.m4v",
      ]) {
        await assert.rejects(
          () =>
            runWorkflow(
              makeSingleNodeBlueprint("base.resolve_references", {
                prompt: "Edit",
                media_id: badUrl,
                allowedMediaTypes: ["image"],
              }),
              {},
              { userId: "u-img", adapters: baseAdapters }
            ),
          (err) =>
            err instanceof WorkflowEngineError &&
            err.code === "UNSUPPORTED_MEDIA_TYPE" &&
            err.statusCode === 400 &&
            err.retryable === false &&
            err.billingAction === "NONE"
        );
      }

      // Rejects extensionless video media via mime_type
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", {
              prompt: "Edit",
              references: ["media-vid-mime"],
              allowedMediaTypes: ["image"],
            }),
            {},
            {
              userId: "u-img",
              adapters: {
                ...baseAdapters,
                getMediaUrls: async () => [
                  { mediaId: "media-vid-mime", url: "https://cdn.example.com/signed/asset-1", status: "success", mime_type: "video/mp4" },
                ],
              },
            }
          ),
        (err) => err instanceof WorkflowEngineError && err.code === "UNSUPPORTED_MEDIA_TYPE"
      );

      // Rejects extensionless video asset via step_id: "video_generation"
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", {
              prompt: "Edit",
              references: ["wf-video-1"],
              allowedMediaTypes: ["image"],
            }),
            {},
            {
              userId: "u-img",
              adapters: {
                ...baseAdapters,
                getAssetPrimaryMedia: async () => ({
                  mediaId: "m-vid-1",
                  url: "https://cdn.example.com/signed/asset-2",
                  status: "success",
                  step_id: "video_generation",
                }),
              },
            }
          ),
        (err) => err instanceof WorkflowEngineError && err.code === "UNSUPPORTED_MEDIA_TYPE"
      );

      // Video allowed: accepts video, rejects image
      const okVid = await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Extend clip",
          media_id: "https://cdn.example.com/clips/scene.mp4",
          allowedMediaTypes: ["video"],
        }),
        {},
        { userId: "u-vid", adapters: baseAdapters }
      );
      assert.deepEqual(okVid.nodeOutputs.target.reference_urls, ["https://cdn.example.com/clips/scene.mp4"]);

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", {
              prompt: "Extend",
              media_id: "https://cdn.example.com/photos/still.png",
              allowedMediaTypes: ["video"],
            }),
            {},
            { userId: "u-vid", adapters: baseAdapters }
          ),
        (err) => err instanceof WorkflowEngineError && err.code === "UNSUPPORTED_MEDIA_TYPE"
      );
    });

    it("enforces relaxed vs strict ownership and resolves mediaParameters while dropping unowned entries", async () => {
      const denyAdapters = {
        ...sinkAdapter,
        assertOwnsAny: async () => {
          throw new Error("Resource not owned");
        },
        getMediaById: async () => null,
        getMediaUrls: async () => [],
        getCharacterPromptContext: async () => null,
        getElementPromptContext: async () => ({ elements: [] }),
        getAssetPrimaryMedia: async () => null,
      };

      const relaxed = await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Portrait",
          characters: ["char-unowned"],
          elements: ["elem-unowned"],
          references: ["media-unowned"],
        }),
        {},
        { userId: "u-2", adapters: denyAdapters }
      );
      assert.deepEqual(relaxed.nodeOutputs.target.entities, []);
      assert.deepEqual(relaxed.nodeOutputs.target.reference_urls, []);

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", { prompt: "Portrait", characters: ["char-unowned"] }),
            {},
            { userId: "u-2", adapters: denyAdapters, nodeContext: { strictOwnership: true } }
          ),
        (err) => err instanceof WorkflowEngineError && err.code === "OWNERSHIP_VERIFICATION_FAILED" && err.statusCode === 403
      );

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.resolve_references", { prompt: "Edit", media_id: "media-unowned" }),
            {},
            { userId: "u-2", adapters: denyAdapters, nodeContext: { strictMediaLoad: true } }
          ),
        (err) => err instanceof WorkflowEngineError && err.code === "OWNERSHIP_VERIFICATION_FAILED" && err.statusCode === 403
      );

      // mediaParameters resolution drops foreign asset ID
      const ownedIds = new Set(["wf-first", "wf-last", "wf-audio-1"]);
      const mediaMap = new Map([
        ["wf-first", { id: "m-1", url: "https://cdn.example.com/first.png", status: "success" }],
        ["wf-last", { id: "m-2", url: "https://cdn.example.com/last.png", status: "success" }],
        ["wf-audio-1", { id: "m-3", url: "https://cdn.example.com/track.mp3", status: "success" }],
      ]);

      const mpRes = await runWorkflow(
        makeSingleNodeBlueprint("base.resolve_references", {
          prompt: "Cinematic transition",
          parameters: {
            input_image: "wf-first",
            last_frame: "wf-last",
            audio_urls: ["wf-audio-1", "wf-foreign"],
            duration: 5,
          },
          mediaParameters: ["input_image", "last_frame", "audio_urls"],
          verify_ownership: true,
        }),
        {},
        {
          userId: "u-mp",
          adapters: {
            ...denyAdapters,
            assertOwnsAny: async (_types, id) => {
              if (!ownedIds.has(id)) throw new Error(`Forbidden ${id}`);
              return true;
            },
            getAssetPrimaryMedia: async (id) => mediaMap.get(id) || null,
          },
        }
      );

      assert.equal(mpRes.nodeOutputs.target.start_image_url, "https://cdn.example.com/first.png");
      assert.equal(mpRes.nodeOutputs.target.end_image_url, "https://cdn.example.com/last.png");
      assert.equal(mpRes.nodeOutputs.target.input_video_url, null);
      assert.deepEqual(mpRes.nodeOutputs.target.resolved_parameters, {
        input_image: "https://cdn.example.com/first.png",
        last_frame: "https://cdn.example.com/last.png",
        audio_urls: ["https://cdn.example.com/track.mp3"],
        duration: 5,
      });
    });
  });

  describe("base.llm", () => {
    it("composes deduplicated SKILL.md XML blocks, normalizes images, forwards timeoutMs, and supports plain-text mode", async () => {
      const calls = [];
      const res = await runWorkflow(
        makeSingleNodeBlueprint("base.llm", {
          prompt: "@Aria cat in space",
          images: [
            "  https://cdn.example.com/a.png  ",
            "",
            null,
            { url: "https://cdn.example.com/a.png" },
            { url: "  https://cdn.example.com/b.png " },
          ],
          skills: ["system-safety", "translation", "translate", "character-description", "character-sheet"],
          timeout_ms: 12345.7,
        }),
        {},
        {
          userId: "u-llm",
          adapters: sinkAdapter,
          nodeContext: {
            executeLLM: async (args) => {
              calls.push(args);
              return {
                json: {
                  is_safe: true,
                  safety_reason: null,
                  prompt: "@Aria astronaut cat",
                  character_description: "3-view turnaround",
                },
                model: "gemini-3.1-flash-lite",
              };
            },
          },
        }
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0].jsonMode, true);
      assert.equal(calls[0].timeoutMs, 12345);
      assert.equal(calls[0].userId, "u-llm");
      assert.deepEqual(calls[0].images, ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"]);
      assert.equal((calls[0].systemInstruction.match(/<skill name="translate">/g) || []).length, 1);
      assert.equal((calls[0].systemInstruction.match(/<skill name="character-sheet">/g) || []).length, 1);
      assert.match(calls[0].systemInstruction, /<skill name="system-safety">/);
      assert.equal(res.nodeOutputs.target.text, "@Aria astronaut cat");
      assert.equal(res.nodeOutputs.target.metadata.imagesCount, 2);

      // Plain-text mode (skills: []) + missing userId forwarded as null
      let plainCall = null;
      const plainRes = await runWorkflow(
        makeSingleNodeBlueprint("base.llm", { prompt: "Write a haiku" }),
        {},
        {
          adapters: sinkAdapter,
          nodeContext: {
            executeLLM: async (args) => {
              plainCall = args;
              return { content: "Neon drops fall soft", model: "gemini-3.1-flash-lite" };
            },
          },
        }
      );
      assert.equal(plainCall.jsonMode, false);
      assert.equal(plainCall.systemInstruction, "");
      assert.equal(plainCall.userId, null);
      assert.equal(plainRes.nodeOutputs.target.text, "Neon drops fall soft");
      assert.deepEqual(plainRes.nodeOutputs.target.json, {});

      // Image-only input generates non-empty fallback prompt
      let imgOnlyCall = null;
      await runWorkflow(
        makeSingleNodeBlueprint("base.llm", { images: "https://cdn.example.com/only.png", skills: ["system-safety"] }),
        {},
        {
          adapters: sinkAdapter,
          nodeContext: {
            executeLLM: async (args) => {
              imgOnlyCall = args;
              return { json: { is_safe: true, prompt: "Described image" } };
            },
          },
        }
      );
      assert.ok(imgOnlyCall.prompt.trim().length > 0);
      assert.deepEqual(imgOnlyCall.images, ["https://cdn.example.com/only.png"]);
    });

    it("fails closed on invalid skills, empty prompt+images, safety violations, and classifies transient 429/503/504 errors", async () => {
      let called = false;
      const noopCtx = {
        executeLLM: async () => {
          called = true;
          return { json: { is_safe: true, prompt: "should not run" } };
        },
      };

      for (const badSkills of [["system-safety", "imge-edit"], ["system-safety", ""], "translate"]) {
        await assert.rejects(
          () =>
            runWorkflow(
              makeSingleNodeBlueprint("base.llm", { prompt: "test", skills: badSkills }),
              {},
              { adapters: sinkAdapter, nodeContext: noopCtx }
            ),
          (err) => err instanceof WorkflowValidationError && err.field === "skills"
        );
      }

      for (const emptyInput of [{}, { prompt: "   ", images: [] }]) {
        await assert.rejects(
          () =>
            runWorkflow(
              makeSingleNodeBlueprint("base.llm", emptyInput),
              {},
              { adapters: sinkAdapter, nodeContext: noopCtx }
            ),
          (err) => err instanceof WorkflowValidationError && err.field === "prompt"
        );
      }
      assert.equal(called, false);

      // is_safe: false -> WorkflowSafetyError (422)
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.llm", { prompt: "bad", skills: ["system-safety"] }),
            {},
            {
              adapters: sinkAdapter,
              nodeContext: { executeLLM: async () => ({ json: { is_safe: false, safety_reason: "NSFW" } }) },
            }
          ),
        (err) =>
          err instanceof WorkflowSafetyError &&
          err.code === "CONTENT_SAFETY_VIOLATION" &&
          err.statusCode === 422 &&
          err.is_safe === false
      );

      // Unparseable JSON -> SAFETY_CHECK_FAILED (fail-closed)
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.llm", { prompt: "bad json", skills: ["system-safety"] }),
            {},
            { adapters: sinkAdapter, nodeContext: { executeLLM: async () => ({ json: null }) } }
          ),
        (err) =>
          err instanceof WorkflowUpstreamError &&
          err.code === "SAFETY_CHECK_FAILED" &&
          err.is_safe === false &&
          err.retryable === false
      );

      // Transient 429 / 503 / 504 -> SAFETY_CHECK_UNAVAILABLE
      for (const [status, expectedStatus, expectedCategory] of [
        [429, 429, "RATE_LIMIT"],
        [503, 503, "UPSTREAM_FAULT"],
        [504, 502, "UPSTREAM_FAULT"],
      ]) {
        await assert.rejects(
          () =>
            runWorkflow(
              makeSingleNodeBlueprint("base.llm", { prompt: "transient", skills: ["system-safety"] }),
              {},
              {
                adapters: sinkAdapter,
                nodeContext: {
                  executeLLM: async () => {
                    const err = new Error(`Upstream HTTP ${status}`);
                    err.statusCode = status;
                    throw err;
                  },
                },
              }
            ),
          (err) =>
            err instanceof WorkflowUpstreamError &&
            err.code === "SAFETY_CHECK_UNAVAILABLE" &&
            err.statusCode === expectedStatus &&
            err.category === expectedCategory &&
            err.retryable === true
        );
      }

      // Non-transient error under safety -> SAFETY_CHECK_FAILED (502, retryable: false)
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.llm", { prompt: "fatal", skills: ["system-safety"] }),
            {},
            {
              adapters: sinkAdapter,
              nodeContext: {
                executeLLM: async () => {
                  throw new Error("Malformed API key");
                },
              },
            }
          ),
        (err) =>
          err instanceof WorkflowUpstreamError &&
          err.code === "SAFETY_CHECK_FAILED" &&
          err.statusCode === 502 &&
          err.retryable === false
      );
    });
  });

  describe("base.text_template & base.extract", () => {
    it("base.text_template interpolates nested vars, handles conditionals, preserves 0 and @image1, and enforces strict mode", async () => {
      const template =
        "Relight @image1 with {{light.type}} light at {{rotation}}°.{{#distance}} Distance: {{distance}}.{{/distance}}{{#note}} Note: {{note}}.{{/note}}{{^note}} Auto style.{{/note}}";

      const bp = makeSingleNodeBlueprint("base.text_template", {
        template,
        variables: { fromInput: "variables" },
      });
      assert.equal(calculateCost(bp, { variables: { light: { type: "soft" }, rotation: 0 } }).totalCredits, 0);

      const withoutOpt = await runWorkflow(
        bp,
        { variables: { light: { type: "soft" }, rotation: 0 } },
        { adapters: sinkAdapter }
      );
      assert.equal(withoutOpt.nodeOutputs.target.text, "Relight @image1 with soft light at 0°. Auto style.");
      assert.deepEqual(withoutOpt.nodeOutputs.target.missing_variables, []);

      const withOpt = await runWorkflow(
        bp,
        { variables: { light: { type: "hard" }, rotation: -45, distance: 30, note: "rim glow" } },
        { adapters: sinkAdapter }
      );
      assert.equal(withOpt.nodeOutputs.target.text, "Relight @image1 with hard light at -45°. Distance: 30. Note: rim glow.");

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.text_template", { template: "Angle {{rotation}}", variables: {}, strict: true }),
            {},
            { adapters: sinkAdapter }
          ),
        (err) => err instanceof WorkflowValidationError && /rotation/.test(err.message)
      );

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.text_template", { template: "   " }),
            {},
            { adapters: sinkAdapter }
          ),
        (err) => err instanceof WorkflowValidationError && err.field === "template"
      );
    });

    it("base.extract reads dot/bracket paths, preserves falsy primitives, falls back cleanly, and blocks prototype keys", async () => {
      const data = {
        count: 0,
        enabled: false,
        blank: "   ",
        shots: [
          { prompt: "Opening wide shot", duration: 6 },
          { prompt: "Close-up", tags: ["sci-fi", "macro"] },
        ],
      };

      const runExtract = async (path, defaultValue = undefined) => {
        const bp = makeSingleNodeBlueprint("base.extract", {
          data,
          path,
          ...(defaultValue !== undefined ? { default_value: defaultValue } : {}),
        });
        assert.equal(calculateCost(bp, {}).totalCredits, 0);
        const res = await runWorkflow(bp, {}, { adapters: sinkAdapter });
        return res.nodeOutputs.target;
      };

      assert.deepEqual(await runExtract("shots.0.prompt"), { value: "Opening wide shot", text: "Opening wide shot" });
      assert.deepEqual(await runExtract("shots[1].tags.0"), { value: "sci-fi", text: "sci-fi" });
      assert.deepEqual(await runExtract("shots.0"), {
        value: { prompt: "Opening wide shot", duration: 6 },
        text: JSON.stringify({ prompt: "Opening wide shot", duration: 6 }),
      });
      assert.deepEqual(await runExtract("count", 99), { value: 0, text: "0" });
      assert.deepEqual(await runExtract("enabled", true), { value: false, text: "false" });
      assert.deepEqual(await runExtract("blank", "fb"), { value: "fb", text: "fb" });
      assert.deepEqual(await runExtract("shots.99.prompt", "fb"), { value: "fb", text: "fb" });
      assert.deepEqual(await runExtract("missing.key"), { value: undefined, text: "" });

      for (const dangerous of ["__proto__", "constructor", "shots.__proto__.polluted"]) {
        assert.deepEqual(await runExtract(dangerous, "safe"), { value: "safe", text: "safe" });
      }

      await assert.rejects(
        () => runExtract("   "),
        (err) => err instanceof WorkflowValidationError && err.field === "path"
      );
    });
  });

  describe("base.image_generate & base.video_generate", () => {
    it("base.image_generate caps images to schema max, maps input_image-only models, enforces edit source, and fails fast in 1 attempt", async () => {
      // Caps nano_banana_2_1 at 14 unique URLs preserving @image1
      const expanded = Array.from({ length: 18 }, (_, i) => `https://cdn.example.com/ref-${i + 1}.png`);
      const withDups = [expanded[0], expanded[0], ...expanded.slice(1), expanded[2]];
      let captured = null;
      await runWorkflow(
        makeSingleNodeBlueprint("base.image_generate", {
          model: "nano_banana_2_1",
          operation: "edit",
          prompt: "Composite scene",
          images: withDups,
        }),
        {},
        {
          adapters: sinkAdapter,
          nodeContext: {
            executeProvider: async (model, params) => {
              captured = { model, params };
              return { assets: [{ url: "https://cdn.example.com/capped.png" }] };
            },
          },
        }
      );
      assert.equal(captured.params.images.length, 14);
      assert.equal(captured.params.images[0], "https://cdn.example.com/ref-1.png");
      assert.equal(new Set(captured.params.images).size, 14);

      // ideogram_4 maps first ref to input_image without injecting unknown images array
      let ideoCaptured = null;
      await runWorkflow(
        makeSingleNodeBlueprint("base.image_generate", {
          model: "ideogram_4",
          prompt: "Minimalist poster",
          images: ["https://cdn.example.com/s1.png", "https://cdn.example.com/s2.png"],
          parameters: { aspect_ratio: "1:1" },
        }),
        {},
        {
          adapters: sinkAdapter,
          nodeContext: {
            executeProvider: async (model, params) => {
              ideoCaptured = { model, params };
              return { images: [{ url: "https://cdn.example.com/ideo.png" }] };
            },
          },
        }
      );
      assert.equal(ideoCaptured.params.input_image, "https://cdn.example.com/s1.png");
      assert.equal("images" in ideoCaptured.params, false);

      // operation: "edit" rejects missing or invalid source URL
      for (const badImages of [[], ["not-a-url"]]) {
        await assert.rejects(
          () =>
            runWorkflow(
              makeSingleNodeBlueprint("base.image_generate", {
                model: "nano_banana_2_1",
                operation: "edit",
                prompt: "Relight",
                images: badImages,
              }),
              {},
              { adapters: sinkAdapter, nodeContext: { executeProvider: async () => ({ assets: [] }) } }
            ),
          (err) => err instanceof WorkflowValidationError && err.field === "images"
        );
      }

      // Single-attempt fail-fast on provider 503 & empty result
      let attempts = 0;
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.image_generate", { model: "nano_banana_2_1", prompt: "storm" }),
            {},
            {
              adapters: sinkAdapter,
              nodeContext: {
                executeProvider: async () => {
                  attempts += 1;
                  const err = new Error("Provider down");
                  err.statusCode = 503;
                  throw err;
                },
              },
            }
          ),
        (err) => err instanceof WorkflowUpstreamError && err.statusCode === 503 && err.retryable === true
      );
      assert.equal(attempts, 1, "Must never retry inside node executor");

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.image_generate", { model: "nano_banana_2_1", prompt: "empty" }),
            {},
            { adapters: sinkAdapter, nodeContext: { executeProvider: async () => ({ assets: [] }) } }
          ),
        (err) => err instanceof WorkflowUpstreamError && /no image URL/i.test(err.message)
      );
    });

    it("base.video_generate maps media URLs with explicit parameter precedence, ignores blanks, and fails fast in 1 attempt", async () => {
      const calls = [];
      const ctx = {
        executeProvider: async (model, params) => {
          calls.push({ model, params });
          return { videos: ["https://cdn.example.com/out.mp4"] };
        },
      };

      // Top-level URLs trimmed & mapped
      await runWorkflow(
        makeSingleNodeBlueprint("base.video_generate", {
          model: "seedance_2_5",
          prompt: "smooth transition",
          start_image_url: "  https://cdn.example.com/start.png  ",
          end_image_url: "  https://cdn.example.com/end.png ",
          input_video_url: " https://cdn.example.com/src.mp4  ",
        }),
        {},
        { adapters: sinkAdapter, nodeContext: ctx }
      );
      assert.deepEqual(calls[0].params, {
        prompt: "smooth transition",
        input_image: "https://cdn.example.com/start.png",
        last_frame: "https://cdn.example.com/end.png",
        input_video: "https://cdn.example.com/src.mp4",
      });

      // Explicit parameters win over top-level URLs; blank explicit param falls back
      await runWorkflow(
        makeSingleNodeBlueprint("base.video_generate", {
          model: "seedance_2_5",
          prompt: "precedence",
          start_image_url: "https://cdn.example.com/fb-start.png",
          end_image_url: "https://cdn.example.com/fb-end.png",
          parameters: { input_image: "   ", last_frame: "https://cdn.example.com/explicit-end.png" },
        }),
        {},
        { adapters: sinkAdapter, nodeContext: ctx }
      );
      assert.equal(calls[1].params.input_image, "https://cdn.example.com/fb-start.png");
      assert.equal(calls[1].params.last_frame, "https://cdn.example.com/explicit-end.png");

      // Single-attempt fail-fast on provider failure & empty output
      let attempts = 0;
      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.video_generate", { model: "ltx_2_3_fast", prompt: "waves" }),
            {},
            {
              adapters: sinkAdapter,
              nodeContext: {
                executeProvider: async () => {
                  attempts += 1;
                  const err = new Error("Video provider down");
                  err.statusCode = 503;
                  throw err;
                },
              },
            }
          ),
        (err) => err instanceof WorkflowUpstreamError && err.statusCode === 503 && err.retryable === true
      );
      assert.equal(attempts, 1);

      await assert.rejects(
        () =>
          runWorkflow(
            makeSingleNodeBlueprint("base.video_generate", { model: "ltx_2_3_fast", prompt: "empty" }),
            {},
            { adapters: sinkAdapter, nodeContext: { executeProvider: async () => ({ assets: [] }) } }
          ),
        (err) => err instanceof WorkflowUpstreamError && /no video URL/i.test(err.message)
      );
    });
  });

  describe("base.save_media", () => {
    it("rejects missing media_id/asset_url at runtime, preserves generation_config, and propagates adapter failures", async () => {
      const runtimeBp = {
        id: "save-runtime-bp",
        nodes: [
          {
            id: "save_media",
            type: "base.save_media",
            inputs: {
              media_id: { fromInput: "media_id" },
              asset_url: { fromInput: "asset_url" },
              final_prompt: { fromInput: "final_prompt" },
              character_description: { fromInput: "character_description" },
              metadata: { fromInput: "metadata" },
            },
          },
        ],
      };

      // Missing media_id at runtime (WorkflowExecutor rejects before executeNode)
      await assert.rejects(
        () => runWorkflow(runtimeBp, { asset_url: "https://cdn.example.com/a.png" }, { adapters: sinkAdapter }),
        (err) => err instanceof WorkflowValidationError && err.field === "media_id"
      );

      // Missing asset_url at runtime
      await assert.rejects(
        () => runWorkflow(runtimeBp, { media_id: "m-1" }, { adapters: sinkAdapter }),
        (err) => err instanceof WorkflowValidationError && err.field === "asset_url"
      );

      // Preserves existing generation_config fields via repository boundary double
      const rows = new Map([
        [
          "m-cfg-1",
          {
            id: "m-cfg-1",
            status: "processing",
            url: null,
            generation_config: { prompt: "Original", edit_type: "relight", source_media_id: "m-orig" },
          },
        ],
      ]);
      const completeAdapter = async ({ mediaId, url, finalPrompt, characterDescription, metadata }) => {
        const existing = rows.get(mediaId);
        const updated = {
          ...existing,
          status: "success",
          url,
          generation_config: {
            ...existing.generation_config,
            ...(finalPrompt ? { prompt_optimized: finalPrompt } : {}),
            ...(characterDescription ? { character_description: characterDescription } : {}),
            ...metadata,
          },
        };
        rows.set(mediaId, updated);
        return updated;
      };

      const saved = await runWorkflow(
        runtimeBp,
        {
          media_id: "m-cfg-1",
          asset_url: "https://cdn.example.com/relit.png",
          final_prompt: "Relit portrait",
          character_description: "Hero bio",
          metadata: { width: 1536, height: 1024 },
        },
        { adapters: { completeMedia: completeAdapter } }
      );
      assert.equal(saved.status, "completed");
      assert.equal(saved.terminalOutputs.save_media.status, "success");
      assert.equal(rows.get("m-cfg-1").generation_config.source_media_id, "m-orig");
      assert.equal(rows.get("m-cfg-1").generation_config.edit_type, "relight");
      assert.equal(rows.get("m-cfg-1").generation_config.prompt_optimized, "Relit portrait");
      assert.equal(rows.get("m-cfg-1").generation_config.character_description, "Hero bio");
      assert.equal(rows.get("m-cfg-1").generation_config.width, 1536);

      // Adapter failure propagates with nodeId and triggers onFailure hook
      let failureEvent = null;
      await assert.rejects(
        () =>
          runWorkflow(
            runtimeBp,
            { media_id: "m-fail", asset_url: "https://cdn.example.com/fail.png" },
            {
              adapters: {
                completeMedia: async () => {
                  throw new Error("DB write failed");
                },
              },
              onFailure: (payload) => {
                failureEvent = payload;
              },
            }
          ),
        (err) => err.message === "DB write failed" && err.nodeId === "save_media"
      );
      assert.ok(failureEvent);
      assert.equal(failureEvent.nodeId, "save_media");
    });
  });
});
