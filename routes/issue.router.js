const express = require("express");
const issueController = require("../controllers/issueController");
const { optionalAuth, requireAuth } = require("../middleware/authMiddleware");

const issueRouter = express.Router();

issueRouter.post("/issue/create", requireAuth, issueController.createIssue);
issueRouter.put("/issue/update/:id", requireAuth, issueController.updateIssueById);
issueRouter.delete("/issue/delete/:id", requireAuth, issueController.deleteIssueById);
issueRouter.get("/issue/all", optionalAuth, issueController.getAllIssues);
issueRouter.get("/issue/:id", optionalAuth, issueController.getIssueById);

module.exports = issueRouter;
