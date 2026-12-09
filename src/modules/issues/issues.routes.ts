import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { loadRepoByOwnerAndName } from "../repos/repos.middleware";
import {
  createV1IssueSchema,
  getV1IssueSchema,
  listV1IssuesSchema,
  updateV1IssueSchema,
} from "./issues.schemas";
import {
  createIssueController,
  deleteIssueController,
  getIssueController,
  listIssuesController,
  loadIssueByNumber,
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

  return router;
}

export default createIssuesRouter();
