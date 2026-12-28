import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { listUserReposSchema, userActivitySchema, usernameParamsSchema } from "./users.schemas";
import {
  getUserActivityController,
  getUserByUsernameController,
  getUserFollowController,
  followUserController,
  unfollowUserController,
  listUserFollowersController,
  listUserFollowingController,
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
  router.get(
    "/:username/follow",
    authenticate({ optional: true }),
    validate(usernameParamsSchema),
    asyncHandler(getUserFollowController)
  );
  router.put(
    "/:username/follow",
    authenticate(),
    validate(usernameParamsSchema),
    asyncHandler(followUserController)
  );
  router.delete(
    "/:username/follow",
    authenticate(),
    validate(usernameParamsSchema),
    asyncHandler(unfollowUserController)
  );
  router.get(
    "/:username/followers",
    validate(listUserReposSchema),
    asyncHandler(listUserFollowersController)
  );
  router.get(
    "/:username/following",
    validate(listUserReposSchema),
    asyncHandler(listUserFollowingController)
  );

  return router;
}

export default createUsersRouter();
