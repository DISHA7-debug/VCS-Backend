import { LIMITS } from "../../config/constants";
import { ActivityDailyModel } from "../../db/models/ActivityDaily";
import { UserModel } from "../../db/models/User";
import {
  hasPatScope,
  type AuthenticatedUser,
} from "../../middleware/authenticate";
import { ApiError } from "../../utils/apiError";

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ACTIVITY_RANGE_DAYS = 366;

export function toUtcDateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function parseStrictUtcDate(raw: string, label: string): Date {
  if (!DATE_REGEX.test(raw)) {
    throw ApiError.badRequest(
      "INVALID_DATE",
      `${label} must be formatted as YYYY-MM-DD`
    );
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw ApiError.badRequest("INVALID_DATE", `${label} is not a valid calendar date`);
  }
  return parsed;
}

export async function recordDailyPushActivity(params: {
  userId: string;
  visibility: "public" | "private";
  commitsCount: number;
  receivedAt?: Date;
}): Promise<void> {
  if (params.commitsCount <= 0) return;

  const date = toUtcDateKey(params.receivedAt ?? new Date());
  const field = params.visibility === "private" ? "privateCount" : "publicCount";

  await ActivityDailyModel.updateOne(
    { user: params.userId, date },
    { $inc: { [field]: params.commitsCount } },
    { upsert: true }
  );
}

export async function getUserActivity(params: {
  username: string;
  viewer: AuthenticatedUser | null | undefined;
  from?: string;
  to?: string;
}): Promise<{
  from: string;
  to: string;
  totalCommits: number;
  items: Array<{ date: string; count: number }>;
}> {
  const targetUser = await UserModel.findOne({
    username: params.username.trim().toLowerCase(),
  })
    .select("_id")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<{ _id: unknown } | null>();

  if (!targetUser) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }

  const targetId = String(targetUser._id);
  const today = parseStrictUtcDate(toUtcDateKey(), "today");
  const defaultFrom = new Date(today.getTime() - 365 * 86_400_000);

  const toDate = params.to
    ? parseStrictUtcDate(params.to, "to")
    : today;
  const fromDate = params.from
    ? parseStrictUtcDate(params.from, "from")
    : params.to
      ? new Date(toDate.getTime() - 365 * 86_400_000)
      : defaultFrom;

  if (fromDate.getTime() > toDate.getTime()) {
    throw ApiError.badRequest(
      "INVALID_DATE_RANGE",
      "'from' date must be earlier than or equal to 'to' date"
    );
  }

  const inclusiveDays =
    Math.floor((toDate.getTime() - fromDate.getTime()) / 86_400_000) + 1;
  if (inclusiveDays > MAX_ACTIVITY_RANGE_DAYS) {
    throw ApiError.badRequest(
      "DATE_RANGE_TOO_LARGE",
      `Activity range cannot exceed ${MAX_ACTIVITY_RANGE_DAYS} days`
    );
  }

  const fromKey = toUtcDateKey(fromDate);
  const toKey = toUtcDateKey(toDate);

  const includePrivate =
    Boolean(params.viewer) &&
    params.viewer!.id === targetId &&
    hasPatScope(params.viewer ?? undefined, "repo:read");

  const rows = await ActivityDailyModel.find({
    user: targetId,
    date: { $gte: fromKey, $lte: toKey },
  })
    .select("date publicCount privateCount")
    .sort({ date: 1 })
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<
      Array<{ date: string; publicCount?: number; privateCount?: number }>
    >();

  const items: Array<{ date: string; count: number }> = [];
  let totalCommits = 0;

  for (const row of rows) {
    const pub = row.publicCount ?? 0;
    const priv = includePrivate ? (row.privateCount ?? 0) : 0;
    const count = pub + priv;
    // Omit 0-count days so non-owners cannot infer private commit dates
    if (count > 0) {
      items.push({ date: row.date, count });
      totalCommits += count;
    }
  }

  return {
    from: fromKey,
    to: toKey,
    totalCommits,
    items,
  };
}
