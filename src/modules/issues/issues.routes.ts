import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { loadRepoByOwnerAndName } from "../repos/repos.middleware";
import {
  createIssueCommentSchema,
  createV1IssueSchema,
  deleteIssueCommentSchema,
  getV1IssueSchema,
  listIssueCommentsSchema,
  listV1IssuesSchema,
  updateV1IssueSchema,
} from "./issues.schemas";
import {
  createIssueCommentController,
  createIssueController,
  deleteIssueCommentController,
  deleteIssueController,
  getIssueController,
  listIssueCommentsController,
  listIssuesController,
  loadIssueByNumber,
  loadIssueCommentById,
  updateIssueController,
} from "./issues.controller";

export function createIssuesRouter(): Router {
  const router = Router({ mergeParams: true });

  router.get(
    "/",
    authenticate({ optional: true }),
    validate(listV1IssuesSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(listIssuesController)
  );
  router.post(
    "/",
    authenticate(),
    validate(createV1IssueSchema),
    loadRepoByOwnerAndName,
    authorize("issue:create"),
    asyncHandler(createIssueController)
  );
  router.get(
    "/:number",
    authenticate({ optional: true }),
    validate(getV1IssueSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    loadIssueByNumber,
    asyncHandler(getIssueController)
  );
  router.patch(
    "/:number",
    authenticate(),
    validate(updateV1IssueSchema),
    loadRepoByOwnerAndName,
    loadIssueByNumber,
    authorize("issue:edit_own"),
    asyncHandler(updateIssueController)
  );
  router.delete(
    "/:number",
    authenticate(),
    validate(getV1IssueSchema),
    loadRepoByOwnerAndName,
    loadIssueByNumber,
    authorize("issue:edit_any"),
    asyncHandler(deleteIssueController)
  );
  router.get(
    "/:number/comments",
    authenticate({ optional: true }),
    validate(listIssueCommentsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    loadIssueByNumber,
    asyncHandler(listIssueCommentsController)
  );
  router.post(
    "/:number/comments",
    authenticate(),
    validate(createIssueCommentSchema),
    loadRepoByOwnerAndName,
    authorize("issue:create"),
    loadIssueByNumber,
    asyncHandler(createIssueCommentController)
  );
  router.delete(
    "/:number/comments/:commentId",
    authenticate(),
    validate(deleteIssueCommentSchema),
    loadRepoByOwnerAndName,
    loadIssueByNumber,
    loadIssueCommentById,
    authorize("issue:edit_own"),
    asyncHandler(deleteIssueCommentController)
  );

  return router;
}

export default createIssuesRouter();
