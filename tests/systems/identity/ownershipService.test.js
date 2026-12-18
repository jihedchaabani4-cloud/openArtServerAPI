import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { charactersRouter, elementsRouter } from "#media/api";
import { v1NotFoundHandler, v1ErrorHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { db, characterService, elementService, workflowDispatcher, generationV1Service, createOwnershipResolvers } from "../../../src/container.js";
import { AppError } from "#shared";
import { rateLimitRedisConnection, redisConnection, workerRedisConnection } from "#shared/redis";
import { supabase } from "#shared/db/supabase.js";
import { generationsRouter } from "#generation/api";
import { assertOwns, assertOwnsAny, configureOwnershipResolvers } from "#identity/tools";

// ─── Source: characterAndElementOwnershipBoundary.test.js ───
{
// @covers POST /v1/characters/:id/generate-sheet
// @covers PATCH /v1/characters/:id
// @covers DELETE /v1/characters/:id
// @covers GET /v1/elements/:id
// @covers PATCH /v1/elements/:id
// @covers DELETE /v1/elements/:id
// @covers GET /v1/elements?project_id=...

describe("Character and Element Ownership Security & Boundary Tests (Task T2b)", () => {
  let server;
  let baseUrl;
  let origGetUser;

  // Stored state for test database doubles
  let mockCharacters;
  let mockElements;
  let mockWorkflows;
  let mockProjects;
  let mockMedia;

  let originalDbCharacters;
  let originalDbCharacterMedia;
  let originalDbElements;
  let originalDbElementMedia;
  let originalDbWorkflows;
  let originalDbProjects;
  let originalDbMedia;

  let workflowCreationCalls = [];
  let characterUpsertCalls = [];
  let mediaCreationCalls = [];
  let enqueueCalls = [];

  before(async () => {
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") return { data: { user: { id: "user-A" } }, error: null };
      if (token === "token-user-B") return { data: { user: { id: "user-B" } }, error: null };
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/characters", charactersRouter);
    app.use("/v1/elements", elementsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    await Promise.allSettled([
      rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
      redisConnection?.quit().catch(() => redisConnection?.disconnect()),
      workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
    ]);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    workflowCreationCalls = [];
    characterUpsertCalls = [];
    mediaCreationCalls = [];
    enqueueCalls = [];

    mockProjects = [
      { id: "proj-user-A", user_id: "user-A" },
      { id: "proj-user-B", user_id: "user-B" },
    ];

    mockWorkflows = [
      { id: "char-A-wf", project_id: "proj-user-A", user_id: "user-A", display_name: "Hero A" },
      { id: "elem-A-wf", project_id: "proj-user-A", user_id: "user-A", display_name: "Sword A" },
      { id: "elem-B-wf", project_id: "proj-user-B", user_id: "user-B", display_name: "Shield B" },
    ];

    mockCharacters = [
      {
        id: "char-user-A",
        workflow_id: "char-A-wf",
        project_id: "proj-user-A",
        user_id: "user-A",
        name: "Hero A",
        description: "User A's character",
      },
      {
        id: "char-user-B",
        project_id: "proj-user-B",
        user_id: "user-B",
        name: "Hero B",
        description: "User B's character",
      },
    ];

    mockElements = [
      {
        id: "elem-user-A",
        workflow_id: "elem-A-wf",
        project_id: "proj-user-A",
        user_id: "user-A",
        name: "Sword A",
        description: "User A's magical sword",
        element_type: "object",
      },
      {
        id: "elem-user-B",
        workflow_id: "elem-B-wf",
        project_id: "proj-user-B",
        user_id: "user-B",
        name: "Shield B",
        description: "User B's shield",
        element_type: "object",
      },
    ];

    mockMedia = [
      {
        id: "media-user-A",
        workflow_id: "char-A-wf",
        project_id: "proj-user-A",
        user_id: "user-A",
        url: "https://cdn.example.com/user-a-media.png",
      },
      {
        id: "media-user-B",
        workflow_id: "elem-B-wf",
        project_id: "proj-user-B",
        user_id: "user-B",
        url: "https://cdn.example.com/user-b-media.png",
      },
    ];

    // Back up original repo methods
    originalDbProjects = { ...db.projects };
    originalDbCharacters = { ...db.characters };
    originalDbCharacterMedia = { ...db.characterMedia };
    originalDbElements = { ...db.elements };
    originalDbElementMedia = { ...db.elementMedia };
    originalDbWorkflows = { ...db.assets };
    originalDbMedia = { ...db.media };

    // Set up mock repository doubles
    db.projects.findByUser = async (userId, projectId = null) => {
      return mockProjects.filter((p) => p.user_id === userId && (!projectId || p.id === projectId));
    };
    db.projects.findById = async (id) => mockProjects.find((p) => p.id === id) || null;

    db.assets.createAsset = async (data) => {
      workflowCreationCalls.push(data);
      const wf = { ...data, create_time: new Date().toISOString() };
      mockWorkflows.push(wf);
      return wf;
    };
    db.assets.findById = async (id) => mockWorkflows.find((w) => w.id === id) || null;
    db.assets.updateFields = async (id, fields) => {
      const wf = mockWorkflows.find((w) => w.id === id);
      if (wf) Object.assign(wf, fields);
      return wf || null;
    };
    db.assets.deleteById = async (id) => {
      const idx = mockWorkflows.findIndex((w) => w.id === id);
      if (idx !== -1) mockWorkflows.splice(idx, 1);
      return true;
    };

    db.characters.upsert = async (data) => {
      characterUpsertCalls.push(data);
      const char = { ...data };
      mockCharacters.push(char);
      return char;
    };
    db.characters.findByCharacterId = async (id) =>
      mockCharacters.find((c) => c.id === id || c.workflow_id === id) || null;
    db.characters.updateCharacterFields = async (id, fields) => {
      const char = mockCharacters.find((c) => c.id === id || c.workflow_id === id);
      if (char) Object.assign(char, fields);
      return char || null;
    };
    db.characters.deleteById = async (id) => {
      const idx = mockCharacters.findIndex((c) => c.id === id);
      if (idx !== -1) mockCharacters.splice(idx, 1);
      return true;
    };
    db.characterMedia.findByCharacter = async () => [];
    db.characterMedia.unlinkAndReapOrphan = async () => ({ unlinked: false, is_orphan: false });

    db.elements.resolveRecord = async (id) =>
      mockElements.find((e) => e.id === id || e.workflow_id === id) || null;
    db.elements.findById = async (id) => mockElements.find((e) => e.id === id) || null;
    db.elements.update = async (id, fields) => {
      const el = mockElements.find((e) => e.id === id);
      if (el) Object.assign(el, fields);
      return el || null;
    };
    db.elements.deleteById = async (id) => {
      const idx = mockElements.findIndex((e) => e.id === id);
      if (idx !== -1) mockElements.splice(idx, 1);
      return true;
    };
    db.elements.list = async ({ projectId }) => {
      const wfs = mockWorkflows.filter((w) => w.project_id === projectId).map((w) => w.id);
      return mockElements.filter((e) => wfs.includes(e.workflow_id));
    };
    db.elementMedia.findByElement = async () => [];
    db.elementMedia.unlinkAndReapOrphan = async () => ({ unlinked: false, is_orphan: false });

    if (db.media) {
      db.media.createMedia = async (data) => {
        mediaCreationCalls.push(data);
        return { id: "mock-media-id", ...data };
      };
      db.media.findByWorkflow = async (wfId) => mockMedia.filter((m) => m.workflow_id === wfId);
      db.media.findById = async (id) => mockMedia.find((m) => m.id === id) || null;
      db.media.findMediaByIdOrWorkflow = async (id) => mockMedia.find((m) => m.id === id || m.workflow_id === id) || null;
    }

    // Stub assetService delete on characterService if present
    if (characterService.assetService) {
      characterService.assetService.deleteAsset = async () => true;
    }
    if (characterService.generationService) {
      characterService.generationService.enqueueSheetGeneration = async (params) => {
        enqueueCalls.push(params);
        return {
          taskId: "mock-task-id",
          executionId: "mock-exec-id",
          status: "processing",
          needsCredits: false,
          message: "Initiated",
          placeholderMedia: { id: "media-placeholder-id", status: "processing" },
        };
      };
    }
  });

  afterEach(() => {
    Object.assign(db.projects, originalDbProjects);
    Object.assign(db.characters, originalDbCharacters);
    Object.assign(db.characterMedia, originalDbCharacterMedia);
    Object.assign(db.elements, originalDbElements);
    Object.assign(db.elementMedia, originalDbElementMedia);
    Object.assign(db.assets, originalDbWorkflows);
    if (originalDbMedia) Object.assign(db.media, originalDbMedia);
  });

  // ── CHARACTER TESTS ─────────────────────────────────────────────────────────

  it("TEST 1: Character Sheet: User B on User A's character returns 404 and prevents sheet generation", async () => {
    const res = await fetch(`${baseUrl}/v1/characters/char-user-A/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({ prompt: "Malicious modification" }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned character but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.match(body.error?.message, /not found/i);
    assert.strictEqual(mockCharacters[0].description, "User A's character", "Character must not be mutated");
  });

  it("TEST 2: Character Update: User B on User A's character returns 404 and prevents mutation", async () => {
    const res = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({ name: "Hacked Name", description: "Hacked description" }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned character update but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.strictEqual(mockCharacters[0].name, "Hero A", "Character name must not be changed");
    assert.strictEqual(mockCharacters[0].description, "User A's character", "Character desc must not be changed");
  });

  it("TEST 3: Character Delete: User B on User A's character returns 404 and prevents deletion", async () => {
    const res = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
      method: "DELETE",
      headers: {
        "Authorization": "Bearer token-user-B",
      },
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned character delete but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.strictEqual(mockCharacters.some((c) => c.id === "char-user-A"), true, "Character must not be deleted");
  });

  // ── ELEMENT TESTS ───────────────────────────────────────────────────────────

  it("TEST 4: Element Read: User B on User A's element returns 404", async () => {
    const res = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
      method: "GET",
      headers: {
        "Authorization": "Bearer token-user-B",
      },
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned element read but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
  });

  it("TEST 5: Element Update: User B on User A's element returns 404 and prevents mutation", async () => {
    const res = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({ name: "Hacked Sword", description: "Stolen sword" }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned element update but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.strictEqual(mockElements[0].name, "Sword A", "Element name must not be mutated");
    assert.strictEqual(mockElements[0].description, "User A's magical sword", "Element desc must not be mutated");
  });

  it("TEST 6: Element Delete: User B on User A's element returns 404 and prevents deletion", async () => {
    const res = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
      method: "DELETE",
      headers: {
        "Authorization": "Bearer token-user-B",
      },
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned element delete but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.strictEqual(mockElements.some((e) => e.id === "elem-user-A"), true, "Element must not be deleted");
  });

  it("TEST 7: Element List: User B on User A's project returns 404", async () => {
    const res = await fetch(`${baseUrl}/v1/elements?project_id=proj-user-A`, {
      method: "GET",
      headers: {
        "Authorization": "Bearer token-user-B",
      },
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned project element list but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
  });

  // ── LEGITIMATE OWNER TESTS ──────────────────────────────────────────────────

  it("TEST 8: Character & Element: Legitimate owner User A operations succeed", async () => {
    // 1. Owner updates character
    const updateRes = await fetch(`${baseUrl}/v1/characters/char-user-A`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({ name: "Hero A Updated" }),
    });
    assert.strictEqual(updateRes.status, 200);
    const updateBody = await updateRes.json();
    assert.strictEqual(updateBody.data?.name, "Hero A Updated");
    assert.strictEqual(mockCharacters[0].name, "Hero A Updated");

    // 2. Owner reads element
    const elemRes = await fetch(`${baseUrl}/v1/elements/elem-user-A`, {
      method: "GET",
      headers: {
        "Authorization": "Bearer token-user-A",
      },
    });
    assert.strictEqual(elemRes.status, 200);
    const elemBody = await elemRes.json();
    assert.strictEqual(elemBody.data?.id, "elem-user-A");
  });

  // ── NEW CHARACTER BOUNDARY OWNERSHIP TESTS (OWN-CHAR-1) ──────────────────────

  it("TEST 9 (OWN-CHAR-1): Character Create & Sheet Gen: User B using User A's media or character reference returns 404 with 0 side-effects", async () => {
    workflowCreationCalls = [];
    characterUpsertCalls = [];
    enqueueCalls = [];

    // Foreign sheet_media_id on POST /v1/characters
    const resCreate = await fetch(`${baseUrl}/v1/characters`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        project_id: "proj-user-B",
        name: "Malicious Hero",
        sheet_media_id: "media-user-A",
      }),
    });

    assert.strictEqual(resCreate.status, 404, `Expected HTTP 404 for unowned sheet_media_id but got ${resCreate.status}`);
    const createBody = await resCreate.json();
    assert.strictEqual(createBody.error?.type, "not_found_error");
    assert.strictEqual(workflowCreationCalls.length, 0, "No workflow container must be created on foreign media");
    assert.strictEqual(characterUpsertCalls.length, 0, "No character record must be created on foreign media");

    // Foreign character in references on POST /v1/characters/:id/generate-sheet
    const resSheet = await fetch(`${baseUrl}/v1/characters/char-user-B/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        prompt: "Stealing User A's character",
        references: ["char-user-A"],
      }),
    });

    assert.strictEqual(resSheet.status, 404, `Expected HTTP 404 for unowned reference character but got ${resSheet.status}`);
    const sheetBody = await resSheet.json();
    assert.strictEqual(sheetBody.error?.type, "not_found_error");
    assert.strictEqual(enqueueCalls.length, 0, "No generation job must be enqueued on foreign reference");
  });

  it("TEST 10 (OWN-CHAR-1): Character Sheet Gen: User B using User A's element or media in references returns 404", async () => {
    workflowCreationCalls = [];
    characterUpsertCalls = [];
    enqueueCalls = [];

    // Reference User A's element
    const resElem = await fetch(`${baseUrl}/v1/characters/char-user-B/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        prompt: "Stealing element",
        references: ["elem-user-A"],
      }),
    });

    assert.strictEqual(resElem.status, 404, `Expected HTTP 404 for unowned reference element but got ${resElem.status}`);
    assert.strictEqual(enqueueCalls.length, 0, "No sheet generation enqueued");

    // Reference User A's media
    const resMedia = await fetch(`${baseUrl}/v1/characters/char-user-B/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        prompt: "Stealing media",
        references: ["media-user-A"],
      }),
    });

    assert.strictEqual(resMedia.status, 404, `Expected HTTP 404 for unowned reference media but got ${resMedia.status}`);
    assert.strictEqual(enqueueCalls.length, 0, "No sheet generation enqueued");
  });

  it("TEST 11 (OWN-CHAR-1): Character Create: User B using User A's project_id returns 404", async () => {
    workflowCreationCalls = [];
    characterUpsertCalls = [];
    enqueueCalls = [];

    const res = await fetch(`${baseUrl}/v1/characters`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        project_id: "proj-user-A",
        name: "Hijack Project",
        description: "Hijacking User A's project",
      }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 for foreign project but got ${res.status}`);
    const body = await res.json();
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.strictEqual(workflowCreationCalls.length, 0);
    assert.strictEqual(characterUpsertCalls.length, 0);
  });

  it("TEST 12 (OWN-CHAR-1): Character Sheet Regen: Legitimate owner User A regenerating with foreign reference returns 404", async () => {
    enqueueCalls = [];

    const res = await fetch(`${baseUrl}/v1/characters/char-user-A/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({
        references: ["elem-user-B"],
      }),
    });

    assert.strictEqual(res.status, 404, `Expected HTTP 404 when regenerating sheet with foreign reference but got ${res.status}`);
    assert.strictEqual(enqueueCalls.length, 0, "No sheet generation job must be enqueued with unowned references");
  });

  it("TEST 13 (OWN-CHAR-1): Legitimate Owner: User A creates standalone character (201 sync) and triggers generate-sheet with owned references (202 async)", async () => {
    workflowCreationCalls = [];
    characterUpsertCalls = [];
    enqueueCalls = [];

    // 1. Pure sync CRUD creation via POST /v1/characters
    const resCreate = await fetch(`${baseUrl}/v1/characters`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({
        project_id: "proj-user-A",
        name: "Legit Hero A",
        description: "A legitimate character",
      }),
    });

    assert.strictEqual(resCreate.status, 201, `Expected HTTP 201 for legitimate owner but got ${resCreate.status}`);
    const createBody = await resCreate.json();
    assert.strictEqual(createBody.data?.name, "Legit Hero A");
    assert.strictEqual(workflowCreationCalls.length, 0, "Standalone character creation must NOT create any workflow row");
    assert.strictEqual(characterUpsertCalls.length, 1);
    assert.strictEqual(characterUpsertCalls[0].workflow_id, undefined, "Dropped workflow_id column must not be sent");
    assert.strictEqual(enqueueCalls.length, 0, "POST /v1/characters must NOT auto-enqueue AI generation");

    // 2. Explicit async sheet generation with owned reference
    const resGen = await fetch(`${baseUrl}/v1/characters/char-user-A/generate-sheet`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({
        prompt: "Turnaround sheet",
        references: ["char-user-A"],
      }),
    });

    assert.strictEqual(resGen.status, 202, `Expected HTTP 202 for sheet generation but got ${resGen.status}`);
    const genBody = await resGen.json();
    assert.strictEqual(genBody.data?.status, "queued");
    assert.strictEqual(enqueueCalls.length, 1);
    assert.deepStrictEqual(enqueueCalls[0].references, ["char-user-A"]);
  });
});
}

