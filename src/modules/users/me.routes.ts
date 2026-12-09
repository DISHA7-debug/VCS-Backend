import { Router } from "express";
import {
  authenticate,
  requireJwtOnly,
  requireScopes,
} from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { emptyAuthSchema } from "../auth/auth.schemas";
import { createSessionsRouter } from "../auth/sessions.routes";
import { createPatRouter } from "../tokens/tokens.routes";
import { updateMeSchema } from "./users.schemas";
import { getMeController, updateMeController } from "./users.controller";

export function createMeRouter(): Router {
  const router = Router();

  router.get(
    "/",
    authenticate(),
    requireScopes("user:read"),
    validate(emptyAuthSchema),
    asyncHandler(getMeController)
  );
  router.patch(
    "/",
    authenticate(),
    requireJwtOnly(),
    validate(updateMeSchema),
    asyncHandler(updateMeController)
  );
  router.use("/tokens", createPatRouter());
  router.use("/", createSessionsRouter());

  return router;
}

export default createMeRouter();
