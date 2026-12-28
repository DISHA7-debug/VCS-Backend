import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { loadRepoByOwnerAndName } from "../repos/repos.middleware";
import {
  createPullController,
  getPullController,
  listPullsController,
  loadPullRequestByNumber,
  mergePullController,
  updatePullController,
} from "./pulls.controller";
import {
  createPullSchema,
  getPullSchema,
  listPullsSchema,
  mergePullSchema,
  updatePullSchema,
} from "./pulls.schemas";

export function createPullsRouter(): Router {
  const router = Router({ mergeParams: true });

  router.get(
    "/",
    authenticate({ optional: true }),
    validate(listPullsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(listPullsController)
  );
  router.post(
    "/",
    authenticate(),
    validate(createPullSchema),
    loadRepoByOwnerAndName,
    authorize("issue:create"),
    asyncHandler(createPullController)
  );
  router.get(
    "/:number",
    authenticate({ optional: true }),
    validate(getPullSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    loadPullRequestByNumber,
    asyncHandler(getPullController)
  );
  router.patch(
    "/:number",
    authenticate(),
    validate(updatePullSchema),
    loadRepoByOwnerAndName,
    loadPullRequestByNumber,
    authorize("issue:edit_own"),
    asyncHandler(updatePullController)
  );
  router.post(
    "/:number/merge",
    authenticate(),
    validate(mergePullSchema),
    loadRepoByOwnerAndName,
    loadPullRequestByNumber,
    authorize("repo:push"),
    asyncHandler(mergePullController)
  );

  return router;
}

export default createPullsRouter();