// ─── Source: projectOwnershipBoundary.test.js ───
{
describe("Project Ownership Security & Boundary Tests (Task T2a)", () => {
  let server;
  let baseUrl;
  let origGetUser;

  // Spies and original methods
  let originalFindByUser;
  let originalFindOwnedProject;
  let originalCreateAssetPlaceholder;
  let originalCreateGeneration;
  let originalReserveCredits;
  let originalLaunch;

  let placeholderCalls = [];
  let generationCreateCalls = [];
  let enqueueCalls = [];

  before(async () => {
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") return { data: { user: { id: "user-A" } }, error: null };
      if (token === "token-user-B") return { data: { user: { id: "user-B" } }, error: null };
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    const app = express();
    app.use(express.json());
    app.use("/v1/generations", generationsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    await Promise.allSettled([
      rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
      redisConnection?.quit().catch(() => redisConnection?.disconnect()),
      workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
    ]);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    originalFindByUser = db.projects?.findByUser;
    originalFindOwnedProject = db.projects?.findOwnedProject;
    originalCreateAssetPlaceholder = generationV1Service?.createPlaceholder;
    originalCreateGeneration = db.generations?.create;
    originalReserveCredits = generationV1Service?.reserveCredits;
    originalLaunch = workflowDispatcher?.dispatch;

    placeholderCalls = [];
    generationCreateCalls = [];
    enqueueCalls = [];

    // Mock project database table:
    // User A owns "proj-user-A"
    // User B owns "proj-user-B"
    if (db.projects) {
      db.projects.findByUser = async (userId, projectId = null) => {
        const owned = [];
        if (userId === "user-A") owned.push({ id: "proj-user-A", user_id: "user-A" });
        if (userId === "user-B") owned.push({ id: "proj-user-B", user_id: "user-B" });
        if (projectId) {
          return owned.filter((p) => p.id === projectId);
        }
        return owned;
      };
      db.projects.findOwnedProject = async (projectId, userId) => {
        const matches = await db.projects.findByUser(userId, projectId);
        return matches[0] || null;
      };
    }

    if (generationV1Service) {
      generationV1Service.createPlaceholder = async (params) => {
        placeholderCalls.push(params);
        return {
          asset_id: params.assetId || "asset-mock-1",
          workflow_id: params.assetId || "asset-mock-1",
          media_id: params.mediaId || "media-mock-1",
          version_number: 1,
          role: "output",
          source_type: "generation",
          media_type: params.mediaType || "image",
        };
      };
    }

    if (db.generations) {
      db.generations.create = async (row) => {
        generationCreateCalls.push(row);
        return { ...row, created_at: new Date().toISOString() };
      };
    }

    if (generationV1Service) {
      generationV1Service.reserveCredits = async ({ amount, referenceId }) => ({
        kind: "CHARGEABLE",
        status: "HELD",
        referenceId,
        amount,
      });
    }

    if (workflowDispatcher) {
      workflowDispatcher.dispatch = async (params) => {
        enqueueCalls.push(params);
        return {
          jobId: "mock-job-123",
          executionId: params.executionId,
          cost: { totalCredits: 10 },
        };
      };
    }
  });

  afterEach(() => {
    if (db.projects && originalFindByUser) db.projects.findByUser = originalFindByUser;
    if (db.projects && originalFindOwnedProject) db.projects.findOwnedProject = originalFindOwnedProject;
    if (generationV1Service && originalCreateAssetPlaceholder) generationV1Service.createPlaceholder = originalCreateAssetPlaceholder;
    if (db.generations && originalCreateGeneration) db.generations.create = originalCreateGeneration;
    if (generationV1Service && originalReserveCredits) generationV1Service.reserveCredits = originalReserveCredits;
    if (workflowDispatcher && originalLaunch) workflowDispatcher.dispatch = originalLaunch;
  });

  it("TEST 1: Image: User B using User A's projectId returns 404 and creates NO asset/media/generation/job", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        project_id: "proj-user-A", // BELONGS TO USER A!
        input: { prompt: "A beautiful sunrise in the mountains" },
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned project but got ${res.status}`);
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.match(body.error?.message || "", /not found/i);

    // Verify Invariants: NO resources created in DB, NO job enqueued
    assert.strictEqual(placeholderCalls.length, 0, "No asset/media placeholder must be created in User A's project");
    assert.strictEqual(generationCreateCalls.length, 0, "No generation row must be created in User A's project");
    assert.strictEqual(enqueueCalls.length, 0, "No useCase job must be enqueued");
  });

  it("TEST 2: Video: User B using User A's projectId returns 404 and creates NO asset/media/generation/job", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-B",
      },
      body: JSON.stringify({
        model: "seedance_2_5",
        project_id: "proj-user-A", // BELONGS TO USER A!
        input: { prompt: "A cinematic drone shot flying over a forest" },
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 404, `Expected HTTP 404 for unowned project but got ${res.status}`);
    assert.strictEqual(body.error?.type, "not_found_error");
    assert.match(body.error?.message || "", /not found/i);

    // Verify Invariants: NO resources created in DB, NO job enqueued
    assert.strictEqual(placeholderCalls.length, 0, "No video placeholder must be created in User A's project");
    assert.strictEqual(generationCreateCalls.length, 0, "No video generation must be created in User A's project");
    assert.strictEqual(enqueueCalls.length, 0, "No video useCase job must be enqueued");
  });

  it("TEST 3: Image: Legitimate project owner (User A) using proj-user-A succeeds with 202", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({
        model: "nano_banana_2_1",
        project_id: "proj-user-A", // BELONGS TO USER A!
        input: { prompt: "A majestic lion on a cliff" },
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 202, `Expected HTTP 202 for owned project but got ${res.status}: ${JSON.stringify(body)}`);
    assert.strictEqual(body.data?.status, "queued");
    assert.strictEqual(body.data?.project_id, "proj-user-A");
    assert.strictEqual(placeholderCalls.length, 1, "Placeholder must be created for legitimate owner");
    assert.strictEqual(generationCreateCalls.length, 1, "Generation must be recorded for legitimate owner");
    assert.strictEqual(enqueueCalls.length, 1, "UseCase must be enqueued for legitimate owner");
  });

  it("TEST 4: Video: Legitimate project owner (User A) using proj-user-A succeeds with 202", async () => {
    const res = await fetch(`${baseUrl}/v1/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer token-user-A",
      },
      body: JSON.stringify({
        model: "seedance_2_5",
        project_id: "proj-user-A", // BELONGS TO USER A!
        input: { prompt: "A running stream in a forest" },
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 202, `Expected HTTP 202 for owned project but got ${res.status}: ${JSON.stringify(body)}`);
    assert.strictEqual(body.data?.status, "queued");
    assert.strictEqual(body.data?.project_id, "proj-user-A");
    assert.strictEqual(placeholderCalls.length, 1, "Video placeholder must be created for legitimate owner");
    assert.strictEqual(generationCreateCalls.length, 1, "Video generation must be recorded for legitimate owner");
    assert.strictEqual(enqueueCalls.length, 1, "Video UseCase must be enqueued for legitimate owner");
  });
});
}

