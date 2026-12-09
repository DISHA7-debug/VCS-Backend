const express = require("express");
const repoController = require("../controllers/repoController");
const { optionalAuth, requireAuth } = require("../middleware/authMiddleware");

const repoRouter = express.Router();

repoRouter.post("/repo/create", requireAuth, repoController.createRepository);
repoRouter.get("/repo/all", optionalAuth, repoController.getAllRepositories);
repoRouter.get("/repo/:id", optionalAuth, repoController.fetchRepositoryById);
repoRouter.get("/repo/name/:name", optionalAuth, repoController.fetchRepositoryByName);
repoRouter.get("/repo/user/:userID", optionalAuth, repoController.fetchRepositoriesForCurrentUser);
repoRouter.put("/repo/update/:id", requireAuth, repoController.updateRepositoryById);
repoRouter.delete("/repo/delete/:id", requireAuth, repoController.deleteRepositoryById);
repoRouter.patch("/repo/toggle/:id", requireAuth, repoController.toggleVisibilityById);

module.exports = repoRouter;
