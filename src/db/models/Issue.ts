import { Schema, model, models, type Document, type Model, type Types } from "mongoose";
import { LIMITS } from "../../config/constants";

export interface IssueDocument extends Document {
  repo: Types.ObjectId;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  author: Types.ObjectId;
  assignees: Types.ObjectId[];
  labels: string[];
  closedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const issueSchema = new Schema<IssueDocument>(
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
      enum: ["open", "closed"],
      default: "open",
      required: true,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    assignees: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    labels: {
      type: [String],
      default: [],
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

issueSchema.index({ repo: 1, number: 1 }, { unique: true });
issueSchema.index({ repo: 1, state: 1, createdAt: -1, _id: -1 });

export const IssueModel =
  (models.Issue as Model<IssueDocument> | undefined) ||
  model<IssueDocument>("Issue", issueSchema);
