const express = require("express");
const issueController = require("../controllers/issueController");
const { optionalAuth } = require("../middleware/authMiddleware");

const issueRouter = express.Router();

issueRouter.post("/issue/create", issueController.createIssue);
issueRouter.put("/issue/update/:id", issueController.updateIssueById);
issueRouter.delete("/issue/delete/:id", issueController.deleteIssueById);
issueRouter.get("/issue/all", optionalAuth, issueController.getAllIssues);
issueRouter.get("/issue/:id", optionalAuth, issueController.getIssueById);

module.exports = issueRouter;
