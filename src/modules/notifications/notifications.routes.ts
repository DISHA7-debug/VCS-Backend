import { Router, type Request, type Response } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  listNotificationsSchema,
  markAllReadSchema,
  markNotificationReadSchema,
} from "./notifications.schemas";
import {
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "./notifications.service";

export function createNotificationsRouter(): Router {
  const router = Router();

  router.get(
    "/",
    authenticate(),
    validate(listNotificationsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const query = (res.locals.validated?.query ?? {}) as {
        unreadOnly?: boolean;
        cursor?: string;
        limit?: number;
      };
      const result = await listUserNotifications({
        userId: req.user!.id,
        unreadOnly: query.unreadOnly,
        cursor: query.cursor,
        limit: query.limit,
      });
      res.status(200).json(result);
    })
  );

  router.patch(
    "/:id/read",
    authenticate(),
    validate(markNotificationReadSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = res.locals.validated!.params as { id: string };
      const notification = await markNotificationRead({
        userId: req.user!.id,
        notificationId: id,
      });
      res.status(200).json({ notification });
    })
  );

  router.post(
    "/read-all",
    authenticate(),
    validate(markAllReadSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const result = await markAllNotificationsRead(req.user!.id);
      res.status(200).json(result);
    })
  );

  return router;
}

export default createNotificationsRouter();
