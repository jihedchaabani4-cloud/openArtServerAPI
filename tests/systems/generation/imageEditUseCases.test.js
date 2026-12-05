/**
 * System 1: Generation & Workflows — In-Place Image Edit Use Cases Tests
 *
 * Behavioral & boundary tests for:
 *   - HTTP / Controller Boundary: `relightImage` (`POST /api/images/relight`),
 *     `changeImageAngle` (`POST /api/images/angles`), and `imagesRouter`
 *   - Service Behavior: `GenerationRequestService.requestImageEdit`
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { imagesRouter } from "#generation/api";
import { relightImage, changeImageAngle, removeImageBackground, editImage } from "../../../src/systems/generation/internal/controllers/imageController.js";
import { getEditableImageModels } from "../../../src/systems/generation/internal/services/imageEditContract.js";
import { getProjectData } from "../../../src/systems/generation/internal/controllers/projectController.js";
import { GenerationRequestService } from "#generation/tools";
import { appendMediaToWorkflow, completeMedia, WorkflowMediaRepository } from "#media/tools";
import { WorkflowExecutor } from "../../../src/systems/workflow-engine/internal/core/WorkflowExecutor.js";
import { createDefaultV3NodeRegistry } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { imageEditV3 } from "../../../src/systems/workflow-engine/internal/workflows/imageEditV3.js";
import { generationRequestService, db } from "../../../src/container.js";
import { AppError } from "#shared";

function createMockRes() {
  let statusCode = 200;
  let payload = null;
  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(data) {
      payload = data;
      return res;
    },
    getStatus: () => statusCode,
    getPayload: () => payload,
  };
  return res;
}

function createControllerBackedEditService({
  primaryMedia = {
    id: "media-orig",
    url: "https://cdn.example.com/workflows/wf-1/primary.png",
    status: "success",
    width: 1024,
    height: 1024,
    generation_config: { aspect_ratio: "1:1" },
  },
} = {}) {
  const launchCalls = [];
  const createdMedia = [];
  const service = new GenerationRequestService({
    db: {
      workflows: {
        findById: async (id) => db.workflows.findById(id),
      },
      trash: {
        getTrashedWorkflowIdSet: async () => new Set(),
      },
      workflowMedia: {
        getPrimaryMedia: async () => primaryMedia,
        linkMedia: async (link) => link,
        setPrimaryMedia: async (args) => args,
      },
      media: {
        createMedia: async (m) => {
          createdMedia.push(m);
          return m;
        },
        updateMedia: async (id, patch) => ({ id, ...patch }),
      },
    },
    workflowDispatcher: {
      dispatch: async (args) => {
        launchCalls.push(args);
        return {
          jobId: "job-ctrl-edit",
          executionId: args.executionId,
          cost: { totalCredits: 13 },
        };
      },
    },
    folderService: {},
  });
  return { service, launchCalls, createdMedia };
}

describe("In-Place Image Edit Controllers & Router Boundary (relightImage, changeImageAngle)", () => {
  let originalRequestImageEdit;
  let originalFindById;
  let originalGetWorkflow;
  let originalFindByMedia;
  let originalFindByUser;
  let controllerHarness;

  beforeEach(() => {
    originalRequestImageEdit = generationRequestService.requestImageEdit;
    controllerHarness = createControllerBackedEditService();
    generationRequestService.requestImageEdit = controllerHarness.service.requestImageEdit.bind(
      controllerHarness.service
    );
    if (db.workflows) {
      originalFindById = db.workflows.findById;
      originalGetWorkflow = db.workflows.getWorkflow;
      db.workflows.findById = async (id) => ({
        id,
        user_id: "user-owner",
        project_id: "proj-1",
      });
      db.workflows.getWorkflow = db.workflows.findById;
    }
    if (db.workflowMedia) {
      originalFindByMedia = db.workflowMedia.findByMedia;
      db.workflowMedia.findByMedia = async () => [];
    }
    if (db.projects) {
      originalFindByUser = db.projects.findByUser;
      db.projects.findByUser = async (userId, projectId) =>
        userId === "user-owner" && projectId === "proj-1"
          ? [{ id: "proj-1", user_id: "user-owner" }]
          : [];
    }
  });

  afterEach(() => {
    generationRequestService.requestImageEdit = originalRequestImageEdit;
    if (db.workflows) {
      db.workflows.findById = originalFindById;
      db.workflows.getWorkflow = originalGetWorkflow;
    }
    if (db.workflowMedia) {
      db.workflowMedia.findByMedia = originalFindByMedia;
    }
    if (db.projects) {
      db.projects.findByUser = originalFindByUser;
    }
  });

  it("imagesRouter mounts POST /relight and POST /angles with auth and rate-limit middleware", () => {
    const routes = imagesRouter.stack
      .filter((layer) => layer.route)
      .map((layer) => ({
        path: layer.route.path,
        methods: Object.keys(layer.route.methods),
        handlersCount: layer.route.stack.length,
      }));

    const relightRoute = routes.find((r) => r.path === "/relight");
    const anglesRoute = routes.find((r) => r.path === "/angles");
    assert.ok(relightRoute, "imagesRouter must register /relight");
    assert.ok(anglesRoute, "imagesRouter must register /angles");
    assert.ok(relightRoute.methods.includes("post"));
    assert.ok(anglesRoute.methods.includes("post"));
    assert.ok(relightRoute.handlersCount >= 3, "/relight must include requireAuth, rateLimit, controller");
    assert.ok(anglesRoute.handlersCount >= 3, "/angles must include requireAuth, rateLimit, controller");
  });

  describe("Common rejection rules across /relight and /angles", () => {
    const handlers = [
      { name: "relightImage", fn: relightImage, validExtra: { light_type: "soft", brightness: 70 } },
      { name: "changeImageAngle", fn: changeImageAngle, validExtra: { rotation: 30 } },
    ];

    for (const { name, fn, validExtra } of handlers) {
      it(`${name} rejects client model / model_name with 400 MODEL_LOCKED`, async () => {
        for (const extra of [{ model: "nanobana_2" }, { model_name: "gpt-image-2" }]) {
          const res = createMockRes();
          await fn(
            {
              body: { workflow_id: "wf-1", ...validExtra, ...extra },
              user: { id: "user-owner" },
            },
            res
          );
          assert.equal(res.getStatus(), 400);
          assert.equal(res.getPayload().ok, false);
          assert.equal(res.getPayload().code, "MODEL_LOCKED");
          assert.equal(controllerHarness.createdMedia.length, 0);
          assert.equal(controllerHarness.launchCalls.length, 0);
        }
      });

      it(`${name} rejects client media_id / mediaId / source_media_id with 400 MEDIA_ID_NOT_ALLOWED`, async () => {
        for (const extra of [
          { media_id: "media-1" },
          { mediaId: "media-1" },
          { source_media_id: "media-1" },
        ]) {
          const res = createMockRes();
          await fn(
            {
              body: { workflow_id: "wf-1", ...validExtra, ...extra },
              user: { id: "user-owner" },
            },
            res
          );
          assert.equal(res.getStatus(), 400);
          assert.equal(res.getPayload().ok, false);
          assert.equal(res.getPayload().code, "MEDIA_ID_NOT_ALLOWED");
        }
      });

      it(`${name} rejects raw HTTP(S) image URLs in top-level fields or parameters with 400 DIRECT_URL_NOT_ALLOWED`, async () => {
        const forbiddenBodies = [
          { workflow_id: "wf-1", ...validExtra, image_url: "https://evil.example/img.png" },
          { workflow_id: "wf-1", ...validExtra, source: "https://evil.example/img.png" },
          { workflow_id: "wf-1", ...validExtra, input_image: "http://evil.example/img.png" },
          { workflow_id: "wf-1", ...validExtra, source_url: "https://evil.example/img.png" },
          {
            workflow_id: "wf-1",
            ...validExtra,
            parameters: { input_image: "https://evil.example/img.png" },
          },
          {
            workflow_id: "wf-1",
            ...validExtra,
            parameters: { nested: { refs: ["http://evil.example/a.png"] } },
          },
        ];

        for (const body of forbiddenBodies) {
          const res = createMockRes();
          await fn({ body, user: { id: "user-owner" } }, res);
          assert.equal(res.getStatus(), 400);
          assert.equal(res.getPayload().ok, false);
          assert.equal(res.getPayload().code, "DIRECT_URL_NOT_ALLOWED");
        }
      });

      it(`${name} rejects missing or blank workflow_id with 400 MISSING_WORKFLOW_ID`, async () => {
        for (const wfPatch of [{}, { workflow_id: "" }, { workflow_id: "   " }, { workflowId: "  " }]) {
          const res = createMockRes();
          await fn({ body: { ...validExtra, ...wfPatch }, user: { id: "user-owner" } }, res);
          assert.equal(res.getStatus(), 400);
          assert.equal(res.getPayload().ok, false);
          assert.equal(res.getPayload().code, "MISSING_WORKFLOW_ID");
        }
      });

      it(`${name} enforces workflow ownership before mutating anything`, async () => {
        // Workflow belongs to user-owner, caller is user-attacker
        db.workflows.findById = async () => ({
          id: "wf-secret",
          user_id: "user-owner",
          project_id: "proj-1",
        });
        db.workflows.getWorkflow = db.workflows.findById;

        const res = createMockRes();
        await fn(
          {
            body: { workflow_id: "wf-secret", ...validExtra },
            user: { id: "user-attacker" },
          },
          res
        );

        assert.equal(res.getStatus(), 404, "assertOwns must fail closed with 404 to prevent enumeration");
        assert.equal(res.getPayload().ok, false);
        assert.equal(controllerHarness.createdMedia.length, 0, "placeholder must not be created when ownership check fails");
        assert.equal(controllerHarness.launchCalls.length, 0, "job must not launch when ownership check fails");
      });
    }
  });

  describe("relightImage validation & delegation", () => {
    it("accepts valid flat relight controls and delegates to generationRequestService.requestImageEdit with locked nanobana_2", async () => {
      const res = createMockRes();
      await relightImage(
        {
          body: {
            workflow_id: " wf-relight-1 ",
            light_type: "Hard",
            brightness: 85,
            color: "#ffaa33",
            size: 25,
            rotation: -135,
            tilt: 45,
            distance: 60,
            prompt: "Dramatic rim highlight on hair",
            parameters: { resolution: "2k" },
          },
          user: { id: "user-owner" },
        },
        res
      );

      assert.equal(res.getStatus(), 200);
      assert.equal(res.getPayload().ok, true);
      assert.ok(res.getPayload().mediaId);
      assert.equal(controllerHarness.launchCalls.length, 1);
      const launched = controllerHarness.launchCalls[0];
      const createdCfg = controllerHarness.createdMedia[0].generation_config;
      assert.equal(launched.userId, "user-owner");
      assert.equal(launched.useCaseId, "image-relight-v3");
      assert.equal(launched.input.workflow_id, "wf-relight-1");
      assert.equal(launched.input.model, "nano_banana_2_1");
      assert.equal(launched.input.verify_ownership, false);
      assert.equal(controllerHarness.createdMedia[0].step_id, "image_relight");
      assert.equal(createdCfg.edit_type, "relight");
      assert.equal(createdCfg.user_prompt, "Dramatic rim highlight on hair");
      assert.deepEqual(createdCfg.edit_settings, {
        light_type: "hard",
        brightness: 85,
        color: "#FFAA33",
        size: 25,
        rotation: -135,
        tilt: 45,
        distance: 60,
      });
      assert.equal(launched.input.parameters.resolution, "2k");
      assert.match(launched.input.prompt, /hard light/i);
      assert.match(launched.input.prompt, /brightness 85%/);
      assert.match(launched.input.prompt, /color #FFAA33/);
      assert.match(launched.input.prompt, /distance 60\/100/);
      assert.match(launched.input.prompt, /Dramatic rim highlight on hair/);
    });

    it("accepts boundary values and optional distance omitted", async () => {
      const res = createMockRes();
      await relightImage(
        {
          body: {
            workflow_id: "wf-bounds",
            light_type: "soft",
            brightness: 0,
            color: "#000000",
            size: 100,
            rotation: 360,
            tilt: -90,
          },
          user: { id: "user-owner" },
        },
        res
      );

      assert.equal(res.getStatus(), 200);
      const editSettings = controllerHarness.createdMedia[0].generation_config.edit_settings;
      assert.equal("distance" in editSettings, false);
      assert.deepEqual(editSettings, {
        light_type: "soft",
        brightness: 0,
        color: "#000000",
        size: 100,
        rotation: 360,
        tilt: -90,
      });
    });

    it("rejects invalid light_type, invalid hex color, and out-of-range numeric controls with 400", async () => {
      const invalidCases = [
        { light_type: "neon", expectedCode: "INVALID_LIGHT_TYPE" },
        { light_type: 123, expectedCode: "INVALID_LIGHT_TYPE" },
        { color: "#FFF", expectedCode: "INVALID_COLOR" },
        { color: "FFFFFF", expectedCode: "INVALID_COLOR" },
        { color: "#GGGGGG", expectedCode: "INVALID_COLOR" },
        { color: 123456, expectedCode: "INVALID_COLOR" },
        { brightness: -1, expectedCode: "OUT_OF_RANGE" },
        { brightness: 101, expectedCode: "OUT_OF_RANGE" },
        { brightness: true, expectedCode: "INVALID_NUMBER" },
        { size: -0.1, expectedCode: "OUT_OF_RANGE" },
        { size: 100.1, expectedCode: "OUT_OF_RANGE" },
        { rotation: -181, expectedCode: "OUT_OF_RANGE" },
        { rotation: 361, expectedCode: "OUT_OF_RANGE" },
        { tilt: -91, expectedCode: "OUT_OF_RANGE" },
        { tilt: 91, expectedCode: "OUT_OF_RANGE" },
        { distance: -1, expectedCode: "OUT_OF_RANGE" },
        { distance: 101, expectedCode: "OUT_OF_RANGE" },
      ];

      for (const { expectedCode, ...badFields } of invalidCases) {
        const res = createMockRes();
        await relightImage(
          {
            body: { workflow_id: "wf-1", ...badFields },
            user: { id: "user-owner" },
          },
          res
        );
        assert.equal(res.getStatus(), 400, `Expected 400 for ${JSON.stringify(badFields)}`);
        assert.equal(res.getPayload().ok, false);
        assert.equal(res.getPayload().code, expectedCode);
      }
    });
  });

  describe("changeImageAngle validation & delegation", () => {
    it("accepts valid rotation, tilt, zoom, and optional prompt, delegating to requestImageEdit with locked nanobana_2", async () => {
      const res = createMockRes();
      await changeImageAngle(
        {
          body: {
            workflow_id: "wf-angle-1",
            rotation: -180,
            tilt: 90,
            zoom: 10,
            prompt: "Keep crisp focus on face",
          },
          user: { id: "user-owner" },
        },
        res
      );

      assert.equal(res.getStatus(), 200);
      assert.equal(res.getPayload().ok, true);
      assert.equal(controllerHarness.launchCalls.length, 1);
      const launched = controllerHarness.launchCalls[0];
      const createdCfg = controllerHarness.createdMedia[0].generation_config;
      assert.equal(createdCfg.edit_type, "angles");
      assert.equal(controllerHarness.createdMedia[0].step_id, "image_angles");
      assert.equal(launched.useCaseId, "image-angles-v3");
      assert.equal(launched.input.model, "nano_banana_2_1");
      assert.equal(launched.input.verify_ownership, false);
      assert.deepEqual(createdCfg.edit_settings, {
        rotation: -180,
        tilt: 90,
        zoom: 10,
      });
      assert.match(launched.input.prompt, /rotation -180 degrees, tilt 90 degrees, zoom 10\/10/);
      assert.match(launched.input.prompt, /Keep crisp focus on face/);
    });

    it("allows (0, 0, 0) camera pose when a non-empty prompt is provided", async () => {
      const res = createMockRes();
      await changeImageAngle(
        {
          body: {
            workflow_id: "wf-angle-prompt-only",
            rotation: 0,
            tilt: 0,
            zoom: 0,
            prompt: "Slight Dutch tilt",
          },
          user: { id: "user-owner" },
        },
        res
      );

      assert.equal(res.getStatus(), 200);
      assert.deepEqual(controllerHarness.createdMedia[0].generation_config.edit_settings, {
        rotation: 0,
        tilt: 0,
        zoom: 0,
      });
    });

    it("rejects all-zero no-op (0, 0, 0 without prompt) and out-of-range values with 400", async () => {
      const invalidCases = [
        { rotation: 0, tilt: 0, zoom: 0, expectedCode: "NO_OP_CAMERA_ANGLE" },
        { rotation: 0, tilt: 0, zoom: 0, prompt: "   ", expectedCode: "NO_OP_CAMERA_ANGLE" },
        { expectedCode: "NO_OP_CAMERA_ANGLE" },
        { rotation: -181, expectedCode: "OUT_OF_RANGE" },
        { rotation: 361, expectedCode: "OUT_OF_RANGE" },
        { tilt: -91, expectedCode: "OUT_OF_RANGE" },
        { tilt: 91, expectedCode: "OUT_OF_RANGE" },
        { zoom: -0.5, expectedCode: "OUT_OF_RANGE" },
        { zoom: 10.1, expectedCode: "OUT_OF_RANGE" },
      ];

      for (const { expectedCode, ...badFields } of invalidCases) {
        const res = createMockRes();
        await changeImageAngle(
          {
            body: { workflow_id: "wf-1", ...badFields },
            user: { id: "user-owner" },
          },
          res
        );
        assert.equal(res.getStatus(), 400, `Expected 400 for ${JSON.stringify(badFields)}`);
        assert.equal(res.getPayload().ok, false);
        assert.equal(res.getPayload().code, expectedCode);
      }
    });

    it("returns HTTP 503 when service throws QUEUE_DISPATCH_FAILED", async () => {
      generationRequestService.requestImageEdit = async () => {
        const err = new AppError("Queue unavailable", 503);
        err.code = "QUEUE_DISPATCH_FAILED";
        err.workflowId = "wf-1";
        err.mediaId = "media-new-fail";
        err.mediaIds = ["media-new-fail"];
        throw err;
      };

      const res = createMockRes();
      await changeImageAngle(
        {
          body: { workflow_id: "wf-1", rotation: 45 },
          user: { id: "user-owner" },
        },
        res
      );

      assert.equal(res.getStatus(), 503);
      assert.equal(res.getPayload().ok, false);
      assert.equal(res.getPayload().status, "failed");
      assert.equal(res.getPayload().code, "QUEUE_DISPATCH_FAILED");
      assert.equal(res.getPayload().workflowId, "wf-1");
      assert.equal(res.getPayload().mediaId, "media-new-fail");
    });
  });
});

describe("GenerationRequestService.requestImageEdit behavioral tests", () => {
  function createEditMocks({
    workflow = { id: "wf-edit-1", project_id: "proj-1", workflow_type: "GENERATION" },
    trashed = false,
    primaryMedia = {
      id: "media-src-1",
      url: "https://cdn.example.com/workflows/wf-edit-1/primary.png",
      status: "success",
      width: 1920,
      height: 1080,
      generation_config: { aspect_ratio: "16:9" },
    },
    workflowMediaList = null,
    launchImpl = null,
  } = {}) {
    const createdWorkflows = [];
    const createdMedia = [];
    const updatedMedia = [];
    const linkedMedia = [];
    const primarySwaps = [];
    const launchCalls = [];

    const mockDb = {
      workflows: {
        findById: async (id) => (workflow && workflow.id === id ? workflow : null),
        createWorkflow: async (wf) => {
          createdWorkflows.push(wf);
          return wf;
        },
      },
      trash: {
        getTrashedWorkflowIdSet: async ({ workflowIds }) =>
          new Set(trashed ? workflowIds : []),
      },
      workflowMedia: {
        getPrimaryMedia: async () => primaryMedia,
        ...(workflowMediaList !== null
          ? { findByWorkflow: async () => workflowMediaList }
          : {}),
        linkMedia: async (link) => {
          linkedMedia.push(link);
          return link;
        },
        setPrimaryMedia: async (args) => {
          primarySwaps.push(args);
          return args;
        },
      },
      media: {
        createMedia: async (m) => {
          createdMedia.push(m);
          return m;
        },
        updateMedia: async (id, patch) => {
          updatedMedia.push({ id, ...patch });
          return { id, ...patch };
        },
      },
    };

    const mockExecutionEngine = {
      dispatch: async (args) => {
        launchCalls.push(args);
        if (launchImpl) return launchImpl(args);
        return {
          jobId: "job-edit-123",
          executionId: args.executionId,
          cost: { totalCredits: 13 },
        };
      },
    };

    const service = new GenerationRequestService({
      db: mockDb,
      workflowDispatcher: mockExecutionEngine,
      folderService: {},
      assertOwns: async () => true,
      assertOwnsAny: async () => true,
    });

    return {
      service,
      createdWorkflows,
      createdMedia,
      updatedMedia,
      linkedMedia,
      primarySwaps,
      launchCalls,
    };
  }

  const baseEditRequest = {
    userId: "user-1",
    workflowId: "wf-edit-1",
    editType: "relight",
    stepId: "image_relight",
    useCaseId: "image-relight-v3",
    model: "nano_banana_2_1",
    prompt: "Relight the existing image. Lighting setup: soft light, brightness 80%, color #FFEEDD, size 50/100, rotation 30 degrees, tilt 15 degrees.",
    userPrompt: "Warm studio bounce",
    editSettings: {
      light_type: "soft",
      brightness: 80,
      color: "#FFEEDD",
      size: 50,
      rotation: 30,
      tilt: 15,
    },
    parameters: {},
  };

  it("throws 404 WORKFLOW_NOT_FOUND when workflow does not exist", async () => {
    const { service, createdMedia } = createEditMocks({ workflow: null });
    await assert.rejects(
      () => service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 404);
        assert.equal(err.code, "WORKFLOW_NOT_FOUND");
        return true;
      }
    );
    assert.equal(createdMedia.length, 0);
  });

  it("throws 409 WORKFLOW_TRASHED when workflow is in trash", async () => {
    const { service, createdMedia } = createEditMocks({ trashed: true });
    await assert.rejects(
      () => service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, "WORKFLOW_TRASHED");
        return true;
      }
    );
    assert.equal(createdMedia.length, 0);
  });

  it("throws 400 UNSUPPORTED_WORKFLOW_TYPE for non-container workflows without mutating media or primary", async () => {
    for (const workflowType of ["CHARACTER", "CHARACTER_SHEET", "ELEMENT", "ELEMENT_SHEET", "character_sheet", "LEGACY_UNKNOWN"]) {
      const { service, createdMedia, primarySwaps, launchCalls } = createEditMocks({
        workflow: {
          id: "wf-edit-1",
          project_id: "proj-1",
          user_id: "user-1",
          workflow_type: workflowType,
        },
      });

      await assert.rejects(
        () => service.requestImageEdit(baseEditRequest),
        (err) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, "UNSUPPORTED_WORKFLOW_TYPE");
          return true;
        }
      );

      assert.equal(createdMedia.length, 0, `${workflowType} must not create placeholder media`);
      assert.equal(primarySwaps.length, 0, `${workflowType} must not overwrite is_primary`);
      assert.equal(launchCalls.length, 0, `${workflowType} must not launch ExecutionEngine`);
    }
  });

  it("throws 400 UNSUPPORTED_MEDIA_TYPE before creating placeholder or swapping is_primary when primary media is a video (including extensionless video_generation and remove_background)", async () => {
    const videoCases = [
      {
        label: "mp4 edit",
        primaryMedia: { id: "m-vid-1", url: "https://cdn.example.com/clip.mp4", status: "success", width: 1280, height: 720 },
        req: baseEditRequest,
      },
      {
        label: "extensionless video_generation on remove_background",
        primaryMedia: { id: "m-vid-2", url: "https://cdn.example.com/signed/asset-99", status: "success", step_id: "video_generation", width: 1280, height: 720 },
        req: {
          ...baseEditRequest,
          editType: "remove_background",
          stepId: "image_remove_background",
          useCaseId: "image-remove-background-v3",
          model: "bria_remove_background_3_0",
          prompt: "",
        },
      },
    ];

    for (const tc of videoCases) {
      const { service, createdMedia, primarySwaps, launchCalls } = createEditMocks({
        primaryMedia: tc.primaryMedia,
      });
      await assert.rejects(
        () => service.requestImageEdit(tc.req),
        (err) => {
          assert.equal(err.statusCode, 400, tc.label);
          assert.equal(err.code, "UNSUPPORTED_MEDIA_TYPE", tc.label);
          return true;
        }
      );
      assert.equal(createdMedia.length, 0, `${tc.label}: must not create placeholder`);
      assert.equal(primarySwaps.length, 0, `${tc.label}: must not overwrite video card is_primary`);
      assert.equal(launchCalls.length, 0, `${tc.label}: must not launch job`);
    }
  });

  it("prevents concurrent double-click race on the same workflowId with 409 EDIT_ALREADY_IN_PROGRESS and releases lock cleanly", async () => {
    let releaseFirstLaunch;
    const firstLaunchStarted = new Promise((resolve) => {
      releaseFirstLaunch = resolve;
    });
    let unblockFirstLaunch;
    const waitFirstLaunch = new Promise((resolve) => {
      unblockFirstLaunch = resolve;
    });

    const { service, createdMedia, launchCalls } = createEditMocks({
      launchImpl: async (args) => {
        releaseFirstLaunch();
        await waitFirstLaunch;
        return { jobId: "job-first", executionId: args.executionId, cost: { totalCredits: 13 } };
      },
    });

    const firstPromise = service.requestImageEdit(baseEditRequest);
    await firstLaunchStarted;

    // Concurrent second request on the same workflowId must fail immediately with 409 EDIT_ALREADY_IN_PROGRESS
    await assert.rejects(
      () => service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, "EDIT_ALREADY_IN_PROGRESS");
        return true;
      }
    );

    unblockFirstLaunch();
    const firstResult = await firstPromise;
    assert.equal(firstResult.ok, true);
    assert.equal(createdMedia.length, 1, "only the first request may create a placeholder");
    assert.equal(launchCalls.length, 1, "only the first request may launch a job");
  });

  it("enforces cross-instance Redis NX PX lock (lock:workflow-edit:<workflowId>) and releases via atomic Lua token check", async () => {
    const store = new Map();
    const setCalls = [];
    const evalCalls = [];

    const mockRedis = {
      status: "ready",
      set: async (key, value, pxFlag, ttlMs, nxFlag) => {
        setCalls.push({ key, value, pxFlag, ttlMs, nxFlag });
        if (nxFlag === "NX" && store.has(key)) return null;
        store.set(key, value);
        return "OK";
      },
      eval: async (_script, _numKeys, key, token) => {
        evalCalls.push({ key, token });
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      },
    };

    let releaseFirstLaunch;
    const firstLaunchStarted = new Promise((resolve) => {
      releaseFirstLaunch = resolve;
    });
    let unblockFirstLaunch;
    const waitFirstLaunch = new Promise((resolve) => {
      unblockFirstLaunch = resolve;
    });

    const instance1 = createEditMocks({
      launchImpl: async (args) => {
        releaseFirstLaunch();
        await waitFirstLaunch;
        return { jobId: "job-redis-1", executionId: args.executionId, cost: { totalCredits: 13 } };
      },
    });
    instance1.service.redis = mockRedis;

    const instance2 = createEditMocks();
    instance2.service.redis = mockRedis;

    // Instance 1 acquires Redis lock
    const p1 = instance1.service.requestImageEdit(baseEditRequest);
    await firstLaunchStarted;

    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].key, "lock:workflow-edit:wf-edit-1");
    assert.equal(setCalls[0].pxFlag, "PX");
    assert.equal(setCalls[0].ttlMs, 15000);
    assert.equal(setCalls[0].nxFlag, "NX");

    // Instance 2 hits the same Redis lock and fails fast with 409 EDIT_ALREADY_IN_PROGRESS
    await assert.rejects(
      () => instance2.service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, "EDIT_ALREADY_IN_PROGRESS");
        return true;
      }
    );
    assert.equal(instance2.createdMedia.length, 0);
    assert.equal(instance2.launchCalls.length, 0);

    // Instance 1 completes and atomically releases its own token via Lua eval
    unblockFirstLaunch();
    const res1 = await p1;
    assert.equal(res1.ok, true);
    assert.equal(evalCalls.length, 1);
    assert.equal(evalCalls[0].key, "lock:workflow-edit:wf-edit-1");
    assert.equal(evalCalls[0].token, setCalls[0].value);
    assert.equal(store.has("lock:workflow-edit:wf-edit-1"), false);
  });

  it("throws 400 PRIMARY_MEDIA_NOT_FOUND when workflow has no primary media", async () => {
    const { service, createdMedia } = createEditMocks({ primaryMedia: null });
    await assert.rejects(
      () => service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, "PRIMARY_MEDIA_NOT_FOUND");
        return true;
      }
    );
    assert.equal(createdMedia.length, 0);
  });

  it("throws 409 PRIMARY_MEDIA_NOT_READY when primary media is processing or pending", async () => {
    for (const status of ["processing", "pending"]) {
      const { service, createdMedia } = createEditMocks({
        primaryMedia: {
          id: "media-src-1",
          url: null,
          status,
          width: 1024,
          height: 1024,
        },
      });
      await assert.rejects(
        () => service.requestImageEdit(baseEditRequest),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, "PRIMARY_MEDIA_NOT_READY");
          return true;
        }
      );
      assert.equal(createdMedia.length, 0);
    }
  });

  it("throws 400 PRIMARY_MEDIA_INVALID when primary media is failed or missing HTTPS URL", async () => {
    const invalidPrimaryCases = [
      { id: "m-1", url: "https://cdn.example.com/failed.png", status: "failed" },
      { id: "m-2", url: null, status: "success" },
      { id: "m-3", url: "s3://bucket/not-http.png", status: "success" },
      { id: "m-4", url: "", status: "saved" },
    ];

    for (const primaryMedia of invalidPrimaryCases) {
      const { service, createdMedia } = createEditMocks({ primaryMedia });
      await assert.rejects(
        () => service.requestImageEdit(baseEditRequest),
        (err) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, "PRIMARY_MEDIA_INVALID");
          return true;
        }
      );
      assert.equal(createdMedia.length, 0);
    }
  });

  it("appends a single placeholder into the same workflow, immediately promotes is_primary, stores edit metadata, inherits dimensions/ratio, and passes source_image_url to executionEngine", async () => {
    const {
      service,
      createdWorkflows,
      createdMedia,
      linkedMedia,
      primarySwaps,
      launchCalls,
    } = createEditMocks();

    const result = await service.requestImageEdit(baseEditRequest);

    assert.equal(result.ok, true);
    assert.equal(result.status, "processing");
    assert.equal(result.needsCredits, false);
    assert.equal(result.cost, 13);
    assert.equal(result.workflowId, "wf-edit-1");
    assert.equal(result.sourceMediaId, "media-src-1");
    assert.equal(result.workflow.id, "wf-edit-1");
    assert.equal(result.workflow.primary_media_id, result.mediaId);
    assert.notEqual(result.mediaId, "media-src-1");

    // Must NOT create a new workflow
    assert.equal(createdWorkflows.length, 0);

    // Must append exactly 1 placeholder media row
    assert.equal(createdMedia.length, 1);
    const placeholder = createdMedia[0];
    assert.equal(placeholder.id, result.mediaId);
    assert.equal(placeholder.project_id, "proj-1");
    assert.equal(placeholder.step_id, "image_relight");
    assert.equal(placeholder.status, "processing");
    assert.equal(placeholder.width, 1920);
    assert.equal(placeholder.height, 1080);

    // Must store source_media_id, edit_type, edit_settings, locked model in generation_config
    assert.equal(placeholder.generation_config.source_media_id, "media-src-1");
    assert.equal(placeholder.generation_config.edit_type, "relight");
    assert.deepEqual(placeholder.generation_config.edit_settings, baseEditRequest.editSettings);
    assert.equal(placeholder.generation_config.model, "nano_banana_2_1");
    assert.equal(placeholder.generation_config.aspect_ratio, "16:9");
    assert.equal(placeholder.generation_config.user_prompt, "Warm studio bounce");

    // Must link into the SAME parent workflow and immediately promote to is_primary = true
    assert.equal(linkedMedia.length, 1);
    assert.equal(linkedMedia[0].asset_id || linkedMedia[0].assetId || linkedMedia[0].workflow_id || linkedMedia[0].workflowId, "wf-edit-1");
    assert.equal(primarySwaps.length, 1);
    assert.equal(primarySwaps[0].assetId || primarySwaps[0].workflowId, "wf-edit-1");
    assert.equal(primarySwaps[0].mediaId, result.mediaId);

    // Must pass resolved source_image_url to executionEngine.launch
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].useCaseId, "image-relight-v3");
    assert.equal(launchCalls[0].input.source_image_url, "https://cdn.example.com/workflows/wf-edit-1/primary.png");
    assert.equal(launchCalls[0].input.source_media_id, "media-src-1");
    assert.equal(launchCalls[0].input.model, "nano_banana_2_1");
    assert.equal(launchCalls[0].input.workflow_id, "wf-edit-1");
    assert.equal(launchCalls[0].input.media_id, result.mediaId);
    assert.equal(launchCalls[0].input.aspect_ratio, "16:9");
    assert.equal(launchCalls[0].input.width, 1920);
    assert.equal(launchCalls[0].input.height, 1080);
  });

  it("falls back to schema-safe default aspect ratio ('1:1') when source media has a non-standard ratio like 13:17", async () => {
    const { service, createdMedia, launchCalls } = createEditMocks({
      primaryMedia: {
        id: "media-nonstd",
        url: "https://cdn.example.com/nonstd.png",
        status: "success",
        width: 1300,
        height: 1700,
        generation_config: { aspect_ratio: "13:17" },
      },
    });

    const result = await service.requestImageEdit(baseEditRequest);
    assert.equal(result.ok, true);
    assert.equal(createdMedia[0].width, 1300);
    assert.equal(createdMedia[0].height, 1700);
    assert.equal(createdMedia[0].generation_config.aspect_ratio, "1:1");
    assert.equal(launchCalls[0].input.aspect_ratio, "1:1");
  });

  it("marks new placeholder 'saved' (keeping is_primary = true) and returns needsCredits: true on INSUFFICIENT_CREDITS", async () => {
    const { service, updatedMedia, primarySwaps } = createEditMocks({
      launchImpl: async () => {
        const err = new Error("Not enough credits for relight");
        err.code = "INSUFFICIENT_CREDITS";
        throw err;
      },
    });

    const result = await service.requestImageEdit(baseEditRequest);
    assert.equal(result.ok, true);
    assert.equal(result.status, "saved");
    assert.equal(result.needsCredits, true);
    assert.equal(result.workflow.primary_media_id, result.mediaId);

    // Primary swap was executed once and NOT reverted
    assert.equal(primarySwaps.length, 1);
    assert.equal(primarySwaps[0].mediaId, result.mediaId);

    // Placeholder updated to status: "saved"
    assert.equal(updatedMedia.length, 1);
    assert.equal(updatedMedia[0].id, result.mediaId);
    assert.equal(updatedMedia[0].status, "saved");
  });

  it("marks new placeholder 'failed' (keeping is_primary = true) and throws 503 QUEUE_DISPATCH_FAILED on dispatch error", async () => {
    const { service, updatedMedia, primarySwaps } = createEditMocks({
      launchImpl: async () => {
        const err = new Error("Redis unavailable");
        err.code = "QUEUE_DISPATCH_FAILED";
        throw err;
      },
    });

    let caught = null;
    try {
      await service.requestImageEdit(baseEditRequest);
    } catch (err) {
      caught = err;
    }

    assert.ok(caught, "must throw on QUEUE_DISPATCH_FAILED");
    assert.equal(caught.statusCode, 503);
    assert.equal(caught.code, "QUEUE_DISPATCH_FAILED");
    assert.equal(caught.workflowId, "wf-edit-1");
    assert.ok(caught.mediaId);
    assert.deepEqual(caught.mediaIds, [caught.mediaId]);

    // Primary swap was executed once and NOT reverted
    assert.equal(primarySwaps.length, 1);
    assert.equal(primarySwaps[0].mediaId, caught.mediaId);

    // Placeholder updated to status: "failed"
    assert.equal(updatedMedia.length, 1);
    assert.equal(updatedMedia[0].id, caught.mediaId);
    assert.equal(updatedMedia[0].status, "failed");
  });

  it("strips parameters.prompt so client input cannot overwrite the deterministic edit prompt passed to modelValidator or executionEngine", async () => {
    const validatorInputs = [];
    const { service, createdMedia, launchCalls } = createEditMocks();
    const originalValidator = service.modelValidator;
    service.modelValidator = (model, input) => {
      validatorInputs.push({ model, input: { ...input } });
      return originalValidator(model, input);
    };

    const result = await service.requestImageEdit({
      ...baseEditRequest,
      parameters: {
        prompt: "malicious override prompt that must be stripped",
        resolution: "2k",
      },
    });

    assert.equal(result.ok, true);
    assert.equal(validatorInputs.length, 1);
    assert.equal(validatorInputs[0].input.prompt, baseEditRequest.prompt);
    assert.notEqual(validatorInputs[0].input.prompt, "malicious override prompt that must be stripped");

    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].input.prompt, baseEditRequest.prompt);
    assert.equal("prompt" in launchCalls[0].input.parameters, false);
    assert.equal(createdMedia[0].generation_config.prompt, baseEditRequest.prompt);
    assert.equal("prompt" in createdMedia[0].generation_config.parameters, false);
  });

  it("preserves is_primary = true across appendMediaToWorkflow -> completeMedia so getPrimaryMedia still returns the completed edit for chained edits", async () => {
    const wfId = "wf-chained-edit-regression-1";
    const originalMediaId = "media-chained-orig-1";
    const editMediaId = "media-chained-edit-2";
    const workflowMediaRepo = new WorkflowMediaRepository();
    const mediaStore = new Map();

    // Seed original primary media in the workflow
    mediaStore.set(originalMediaId, {
      id: originalMediaId,
      project_id: "proj-1",
      step_id: "image_generation",
      url: "https://cdn.example.com/orig.png",
      status: "success",
      width: 1024,
      height: 1024,
    });
    await workflowMediaRepo.linkMedia({
      workflowId: wfId,
      mediaId: originalMediaId,
      role: "output",
      is_primary: true,
    });

    const mockMediaRepo = {
      createMedia: async (m) => {
        const record = { ...m };
        mediaStore.set(record.id, record);
        return record;
      },
      findById: async (id) => mediaStore.get(id) || null,
      updateFields: async (id, patch) => {
        const next = { ...(mediaStore.get(id) || { id }), ...patch };
        mediaStore.set(id, next);
        return next;
      },
    };

    const mockDb = {
      media: mockMediaRepo,
      workflowMedia: workflowMediaRepo,
    };

    // 1. Append new edit placeholder and promote to is_primary = true
    await appendMediaToWorkflow(mockDb, {
      workflow_id: wfId,
      mediaData: {
        id: editMediaId,
        project_id: "proj-1",
        step_id: "image_relight",
        url: null,
        width: 1024,
        height: 1024,
        generation_config: {
          prompt: baseEditRequest.prompt,
          model: "nano_banana_2_1",
          edit_type: "relight",
          source_media_id: originalMediaId,
          edit_settings: baseEditRequest.editSettings,
        },
      },
      setAsPrimary: true,
      initialStatus: "processing",
    });

    const primaryBeforeComplete = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.equal(primaryBeforeComplete?.media_id, editMediaId);
    assert.equal(primaryBeforeComplete?.is_primary, true);

    // 2. Worker completes media via completeMedia({ workflowId, role: "output" })
    const completed = await completeMedia({
      mediaId: editMediaId,
      url: "https://cdn.example.com/relight-result.png",
      finalPrompt: "Enhanced relight prompt",
      workflowId: wfId,
      role: "output",
      mediaRepository: mockMediaRepo,
      workflowMediaRepository: workflowMediaRepo,
    });

    assert.equal(completed.status, "success");
    assert.equal(completed.url, "https://cdn.example.com/relight-result.png");

    const persisted = mediaStore.get(editMediaId);
    assert.equal(persisted.generation_config.source_media_id, originalMediaId);
    assert.equal(persisted.generation_config.edit_type, "relight");
    assert.deepEqual(persisted.generation_config.edit_settings, baseEditRequest.editSettings);
    assert.equal(persisted.generation_config.prompt_optimized, "Enhanced relight prompt");

    // 3. getPrimaryMedia(wfId) must STILL return the completed edit media with is_primary: true
    const primaryAfterComplete = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.ok(primaryAfterComplete, "getPrimaryMedia must NOT return null after completeMedia");
    assert.equal(primaryAfterComplete.media_id, editMediaId);
    assert.equal(primaryAfterComplete.is_primary, true);
  });

  it("falls back to failed primary's valid source_media_id on the same workflow without reverting is_primary", async () => {
    const validOriginal = {
      id: "media-orig-1",
      url: "https://cdn.example.com/workflows/wf-edit-1/orig.png",
      status: "success",
      role: "output",
      width: 1920,
      height: 1080,
      generation_config: { aspect_ratio: "16:9" },
    };
    const failedPrimary = {
      id: "media-failed-2",
      url: null,
      status: "failed",
      role: "output",
      is_primary: true,
      width: 1920,
      height: 1080,
      generation_config: {
        aspect_ratio: "16:9",
        source_media_id: "media-orig-1",
        edit_type: "relight",
      },
    };

    const { service, createdMedia, primarySwaps, launchCalls } = createEditMocks({
      primaryMedia: failedPrimary,
      workflowMediaList: [validOriginal, failedPrimary],
    });

    const result = await service.requestImageEdit(baseEditRequest);

    assert.equal(result.ok, true);
    assert.equal(result.status, "processing");
    assert.equal(result.sourceMediaId, "media-orig-1");
    assert.equal(createdMedia.length, 1);
    assert.equal(createdMedia[0].generation_config.source_media_id, "media-orig-1");
    assert.notEqual(createdMedia[0].generation_config.source_media_id, "media-failed-2");
    assert.equal(createdMedia[0].width, 1920);
    assert.equal(createdMedia[0].height, 1080);
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].input.source_image_url, validOriginal.url);
    assert.equal(launchCalls[0].input.source_media_id, "media-orig-1");
    assert.equal(primarySwaps.length, 1);
    assert.equal(primarySwaps[0].assetId || primarySwaps[0].workflowId, "wf-edit-1");
    assert.equal(primarySwaps[0].mediaId, result.mediaId);
  });

  it("falls back to latest completed non-reference media when failed primary lacks a valid in-workflow source_media_id", async () => {
    const olderSuccess = {
      id: "media-v1",
      url: "https://cdn.example.com/workflows/wf-edit-1/v1.png",
      status: "success",
      role: "original",
      width: 1024,
      height: 1024,
      generation_config: { aspect_ratio: "1:1" },
    };
    const newerSuccess = {
      id: "media-v2",
      url: "https://cdn.example.com/workflows/wf-edit-1/v2.png",
      status: "success",
      role: "output",
      width: 1280,
      height: 720,
      generation_config: { aspect_ratio: "16:9" },
    };
    const refAttachment = {
      id: "media-ref-attach",
      url: "https://cdn.example.com/workflows/wf-edit-1/ref.png",
      status: "success",
      role: "reference",
      width: 512,
      height: 512,
    };
    const failedPrimaryWithForeignSource = {
      id: "media-failed-3",
      url: null,
      status: "failed",
      role: "output",
      is_primary: true,
      generation_config: { source_media_id: "media-from-another-workflow" },
    };

    const { service, createdMedia, launchCalls } = createEditMocks({
      primaryMedia: failedPrimaryWithForeignSource,
      workflowMediaList: [olderSuccess, newerSuccess, refAttachment, failedPrimaryWithForeignSource],
    });

    const result = await service.requestImageEdit(baseEditRequest);

    assert.equal(result.ok, true);
    assert.equal(result.sourceMediaId, "media-v2");
    assert.equal(createdMedia[0].generation_config.source_media_id, "media-v2");
    assert.equal(createdMedia[0].width, 1280);
    assert.equal(createdMedia[0].height, 720);
    assert.equal(launchCalls[0].input.source_image_url, newerSuccess.url);
    assert.equal(launchCalls[0].input.source_media_id, "media-v2");
  });

  it("recovers after INSUFFICIENT_CREDITS (saved primary stays is_primary = true) on subsequent requestImageEdit", async () => {
    const wfId = "wf-recover-insufficient-credits-1";
    const origMediaId = "media-ic-orig-1";
    const workflowMediaRepo = new WorkflowMediaRepository();
    const mediaStore = new Map();

    mediaStore.set(origMediaId, {
      id: origMediaId,
      project_id: "proj-1",
      step_id: "image_generation",
      url: "https://cdn.example.com/workflows/wf-ic/orig.png",
      status: "success",
      width: 1024,
      height: 1024,
      generation_config: { aspect_ratio: "1:1" },
    });
    await workflowMediaRepo.linkMedia({
      workflowId: wfId,
      mediaId: origMediaId,
      role: "output",
      is_primary: true,
    });

    let shouldFailCredits = true;
    const launchCalls = [];
    const service = new GenerationRequestService({
      db: {
        workflows: {
          findById: async (id) => (id === wfId ? { id: wfId, project_id: "proj-1", user_id: "user-1" } : null),
        },
        trash: { getTrashedWorkflowIdSet: async () => new Set() },
        workflowMedia: workflowMediaRepo,
        media: {
          createMedia: async (m) => {
            const record = { ...m };
            mediaStore.set(record.id, record);
            return record;
          },
          findById: async (id) => mediaStore.get(id) || null,
          updateMedia: async (id, patch) => {
            const next = { ...(mediaStore.get(id) || { id }), ...patch };
            mediaStore.set(id, next);
            return next;
          },
        },
      },
      workflowDispatcher: {
        dispatch: async (args) => {
          launchCalls.push(args);
          if (shouldFailCredits) {
            const err = new Error("Not enough credits");
            err.code = "INSUFFICIENT_CREDITS";
            throw err;
          }
          return { jobId: "job-ic-retry-2", executionId: args.executionId, cost: { totalCredits: 13 } };
        },
      },
      folderService: {},
      assertOwns: async () => true,
      assertOwnsAny: async () => true,
    });

    // Call 1: hits INSUFFICIENT_CREDITS -> saved placeholder MUST remain is_primary = true
    const first = await service.requestImageEdit({ ...baseEditRequest, workflowId: wfId });
    assert.equal(first.status, "saved");
    assert.equal(first.needsCredits, true);
    const primaryAfterSaved = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.equal(primaryAfterSaved?.media_id, first.mediaId, "saved edit must stay is_primary = true");
    assert.equal(mediaStore.get(first.mediaId)?.status, "saved");
    assert.equal(mediaStore.get(first.mediaId)?.url, null);

    // Call 2: user tops up credits and retries edit on the same workflow -> must NOT throw 400 PRIMARY_MEDIA_INVALID
    shouldFailCredits = false;
    const second = await service.requestImageEdit({ ...baseEditRequest, workflowId: wfId });
    assert.equal(second.ok, true);
    assert.equal(second.status, "processing");
    assert.equal(second.sourceMediaId, origMediaId);
    assert.notEqual(second.mediaId, first.mediaId);
    assert.equal(mediaStore.get(second.mediaId)?.generation_config?.source_media_id, origMediaId);
    assert.equal(launchCalls[1].input.source_image_url, "https://cdn.example.com/workflows/wf-ic/orig.png");
    assert.equal(launchCalls[1].input.source_media_id, origMediaId);

    const primaryAfterRetry = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.equal(primaryAfterRetry?.media_id, second.mediaId, "new retry edit must now be promoted to is_primary = true");
  });

  it("recovers after failed edit (failed primary stays is_primary = true) on subsequent requestImageEdit", async () => {
    const wfId = "wf-recover-failed-edit-1";
    const origMediaId = "media-fail-orig-1";
    const workflowMediaRepo = new WorkflowMediaRepository();
    const mediaStore = new Map();

    mediaStore.set(origMediaId, {
      id: origMediaId,
      project_id: "proj-1",
      step_id: "image_generation",
      url: "https://cdn.example.com/workflows/wf-fail/orig.png",
      status: "success",
      width: 1024,
      height: 1536,
      generation_config: { aspect_ratio: "2:3" },
    });
    await workflowMediaRepo.linkMedia({
      workflowId: wfId,
      mediaId: origMediaId,
      role: "output",
      is_primary: true,
    });

    let shouldFailDispatch = true;
    const launchCalls = [];
    const service = new GenerationRequestService({
      db: {
        workflows: {
          findById: async (id) => (id === wfId ? { id: wfId, project_id: "proj-1", user_id: "user-1" } : null),
        },
        trash: { getTrashedWorkflowIdSet: async () => new Set() },
        workflowMedia: workflowMediaRepo,
        media: {
          createMedia: async (m) => {
            const record = { ...m };
            mediaStore.set(record.id, record);
            return record;
          },
          findById: async (id) => mediaStore.get(id) || null,
          updateMedia: async (id, patch) => {
            const next = { ...(mediaStore.get(id) || { id }), ...patch };
            mediaStore.set(id, next);
            return next;
          },
        },
      },
      workflowDispatcher: {
        dispatch: async (args) => {
          launchCalls.push(args);
          if (shouldFailDispatch) {
            const err = new Error("Redis unavailable");
            err.code = "QUEUE_DISPATCH_FAILED";
            throw err;
          }
          return { jobId: "job-fail-retry-2", executionId: args.executionId, cost: { totalCredits: 13 } };
        },
      },
      folderService: {},
      assertOwns: async () => true,
      assertOwnsAny: async () => true,
    });

    // Call 1: fails -> failed placeholder MUST remain is_primary = true
    let failedMediaId = null;
    await assert.rejects(
      () => service.requestImageEdit({ ...baseEditRequest, workflowId: wfId }),
      (err) => {
        assert.equal(err.statusCode, 503);
        assert.equal(err.code, "QUEUE_DISPATCH_FAILED");
        failedMediaId = err.mediaId;
        return true;
      }
    );
    assert.ok(failedMediaId);
    const primaryAfterFailure = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.equal(primaryAfterFailure?.media_id, failedMediaId, "failed edit must stay is_primary = true");
    assert.equal(mediaStore.get(failedMediaId)?.status, "failed");

    // Call 2: subsequent edit on the same workflow succeeds using origMediaId
    shouldFailDispatch = false;
    const recovered = await service.requestImageEdit({ ...baseEditRequest, workflowId: wfId });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, "processing");
    assert.equal(recovered.sourceMediaId, origMediaId);
    assert.equal(mediaStore.get(recovered.mediaId)?.generation_config?.source_media_id, origMediaId);
    assert.equal(launchCalls[1].input.source_image_url, "https://cdn.example.com/workflows/wf-fail/orig.png");
    assert.equal(launchCalls[1].input.source_media_id, origMediaId);

    const primaryAfterRecovery = await workflowMediaRepo.getPrimaryMedia(wfId);
    assert.equal(primaryAfterRecovery?.media_id, recovered.mediaId);
  });

  it("still throws 400 PRIMARY_MEDIA_INVALID when workflow has zero valid completed non-reference media", async () => {
    const failedOnlyPrimary = {
      id: "media-only-failed-1",
      url: null,
      status: "failed",
      role: "output",
      is_primary: true,
    };
    const savedRow = {
      id: "media-only-saved-2",
      url: null,
      status: "saved",
      role: "output",
    };
    const refOnlyRow = {
      id: "media-only-ref-3",
      url: "https://cdn.example.com/ref-only.png",
      status: "success",
      role: "reference",
    };

    const { service, createdMedia } = createEditMocks({
      primaryMedia: failedOnlyPrimary,
      workflowMediaList: [savedRow, refOnlyRow, failedOnlyPrimary],
    });

    await assert.rejects(
      () => service.requestImageEdit(baseEditRequest),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, "PRIMARY_MEDIA_INVALID");
        return true;
      }
    );
    assert.equal(createdMedia.length, 0);
  });
});

describe("POST /api/images/remove-background — Active fal.ai Models & Route Contract", () => {
  it("mounts POST /remove-background on imagesRouter, delegates default Bria RMBG 2.0 and BiRefNet v2, and enforces schema", async () => {
    const route = imagesRouter.stack.find((l) => l.route?.path === "/remove-background");
    assert.ok(route, "imagesRouter must mount /remove-background");
    assert.equal(route.route.methods.post, true);

    const wfId = "wf-rmbg-ctrl-1";
    const userId = "user-rmbg-ctrl-1";
    const harness = createControllerBackedEditService();

    const origRequestImageEdit = generationRequestService.requestImageEdit;
    const origFindById = db.workflows.findById;
    const origGetWorkflow = db.workflows.getWorkflow;
    const origFindByUser = db.projects.findByUser;

    try {
      generationRequestService.requestImageEdit = harness.service.requestImageEdit.bind(harness.service);
      db.workflows.findById = async (id) =>
        id === wfId ? { id: wfId, project_id: "proj-rmbg-1", user_id: userId } : null;
      db.workflows.getWorkflow = db.workflows.findById;
      db.projects.findByUser = async (uid, pid) =>
        uid === userId && pid === "proj-rmbg-1" ? [{ id: "proj-rmbg-1", user_id: userId }] : [];

      // 1. Default model resolves to bria_remove_background_2_0 via image-remove-background-v3
      const res1 = createMockRes();
      await removeImageBackground({ user: { id: userId }, body: { workflow_id: wfId } }, res1);
      assert.equal(res1.getStatus(), 200);
      assert.equal(harness.launchCalls[0].useCaseId, "image-remove-background-v3");
      assert.equal(harness.launchCalls[0].input.model, "bria_remove_background_2_0");
      assert.equal(harness.createdMedia[0].generation_config.edit_type, "remove_background");

      // 2. Explicit BiRefNet v2 model with parameters
      const res2 = createMockRes();
      await removeImageBackground(
        {
          user: { id: userId },
          body: {
            workflow_id: wfId,
            model: "birefnet_v2_remove_background",
            parameters: { variant: "Portrait", operating_resolution: "2048x2048", refine_foreground: true },
          },
        },
        res2
      );
      assert.equal(res2.getStatus(), 200);
      assert.equal(harness.launchCalls[1].input.model, "birefnet_v2_remove_background");
      assert.equal(harness.launchCalls[1].input.parameters.variant, "Portrait");

      // 2b. Explicit BEN v2 model
      const resBen = createMockRes();
      await removeImageBackground(
        { user: { id: userId }, body: { workflow_id: wfId, model: "ben_v2_remove_background" } },
        resBen
      );
      assert.equal(resBen.getStatus(), 200);
      assert.equal(harness.launchCalls[2].input.model, "ben_v2_remove_background");

      // 3. Supports guided prompt on Bria RMBG 2.0, rejects prompt on non-guided BiRefNet v2
      const resBriaPrompt = createMockRes();
      await removeImageBackground(
        { user: { id: userId }, body: { workflow_id: wfId, prompt: "only the chair" } },
        resBriaPrompt
      );
      assert.equal(resBriaPrompt.getStatus(), 200);
      assert.equal(harness.launchCalls[3].input.prompt, "only the chair");

      const resPrompt = createMockRes();
      await removeImageBackground(
        { user: { id: userId }, body: { workflow_id: wfId, model: "birefnet_v2_remove_background", prompt: "remove the chair" } },
        resPrompt
      );
      assert.equal(resPrompt.getStatus(), 400);
      assert.equal(resPrompt.getPayload().code, "PROMPT_NOT_SUPPORTED_FOR_MODEL");

      // 4. Rejects unsupported model (e.g. nano_banana_2_1)
      const resBadModel = createMockRes();
      await removeImageBackground({ user: { id: userId }, body: { workflow_id: wfId, model: "nano_banana_2_1" } }, resBadModel);
      assert.equal(resBadModel.getStatus(), 400);
      assert.equal(resBadModel.getPayload().code, "INVALID_MODEL");

      // 5. Rejects media_id directly
      const resBadMedia = createMockRes();
      await removeImageBackground({ user: { id: userId }, body: { workflow_id: wfId, media_id: "m-1" } }, resBadMedia);
      assert.equal(resBadMedia.getStatus(), 400);
      assert.equal(resBadMedia.getPayload().code, "MEDIA_ID_NOT_ALLOWED");
    } finally {
      generationRequestService.requestImageEdit = origRequestImageEdit;
      db.workflows.findById = origFindById;
      db.workflows.getWorkflow = origGetWorkflow;
      db.projects.findByUser = origFindByUser;
    }
  });

  it("GET /api/workflows/project-data/:project_id exposes fal.ai remove-background & Topaz models and excludes removed WaveSpeed models", async () => {
    const res = createMockRes();
    await getProjectData({ params: { project_id: "null" }, user: { id: "user-1" } }, res);
    assert.equal(res.getStatus(), 200);

    const models = res.getPayload()?.result?.data?.json?.modelConfig?.models || [];
    assert.equal(models.some((m) => m.key === "bria_remove_background_3_0"), false);
    assert.equal(models.some((m) => m.key === "bria_remove_background_guided"), false);
    assert.ok(models.some((m) => m.key === "nano_banana_2_1"));
    assert.ok(models.some((m) => m.key === "bria_remove_background_2_0" && m.pricing?.defaultCost === 3));
    assert.ok(models.some((m) => m.key === "birefnet_v2_remove_background" && m.pricing?.defaultCost === 2));
    assert.ok(models.some((m) => m.key === "ben_v2_remove_background" && m.pricing?.defaultCost === 3));
    assert.ok(models.some((m) => m.key === "topaz_upscale_image_precision" && m.pricing?.defaultCost === 6));
    assert.ok(models.some((m) => m.key === "topaz_upscale_image_generative" && m.pricing?.defaultCost === 10));
    assert.ok(models.some((m) => m.key === "topaz_upscale_image_creative" && m.pricing?.defaultCost === 10));
    assert.ok(models.some((m) => m.key === "topaz_upscale_video_precision" && m.pricing?.defaultCost === 25));
    assert.ok(models.some((m) => m.key === "topaz_upscale_video_generative" && m.pricing?.defaultCost === 40));
    assert.ok(models.some((m) => m.key === "topaz_upscale_video_creative" && m.pricing?.defaultCost === 40));
  });
});

describe("POST /api/images/edit — In-Place Image Edit (Workflow-Locked nano_banana_2_1 & Fixed Parameters)", () => {
  it("mounts POST /edit, locks model and parameters to image-edit-v3, enforces ownership, and delegates to image-edit-v3", async () => {
    const route = imagesRouter.stack.find((l) => l.route?.path === "/edit");
    assert.ok(route, "imagesRouter must mount /edit");
    assert.equal(route.route.methods.post, true);

    const wfId = "wf-edit-ctrl-1";
    const refWfId = "wf-ref-ctrl-2";
    const userId = "user-edit-ctrl-1";
    const harness = createControllerBackedEditService();

    const origRequestImageEdit = generationRequestService.requestImageEdit;
    const origFindById = db.workflows.findById;
    const origGetWorkflow = db.workflows.getWorkflow;
    const origFindByUser = db.projects.findByUser;

    try {
      generationRequestService.requestImageEdit = harness.service.requestImageEdit.bind(harness.service);
      db.workflows.findById = async (id) =>
        id === wfId || id === refWfId ? { id, project_id: "proj-edit-1", user_id: userId } : null;
      db.workflows.getWorkflow = db.workflows.findById;
      db.projects.findByUser = async (uid, pid) =>
        uid === userId && pid === "proj-edit-1" ? [{ id: "proj-edit-1", user_id: userId }] : [];

      // 1. Server-locked model (nano_banana_2_1) + prompt + references (omitted or empty parameters accepted)
      const res1 = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: {
            workflow_id: wfId,
            prompt: "Change the jacket to red leather",
            references: [refWfId],
            parameters: {},
          },
        },
        res1
      );
      assert.equal(res1.getStatus(), 200);
      assert.equal(harness.launchCalls[0].input.model, "nano_banana_2_1");
      assert.equal(harness.launchCalls[0].useCaseId, "image-edit-v3");
      assert.equal(harness.createdMedia[0].generation_config.edit_type, "edit");
      assert.equal(harness.createdMedia[0].step_id, "image_edit");
      assert.deepEqual(harness.launchCalls[0].input.references, [refWfId]);

      // 2. Rejects client-supplied model (server-locked to image-edit-v3 nano_banana_2_1)
      const resModelLocked = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, model: "gpt_image_2", prompt: "Add sunset glow" },
        },
        resModelLocked
      );
      assert.equal(resModelLocked.getStatus(), 400);
      assert.equal(resModelLocked.getPayload().code, "MODEL_LOCKED");

      // 3. Rejects non-empty client-supplied parameters (fixed in image-edit-v3 workflow definition)
      const resParamsLocked = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, prompt: "Add sunglasses", parameters: { resolution: "4k" } },
        },
        resParamsLocked
      );
      assert.equal(resParamsLocked.getStatus(), 400);
      assert.equal(resParamsLocked.getPayload().code, "PARAMETERS_LOCKED");

      // 4. Rejects missing prompt
      const resNoPrompt = createMockRes();
      await editImage({ user: { id: userId }, body: { workflow_id: wfId } }, resNoPrompt);
      assert.equal(resNoPrompt.getStatus(), 400);
      assert.equal(resNoPrompt.getPayload().code, "MISSING_PROMPT");

      // 5. Rejects raw URL in references
      const resRawRef = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, prompt: "Add hat", references: ["https://evil.com/x.png"] },
        },
        resRawRef
      );
      assert.equal(resRawRef.getStatus(), 400);
      assert.equal(resRawRef.getPayload().code, "DIRECT_URL_NOT_ALLOWED");

      // 6. Rejects media_id directly
      const resMediaId = createMockRes();
      await editImage(
        { user: { id: userId }, body: { workflow_id: wfId, media_id: "m-1", prompt: "Add hat" } },
        resMediaId
      );
      assert.equal(resMediaId.getStatus(), 400);
      assert.equal(resMediaId.getPayload().code, "MEDIA_ID_NOT_ALLOWED");

      // 7. Rejects raw URL in characters or elements
      const resBadCharUrl = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, prompt: "Add char", characters: ["https://evil.com/c.png"] },
        },
        resBadCharUrl
      );
      assert.equal(resBadCharUrl.getStatus(), 400);
      assert.equal(resBadCharUrl.getPayload().code, "DIRECT_URL_NOT_ALLOWED");

      const resBadElemUrl = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, prompt: "Add elem", elements: ["https://evil.com/e.png"] },
        },
        resBadElemUrl
      );
      assert.equal(resBadElemUrl.getStatus(), 400);
      assert.equal(resBadElemUrl.getPayload().code, "DIRECT_URL_NOT_ALLOWED");

      // 8. Rejects unowned inline <character:id> tag BEFORE creating placeholder or launching (no failed placeholder dirtied)
      const createdBeforeForeignInline = harness.createdMedia.length;
      const launchesBeforeForeignInline = harness.launchCalls.length;
      const resForeignInline = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: { workflow_id: wfId, prompt: "Place <character:foreign-char-999> in the scene" },
        },
        resForeignInline
      );
      assert.ok(resForeignInline.getStatus() === 403 || resForeignInline.getStatus() === 404);
      assert.equal(harness.createdMedia.length, createdBeforeForeignInline, "placeholder must NOT be created when inline tag ownership fails");
      assert.equal(harness.launchCalls.length, launchesBeforeForeignInline, "job must NOT be launched when inline tag ownership fails");
    } finally {
      generationRequestService.requestImageEdit = origRequestImageEdit;
      db.workflows.findById = origFindById;
      db.workflows.getWorkflow = origGetWorkflow;
      db.projects.findByUser = origFindByUser;
    }
  });

  it("enforces nano_banana_2_1 reference cap upfront on POST /api/images/edit (400 TOO_MANY_REFERENCES)", async () => {
    const wfId = "wf-edit-cap-1";
    const userId = "user-edit-cap-1";
    const harness = createControllerBackedEditService();

    const origRequestImageEdit = generationRequestService.requestImageEdit;
    const origFindById = db.workflows.findById;
    const origGetWorkflow = db.workflows.getWorkflow;
    const origFindByUser = db.projects.findByUser;

    try {
      generationRequestService.requestImageEdit = harness.service.requestImageEdit.bind(harness.service);
      db.workflows.findById = async (id) => ({ id, project_id: "proj-cap-1", user_id: userId });
      db.workflows.getWorkflow = db.workflows.findById;
      db.projects.findByUser = async (uid, pid) =>
        uid === userId && pid === "proj-cap-1" ? [{ id: "proj-cap-1", user_id: userId }] : [];

      // nano_banana_2_1 has images.max = 14 -> max 13 additional references (1 slot reserved for source image)
      const thirteenRefs = Array.from({ length: 13 }, (_, i) => `wf-ref-${i + 1}`);
      const resOk13 = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: {
            workflow_id: wfId,
            prompt: "Add all 13 references",
            references: [...thirteenRefs, wfId, thirteenRefs[0]], // duplicate + target wfId do not inflate count
          },
        },
        resOk13
      );
      assert.equal(resOk13.getStatus(), 200);
      assert.equal(harness.launchCalls.length, 1);

      // 14 additional references across references + characters + elements exceeds nano_banana_2_1 cap (13) -> 400
      const resTooManyNano = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: {
            workflow_id: wfId,
            prompt: "Add too many refs",
            references: Array.from({ length: 10 }, (_, i) => `wf-ref-${i + 1}`),
            characters: ["char-1", "char-2"],
            elements: ["elem-1", "elem-2"],
          },
        },
        resTooManyNano
      );
      assert.equal(resTooManyNano.getStatus(), 400);
      assert.equal(resTooManyNano.getPayload().code, "TOO_MANY_REFERENCES");
    } finally {
      generationRequestService.requestImageEdit = origRequestImageEdit;
      db.workflows.findById = origFindById;
      db.workflows.getWorkflow = origGetWorkflow;
      db.projects.findByUser = origFindByUser;
    }
  });

  it("forwards characters and elements from POST /api/images/edit through GenerationRequestService into imageEditV3 -> ResolveRefsNode", async () => {
    const wfId = "wf-edit-char-elem-1";
    const charId = "char-edit-1";
    const elemId = "elem-edit-1";
    const refWfId = "wf-edit-ref-2";
    const userId = "user-edit-ce-1";

    const origRequestImageEdit = generationRequestService.requestImageEdit;
    const origFindById = db.workflows.findById;
    const origGetWorkflow = db.workflows.getWorkflow;
    const origFindByUser = db.projects.findByUser;
    const origCharFind = db.characters.findByCharacterId;
    const origElemResolve = db.elements.resolveRecord;

    let launchedArgs = null;
    const service = new GenerationRequestService({
      db: {
        workflows: {
          findById: async (id) => (id === wfId ? { id: wfId, project_id: "proj-ce-1", user_id: userId } : null),
        },
        trash: { getTrashedWorkflowIdSet: async () => new Set() },
        workflowMedia: {
          getPrimaryMedia: async () => ({
            id: "media-src-ce-1",
            url: "https://cdn.example.com/workflows/wf-ce/primary.png",
            status: "success",
            width: 1024,
            height: 1024,
            generation_config: { aspect_ratio: "1:1" },
          }),
          linkMedia: async (l) => l,
          setPrimaryMedia: async (p) => p,
        },
        media: {
          createMedia: async (m) => m,
          updateMedia: async (id, patch) => ({ id, ...patch }),
        },
      },
      workflowDispatcher: {
        dispatch: async (args) => {
          launchedArgs = args;
          return { jobId: "job-ce-1", executionId: args.executionId, cost: { totalCredits: 13 } };
        },
      },
      folderService: {},
    });

    try {
      generationRequestService.requestImageEdit = service.requestImageEdit.bind(service);
      db.workflows.findById = async (id) =>
        [wfId, refWfId, charId, elemId].includes(id)
          ? { id, project_id: "proj-ce-1", user_id: userId }
          : null;
      db.workflows.getWorkflow = db.workflows.findById;
      db.projects.findByUser = async (uid, pid) =>
        uid === userId && pid === "proj-ce-1" ? [{ id: "proj-ce-1", user_id: userId }] : [];
      db.characters.findByCharacterId = async (id) =>
        id === charId ? { id: charId, workflow_id: charId, project_id: "proj-ce-1", user_id: userId } : null;
      db.elements.resolveRecord = async (id) =>
        id === elemId ? { id: elemId, workflow_id: elemId } : null;

      const res = createMockRes();
      await editImage(
        {
          user: { id: userId },
          body: {
            workflow_id: wfId,
            prompt: `Place <character:${charId}> holding <element:${elemId}> next to the lamp`,
            references: [refWfId],
            characters: [charId],
            elements: [elemId],
          },
        },
        res
      );

      assert.equal(res.getStatus(), 200);
      assert.ok(launchedArgs, "ExecutionEngine.launch must be called");
      assert.equal(launchedArgs.input.verify_ownership, false, "verified edit dispatch must set verify_ownership: false");
      assert.deepEqual(launchedArgs.input.references, [refWfId]);
      assert.deepEqual(launchedArgs.input.characters, [charId]);
      assert.deepEqual(launchedArgs.input.elements, [elemId]);

      // Execute full 4-node imageEditV3 DAG with the exact runtime input forwarded by requestImageEdit
      const executor = new WorkflowExecutor(createDefaultV3NodeRegistry());
      let capturedGenerateImages = null;
      let workerOwnershipCalls = 0;
      const execResult = await executor.execute({
        workflow: imageEditV3,
        input: launchedArgs.input,
        context: {
          userId,
          assertOwns: async () => {
            workerOwnershipCalls += 1;
            return true;
          },
          assertOwnsAny: async () => {
            workerOwnershipCalls += 1;
            return true;
          },
          getCharacterPromptContext: async ({ characterId }) => {
            if (characterId !== charId) throw new Error("Character not found");
            return {
              id: characterId,
              workflowId: characterId,
              name: "Nova",
              description: "Cyber courier",
              traits: { visor: "amber" },
              referenceMediaUrls: ["https://cdn.example.com/nova-sheet.png"],
            };
          },
          getElementPromptContext: async ({ elementIds }) => {
            if (!elementIds.includes(elemId)) throw new Error("Element not found");
            return {
              elements: [
                {
                  id: elemId,
                  workflowId: elemId,
                  name: "Plasma Lantern",
                  description: "Floating glass lantern",
                  guidelines: "Warm cyan glow",
                  referenceMediaUrls: ["https://cdn.example.com/lantern.png"],
                },
              ],
            };
          },
          getMediaUrls: async () => [],
          getWorkflowPrimaryMedia: async (id) =>
            id === refWfId
              ? { mediaId: "m-ref-wf-2", url: "https://cdn.example.com/ref-wf-2.png", status: "success" }
              : null,
          executeLLM: async () => ({
            text: "Edit @image1 adding @Nova with @Plasma Lantern",
            json: { is_safe: true, prompt: "Edit @image1 adding @Nova with @Plasma Lantern" },
          }),
          executeProvider: async (model, params) => {
            capturedGenerateImages = params.images;
            assert.equal(model, "nano_banana_2_1");
            assert.equal(params.resolution, "1k");
            assert.equal(params.thinking_level, "medium");
            assert.equal(params.output_count, 1);
            assert.equal(params.aspect_ratio, "1:1");
            return {
              assets: [{ url: "https://cdn.example.com/edit-ce-result.png" }],
              metadata: { model: "nano_banana_2_1", provider: "runway" },
            };
          },
          db: {
            media: {
              findById: async (id) => ({ id, workflow_id: wfId, status: "processing", generation_config: {} }),
              updateMedia: async (id, patch) => ({ id, ...patch }),
            },
            workflowMedia: {
              isMediaLinkedToWorkflow: async () => true,
              linkMedia: async (l) => l,
            },
          },
        },
      });

      assert.equal(execResult.status, "completed");
      assert.equal(workerOwnershipCalls, 0, "worker ResolveRefsNode must perform 0 duplicate ownership calls when verify_ownership: false");
      const resolved = execResult.nodeOutputs.resolve_refs;
      assert.equal(resolved.status, "success");
      assert.deepEqual(resolved.reference_urls, [
        "https://cdn.example.com/workflows/wf-ce/primary.png",
        "https://cdn.example.com/nova-sheet.png",
        "https://cdn.example.com/lantern.png",
        "https://cdn.example.com/ref-wf-2.png",
      ]);
      assert.deepEqual(capturedGenerateImages, resolved.reference_urls);
      assert.match(resolved.prepared_prompt, /@Nova/);
      assert.match(resolved.prepared_prompt, /@Plasma Lantern/);
      assert.ok(!resolved.prepared_prompt.includes(`<character:${charId}>`));
      assert.ok(!resolved.prepared_prompt.includes(`<element:${elemId}>`));
    } finally {
      generationRequestService.requestImageEdit = origRequestImageEdit;
      db.workflows.findById = origFindById;
      db.workflows.getWorkflow = origGetWorkflow;
      db.projects.findByUser = origFindByUser;
      db.characters.findByCharacterId = origCharFind;
      db.elements.resolveRecord = origElemResolve;
    }
  });

  it("getEditableImageModels() scopes to image_generation task and excludes ads_studio and image_layers models", () => {
    const editable = getEditableImageModels();
    const ids = new Set(editable.map((m) => m.id));

    assert.ok(editable.length > 0, "Expected at least one editable image_generation model");
    assert.ok(ids.has("nano_banana_2_1"), "Expected nano_banana_2_1 in editable image models");
    assert.equal(ids.has("ads_studio"), false, "ads_studio must be excluded from editable image models");
    assert.equal(ids.has("marketing_studio_image"), false, "marketing_studio_image must be excluded");
    assert.equal(ids.has("seedream_5_5_layers"), false, "seedream_5_5_layers must be excluded from editable image models");
    assert.equal(ids.has("seedream_5_pro_layers"), false, "seedream_5_pro_layers must be excluded");

    for (const model of editable) {
      assert.ok(model.tasks.includes("image_generation"), `Editable model "${model.id}" must belong to image_generation`);
      assert.ok(
        Boolean(model.parameters?.input_image || model.parameters?.images),
        `Editable model "${model.id}" must accept input_image or images`
      );
    }
  });
});
