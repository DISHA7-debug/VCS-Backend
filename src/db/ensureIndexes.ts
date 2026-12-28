import type { Model } from "mongoose";
import { ActionTokenModel } from "./models/ActionToken";
import { ActivityDailyModel } from "./models/ActivityDaily";
import { AuditLogModel } from "./models/AuditLog";
import { BranchModel } from "./models/Branch";
import { CommitModel } from "./models/Commit";
import { FollowModel } from "./models/Follow";
import { IssueModel } from "./models/Issue";
import { IssueCommentModel } from "./models/IssueComment";
import { NotificationModel } from "./models/Notification";
import { PersonalAccessTokenModel } from "./models/PersonalAccessToken";
import { PullRequestModel } from "./models/PullRequest";
import { PushSessionModel } from "./models/PushSession";
import { RefreshTokenModel } from "./models/RefreshToken";
import { RepoBlobModel } from "./models/RepoBlob";
import { RepositoryModel } from "./models/Repository";
import { StarModel } from "./models/Star";
import { UserModel } from "./models/User";

const ALL_MODELS: Array<Model<never>> = [
  UserModel as unknown as Model<never>,
  RepositoryModel as unknown as Model<never>,
  BranchModel as unknown as Model<never>,
  CommitModel as unknown as Model<never>,
  RepoBlobModel as unknown as Model<never>,
  PushSessionModel as unknown as Model<never>,
  RefreshTokenModel as unknown as Model<never>,
  ActionTokenModel as unknown as Model<never>,
  IssueModel as unknown as Model<never>,
  IssueCommentModel as unknown as Model<never>,
  PullRequestModel as unknown as Model<never>,
  StarModel as unknown as Model<never>,
  FollowModel as unknown as Model<never>,
  NotificationModel as unknown as Model<never>,
  ActivityDailyModel as unknown as Model<never>,
  AuditLogModel as unknown as Model<never>,
  PersonalAccessTokenModel as unknown as Model<never>,
];

export interface IndexSyncSummary {
  modelsProcessed: number;
  collections: Array<{ name: string; indexCount: number }>;
}

/**
 * Idempotently creates all declared Mongoose schema indexes across all collections.
 * Designed to run explicitly during deploys / CI when MONGO_AUTO_INDEX=false in production.
 */
export async function ensureAllDatabaseIndexes(): Promise<IndexSyncSummary> {
  const collections: Array<{ name: string; indexCount: number }> = [];

  for (const model of ALL_MODELS) {
    await model.createIndexes();
    const existing = await model.collection.indexes();
    collections.push({
      name: model.collection.collectionName,
      indexCount: existing.length,
    });
  }

  return {
    modelsProcessed: ALL_MODELS.length,
    collections,
  };
}
