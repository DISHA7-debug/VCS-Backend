import { Schema, model, models, type Document, type Model, type Types } from "mongoose";
import { LIMITS } from "../../config/constants";

export interface IssueCommentDocument extends Document {
  issue: Types.ObjectId;
  repo: Types.ObjectId;
  author: Types.ObjectId;
  body: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const issueCommentSchema = new Schema<IssueCommentDocument>(
  {
    issue: {
      type: Schema.Types.ObjectId,
      ref: "Issue",
      required: true,
    },
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    body: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: LIMITS.ISSUE_BODY_MAX_BYTES,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

issueCommentSchema.index({ issue: 1, createdAt: 1, _id: 1 });
issueCommentSchema.index({ repo: 1 });

export const IssueCommentModel =
  (models.IssueComment as Model<IssueCommentDocument> | undefined) ||
  model<IssueCommentDocument>("IssueComment", issueCommentSchema);
