import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  assertOwns,
  assertOwnsAny,
  toMediaIdList,
  configureOwnershipResolvers,
} from "#identity/tools";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

describe("System 5: Identity Ownership Resolvers (#identity/tools)", () => {
  const store = {
    project: new Map([
      ["proj-a", { id: "proj-a", user_id: USER_A }],
      ["proj-b", { id: "proj-b", user_id: USER_B }],
    ]),
    asset: new Map([
      ["asset-a", { id: "asset-a", user_id: USER_A }],
      ["asset-b", { id: "asset-b", user_id: USER_B }],
    ]),
    media: new Map([
      ["media-a", { id: "media-a", user_id: USER_A }],
      ["media-b", { id: "media-b", user_id: USER_B }],
    ]),
  };

  beforeEach(() => {
    const owned = (map) => async (id, userId) => {
      const row = map.get(id);
      return row && row.user_id === userId ? row : null;
    };
    configureOwnershipResolvers({
      project: owned(store.project),
      asset: owned(store.asset),
      media: owned(store.media),
    });
  });

  it("returns owned resource record and throws anti-enumeration 404 for foreign or missing IDs", async () => {
    const owned = await assertOwns("project", "proj-a", USER_A);
    assert.equal(owned.id, "proj-a");

    await assert.rejects(
      () => assertOwns("project", "proj-b", USER_A),
      (err) => err.statusCode === 404
    );

    await assert.rejects(
      () => assertOwns("project", "nonexistent", USER_A),
      (err) => err.statusCode === 404
    );

    await assert.rejects(
      () => assertOwns("asset", "asset-a", ""),
      (err) => err.statusCode === 401 || err.statusCode === 404
    );
  });

  it("resolves ownership across candidate resource types via assertOwnsAny", async () => {
    const ownedMedia = await assertOwnsAny(["asset", "media"], "media-a", USER_A);
    assert.equal(ownedMedia.id, "media-a");

    await assert.rejects(
      () => assertOwnsAny(["asset", "media"], "media-b", USER_A),
      (err) => err.statusCode === 404
    );

    await assert.rejects(
      () => assertOwnsAny(["asset", "media"], "missing-id", USER_A),
      (err) => err.statusCode === 404
    );
  });

  it("normalizes media ID arrays, strings, and objects cleanly via toMediaIdList", () => {
    assert.deepEqual(toMediaIdList(null), []);
    assert.deepEqual(toMediaIdList("  m-1  "), ["m-1"]);
    assert.deepEqual(
      toMediaIdList(["m-1", { id: "m-2" }, { media_id: "m-3" }, ""]),
      ["m-1", "m-2", "m-3"]
    );
  });
});
