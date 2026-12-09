import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export const PAT_SCOPES = ["repo:read", "repo:write", "user:read"] as const;
export type PatScope = (typeof PAT_SCOPES)[number];

export interface PersonalAccessTokenDocument extends Document {
  user: Types.ObjectId;
  name: string;
  prefix: string;
  tokenHash: string;
  scopes: PatScope[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt?: Date;
}

const patSchema = new Schema<PersonalAccessTokenDocument>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 100,
    },
    prefix: {
      type: String,
      required: true,
      match: /^[a-f0-9]{8}$/,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    scopes: {
      type: [{ type: String, enum: PAT_SCOPES }],
      required: true,
      validate: {
        validator: (arr: PatScope[]) => arr.length > 0,
        message: "At least one scope is required",
      },
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    lastUsedAt: {
      type: Date,
      default: null,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

patSchema.index({ user: 1, revokedAt: 1, createdAt: -1 });

export const PersonalAccessTokenModel =
  (models.PersonalAccessToken as Model<PersonalAccessTokenDocument> | undefined) ||
  model<PersonalAccessTokenDocument>("PersonalAccessToken", patSchema);
