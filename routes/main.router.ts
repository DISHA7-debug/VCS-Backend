import { Router } from "express";
import userRouter from "./user.router";
import repoRouter from "./repo.router";
import issueRouter from "./issue.router";

const mainRouter = Router();

mainRouter.use(userRouter);
mainRouter.use(repoRouter);
mainRouter.use(issueRouter);

export default mainRouter;
