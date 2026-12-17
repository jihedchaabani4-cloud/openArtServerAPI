import { describe, it, beforeEach, afterEach, before, after } from "node:test";
import assert from "node:assert/strict";
import { ProjectService, ProjectReadService, ProjectRepository } from "#workspace/tools";
import { projectsRouter } from "#workspace/api";
import {
    listProjects,
    createProject,
    getProject,
    updateProject,
    deleteProject,
} from "../../../src/systems/workspace/internal/controllers/projectsController.js";
import { MediaConflictError } from "#media/tools";
import { projectService, db } from "../../../src/container.js";
import { v1ErrorHandler, v1NotFoundHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { AppError, encodeCursor } from "#shared";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";
import express from "express";
import http from "node:http";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";

// ─── Source: projectServiceAndRepository.test.js ───
{
describe("Slice B: ProjectService & Repository isolation", () => {
    it("ProjectService.listUserProjects delegates to projectRepo and maps name/thumbnail", async () => {
        const mockProjects = [
            { id: "p1", project_name: "Project One", user_id: "u1", media: [{ url: "https://cdn.example.com/thumb.png" }] },
            { id: "p2", project_name: "Project Two", user_id: "u1", media: [] },
        ];
        const mockRepo = {
            findProjectsWithThumbnails: async (userId) => {
                assert.equal(userId, "u1");
                return mockProjects;
            },
        };
        const service = new ProjectService({ projectRepo: mockRepo });
        const result = await service.listUserProjects("u1");

        assert.equal(result.length, 2);
        assert.equal(result[0].name, "Project One");
        assert.equal(result[0].thumbnail_url, "https://cdn.example.com/thumb.png");
        assert.equal(result[1].name, "Project Two");
        assert.equal(result[1].thumbnail_url, null);
    });

    it("ProjectService.createProject generates default name if none supplied and inserts via repo", async () => {
        let insertedPayload = null;
        const mockRepo = {
            insertProject: async ({ projectName, userId }) => {
                insertedPayload = { projectName, userId };
                return { id: "p-new", project_name: projectName, user_id: userId };
            },
        };
        const service = new ProjectService({ projectRepo: mockRepo });
        const result = await service.createProject({ userId: "u1" });

        assert.ok(insertedPayload);
        assert.equal(insertedPayload.userId, "u1");
        assert.equal(insertedPayload.projectName, "Untitled Project");
        assert.deepEqual(result, {
            id: "p-new",
            name: "Untitled Project",
            is_default: false,
            thumbnail_url: null,
            created_at: null,
        });
    });

    it("ProjectService.createProject validates name length 1..100", async () => {
        const mockRepo = {
            insertProject: async () => assert.fail("Should not insert invalid name"),
        };
        const service = new ProjectService({ projectRepo: mockRepo });

        await assert.rejects(
            () => service.createProject({ userId: "u1", name: "   " }),
            (err) => err.statusCode === 400 && err.code === "invalid_parameter"
        );
        await assert.rejects(
            () => service.createProject({ userId: "u1", name: "a".repeat(101) }),
            (err) => err.statusCode === 400 && err.code === "invalid_parameter"
        );
    });

    it("ProjectService.ensureDefaultProject & resolveProjectId enforce default/folder/UUID precedence", async () => {
        const DEFAULT_ID = "00000000-0000-0000-0000-000000000099";
        const OWNED_ID = "00000000-0000-0000-0000-000000000001";
        const FOLDER_ID = "00000000-0000-0000-0000-000000000050";

        let ensureCalls = 0;
        const service = new ProjectService({
            projectRepo: {
                ensureDefaultProject: async (uid) => {
                    ensureCalls += 1;
                    return { id: DEFAULT_ID, user_id: uid, project_name: "Default", is_default: true, create_time: "2026-12-17T00:00:00Z" };
                },
                findOwnedProject: async (pid, uid) =>
                    pid === OWNED_ID && uid === "u1"
                        ? { id: OWNED_ID, user_id: "u1", project_name: "Owned", is_default: false }
                        : null,
            },
            folderRepo: {
                findOwned: async (fid, uid) =>
                    fid === FOLDER_ID && uid === "u1"
                        ? { id: FOLDER_ID, user_id: "u1", project_id: OWNED_ID }
                        : null,
            },
        });

        // 1. Omitted -> default project
        assert.equal(await service.resolveProjectId({ userId: "u1" }), DEFAULT_ID);
        // 2. "default" -> default project
        assert.equal(await service.resolveProjectId({ userId: "u1", projectId: "default" }), DEFAULT_ID);
        assert.equal(ensureCalls, 2);
        // 3. Explicit owned UUID -> returns UUID
        assert.equal(await service.resolveProjectId({ userId: "u1", projectId: OWNED_ID }), OWNED_ID);
        // 4. Foreign UUID -> 404
        await assert.rejects(
            () => service.resolveProjectId({ userId: "u1", projectId: "00000000-0000-0000-0000-000000000002" }),
            (err) => err.statusCode === 404
        );
        // 5. Folder inference when projectId omitted
        assert.equal(await service.resolveProjectId({ userId: "u1", folderId: FOLDER_ID }), OWNED_ID);
        // 6. Foreign folder -> 404
        await assert.rejects(
            () => service.resolveProjectId({ userId: "u1", folderId: "00000000-0000-0000-0000-000000000051" }),
            (err) => err.statusCode === 404
        );
    });

    it("ProjectService.deleteProject rejects default project with 409 default_project_protected", async () => {
        let deleted = false;
        const service = new ProjectService({
            projectRepo: {
                findOwnedProject: async (id, userId) => ({
                    id,
                    user_id: userId,
                    project_name: "Default",
                    is_default: true,
                }),
                deleteOwnedProject: async () => {
                    deleted = true;
                },
            },
        });

        await assert.rejects(
            () => service.deleteProject({ projectId: "p-default", userId: "u1" }),
            (err) =>
                err.statusCode === 409 &&
                err.code === "default_project_protected" &&
                err.message === "The default project cannot be deleted."
        );
        await assert.rejects(
            () => service.deleteProject({ projectId: "default", userId: "u1" }),
            (err) => err.statusCode === 409 && err.code === "default_project_protected"
        );
        assert.equal(deleted, false);
    });

    it("ProjectService.updateProject enforces ownership and throws 404 for foreign access", async () => {
        const mockRepo = {
            findOwnedProject: async (id, userId) => null, // foreign or missing
            updateProjectName: async () => assert.fail("Should not reach update"),
        };
        const service = new ProjectService({ projectRepo: mockRepo });

        await assert.rejects(
            async () => service.updateProject({ id: "p-foreign", userId: "u1", name: "Hacked" }),
            (err) => {
                assert.equal(err.statusCode, 404);
                assert.match(err.message, /not found/i);
                return true;
            }
        );
    });

    it("ProjectService.deleteProject enforces ownership and throws 404 for foreign access", async () => {
        const mockRepo = {
            findOwnedProject: async (id, userId) => null,
            deleteOwnedProject: async () => assert.fail("Should not reach delete"),
        };
        const service = new ProjectService({ projectRepo: mockRepo });

        await assert.rejects(
            async () => service.deleteProject({ id: "p-foreign", userId: "u1" }),
            (err) => {
                assert.equal(err.statusCode, 404);
                assert.match(err.message, /not found/i);
                return true;
            }
        );
    });

    it("ProjectService.deleteProject rejects with 409 MEDIA_PROCESSING when project has in-flight media (hasInFlightMediaByProjectId & findByProjectAll)", async () => {
        let deleted = false;
        const mockRepo = {
            findOwnedProject: async (id, userId) => ({ id, user_id: userId, project_name: "Active Project" }),
            deleteOwnedProject: async () => {
                deleted = true;
                return true;
            },
        };

        // 1. Primary path: mediaRepo.hasInFlightMediaByProjectId returns true
        const servicePrimary = new ProjectService({
            projectRepo: mockRepo,
            mediaRepo: {
                hasInFlightMediaByProjectId: async (projectId) => projectId === "p-busy",
            },
        });

        await assert.rejects(
            async () => servicePrimary.deleteProject({ id: "p-busy", userId: "u1" }),
            (err) => {
                assert.ok(err instanceof MediaConflictError);
                assert.equal(err.statusCode, 409);
                assert.equal(err.errorCode, "MEDIA_PROCESSING");
                return true;
            }
        );
        assert.equal(deleted, false, "deleteOwnedProject must not be called when media is processing");

        // 2. Fallback path: mediaRepo.findByProjectAll returns processing/pending media
        const serviceFallback = new ProjectService({
            projectRepo: mockRepo,
            mediaRepo: {
                findByProjectAll: async () => [{ id: "m-1", status: "pending" }],
            },
        });

        await assert.rejects(
            async () => serviceFallback.deleteProject({ id: "p-busy", userId: "u1" }),
            (err) => err.statusCode === 409 && err.errorCode === "MEDIA_PROCESSING"
        );
        assert.equal(deleted, false);

        // 3. Allowed when project has only failed or completed media
        const serviceClean = new ProjectService({
            projectRepo: mockRepo,
            mediaRepo: {
                hasInFlightMediaByProjectId: async () => false,
            },
        });
        const res = await serviceClean.deleteProject({ id: "p-clean", userId: "u1" });
        assert.deepEqual(res, { id: "p-clean", deleted: true });
        assert.equal(deleted, true);
    });

    it("ProjectReadService.getProjectData queries strictly through injected db repositories", async () => {
        let queriedProjects = false;
        let queriedMedia = false;
        let queriedElements = false;
        let queriedCharacters = false;
        let queriedWorkflowMedia = false;

        const mockDb = {
            projects: {
                findById: async (id) => {
                    queriedProjects = true;
                    return { id, project_name: "Repo Clean Project", user_id: "user-1" };
                },
            },
            assets: {
                findByProject: async () => [
                    { id: "wf-1", display_name: "Workflow 1", create_time: "2026-01-01T00:00:00Z", workflow_type: "GENERATION" },
                ],
            },
            media: {
                findByProjectAll: async (projectId) => {
                    queriedMedia = true;
                    return [];
                },
            },
            elements: {
                findByWorkflowIds: async (ids) => {
                    queriedElements = true;
                    return [];
                },
            },
            characters: {
                findByProjectOrWorkflowIds: async ({ projectId, workflowIds }) => {
                    queriedCharacters = true;
                    return [];
                },
            },
            assetMedia: {
                findRelationsByAssetIds: async (ids) => {
                    queriedWorkflowMedia = true;
                    return [];
                },
            },
        };

        const readService = new ProjectReadService({ db: mockDb });
        const data = await readService.getProjectData({ projectId: "proj-1", userId: "user-1" });

        assert.ok(queriedProjects, "Must query projects repository");
        assert.ok(queriedMedia, "Must query media repository");
        assert.ok(queriedElements, "Must query elements repository");
        assert.ok(queriedCharacters, "Must query characters repository");
        assert.ok(queriedWorkflowMedia, "Must query workflowMedia repository");
        assert.equal(data.projectName, "Repo Clean Project");
    });
});
}

// ─── Source: projectRepositoryMostRecent.test.js ───
{
process.env.NODE_ENV = "test";


/**
 * Minimal fake of the Supabase query builder at the repository's client()
 * seam. Records the shape of the query (ordering/limit) and resolves the
 * terminal call with the configured result.
 */
function makeRepo({ result, error, onOrder } = {}) {
    const repo = new ProjectRepository();
    const builder = {};
    builder.select = () => builder;
    builder.eq = () => builder;
    builder.order = (column, opts) => {
        if (onOrder) onOrder(column, opts);
        return builder;
    };
    builder.limit = () => builder;
    builder.maybeSingle = async () => ({ data: result ?? null, error: error || null });
    repo.client = () => ({ from: () => builder });
    return repo;
}

describe("ProjectRepository.findMostRecentForUser", () => {
    it("queries the most recent project explicitly by create_time descending", async () => {
        let recorded;
        const repo = makeRepo({
            result: { id: "p-latest-2", user_id: "u1" },
            onOrder: (column, opts) => {
                recorded = { column, opts };
            },
        });

        const project = await repo.findMostRecentForUser("u1");

        assert.equal(project.id, "p-latest-2");
        assert.deepEqual(recorded, { column: "create_time", opts: { ascending: false } });
    });

    it("returns null when the user has no projects", async () => {
        const repo = makeRepo({ result: null });
        assert.equal(await repo.findMostRecentForUser("u1"), null);
    });

    it("propagates repository errors to the caller", async () => {
        const repo = makeRepo({ error: new Error("supabase unavailable") });
        await assert.rejects(
            async () => repo.findMostRecentForUser("u1"),
            /supabase unavailable/
        );
    });
});
}

// ─── Source: projectsController.test.js ───
{
describe("projectsController unit tests (/v1)", () => {
    let originalListProjects;
    let originalGetProject;
    let originalCreateProject;
    let originalUpdateProject;
    let originalDeleteProject;

    const UUID_1 = "00000000-0000-0000-0000-000000000001";

    beforeEach(() => {
        originalListProjects = projectService.listProjects;
        originalGetProject = projectService.getProject;
        originalCreateProject = projectService.createProject;
        originalUpdateProject = projectService.updateProject;
        originalDeleteProject = projectService.deleteProject;
    });

    afterEach(() => {
        projectService.listProjects = originalListProjects;
        projectService.getProject = originalGetProject;
        projectService.createProject = originalCreateProject;
        projectService.updateProject = originalUpdateProject;
        projectService.deleteProject = originalDeleteProject;
    });

    function makeRes() {
        const res = {
            statusCode: 200,
            body: null,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(payload) {
                this.body = payload;
                return this;
            },
        };
        return res;
    }

    it("listProjects calls projectService.listProjects and returns { data, meta }", async () => {
        projectService.listProjects = async ({ userId, limit, cursor }) => {
            assert.equal(userId, "user-abc");
            assert.equal(limit, "10");
            assert.equal(cursor, undefined);
            return {
                data: [{ id: UUID_1, name: "P1", is_default: false, thumbnail_url: "http://example.com/1.png", created_at: "2026-12-17T00:00:00Z" }],
                meta: { limit: 10, has_more: false, next_cursor: null },
            };
        };

        const res = makeRes();
        await listProjects({ user: { id: "user-abc" }, query: { limit: "10" } }, res, assert.fail);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, {
            data: [{ id: UUID_1, name: "P1", is_default: false, thumbnail_url: "http://example.com/1.png", created_at: "2026-12-17T00:00:00Z" }],
            meta: { limit: 10, has_more: false, next_cursor: null },
        });
    });

    it("createProject returns 201 { data } and passes validated name/userId", async () => {
        let calledWith = null;
        projectService.createProject = async (args) => {
            calledWith = args;
            return { id: UUID_1, name: args.name, is_default: false, thumbnail_url: null, created_at: "2026-12-17T00:00:00Z" };
        };

        const res = makeRes();
        await createProject({ user: { id: "user-abc" }, body: { name: "My New Canvas" } }, res, assert.fail);
        assert.deepEqual(calledWith, { userId: "user-abc", name: "My New Canvas" });
        assert.equal(res.statusCode, 201);
        assert.equal(res.body.data.id, UUID_1);
    });

    it("getProject supports 'default' alias and returns 200 { data }", async () => {
        projectService.getProject = async ({ id, userId }) => {
            assert.equal(id, "default");
            assert.equal(userId, "user-abc");
            return { id: UUID_1, name: "Default", is_default: true, thumbnail_url: null, created_at: "2026-12-17T00:00:00Z" };
        };

        const res = makeRes();
        await getProject({ params: { id: "default" }, user: { id: "user-abc" } }, res, assert.fail);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.data.is_default, true);
    });

    it("updateProject forwards 404 AppError to next(err)", async () => {
        const err404 = new AppError("Project not found", 404);
        projectService.updateProject = async () => {
            throw err404;
        };

        let forwarded = null;
        await updateProject(
            { params: { id: UUID_1 }, user: { id: "user-abc" }, body: { name: "Renamed" } },
            makeRes(),
            (err) => { forwarded = err; }
        );
        assert.equal(forwarded, err404);
    });

    it("deleteProject returns 200 { data: { id, deleted: true } }", async () => {
        let deletedId = null;
        projectService.deleteProject = async ({ projectId }) => {
            deletedId = projectId;
            return { id: projectId, deleted: true };
        };

        const res = makeRes();
        await deleteProject({ params: { id: UUID_1 }, user: { id: "user-abc" } }, res, assert.fail);
        assert.equal(deletedId, UUID_1);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { data: { id: UUID_1, deleted: true } });
    });
});
}

