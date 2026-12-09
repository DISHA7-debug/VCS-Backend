import { Router } from "express";
import { authenticate, requireScopes } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { createRateLimiters, type RateLimiters } from "../../middleware/rateLimit";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { createIssuesRouter } from "../issues/issues.routes";
import { loadRepoByOwnerAndName } from "./repos.middleware";
import {
  createV1RepoSchema,
  listPublicReposSchema,
  ownerRepoParamsSchema,
  removeCollaboratorSchema,
  updateV1RepoSchema,
  upsertCollaboratorSchema,
} from "./repos.schemas";
import {
  createV1RepoController,
  deleteV1RepoController,
  getV1RepoController,
  listPublicReposController,
  removeCollaboratorController,
  updateV1RepoController,
  upsertCollaboratorController,
} from "./repos.controller";
import {
  blobDownloadUrlsSchema,
  pullPlanSchema,
  pushFinalizeSchema,
  pushInitSchema,
} from "../vcs/transfer.schemas";
import {
  blobDownloadUrlsController,
  pullPlanController,
  pushFinalizeController,
  pushInitController,
} from "../vcs/transfer.controller";

export function createReposRouter(
  limiters: RateLimiters = createRateLimiters()
): Router {
  const router = Router();

  router.get(
    "/",
    validate(listPublicReposSchema),
    asyncHandler(listPublicReposController)
  );
  router.post(
    "/",
    authenticate(),
    requireScopes("repo:write"),
    validate(createV1RepoSchema),
    asyncHandler(createV1RepoController)
  );
  router.get(
    "/:owner/:name",
    authenticate({ optional: true }),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(getV1RepoController)
  );
  router.patch(
    "/:owner/:name",
    authenticate(),
    validate(updateV1RepoSchema),
    loadRepoByOwnerAndName,
    authorize("repo:settings"),
    asyncHandler(updateV1RepoController)
  );
  router.delete(
    "/:owner/:name",
    authenticate(),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:delete"),
    asyncHandler(deleteV1RepoController)
  );
  router.put(
    "/:owner/:name/collaborators/:username",
    authenticate(),
    validate(upsertCollaboratorSchema),
    loadRepoByOwnerAndName,
    authorize("repo:settings"),
    asyncHandler(upsertCollaboratorController)
  );
  router.delete(
    "/:owner/:name/collaborators/:username",
    authenticate(),
    validate(removeCollaboratorSchema),
    loadRepoByOwnerAndName,
    authorize("repo:settings"),
    asyncHandler(removeCollaboratorController)
  );

  router.post(
    "/:owner/:name/push/init",
    authenticate(),
    limiters.pushInit,
    loadRepoByOwnerAndName,
    authorize("repo:push"),
    validate(pushInitSchema),
    asyncHandler(pushInitController)
  );
  router.post(
    "/:owner/:name/push/finalize",
    authenticate(),
    loadRepoByOwnerAndName,
    authorize("repo:push"),
    validate(pushFinalizeSchema),
    asyncHandler(pushFinalizeController)
  );
  router.get(
    "/:owner/:name/pull/plan",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(pullPlanSchema),
    asyncHandler(pullPlanController)
  );
  router.post(
    "/:owner/:name/blobs/download-urls",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(blobDownloadUrlsSchema),
    asyncHandler(blobDownloadUrlsController)
  );

  router.use("/:owner/:name/issues", createIssuesRouter());

  return router;
}

export default createReposRouter();
