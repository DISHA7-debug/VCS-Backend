const express = require("express");
const cors = require("cors");
const mainRouter = require("./routes/main.router");

function createApp() {
  const app = express();

  app.use(express.json({ limit: "1mb" }));
  app.use(cors({ origin: "*" }));

  app.get("/", (req, res) => {
    res.status(200).send("Backend is running ✅");
  });

  app.use("/", mainRouter);

  return app;
}

module.exports = { createApp };