// ─── Source: projectCascadeFoldersBoundary.test.js ───
{
process.env.NODE_ENV = "test";

describe("Project Deletion with Folders Boundary & Cascade (7.7 & Acceptance Check 7)", () => {
  let server;
  let baseUrl;
  let origGetUser;
  let origFrom;
  let origAdminFrom;

  let projects = [];
  let folders = [];
  let workflows = [];
  let media = [];

  before(async () => {
    origGetUser = supabase.auth.getUser;
    supabase.auth.getUser = async (token) => {
      if (token === "token-user-A") return { data: { user: { id: "user-A" } }, error: null };
      if (token === "token-user-B") return { data: { user: { id: "user-B" } }, error: null };
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    origFrom = supabase.from;
    origAdminFrom = supabaseAdmin.from;
    const mockFrom = (table) => {
      if (table === "media") {
        return {
          select: () => ({
            eq: (col, val) => ({
              in: (inCol, inVals) => ({
                limit: async (n) => {
                  const matched = media
                    .filter((m) => m[col] === val && inVals.includes(m[inCol]))
                    .slice(0, n);
                  return { data: matched, error: null };
                },
              }),
            }),
          }),
        };
      }
      if (table === "project") {
        return {
          select: () => ({
            eq: (col, val) => ({
              single: async () => {
                const p = projects.find((item) => item[col] === val);
                if (!p) return { data: null, error: { message: "Not found" } };
                return { data: p, error: null };
              },
            }),
          }),
          delete: () => ({
            eq: (col1, val1) => ({
              eq: async (col2, val2) => {
                const idx = projects.findIndex((p) => p[col1] === val1 && p[col2] === val2);
                if (idx === -1) {
                  return { error: { message: "Not found" } };
                }
                const deletedProject = projects.splice(idx, 1)[0];
                // Simulate DB CASCADE deletion on child folders and workflows
                folders = folders.filter((f) => f.project_id !== deletedProject.id);
                workflows = workflows.filter((w) => w.project_id !== deletedProject.id);
                return { error: null };
              },
            }),
          }),
        };
      }
      return origFrom?.(table);
    };
    supabase.from = mockFrom;
    supabaseAdmin.from = mockFrom;

    const app = express();
    app.use(express.json());
    app.use("/v1/projects", projectsRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    supabase.from = origFrom;
    supabaseAdmin.from = origAdminFrom;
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
    projects = [
      { id: "00000000-0000-0000-0000-000000000001", user_id: "user-A", project_name: "User A Project", is_default: false, create_time: "2026-12-01T10:00:00.000Z" },
      { id: "00000000-0000-0000-0000-000000000002", user_id: "user-B", project_name: "User B Project", is_default: false, create_time: "2026-12-01T11:00:00.000Z" },
      { id: "00000000-0000-0000-0000-000000000099", user_id: "user-A", project_name: "Default", is_default: true, create_time: "2026-12-01T09:00:00.000Z" },
    ];
    folders = [
      {
        id: "00000000-0000-0000-0000-000000000010",
        project_id: "00000000-0000-0000-0000-000000000001",
        user_id: "user-A",
        name: "Scene 1",
      },
      {
        id: "00000000-0000-0000-0000-000000000011",
        project_id: "00000000-0000-0000-0000-000000000001",
        user_id: "user-A",
        name: "Scene 2",
      },
    ];
    workflows = [
      {
        id: "00000000-0000-0000-0000-000000000020",
        project_id: "00000000-0000-0000-0000-000000000001",
        user_id: "user-A",
        folder_id: "00000000-0000-0000-0000-000000000010",
      },
    ];
    media = [];
  });

  it("deleting a project with child folders succeeds and cleans up folder records without error", async () => {
    const res = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token-user-A" },
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { data: { id: "00000000-0000-0000-0000-000000000001", deleted: true } });

    // Verify project deleted and child folders/workflows cascaded
    assert.equal(projects.some((p) => p.id === "00000000-0000-0000-0000-000000000001"), false);
    assert.equal(folders.filter((f) => f.project_id === "00000000-0000-0000-0000-000000000001").length, 0);
    assert.equal(workflows.filter((w) => w.project_id === "00000000-0000-0000-0000-000000000001").length, 0);
  });

  it("DELETE /v1/projects/:id returns 409 default_project_protected for default project", async () => {
    const res = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000099`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token-user-A" },
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error.type, "conflict_error");
    assert.equal(body.error.code, "default_project_protected");
    assert.equal(body.error.message, "The default project cannot be deleted.");
    assert.equal(projects.some((p) => p.id === "00000000-0000-0000-0000-000000000099"), true);
  });

  it("foreign user cannot delete another user's project that contains folders (returns 404)", async () => {
    const res = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token-user-B" },
    });

    assert.equal(res.status, 404);
    assert.equal(projects.some((p) => p.id === "00000000-0000-0000-0000-000000000001"), true);
  });

  it("DELETE /v1/projects/:id returns 409 media_processing and leaves project intact when project has processing or pending media", async () => {
    media = [
      {
        id: "00000000-0000-0000-0000-000000000030",
        project_id: "00000000-0000-0000-0000-000000000001",
        status: "processing",
      },
    ];

    const res = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token-user-A" },
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error.type, "conflict_error");
    assert.equal(body.error.code, "media_processing");
    assert.equal(projects.some((p) => p.id === "00000000-0000-0000-0000-000000000001"), true);
    assert.equal(folders.length, 2);
    assert.equal(workflows.length, 1);
  });

  it("DELETE /v1/projects/:id succeeds (200) when project contains only failed or completed media", async () => {
    media = [
      {
        id: "00000000-0000-0000-0000-000000000031",
        project_id: "00000000-0000-0000-0000-000000000001",
        status: "failed",
      },
      {
        id: "00000000-0000-0000-0000-000000000032",
        project_id: "00000000-0000-0000-0000-000000000001",
        status: "completed",
      },
    ];

    const res = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
      headers: { Authorization: "Bearer token-user-A" },
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { data: { id: "00000000-0000-0000-0000-000000000001", deleted: true } });
    assert.equal(projects.some((p) => p.id === "00000000-0000-0000-0000-000000000001"), false);
  });

  it("GET /v1/projects, POST /v1/projects, GET /v1/projects/:id (UUID & default), PATCH /v1/projects/:id, and removed legacy routes", async () => {
    const P1 = "11111111-1111-4111-8111-111111111111";
    const P2 = "22222222-2222-4222-8222-222222222222";
    const P3 = "33333333-3333-4333-8333-333333333333";
    const DEF = "00000000-0000-0000-0000-000000000099";

    const origListPaginated = db.projects.listPaginated;
    const origEnsureDefault = db.projects.ensureDefaultProject;
    const origFindWithThumb = db.projects.findOwnedWithThumbnail;
    const origInsertProject = db.projects.insertProject;
    const origUpdateName = db.projects.updateProjectName;

    const allOwned = [
      { id: P3, user_id: "user-A", project_name: "Third", is_default: false, create_time: "2026-12-03T00:00:00.000Z", thumbnail_url: "https://cdn/3.png" },
      { id: P2, user_id: "user-A", project_name: "Second", is_default: false, create_time: "2026-12-02T00:00:00.000Z", thumbnail_url: null },
      { id: P1, user_id: "user-A", project_name: "First", is_default: false, create_time: "2026-12-01T00:00:00.000Z", thumbnail_url: "https://cdn/1.png" },
    ];

    db.projects.listPaginated = async ({ userId, limit, decodedCursor }) => {
      assert.equal(userId, "user-A");
      let rows = [...allOwned];
      if (decodedCursor) {
        rows = rows.filter((r) => r.create_time < decodedCursor.t || (r.create_time === decodedCursor.t && r.id < decodedCursor.id));
      }
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = hasMore ? items[items.length - 1] : null;
      return {
        items,
        hasMore,
        nextCursor: last ? encodeCursor({ v: 1, t: last.create_time, id: last.id }) : null,
      };
    };
    db.projects.ensureDefaultProject = async (uid) => ({
      id: DEF,
      user_id: uid,
      project_name: "Default",
      is_default: true,
      create_time: "2026-12-01T00:00:00.000Z",
    });
    db.projects.findOwnedWithThumbnail = async (id, uid) => {
      if (uid !== "user-A") return null;
      if (id === DEF) return { id: DEF, user_id: "user-A", project_name: "Default", is_default: true, create_time: "2026-12-01T00:00:00.000Z", thumbnail_url: "https://cdn/def.png" };
      return allOwned.find((r) => r.id === id) || null;
    };
    db.projects.insertProject = async ({ projectName, userId }) => ({
      id: "44444444-4444-4444-8444-444444444444",
      user_id: userId,
      project_name: projectName,
      is_default: false,
      create_time: "2026-12-04T00:00:00.000Z",
    });
    db.projects.updateProjectName = async (id, uid, projectName) => {
      const target = projects.find((p) => p.id === id && p.user_id === uid);
      target.project_name = projectName;
      return target;
    };

    try {
      // Page 1
      const page1Res = await fetch(`${baseUrl}/v1/projects?limit=2`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(page1Res.status, 200);
      const page1 = await page1Res.json();
      assert.equal(page1.data.length, 2);
      assert.deepEqual(Object.keys(page1.data[0]).sort(), ["created_at", "id", "is_default", "name", "thumbnail_url"]);
      assert.equal(page1.meta.limit, 2);
      assert.equal(page1.meta.has_more, true);
      assert.ok(page1.meta.next_cursor);

      // Page 2
      const page2Res = await fetch(`${baseUrl}/v1/projects?limit=2&cursor=${encodeURIComponent(page1.meta.next_cursor)}`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(page2Res.status, 200);
      const page2 = await page2Res.json();
      assert.deepEqual(page2.data.map((d) => d.id), [P1]);
      assert.equal(page2.meta.has_more, false);
      assert.equal(page2.meta.next_cursor, null);

      // Tampered cursor -> 400 invalid_cursor
      const badCursorRes = await fetch(`${baseUrl}/v1/projects?cursor=not-valid`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(badCursorRes.status, 400);
      assert.equal((await badCursorRes.json()).error.code, "invalid_cursor");

      // GET /v1/projects/default -> hydrates default project
      const defRes = await fetch(`${baseUrl}/v1/projects/default`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(defRes.status, 200);
      const defBody = await defRes.json();
      assert.equal(defBody.data.id, DEF);
      assert.equal(defBody.data.is_default, true);
      assert.equal(defBody.data.thumbnail_url, "https://cdn/def.png");

      // GET /v1/projects/:id foreign -> 404
      const foreignRes = await fetch(`${baseUrl}/v1/projects/${P1}`, {
        headers: { Authorization: "Bearer token-user-B" },
      });
      assert.equal(foreignRes.status, 404);

      // POST /v1/projects with omitted name -> 201 "Untitled Project"
      const createRes = await fetch(`${baseUrl}/v1/projects`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(createRes.status, 201);
      const createBody = await createRes.json();
      assert.equal(createBody.data.name, "Untitled Project");

      // PATCH /v1/projects/:id
      const patchRes = await fetch(`${baseUrl}/v1/projects/00000000-0000-0000-0000-000000000001`, {
        method: "PATCH",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed Alpha" }),
      });
      assert.equal(patchRes.status, 200);
      assert.equal((await patchRes.json()).data.name, "Renamed Alpha");

      // Removed legacy nested routes -> 404 route_not_found
      const legacyAssets = await fetch(`${baseUrl}/v1/projects/${P1}/assets`, {
        headers: { Authorization: "Bearer token-user-A" },
      });
      assert.equal(legacyAssets.status, 404);
      const legacyFolders = await fetch(`${baseUrl}/v1/projects/${P1}/folders`, {
        method: "POST",
        headers: { Authorization: "Bearer token-user-A", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      });
      assert.equal(legacyFolders.status, 404);
    } finally {
      db.projects.listPaginated = origListPaginated;
      db.projects.ensureDefaultProject = origEnsureDefault;
      db.projects.findOwnedWithThumbnail = origFindWithThumb;
      db.projects.insertProject = origInsertProject;
      db.projects.updateProjectName = origUpdateName;
    }
  });
});

describe("ProjectRepository v1 methods (ensureDefaultProject, findDefaultByUser, findOwnedWithThumbnail, listPaginated)", () => {
  it("ensureDefaultProject calls rpc('ensure_default_project', { p_user_id })", async () => {
    const repo = new ProjectRepository();
    let rpcCall = null;
    repo.client = () => ({
      rpc: async (fn, args) => {
        rpcCall = { fn, args };
        return { data: { id: "00000000-0000-0000-0000-000000000099", user_id: args.p_user_id, project_name: "Default", is_default: true }, error: null };
      },
    });
    const row = await repo.ensureDefaultProject("user-A");
    assert.deepEqual(rpcCall, { fn: "ensure_default_project", args: { p_user_id: "user-A" } });
    assert.equal(row.is_default, true);
  });

  it("findOwnedWithThumbnail extracts latest non-failed thumbnail_url and returns null for foreign", async () => {
    const repo = new ProjectRepository();
    const makeBuilder = (row) => {
      const b = {
        select: () => b,
        eq: () => b,
        not: () => b,
        or: () => b,
        order: () => b,
        limit: () => b,
        maybeSingle: async () => ({ data: row, error: null }),
      };
      return b;
    };
    repo.client = () => ({
      from: () => makeBuilder({
        id: "p1",
        user_id: "u1",
        project_name: "Proj",
        is_default: false,
        media: [
          { url: "https://cdn/failed.png", status: "failed", create_time: "2026-12-03T00:00:00Z" },
          { url: "https://cdn/ok.png", status: "success", create_time: "2026-12-02T00:00:00Z" },
        ],
      }),
    });
    const owned = await repo.findOwnedWithThumbnail("p1", "u1");
    assert.equal(owned.thumbnail_url, "https://cdn/ok.png");
    assert.equal(await repo.findOwnedWithThumbnail("p1", "u2"), null);
  });

  it("listPaginated orders by create_time DESC, id DESC, slices limit+1, and emits valid base64url cursor", async () => {
    const repo = new ProjectRepository();
    const orders = [];
    const orCalls = [];
    const P1 = "11111111-1111-4111-8111-111111111111";
    const P2 = "22222222-2222-4222-8222-222222222222";
    const P3 = "33333333-3333-4333-8333-333333333333";
    repo.client = () => {
      const b = {
        select: () => b,
        eq: () => b,
        not: () => b,
        or: (expr, opts) => { orCalls.push({ expr, opts }); return b; },
        order: (col, opts) => { orders.push({ col, opts }); return b; },
        limit: () => b,
        then: (resolve) => resolve({
          data: [
            { id: P3, user_id: "u1", project_name: "C", is_default: false, create_time: "2026-12-03T00:00:00.000Z", media: [] },
            { id: P2, user_id: "u1", project_name: "B", is_default: false, create_time: "2026-12-02T00:00:00.000Z", media: [] },
            { id: P1, user_id: "u1", project_name: "A", is_default: false, create_time: "2026-12-01T00:00:00.000Z", media: [] },
          ],
          error: null,
        }),
      };
      return { from: () => b };
    };
    const res = await repo.listPaginated({
      userId: "u1",
      limit: 2,
      decodedCursor: { v: 1, t: "2026-12-04T00:00:00.000Z", id: P3 },
    });
    assert.equal(res.items.length, 2);
    assert.equal(res.hasMore, true);
    assert.ok(res.nextCursor);
    assert.deepEqual(orders.slice(0, 2), [
      { col: "create_time", opts: { ascending: false } },
      { col: "id", opts: { ascending: false } },
    ]);
    assert.equal(orCalls[0].expr, `create_time.lt.2026-12-04T00:00:00.000Z,and(create_time.eq.2026-12-04T00:00:00.000Z,id.lt.${P3})`);
  });
});
}
