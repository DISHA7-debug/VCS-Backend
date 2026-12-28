import mongoose, { Schema, type InferSchemaType } from "mongoose";

const UserSchema = new Schema(
  {
    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: /^[a-z0-9-]{3,39}$/,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    passwordHash: {
      type: String,
      select: false,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },
    avatarUrl: {
      type: String,
    },
    bio: {
      type: String,
      maxlength: 500,
    },
    oauth: {
      github: {
        id: { type: String },
      },
    },
    counts: {
      followers: { type: Number, default: 0 },
      following: { type: Number, default: 0 },
      repos: { type: Number, default: 0 },
      storageBytes: { type: Number, default: 0, min: 0 },
    },
    repositories: [{ type: Schema.Types.ObjectId, ref: "Repository" }],
    followedUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
    starRepos: [{ type: Schema.Types.ObjectId, ref: "Repository" }],
  },
  {
    timestamps: true,
  }
);

UserSchema.index({ username: "text", bio: "text" }, { weights: { username: 10, bio: 2 } });

export type UserDocument = InferSchemaType<typeof UserSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const UserModel =
  (mongoose.models.User as mongoose.Model<UserDocument> | undefined) ||
  mongoose.model<UserDocument>("User", UserSchema);
