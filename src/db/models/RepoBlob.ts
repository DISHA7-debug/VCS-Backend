import { SHA256_HEX_REGEX } from "@reposphere/core";
import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface RepoBlobDocument extends Document {
  repo: Types.ObjectId;
  hash: string;
  sizeBytes: number;
  createdAt?: Date;
  updatedAt?: Date;
}

const repoBlobSchema = new Schema<RepoBlobDocument>(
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
    sizeBytes: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

repoBlobSchema.index({ repo: 1, hash: 1 }, { unique: true });

export const RepoBlobModel =
  (models.RepoBlob as Model<RepoBlobDocument> | undefined) ||
  model<RepoBlobDocument>("RepoBlob", repoBlobSchema);
