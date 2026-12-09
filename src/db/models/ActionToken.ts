import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export type ActionTokenType = "verify_email" | "reset_password";

export interface ActionTokenDocument extends Document {
  user: Types.ObjectId;
  type: ActionTokenType;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt?: Date;
}

const actionTokenSchema = new Schema<ActionTokenDocument>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ["verify_email", "reset_password"],
      required: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    usedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

actionTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
actionTokenSchema.index({ user: 1, type: 1, usedAt: 1 });

export const ActionTokenModel =
  (models.ActionToken as Model<ActionTokenDocument> | undefined) ||
  model<ActionTokenDocument>("ActionToken", actionTokenSchema);
