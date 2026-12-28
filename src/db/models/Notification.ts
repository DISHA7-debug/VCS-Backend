import { Schema, model, models, type Document, type Model, type Types } from "mongoose";

export type NotificationType =
  | "repo.starred"
  | "user.followed"
  | "issue.commented"
  | "pull_request.opened"
  | "pull_request.merged";

export interface NotificationDocument extends Document {
  recipient: Types.ObjectId;
  actor: Types.ObjectId | null;
  type: NotificationType;
  title: string;
  link: string;
  readAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const notificationSchema = new Schema<NotificationDocument>(
  {
    recipient: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    actor: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    type: {
      type: String,
      enum: [
        "repo.starred",
        "user.followed",
        "issue.commented",
        "pull_request.opened",
        "pull_request.merged",
      ],
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    link: {
      type: String,
      default: "",
      maxlength: 300,
    },
    readAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

notificationSchema.index({ recipient: 1, createdAt: -1, _id: -1 });
notificationSchema.index({ recipient: 1, readAt: 1 });

export const NotificationModel =
  (models.Notification as Model<NotificationDocument> | undefined) ||
  model<NotificationDocument>("Notification", notificationSchema);
