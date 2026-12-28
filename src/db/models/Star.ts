import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface StarDocument extends Document {
  user: Types.ObjectId;
  repo: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

const starSchema = new Schema<StarDocument>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    repo: {
      type: Schema.Types.ObjectId,
      ref: "Repository",
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

starSchema.index({ user: 1, repo: 1 }, { unique: true });
starSchema.index({ repo: 1, _id: -1 });

export const StarModel =
  (models.Star as Model<StarDocument> | undefined) || model<StarDocument>("Star", starSchema);
