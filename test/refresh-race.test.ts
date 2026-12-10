import mongoose from "mongoose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { UserModel } from "../src/db/models/User";
import { setMailSender } from "../src/services/mail/MailSender";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

const TEST_PASSWORD = "FakeTestPassword!2026";

function extractCookieValue(
  setCookieHeaders: string[] | string | undefined,
  cookieName: string
): string | null {
  const arr = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const prefix = `${cookieName}=`;
  for (const header of arr) {
    if (header.startsWith(prefix)) {
      return header.slice(prefix.length).split(";")[0] || null;
    }
  }
  return null;
}

describe("Refresh-token race tolerance window & reuse detection", () => {
  const app = createApp({ rateLimitEnabled: false });
  let prevRaceWindow: string | undefined;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "fake-test-jwt-secret-minimum-32-chars";
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "fake-test-pepper-minimum-32-chars";
    process.env.S3_BUCKET = process.env.S3_BUCKET || "reposphere-local";
    process.env.S3_REGION = process.env.S3_REGION || "us-east-1";

    setMailSender({ async send() {} });
    await mongoose.connect(`${TEST_MONGO_URI}_refresh_race`);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    prevRaceWindow = process.env.REFRESH_RACE_WINDOW_MS;
    delete process.env.REFRESH_RACE_WINDOW_MS;
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  afterEach(() => {
    if (prevRaceWindow === undefined) {
      delete process.env.REFRESH_RACE_WINDOW_MS;
    } else {
      process.env.REFRESH_RACE_WINDOW_MS = prevRaceWindow;
    }
  });

  it("returns 409 REFRESH_RACE with no Set-Cookie inside window while replacement is unused, keeping family intact", async () => {
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "raceuser",
      email: "raceuser@example.com",
      password: TEST_PASSWORD,
    });
    expect(reg.status).toBe(201);
    const token1 = extractCookieValue(reg.headers["set-cookie"], "rsp_refresh")!;
    expect(token1).toBeTruthy();

    // Concurrent calls presenting the exact same pre-rotation token1 cookie
    const [resA, resB] = await Promise.all([
      request(app).post("/api/v1/auth/refresh").set("Cookie", `rsp_refresh=${token1}`),
      request(app).post("/api/v1/auth/refresh").set("Cookie", `rsp_refresh=${token1}`),
    ]);

    const sorted = [resA, resB].sort((a, b) => a.status - b.status);
    const winner = sorted[0]!;
    const loser = sorted[1]!;

    expect(winner.status).toBe(200);
    expect(winner.body.accessToken).toBeTypeOf("string");
    const token2 = extractCookieValue(winner.headers["set-cookie"], "rsp_refresh");
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    expect(loser.status).toBe(409);
    expect(loser.body.error.code).toBe("REFRESH_RACE");
    // Must set NO Set-Cookie header (must NOT overwrite or clear winner's cookie)
    expect(loser.headers["set-cookie"]).toBeUndefined();

    // Family was NOT revoked: loser retrying with updated token2 cookie succeeds cleanly
    const retryWithToken2 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${token2}`);
    expect(retryWithToken2.status).toBe(200);
    expect(retryWithToken2.body.accessToken).toBeTypeOf("string");
  });

  it("revokes the entire family if rotated token is replayed AFTER its replacement was used, or OUTSIDE the race window", async () => {
    // Part A: replay inside window AFTER replacement was used -> revokes family
    const regA = await request(app).post("/api/v1/auth/register").send({
      username: "usedafter",
      email: "usedafter@example.com",
      password: TEST_PASSWORD,
    });
    const t1 = extractCookieValue(regA.headers["set-cookie"], "rsp_refresh")!;
    const r1 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${t1}`);
    const t2 = extractCookieValue(r1.headers["set-cookie"], "rsp_refresh")!;
    const r2 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${t2}`);
    expect(r2.status).toBe(200);
    const t3 = extractCookieValue(r2.headers["set-cookie"], "rsp_refresh")!;

    // Now t1's replacement t2 WAS already used -> replaying t1 MUST revoke whole family
    const replayUsed = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${t1}`);
    expect(replayUsed.status).toBe(401);
    expect(replayUsed.body.error.code).toBe("REFRESH_REUSE_DETECTED");

    const t3AfterRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${t3}`);
    expect(t3AfterRevoke.status).toBe(401);

    // Part B: replay OUTSIDE the configured window -> revokes family even if replacement is unused
    process.env.REFRESH_RACE_WINDOW_MS = "40";
    const regB = await request(app).post("/api/v1/auth/register").send({
      username: "outsidewin",
      email: "outsidewin@example.com",
      password: TEST_PASSWORD,
    });
    const u1 = extractCookieValue(regB.headers["set-cookie"], "rsp_refresh")!;
    const rotB = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${u1}`);
    expect(rotB.status).toBe(200);
    const u2 = extractCookieValue(rotB.headers["set-cookie"], "rsp_refresh")!;

    await new Promise((resolve) => setTimeout(resolve, 65));

    const replayExpiredWin = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${u1}`);
    expect(replayExpiredWin.status).toBe(401);
    expect(replayExpiredWin.body.error.code).toBe("REFRESH_REUSE_DETECTED");

    const u2AfterRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${u2}`);
    expect(u2AfterRevoke.status).toBe(401);
  });
});
