import { Schema, model, models, type Document, type Model, type Types } from "mongoose";
import { LIMITS } from "../../config/constants";

export type PullRequestState = "open" | "merged" | "closed";

export interface PullRequestDocument extends Document {
  repo: Types.ObjectId;
  number: number;
  title: string;
  body: string;
  state: PullRequestState;
  sourceBranch: string;
  targetBranch: string;
  headHash: string;
  baseHash: string;
  author: Types.ObjectId;
  mergedBy: Types.ObjectId | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const pullRequestSchema = new Schema<PullRequestDocument>(
  {
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
    number: {
      type: Number,
      required: true,
      min: 1,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    body: {
      type: String,
      default: "",
      maxlength: LIMITS.ISSUE_BODY_MAX_BYTES,
    },
    state: {
      type: String,
      enum: ["open", "merged", "closed"],
      default: "open",
      required: true,
    },
    sourceBranch: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    targetBranch: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    headHash: {
      type: String,
      required: true,
      match: /^[a-f0-9]{64}$/,
    },
    baseHash: {
      type: String,
      required: true,
      match: /^[a-f0-9]{64}$/,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    mergedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    mergedAt: {
      type: Date,
      default: null,
    },
    closedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

pullRequestSchema.index({ repo: 1, number: 1 }, { unique: true });
pullRequestSchema.index({ repo: 1, state: 1, createdAt: -1, _id: -1 });

export const PullRequestModel =
  (models.PullRequest as Model<PullRequestDocument> | undefined) ||
  model<PullRequestDocument>("PullRequest", pullRequestSchema);
