import { MAX_FILES_PER_COMMIT, SHA256_HEX_REGEX } from "@reposphere/core";
import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface CommitTreeItem {
  path: string;
  blob: string;
  size: number;
  mode: "100644" | "100755";
}

export interface CommitAuthorInfo {
  user?: Types.ObjectId | null;
  name: string;
  email: string;
  timestampSeconds: number;
}

export interface CommitDocument extends Document {
  repo: Types.ObjectId;
  hash: string;
  parents: string[];
  treeHash: string;
  tree: CommitTreeItem[];
  author: CommitAuthorInfo;
  message: string;
  committedAt: Date;
  createdAt?: Date;
}

const commitTreeItemSchema = new Schema<CommitTreeItem>(
  {
    path: {
      type: String,
      required: true,
    },
    blob: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    size: {
      type: Number,
      required: true,
      min: 0,
    },
    mode: {
      type: String,
      enum: ["100644", "100755"],
      required: true,
    },
  },
  { _id: false }
);

const commitAuthorSchema = new Schema<CommitAuthorInfo>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    name: {
      type: String,
      required: true,
      maxlength: 200,
    },
    email: {
      type: String,
      required: true,
      maxlength: 320,
    },
    timestampSeconds: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const commitSchema = new Schema<CommitDocument>(
  {
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
    hash: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    parents: {
      type: [String],
      default: [],
    },
    treeHash: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    tree: {
      type: [commitTreeItemSchema],
      default: [],
      validate: {
        validator: (arr: CommitTreeItem[]) => arr.length <= MAX_FILES_PER_COMMIT,
        message: `Commit tree exceeds limit of ${MAX_FILES_PER_COMMIT} entries`,
      },
    },
    author: {
      type: commitAuthorSchema,
      required: true,
    },
    message: {
      type: String,
      default: "",
      maxlength: 65536,
    },
    committedAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

commitSchema.index({ repo: 1, hash: 1 }, { unique: true });
commitSchema.index({ repo: 1, createdAt: -1, _id: -1 });
commitSchema.index({ repo: 1, "author.user": 1, createdAt: -1 });

export const CommitModel =
  (models.Commit as Model<CommitDocument> | undefined) ||
  model<CommitDocument>("Commit", commitSchema);
