import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface RepositoryCollaborator {
  user: Types.ObjectId;
  role: "read" | "write";
}

export interface RepositoryDocument extends Document {
  owner: Types.ObjectId;
  name: string;
  nameLower: string;
  description: string;
  visibility: "public" | "private";
  defaultBranch: string;
  collaborators: RepositoryCollaborator[];
  topics: string[];
  starCount: number;
  openIssueCount: number;
  issueCounter: number;
  prCounter: number;
  sizeBytes: number;
  pushedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const collaboratorSchema = new Schema<RepositoryCollaborator>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    role: {
      type: String,
      enum: ["read", "write"],
      required: true,
    },
  },
  { _id: false }
);

const repositorySchema = new Schema<RepositoryDocument>(
  {
    owner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9._-]{1,100}$/,
    },
    nameLower: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    description: {
      type: String,
      default: "",
      maxlength: 1000,
    },
    visibility: {
      type: String,
      enum: ["public", "private"],
      default: "public",
      required: true,
    },
    defaultBranch: {
      type: String,
      default: "main",
      maxlength: 120,
    },
    collaborators: {
      type: [collaboratorSchema],
      default: [],
    },
    topics: {
      type: [String],
      default: [],
    },
    starCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    openIssueCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    issueCounter: {
      type: Number,
      default: 0,
      min: 0,
    },
    prCounter: {
      type: Number,
      default: 0,
      min: 0,
    },
    sizeBytes: {
      type: Number,
      default: 0,
      min: 0,
    },
    pushedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

repositorySchema.pre("validate", function () {
  if (this.name) {
    this.nameLower = this.name.trim().toLowerCase();
  }
});

repositorySchema.index({ owner: 1, nameLower: 1 }, { unique: true });
repositorySchema.index({ owner: 1, updatedAt: -1 });
repositorySchema.index({ visibility: 1, starCount: -1 });
repositorySchema.index({ visibility: 1, createdAt: -1, _id: -1 });
repositorySchema.index({ name: "text", description: "text" });

export const RepositoryModel =
  (models.Repository as Model<RepositoryDocument> | undefined) ||
  model<RepositoryDocument>("Repository", repositorySchema);
