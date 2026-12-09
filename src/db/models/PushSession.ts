import { SHA256_HEX_REGEX } from "@reposphere/core";
import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export type PushSessionStatus = "pending" | "finalizing" | "finalized" | "released";

export interface PushSessionBlobEntry {
  hash: string;
  sizeBytes: number;
}

export interface PushFinalizeResult {
  branch: string;
  head: string;
  commitsCount: number;
  addedBytes: number;
}

export interface PushSessionDocument extends Document {
  repo: Types.ObjectId;
  repoOwner: Types.ObjectId;
  actor: Types.ObjectId;
  branch: string;
  expectedOldHead: string | null;
  newHead: string;
  commitHashes: string[];
  manifestBlobs: PushSessionBlobEntry[];
  unrecordedBlobs: PushSessionBlobEntry[];
  missingBlobs: PushSessionBlobEntry[];
  reservedBytes: number;
  status: PushSessionStatus;
  finalizedAt: Date | null;
  finalizedResult: PushFinalizeResult | null;
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

const pushSessionBlobSchema = new Schema<PushSessionBlobEntry>(
  {
    hash: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    sizeBytes: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const pushFinalizeResultSchema = new Schema<PushFinalizeResult>(
  {
    branch: { type: String, required: true },
    head: { type: String, required: true, match: SHA256_HEX_REGEX },
    commitsCount: { type: Number, required: true, min: 0 },
    addedBytes: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const pushSessionSchema = new Schema<PushSessionDocument>(
  {
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
    repoOwner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    actor: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    branch: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 120,
    },
    expectedOldHead: {
      type: String,
      default: null,
    },
    newHead: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    commitHashes: {
      type: [String],
      default: [],
    },
    manifestBlobs: {
      type: [pushSessionBlobSchema],
      default: [],
    },
    unrecordedBlobs: {
      type: [pushSessionBlobSchema],
      default: [],
    },
    missingBlobs: {
      type: [pushSessionBlobSchema],
      default: [],
    },
    reservedBytes: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    status: {
      type: String,
      enum: ["pending", "finalizing", "finalized", "released"],
      default: "pending",
      required: true,
    },
    finalizedAt: {
      type: Date,
      default: null,
    },
    finalizedResult: {
      type: pushFinalizeResultSchema,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

pushSessionSchema.index({ repo: 1, actor: 1, status: 1 });
pushSessionSchema.index({ actor: 1, status: 1, expiresAt: 1 });
pushSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });

export const PushSessionModel =
  (models.PushSession as Model<PushSessionDocument> | undefined) ||
  model<PushSessionDocument>("PushSession", pushSessionSchema);
