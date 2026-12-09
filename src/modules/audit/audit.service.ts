import { AuditLogModel } from "../../db/models/AuditLog";
import { truncateIp } from "../../utils/ip";

export interface RecordAuditParams {
  actor?: string | null;
  action: string;
  target?: string;
  ip?: string;
  userAgent?: string;
}

export async function recordAuditLog(params: RecordAuditParams): Promise<void> {
  await AuditLogModel.create({
    actor: params.actor ?? null,
    action: params.action,
    target: params.target ?? "",
    ip: truncateIp(params.ip),
    userAgent: (params.userAgent ?? "").slice(0, 256),
    at: new Date(),
  });
}
