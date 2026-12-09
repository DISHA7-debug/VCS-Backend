import http from "node:http";
import mongoose from "mongoose";
import { createApp } from "../../src/app";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

export interface TestResponse {
  status: number;
  body: unknown;
}

export interface TestContext {
  request: (
    method: string,
    path: string,
    opts?: { body?: unknown; token?: string }
  ) => Promise<TestResponse>;
  cleanup: () => Promise<void>;
}

export async function startTestContext(dbSuffix = "default"): Promise<TestContext> {
  process.env.JWT_ACCESS_SECRET =
    process.env.JWT_ACCESS_SECRET || "x".repeat(32);
  process.env.REFRESH_TOKEN_PEPPER =
    process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);

  const uri = `${TEST_MONGO_URI}_${dbSuffix}`;
  await mongoose.connect(uri);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(
    method: string,
    reqPath: string,
    { body, token }: { body?: unknown; token?: string } = {}
  ): Promise<TestResponse> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  async function cleanup(): Promise<void> {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return { request, cleanup };
}
