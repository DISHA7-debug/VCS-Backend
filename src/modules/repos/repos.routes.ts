import { Router } from "express";
import { authenticate, requireScopes } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { createRateLimiters, type RateLimiters } from "../../middleware/rateLimit";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { createIssuesRouter } from "../issues/issues.routes";
import { createPullsRouter } from "../pulls/pulls.routes";
import { loadRepoByOwnerAndName } from "./repos.middleware";
import {
  createV1RepoSchema,
  listPublicReposSchema,
  listRepoStargazersSchema,
  ownerRepoParamsSchema,
  removeCollaboratorSchema,
  updateV1RepoSchema,
  upsertCollaboratorSchema,
} from "./repos.schemas";
import {
  createV1RepoController,
  deleteV1RepoController,
  getRepoStarController,
  getV1RepoController,
  listCollaboratorsController,
  listPublicReposController,
  listRepoStargazersController,
  removeCollaboratorController,
  starRepoController,
  unstarRepoController,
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
import {
  blobReadSchema,
  commitDetailSchema,
  compareReadSchema,
  listCommitsSchema,
  treeReadSchema,
} from "../vcs/read.schemas";
import {
  compareRefsController,
  getCommitDetailController,
  listBranchesController,
  listCommitsController,
  readBlobController,
  readTreeController,
} from "../vcs/read.controller";

export function createReposRouter(limiters: RateLimiters = createRateLimiters()): Router {
  const router = Router();

  router.get("/", validate(listPublicReposSchema), asyncHandler(listPublicReposController));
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
  router.get(
    "/:owner/:name/collaborators",
    authenticate(),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:settings"),
    asyncHandler(listCollaboratorsController)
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

  router.get(
    "/:owner/:name/star",
    authenticate({ optional: true }),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(getRepoStarController)
  );
  router.put(
    "/:owner/:name/star",
    authenticate(),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(starRepoController)
  );
  router.delete(
    "/:owner/:name/star",
    authenticate(),
    validate(ownerRepoParamsSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(unstarRepoController)
  );
  router.get(
    "/:owner/:name/stargazers",
    authenticate({ optional: true }),
    validate(listRepoStargazersSchema),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    asyncHandler(listRepoStargazersController)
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

  router.get(
    "/:owner/:name/branches",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(ownerRepoParamsSchema),
    asyncHandler(listBranchesController)
  );
  router.get(
    "/:owner/:name/commits",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(listCommitsSchema),
    asyncHandler(listCommitsController)
  );
  router.get(
    "/:owner/:name/commits/:hash",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(commitDetailSchema),
    asyncHandler(getCommitDetailController)
  );
  router.get(
    "/:owner/:name/tree/:ref",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(treeReadSchema),
    asyncHandler(readTreeController)
  );
  router.get(
    "/:owner/:name/tree/:ref/*path",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(treeReadSchema),
    asyncHandler(readTreeController)
  );
  router.get(
    "/:owner/:name/blob/:ref/*path",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(blobReadSchema),
    asyncHandler(readBlobController)
  );
  router.get(
    "/:owner/:name/compare/:range",
    authenticate({ optional: true }),
    loadRepoByOwnerAndName,
    authorize("repo:view"),
    validate(compareReadSchema),
    asyncHandler(compareRefsController)
  );

  router.use("/:owner/:name/issues", createIssuesRouter());
  router.use("/:owner/:name/pulls", createPullsRouter());

  return router;
}

export default createReposRouter();