// ─── Source: workflowOwnershipNullProject.test.js ───
{
describe("Workflow Ownership with NULL Project User ID (Task F-T2)", () => {
  let origDbAssets;
  let origDbProjects;

  beforeEach(() => {
    origDbAssets = db.assets;
    origDbProjects = db.projects;
  });

  afterEach(() => {
    db.assets = origDbAssets;
    db.projects = origDbProjects;
  });

  it("User B receives 404 on workflow whose parent project has user_id NULL and workflow.user_id is NULL", async () => {
    // Workflow exists, but both workflow.user_id and parent project.user_id are NULL (e.g. unowned/legacy project)
    const nullOwnerWorkflow = {
      id: "wf-null-owner-123",
      project_id: "proj-null-owner-456",
      user_id: null,
      name: "Legacy Unowned Workflow",
    };

    db.assets = {
      ...db.assets,
      findById: async (id) => (id === nullOwnerWorkflow.id ? nullOwnerWorkflow : null),
    };

    // Neither User B nor any other user owns proj-null-owner-456
    db.projects = {
      ...db.projects,
      findByUser: async (userId, projectId) => {
        // Project in DB has user_id: null, so findByUser for user-B returns empty array
        return [];
      },
      findById: async (id) => {
        if (id === "proj-null-owner-456") {
          return { id: "proj-null-owner-456", user_id: null, name: "Unowned Project" };
        }
        return null;
      },
    };

    // User B tries to access unowned workflow -> must throw 404 AppError
    await assert.rejects(
      async () => {
        await assertOwns("workflow", "wf-null-owner-123", "user-B");
      },
      (err) => {
        assert(err instanceof AppError, "Expected err to be instance of AppError");
        assert.equal(err.statusCode, 404, "Cross-tenant / unowned access must yield 404");
        assert.match(err.message, /Workflow not found/i);
        return true;
      }
    );
  });

  it("Any authenticated user (including User A) gets 404 when workflow and project user_id are both NULL", async () => {
    const nullOwnerWorkflow = {
      id: "wf-null-owner-789",
      project_id: "proj-null-owner-789",
      user_id: null,
    };

    db.assets = {
      ...db.assets,
      findById: async (id) => (id === nullOwnerWorkflow.id ? nullOwnerWorkflow : null),
    };

    db.projects = {
      ...db.projects,
      findByUser: async () => [],
      findById: async () => ({ id: "proj-null-owner-789", user_id: null }),
    };

    await assert.rejects(
      async () => {
        await assertOwns("workflow", "wf-null-owner-789", "user-A");
      },
      (err) => {
        assert.equal(err.statusCode, 404);
        return true;
      }
    );
  });

  it("assertOwnsAny returns 404 for unowned workflow when checked across workflow and media types", async () => {
    const nullOwnerWorkflow = {
      id: "wf-null-owner-poly",
      project_id: "proj-null-poly",
      user_id: null,
    };

    db.assets = {
      ...db.assets,
      findById: async (id) => (id === nullOwnerWorkflow.id ? nullOwnerWorkflow : null),
    };

    db.projects = {
      ...db.projects,
      findByUser: async () => [],
    };

    await assert.rejects(
      async () => {
        await assertOwnsAny(["workflow", "media"], "wf-null-owner-poly", "user-B");
      },
      (err) => {
        assert.equal(err.statusCode, 404);
        return true;
      }
    );
  });

  it("Legitimate owner User A succeeds with 200/resolved record, while User B gets 404 on the same workflow", async () => {
    const ownedWorkflow = {
      id: "wf-user-A-valid",
      project_id: "proj-user-A-valid",
      user_id: "user-A",
      name: "User A Asset",
    };

    db.assets = {
      ...db.assets,
      findById: async (id) => (id === ownedWorkflow.id ? ownedWorkflow : null),
    };

    db.projects = {
      ...db.projects,
      findByUser: async (userId, projectId) => {
        if (userId === "user-A" && projectId === "proj-user-A-valid") {
          return [{ id: "proj-user-A-valid", user_id: "user-A" }];
        }
        return [];
      },
    };

    // User A succeeds
    const resolved = await assertOwns("workflow", "wf-user-A-valid", "user-A");
    assert.equal(resolved.id, "wf-user-A-valid");
    assert.equal(resolved.user_id, "user-A");

    // User B receives 404
    await assert.rejects(
      async () => {
        await assertOwns("workflow", "wf-user-A-valid", "user-B");
      },
      (err) => {
        assert.equal(err.statusCode, 404);
        return true;
      }
    );
  });
});
}

