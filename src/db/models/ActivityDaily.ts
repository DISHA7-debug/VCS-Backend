import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface ActivityDailyDocument extends Document {
  user: Types.ObjectId;
  date: string;
  publicCount: number;
  privateCount: number;
  createdAt?: Date;
  updatedAt?: Date;
}

const activityDailySchema = new Schema<ActivityDailyDocument>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    date: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    publicCount: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    privateCount: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

activityDailySchema.index({ user: 1, date: 1 }, { unique: true });

export const ActivityDailyModel =
  (models.ActivityDaily as Model<ActivityDailyDocument> | undefined) ||
  model<ActivityDailyDocument>("ActivityDaily", activityDailySchema);
