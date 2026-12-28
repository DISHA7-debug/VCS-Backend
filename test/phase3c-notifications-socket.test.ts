import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import { io as socketClient, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { FollowModel } from "../src/db/models/Follow";
import { NotificationModel } from "../src/db/models/Notification";
import { RepositoryModel } from "../src/db/models/Repository";
import { StarModel } from "../src/db/models/Star";
import { UserModel } from "../src/db/models/User";
import { hashPassword } from "../src/modules/auth/password";
import { signAccessToken } from "../src/modules/auth/tokens";
import { attachSocketServer, setNotificationEmitter } from "../src/realtime/socket";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Phase 3C: Notifications API and authenticated Socket.IO delivery", () => {
  const app = createApp({ rateLimitEnabled: false });
  let server: http.Server;
  let ioServer: ReturnType<typeof attachSocketServer>;
  let baseUrl: string;

  let aliceId: string;
  let bobId: string;
  let aliceToken: string;
  let bobToken: string;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_phase3c`);
    await Promise.all([
      UserModel.init(),
      RepositoryModel.init(),
      StarModel.init(),
      FollowModel.init(),
      NotificationModel.init(),
    ]);
    server = http.createServer(app);
    ioServer = attachSocketServer(server, "http://localhost:5173");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    setNotificationEmitter(null);
    ioServer?.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      StarModel.deleteMany({}),
      FollowModel.deleteMany({}),
      NotificationModel.deleteMany({}),
    ]);

    const passwordHash = await hashPassword("Strong!Pass#123");
    const [alice, bob] = await UserModel.create([
      {
        username: "alice",
        email: "alice@example.com",
        emailVerified: true,
        passwordHash,
      },
      {
        username: "bob",
        email: "bob@example.com",
        emailVerified: true,
        passwordHash,
      },
    ]);

    aliceId = String(alice!._id);
    bobId = String(bob!._id);
    aliceToken = signAccessToken({ userId: aliceId, role: "user", tokenVersion: 0 });
    bobToken = signAccessToken({ userId: bobId, role: "user", tokenVersion: 0 });
  });

  it("rejects unauthenticated or stale-token Socket.IO handshakes", async () => {
    const anonSocket: Socket = socketClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
    });
    const anonErr = await new Promise<Error>((resolve) => {
      anonSocket.on("connect_error", resolve);
    });
    expect(anonErr.message).toBe("UNAUTHORIZED");
    anonSocket.close();

    const staleToken = signAccessToken({ userId: aliceId, role: "user", tokenVersion: 99 });
    const staleSocket: Socket = socketClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: staleToken },
    });
    const staleErr = await new Promise<Error>((resolve) => {
      staleSocket.on("connect_error", resolve);
    });
    expect(staleErr.message).toBe("UNAUTHORIZED");
    staleSocket.close();
  });

  it("delivers realtime notifications to recipient room only, supports read & read-all, and blocks cross-user IDOR", async () => {
    await RepositoryModel.create({
      owner: aliceId,
      name: "realtime-vcs",
      description: "Live notifications repo",
      visibility: "public",
      defaultBranch: "main",
    });

    const aliceSocket: Socket = socketClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: aliceToken },
    });
    const bobSocket: Socket = socketClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: bobToken },
    });

    await Promise.all([
      new Promise<void>((resolve) => aliceSocket.on("connect", () => resolve())),
      new Promise<void>((resolve) => bobSocket.on("connect", () => resolve())),
    ]);

    const aliceEvents: Array<{ type: string; title: string }> = [];
    const bobEvents: Array<{ type: string; title: string }> = [];
    aliceSocket.on("notification", (evt) => aliceEvents.push(evt));
    bobSocket.on("notification", (evt) => bobEvents.push(evt));

    try {
      await request(app)
        .put("/api/v1/repos/alice/realtime-vcs/star")
        .set("Authorization", `Bearer ${bobToken}`)
        .expect(200);

      await request(app)
        .put("/api/v1/users/alice/follow")
        .set("Authorization", `Bearer ${bobToken}`)
        .expect(200);

      // Alice starring her own repo does NOT create self-notification
      await request(app)
        .put("/api/v1/repos/alice/realtime-vcs/star")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);

      await new Promise((r) => setTimeout(r, 150));

      expect(aliceEvents.map((e) => e.type)).toEqual(["repo.starred", "user.followed"]);
      expect(bobEvents).toEqual([]);

      const listRes = await request(app)
        .get("/api/v1/notifications")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      expect(listRes.body.items).toHaveLength(2);
      expect(listRes.body.unreadCount).toBe(2);

      const firstNotifId = listRes.body.items[0].id as string;

      // Cross-user IDOR attempt returns 404
      await request(app)
        .patch(`/api/v1/notifications/${firstNotifId}/read`)
        .set("Authorization", `Bearer ${bobToken}`)
        .expect(404);

      const markOne = await request(app)
        .patch(`/api/v1/notifications/${firstNotifId}/read`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      expect(markOne.body.notification.readAt).toBeTruthy();

      const afterOne = await request(app)
        .get("/api/v1/notifications?unreadOnly=true")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      expect(afterOne.body.items).toHaveLength(1);
      expect(afterOne.body.unreadCount).toBe(1);

      const readAll = await request(app)
        .post("/api/v1/notifications/read-all")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      expect(readAll.body.updatedCount).toBe(1);

      const afterAll = await request(app)
        .get("/api/v1/notifications")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      expect(afterAll.body.unreadCount).toBe(0);
    } finally {
      aliceSocket.close();
      bobSocket.close();
    }
  });
});
