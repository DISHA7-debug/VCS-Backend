import { Router, type Request, type Response } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { searchSchema } from "./search.schemas";
import { runSearch } from "./search.service";

export function createSearchRouter(): Router {
  const router = Router();

  router.get(
    "/",
    authenticate({ optional: true }),
    validate(searchSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const query = (res.locals.validated?.query ?? {}) as {
        q: string;
        type: "all" | "repos" | "users";
        cursor?: string;
        limit?: number;
      };

      const result = await runSearch({
        q: query.q,
        type: query.type,
        viewerId: req.user?.id,
        cursor: query.cursor,
        limit: query.limit,
      });

      res.status(200).json(result);
    })
  );

  return router;
}

export default createSearchRouter();
