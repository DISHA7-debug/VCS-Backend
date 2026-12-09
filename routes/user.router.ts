import { Router } from "express";
import { validate } from "../src/middleware/validate";
import { rateLimiters } from "../src/middleware/rateLimit";
import {
  signupSchema,
  loginSchema,
  updateProfileSchema,
  idParamsSchema,
  emptyQuerySchema,
} from "../src/schemas/legacy.schemas";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const userController = require("../controllers/userController");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { requireAuth } = require("../middleware/authMiddleware");

const userRouter = Router();

userRouter.post("/signup", rateLimiters.strict, validate(signupSchema), userController.signup);
userRouter.post("/login", rateLimiters.strict, validate(loginSchema), userController.login);
userRouter.get(
  "/userProfile/:id",
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  userController.getUserProfile
);
userRouter.put(
  "/updateProfile/:id",
  requireAuth,
  validate(updateProfileSchema),
  userController.updateUserProfile
);
userRouter.delete(
  "/deleteProfile/:id",
  requireAuth,
  validate({ params: idParamsSchema, query: emptyQuerySchema }),
  userController.deleteUserProfile
);

export default userRouter;
