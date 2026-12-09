import { Router } from "express";
import { validate } from "../src/middleware/validate";
import {
  createRepoSchema,
  repoNameParamsSchema,
  repoUserParamsSchema,
  updateRepoSchema,
  idParamsSchema,
  emptyQuerySchema,
  emptyBodySchema,
} from "../src/schemas/legacy.schemas";

import { authenticate } from "../src/middleware/authenticate";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const repoController = require("../controllers/repoController");
const requireAuth = authenticate();
const optionalAuth = authenticate({ optional: true });

const repoRouter = Router();

repoRouter.post(
  "/repo/create",
  requireAuth,
  validate(createRepoSchema),
  repoController.createRepository
);
repoRouter.get(
  "/repo/all",
  optionalAuth,
  validate({ query: emptyQuerySchema }),
  repoController.getAllRepositories
);
repoRouter.get(
  "/repo/:id",
  optionalAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  repoController.fetchRepositoryById
);
repoRouter.get(
  "/repo/name/:name",
  optionalAuth,
  validate(repoNameParamsSchema),
  repoController.fetchRepositoryByName
);
repoRouter.get(
  "/repo/user/:userID",
  optionalAuth,
  validate(repoUserParamsSchema),
  repoController.fetchRepositoriesForCurrentUser
);
repoRouter.put(
  "/repo/update/:id",
  requireAuth,
  validate(updateRepoSchema),
  repoController.updateRepositoryById
);
repoRouter.delete(
  "/repo/delete/:id",
  requireAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  repoController.deleteRepositoryById
);
repoRouter.patch(
  "/repo/toggle/:id",
  requireAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema, body: emptyBodySchema }),
  repoController.toggleVisibilityById
);

export default repoRouter;
