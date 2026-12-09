const dotenv = require("dotenv");
const mongoose = require("mongoose");
const http = require("node:http");

const { createApp } = require("./app");
const { getEnv } = require("./config/env");

dotenv.config({ quiet: true });

let serverStarted = false;

function startServer() {
  if (serverStarted) {
    return;
  }

  let env;
  try {
    env = getEnv();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  serverStarted = true;

  const app = createApp();
  const PORT = env.PORT;
  const httpServer = http.createServer(app);

  // Socket.IO intentionally disabled until Phase 3.5 (authenticated handshake + room derivation)
  mongoose
    .connect(env.MONGODB_URI)
    .then(() => console.log("MongoDB connected!"))
    .catch((err) => {
      console.error("MongoDB connection failed:", err.message);
    });

  httpServer.listen(PORT, () => {
    console.log(`Server is running on PORT ${PORT}`);
  });
}

startServer();
