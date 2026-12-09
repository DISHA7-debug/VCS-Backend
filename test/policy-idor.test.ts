import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { createApp } from "../src/app";
import { UserModel } from "../src/db/models/User";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { authenticate } from "../src/middleware/authenticate";
import { authorize } from "../src/middleware/authorize";
import {
  can,
  getRepoRole,
  type PolicyIssue,
  type PolicyRepo,
  type PolicyUser,
  type RepoAction,
} from "../src/policies/repoPolicy";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Task 1.7: authenticate, central can() policy, authorize() middleware, and cross-role IDOR matrix", () => {
  const ownerId = "owner-user-id";
  const writerId = "writer-user-id";
  const readerId = "reader-user-id";
  const outsiderId = "outsider-user-id";

  const ownerUser: PolicyUser = { id: ownerId, role: "user" };
  const writerUser: PolicyUser = { id: writerId, role: "user" };
  const readerUser: PolicyUser = { id: readerId, role: "user" };
  const outsiderUser: PolicyUser = { id: outsiderId, role: "user" };

  const baseCollaborators = [
    { user: writerId, role: "write" as const },
    { user: readerId, role: "read" as const },
  ];

  const publicRepo: PolicyRepo = {
    owner: ownerId,
    visibility: "public",
    collaborators: baseCollaborators,
  };
  const privateRepo: PolicyRepo = {
    owner: ownerId,
    visibility: "private",
    collaborators: baseCollaborators,
  };

  const readerIssue: PolicyIssue = { author: readerId };
  const ownerIssue: PolicyIssue = { author: ownerId };

  it("evaluates getRepoRole and the full docs/04-auth.md permission matrix via can()", () => {
    expect(getRepoRole(null, publicRepo)).toBe("none");
    expect(getRepoRole(ownerUser, publicRepo)).toBe("owner");
    expect(getRepoRole(writerUser, publicRepo)).toBe("write");
    expect(getRepoRole(readerUser, publicRepo)).toBe("read");
    expect(getRepoRole(outsiderUser, publicRepo)).toBe("none");

    const actions: Array<{
      label: string;
      action: RepoAction;
      repo: PolicyRepo;
      issue?: PolicyIssue;
      expected: [boolean, boolean, boolean, boolean, boolean]; // [anon, nonMember, read, write, owner]
    }> = [
      {
        label: "View public repo",
        action: "repo:view",
        repo: publicRepo,
        expected: [true, true, true, true, true],
      },
      {
        label: "View private repo",
        action: "repo:view",
        repo: privateRepo,
        expected: [false, false, true, true, true],
      },
      {
        label: "Push / create branch (public)",
        action: "repo:push",
        repo: publicRepo,
        expected: [false, false, false, true, true],
      },
      {
        label: "Push / create branch (private)",
        action: "repo:push",
        repo: privateRepo,
        expected: [false, false, false, true, true],
      },
      {
        label: "Open issue (public)",
        action: "issue:create",
        repo: publicRepo,
        expected: [false, true, true, true, true],
      },
      {
        label: "Open issue (private)",
        action: "issue:create",
        repo: privateRepo,
        expected: [false, false, true, true, true],
      },
      {
        label: "Edit/close any issue (public)",
        action: "issue:edit_any",
        repo: publicRepo,
        expected: [false, false, false, true, true],
      },
      {
        label: "Edit own issue (public)",
        action: "issue:edit_own",
        repo: publicRepo,
        issue: readerIssue,
        expected: [false, false, true, true, true],
      },
      {
        label: "Edit another's issue via issue:edit_own",
        action: "issue:edit_own",
        repo: publicRepo,
        issue: ownerIssue,
        expected: [false, false, false, true, true],
      },
      {
        label: "Change settings / collaborators",
        action: "repo:settings",
        repo: publicRepo,
        expected: [false, false, false, false, true],
      },
      {
        label: "Delete repo",
        action: "repo:delete",
        repo: privateRepo,
        expected: [false, false, false, false, true],
      },
    ];

    const actors: Array<PolicyUser | null> = [
      null,
      outsiderUser,
      readerUser,
      writerUser,
      ownerUser,
    ];

    for (const row of actions) {
      const actual = actors.map((actor) => can(actor, row.action, row.repo, row.issue));
      expect(actual, row.label).toEqual(row.expected);
    }

    // Authenticated non-member CAN edit their own issue on a public repo
    expect(
      can(outsiderUser, "issue:edit_own", publicRepo, { author: outsiderId })
    ).toBe(true);
    // Authenticated non-member CANNOT edit their own old issue if repo turns private
    expect(
      can(outsiderUser, "issue:edit_own", privateRepo, { author: outsiderId })
    ).toBe(false);
  });

  describe("authenticate + authorize middleware integration matrix", () => {
    const repoStore = new Map<string, PolicyRepo>();
    const app = createApp({
      rateLimitEnabled: false,
      registerTestRoutes: (a) => {
        const loadRepo = (
          req: Parameters<ReturnType<typeof authorize>>[0],
          _res: Parameters<ReturnType<typeof authorize>>[1],
          next: Parameters<ReturnType<typeof authorize>>[2]
        ) => {
          const found = repoStore.get(String(req.params.key));
          if (!found) {
            next(new Error("Missing fixture repo"));
            return;
          }
          req.repo = found;
          if (req.query.issueAuthor) {
            req.issue = { author: String(req.query.issueAuthor) };
          }
          next();
        };

        a.get(
          "/policy-test/:key/view",
          authenticate({ optional: true }),
          loadRepo,
          authorize("repo:view"),
          (_req, res) => res.status(200).json({ ok: true })
        );
        a.post(
          "/policy-test/:key/push",
          authenticate({ optional: true }),
          loadRepo,
          authorize("repo:push"),
          (_req, res) => res.status(200).json({ ok: true })
        );
        a.post(
          "/policy-test/:key/issues",
          authenticate(),
          loadRepo,
          authorize("issue:create"),
          (_req, res) => res.status(201).json({ ok: true })
        );
        a.patch(
          "/policy-test/:key/issues/edit-own",
          authenticate(),
          loadRepo,
          authorize("issue:edit_own"),
          (_req, res) => res.status(200).json({ ok: true })
        );
        a.patch(
          "/policy-test/:key/settings",
          authenticate(),
          loadRepo,
          authorize("repo:settings"),
          (_req, res) => res.status(200).json({ ok: true })
        );
        a.delete(
          "/policy-test/:key",
          authenticate(),
          loadRepo,
          authorize("repo:delete"),
          (_req, res) => res.status(200).json({ ok: true })
        );
      },
    });

    let ownerToken = "";
    let writerToken = "";
    let readerToken = "";
    let outsiderToken = "";
    let dbReaderId = "";
    let dbOutsiderId = "";

    beforeAll(async () => {
      process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
      process.env.REFRESH_TOKEN_PEPPER =
        process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
      await mongoose.connect(`${TEST_MONGO_URI}_policy_idor`);
    });

    afterAll(async () => {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    });

    beforeEach(async () => {
      repoStore.clear();
      await Promise.all([
        UserModel.deleteMany({}),
        RefreshTokenModel.deleteMany({}),
        AuditLogModel.deleteMany({}),
      ]);

      const register = async (username: string) => {
        const res = await request(app).post("/api/v1/auth/register").send({
          username,
          email: `${username}@example.com`,
          password: "Strong!Password2026",
        });
        return {
          token: res.body.accessToken as string,
          id: res.body.user.id as string,
        };
      };

      const owner = await register("policy-owner");
      const writer = await register("policy-writer");
      const reader = await register("policy-reader");
      const outsider = await register("policy-outsider");

      ownerToken = owner.token;
      writerToken = writer.token;
      readerToken = reader.token;
      outsiderToken = outsider.token;
      dbReaderId = reader.id;
      dbOutsiderId = outsider.id;

      repoStore.set("pub", {
        owner: owner.id,
        visibility: "public",
        collaborators: [
          { user: writer.id, role: "write" },
          { user: reader.id, role: "read" },
        ],
      });
      repoStore.set("priv", {
        owner: owner.id,
        visibility: "private",
        collaborators: [
          { user: writer.id, role: "write" },
          { user: reader.id, role: "read" },
        ],
      });
    });

    it("returns 404 on hidden private repos to prevent existence leakage and enforces 403/200 by role", async () => {
      // Anonymous user: public view 200, private view 404, public push 401
      expect((await request(app).get("/policy-test/pub/view")).status).toBe(200);
      expect((await request(app).get("/policy-test/priv/view")).status).toBe(404);
      expect((await request(app).post("/policy-test/pub/push")).status).toBe(401);
      expect((await request(app).delete("/policy-test/priv")).status).toBe(401);

      // Authenticated non-member: private repo operations return 404; public mutating ops return 403
      expect(
        (
          await request(app)
            .get("/policy-test/priv/view")
            .set("Authorization", `Bearer ${outsiderToken}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(app)
            .delete("/policy-test/priv")
            .set("Authorization", `Bearer ${outsiderToken}`)
        ).status
      ).toBe(404);
      expect(
        (
          await request(app)
            .post("/policy-test/pub/push")
            .set("Authorization", `Bearer ${outsiderToken}`)
        ).status
      ).toBe(403);

      // Reader collaborator: can view private, open issue, edit own issue, but cannot push/settings/delete
      expect(
        (
          await request(app)
            .get("/policy-test/priv/view")
            .set("Authorization", `Bearer ${readerToken}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .post("/policy-test/priv/issues")
            .set("Authorization", `Bearer ${readerToken}`)
        ).status
      ).toBe(201);
      expect(
        (
          await request(app)
            .patch(`/policy-test/priv/issues/edit-own?issueAuthor=${dbReaderId}`)
            .set("Authorization", `Bearer ${readerToken}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .patch(`/policy-test/priv/issues/edit-own?issueAuthor=${dbOutsiderId}`)
            .set("Authorization", `Bearer ${readerToken}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .post("/policy-test/priv/push")
            .set("Authorization", `Bearer ${readerToken}`)
        ).status
      ).toBe(403);

      // Writer collaborator: can push & edit others' issues, cannot change settings or delete
      expect(
        (
          await request(app)
            .post("/policy-test/priv/push")
            .set("Authorization", `Bearer ${writerToken}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .patch(`/policy-test/priv/issues/edit-own?issueAuthor=${dbReaderId}`)
            .set("Authorization", `Bearer ${writerToken}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .patch("/policy-test/priv/settings")
            .set("Authorization", `Bearer ${writerToken}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .delete("/policy-test/priv")
            .set("Authorization", `Bearer ${writerToken}`)
        ).status
      ).toBe(403);

      // Owner: can change settings and delete
      expect(
        (
          await request(app)
            .patch("/policy-test/priv/settings")
            .set("Authorization", `Bearer ${ownerToken}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .delete("/policy-test/priv")
            .set("Authorization", `Bearer ${ownerToken}`)
        ).status
      ).toBe(200);
    });
  });
});