// ─── T2: Hardened Decoupled Ownership Resolvers (character, element, 3-table media) ───
{
describe("T2 Hardened Ownership Resolvers — Zero Workflow Fallback on Entities & 3-Table Media Ownership", () => {
  afterEach(() => {
    configureOwnershipResolvers(createOwnershipResolvers(db));
  });

  it("character resolver rejects unrelated user-owned workflows (no workflow fallback trap)", async () => {
    const mockDb = {
      projects: {
        findByUser: async (userId, projectId) =>
          userId === "alice" && projectId === "proj-alice" ? [{ id: "proj-alice", user_id: "alice" }] : [],
      },
      characters: {
        findByCharacterId: async (id) => {
          if (id === "char-alice") return { id: "char-alice", user_id: "alice", project_id: "proj-alice" };
          if (id === "char-by-proj") return { id: "char-by-proj", user_id: null, project_id: "proj-alice" };
          return null;
        },
      },
      assets: {
        findById: async (id) =>
          id === "wf-unrelated-alice" ? { id: "wf-unrelated-alice", user_id: "alice", project_id: "proj-alice" } : null,
      },
    };
    configureOwnershipResolvers(createOwnershipResolvers(mockDb));

    // Owned character by user_id and by project_id both pass
    const ownedDirect = await assertOwns("character", "char-alice", "alice");
    assert.equal(ownedDirect.id, "char-alice");
    const ownedViaProj = await assertOwns("character", "char-by-proj", "alice");
    assert.equal(ownedViaProj.id, "char-by-proj");

    // Unrelated user-owned workflow MUST NOT satisfy character ownership
    await assert.rejects(
      () => assertOwns("character", "wf-unrelated-alice", "alice"),
      (err) => err.statusCode === 404
    );
  });

  it("element resolver checks user_id AND project_id without workflow fallback", async () => {
    const mockDb = {
      projects: {
        findByUser: async (userId, projectId) =>
          userId === "alice" && projectId === "proj-alice" ? [{ id: "proj-alice", user_id: "alice" }] : [],
      },
      elements: {
        resolveRecord: async (id) => {
          if (id === "elem-proj-only") return { id: "elem-proj-only", user_id: null, project_id: "proj-alice" };
          if (id === "elem-wf-only") return { id: "elem-wf-only", user_id: null, project_id: null, workflow_id: "wf-alice" };
          return null;
        },
      },
      assets: {
        findById: async (id) =>
          id === "wf-alice" ? { id: "wf-alice", user_id: "alice", project_id: "proj-alice" } : null,
      },
    };
    configureOwnershipResolvers(createOwnershipResolvers(mockDb));

    // Element owned via project_id succeeds for Alice, 404 for Bob
    const owned = await assertOwns("element", "elem-proj-only", "alice");
    assert.equal(owned.id, "elem-proj-only");
    await assert.rejects(
      () => assertOwns("element", "elem-proj-only", "bob"),
      (err) => err.statusCode === 404
    );

    // Element without user_id or project_id MUST NOT fall back to workflows table
    await assert.rejects(
      () => assertOwns("element", "elem-wf-only", "alice"),
      (err) => err.statusCode === 404
    );
  });

  it("media resolver checks ALL links across workflow_media, character_media, and element_media (not just links[0])", async () => {
    const mockDb = {
      projects: {
        findByUser: async (userId, projectId) =>
          userId === "alice" && projectId === "proj-alice" ? [{ id: "proj-alice", user_id: "alice" }] : [],
      },
      media: {
        findById: async (id) => ({ id, user_id: null, project_id: null, url: `https://cdn.test/${id}.png` }),
      },
      workflowMedia: {
        findByMedia: async (id) =>
          id === "m-wf-second-link"
            ? [{ workflow_id: "wf-bob", media_id: id }, { workflow_id: "wf-alice", media_id: id }]
            : [],
      },
      workflows: {
        findById: async (id) => {
          if (id === "wf-bob") return { id: "wf-bob", user_id: "bob", project_id: "proj-bob" };
          if (id === "wf-alice") return { id: "wf-alice", user_id: "alice", project_id: "proj-alice" };
          return null;
        },
      },
      characterMedia: {
        findByMedia: async (id) =>
          id === "m-char-only"
            ? [{ character_id: "char-bob", media_id: id }, { character_id: "char-alice", media_id: id }]
            : [],
      },
      characters: {
        findByCharacterId: async (id) => {
          if (id === "char-bob") return { id: "char-bob", user_id: "bob", project_id: "proj-bob" };
          if (id === "char-alice") return { id: "char-alice", user_id: "alice", project_id: "proj-alice" };
          return null;
        },
      },
      elementMedia: {
        findByMedia: async (id) =>
          id === "m-elem-only"
            ? [{ element_id: "elem-bob", media_id: id }, { element_id: "elem-alice", media_id: id }]
            : [],
      },
      elements: {
        resolveRecord: async (id) => {
          if (id === "elem-bob") return { id: "elem-bob", user_id: "bob", project_id: "proj-bob" };
          if (id === "elem-alice") return { id: "elem-alice", user_id: null, project_id: "proj-alice" };
          return null;
        },
      },
    };
    configureOwnershipResolvers(createOwnershipResolvers(mockDb));

    // 1. Multi-link workflow_media where links[1] belongs to Alice
    assert.equal((await assertOwns("media", "m-wf-second-link", "alice")).id, "m-wf-second-link");
    await assert.rejects(() => assertOwns("media", "m-wf-second-link", "charlie"), (e) => e.statusCode === 404);

    // 2. Character-only media (links[1] belongs to Alice)
    assert.equal((await assertOwns("media", "m-char-only", "alice")).id, "m-char-only");
    await assert.rejects(() => assertOwns("media", "m-char-only", "charlie"), (e) => e.statusCode === 404);

    // 3. Element-only media (links[1] owned via project_id by Alice)
    assert.equal((await assertOwns("media", "m-elem-only", "alice")).id, "m-elem-only");
    await assert.rejects(() => assertOwns("media", "m-elem-only", "charlie"), (e) => e.statusCode === 404);
  });

  it("assertOwnsAny surfaces 500 for unregistered resource types instead of masking as 404", async () => {
    await assert.rejects(
      () => assertOwnsAny(["nonexistent_resource_type"], "id-1", "alice"),
      (err) => err.statusCode === 500 && /Unsupported resource type/i.test(err.message)
    );
  });
});
}
