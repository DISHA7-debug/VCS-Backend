import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export interface FollowDocument extends Document {
  follower: Types.ObjectId;
  followee: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

const followSchema = new Schema<FollowDocument>(
  {
    follower: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    followee: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

followSchema.index({ follower: 1, followee: 1 }, { unique: true });
followSchema.index({ followee: 1, _id: -1 });
followSchema.index({ follower: 1, _id: -1 });

export const FollowModel =
  (models.Follow as Model<FollowDocument> | undefined) ||
  model<FollowDocument>("Follow", followSchema);
