import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { emptyAuthSchema } from "../auth/auth.schemas";
import { createSessionsRouter } from "../auth/sessions.routes";
import { updateMeSchema } from "./users.schemas";
import { getMeController, updateMeController } from "./users.controller";

export function createMeRouter(): Router {
  const router = Router();

  router.get(
    "/",
    authenticate(),
    validate(emptyAuthSchema),
    asyncHandler(getMeController)
  );
  router.patch(
    "/",
    authenticate(),
    validate(updateMeSchema),
    asyncHandler(updateMeController)
  );
  router.use("/", createSessionsRouter());

  return router;
}

export default createMeRouter();
