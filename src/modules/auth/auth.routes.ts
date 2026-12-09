import { Router } from "express";
import { validate } from "../../middleware/validate";
import { rateLimiters } from "../../middleware/rateLimit";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  emptyAuthSchema,
  loginSchema,
  registerSchema,
} from "./auth.schemas";
import {
  loginController,
  logoutController,
  refreshController,
  registerController,
} from "./auth.controller";

const authRouter = Router();

authRouter.post(
  "/register",
  rateLimiters.strict,
  validate(registerSchema),
  asyncHandler(registerController)
);
authRouter.post(
  "/login",
  rateLimiters.strict,
  validate(loginSchema),
  asyncHandler(loginController)
);
authRouter.post(
  "/refresh",
  rateLimiters.medium,
  validate(emptyAuthSchema),
  asyncHandler(refreshController)
);
authRouter.post(
  "/logout",
  rateLimiters.medium,
  validate(emptyAuthSchema),
  asyncHandler(logoutController)
);

export default authRouter;
