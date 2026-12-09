import { Router } from "express";
import { validate } from "../src/middleware/validate";
import {
  createIssueSchema,
  updateIssueSchema,
  idParamsSchema,
  emptyQuerySchema,
} from "../src/schemas/legacy.schemas";

import { authenticate } from "../src/middleware/authenticate";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const issueController = require("../controllers/issueController");
const requireAuth = authenticate();
const optionalAuth = authenticate({ optional: true });

const issueRouter = Router();

issueRouter.post(
  "/issue/create",
  requireAuth,
  validate(createIssueSchema),
  issueController.createIssue
);
issueRouter.put(
  "/issue/update/:id",
  requireAuth,
  validate(updateIssueSchema),
  issueController.updateIssueById
);
issueRouter.delete(
  "/issue/delete/:id",
  requireAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  issueController.deleteIssueById
);
issueRouter.get(
  "/issue/all",
  optionalAuth,
  validate({ query: emptyQuerySchema }),
  issueController.getAllIssues
);
issueRouter.get(
  "/issue/:id",
  optionalAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  issueController.getIssueById
);

export default issueRouter;
