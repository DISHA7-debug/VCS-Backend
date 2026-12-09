const http = require("node:http");
const mongoose = require("mongoose");
const { createApp } = require("../../app");

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

async function startTestContext(dbSuffix = "default") {
  process.env.JWT_ACCESS_SECRET =
    process.env.JWT_ACCESS_SECRET || "0123456789abcdef0123456789abcdef";

  const uri = `${TEST_MONGO_URI}_${dbSuffix}`;
  await mongoose.connect(uri);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(method, path, { body, token } = {}) {
    const headers = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  async function cleanup() {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }

  return { request, cleanup };
}

module.exports = { startTestContext };
