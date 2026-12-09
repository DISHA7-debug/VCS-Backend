import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  listUserReposSchema,
  userActivitySchema,
  usernameParamsSchema,
} from "./users.schemas";
import {
  getUserActivityController,
  getUserByUsernameController,
  listUserReposController,
} from "./users.controller";

export function createUsersRouter(): Router {
  const router = Router();

  router.get(
    "/:username",
    validate(usernameParamsSchema),
    asyncHandler(getUserByUsernameController)
  );
  router.get(
    "/:username/repos",
    authenticate({ optional: true }),
    validate(listUserReposSchema),
    asyncHandler(listUserReposController)
  );
  router.get(
    "/:username/activity",
    authenticate({ optional: true }),
    validate(userActivitySchema),
    asyncHandler(getUserActivityController)
  );

  return router;
}

export default createUsersRouter();
