import { SHA256_HEX_REGEX } from "@reposphere/core";
import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface BranchDocument extends Document {
  repo: Types.ObjectId;
  name: string;
  head: string;
  protected: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

const branchSchema = new Schema<BranchDocument>(
  {
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 120,
    },
    head: {
      type: String,
      required: true,
      match: SHA256_HEX_REGEX,
    },
    protected: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

branchSchema.index({ repo: 1, name: 1 }, { unique: true });

export const BranchModel =
  (models.Branch as Model<BranchDocument> | undefined) ||
  model<BranchDocument>("Branch", branchSchema);
