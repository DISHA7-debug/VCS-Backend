import { Schema, model, models, type Document, type Types } from "mongoose";

export interface AuditLogDocument extends Document {
  actor: Types.ObjectId | null;
  action: string;
  target: string;
  ip: string;
  userAgent: string;
  at: Date;
}

const auditLogSchema = new Schema<AuditLogDocument>(
  {
    actor: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    action: {
      type: String,
      required: true,
      index: true,
    },
    target: {
      type: String,
      default: "",
    },
    ip: {
      type: String,
      default: "",
    },
    userAgent: {
      type: String,
      default: "",
    },
    at: {
      type: Date,
      default: () => new Date(),
      index: true,
    },
  },
  {
    versionKey: false,
  }
);

auditLogSchema.index({ actor: 1, at: -1 });
auditLogSchema.index({ action: 1, at: -1 });

export const AuditLogModel =
  models.AuditLog || model<AuditLogDocument>("AuditLog", auditLogSchema);
