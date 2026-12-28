import { db, auditLogs } from "@workspace/db";
import { Request } from "express";

export interface AuditParams {
  req?: Request;
  companyId: string;
  userId: string;
  userEmail?: string | null;
  userName?: string | null;
  action: "CREATE" | "UPDATE" | "DELETE" | "VOID" | "LOGIN" | "LOGOUT" | "PERIOD_CLOSE" | "PERIOD_REOPEN" | "RESTORE" | "IMPERSONATE_START" | "IMPERSONATE_END" | "MFA_ENABLED" | "MFA_DISABLED" | "VIEW_TAX_ID" | "VIEW_W9";
  entityType: "TRANSACTION" | "JOURNAL_ENTRY" | "ACCOUNT" | "FUND" | "USER" | "SESSION" | "PERIOD" | "OPENING_BALANCE" | "ATTACHMENT" | "VENDOR" | "W9" | "COMPANY" | "MEMBER";
  entityId?: string | null;
  description: string;
  oldValue?: Record<string, unknown> | null;
  newValue?: Record<string, unknown> | null;
}

/** Fire-and-forget audit writer — never throws. */
export function logAudit(params: AuditParams): void {
  const {
    req, companyId, userId, userEmail, userName,
    action, entityType, entityId, description,
    oldValue, newValue,
  } = params;

  // req.ip honors the configured trusted-proxy depth; the raw leftmost X-Forwarded-For
  // entry is whatever the client chose to send.
  const ipAddress = req ? (req.ip ?? req.socket?.remoteAddress ?? null) : null;

  db.insert(auditLogs).values({
    companyId,
    userId,
    userEmail: userEmail ?? null,
    userName: userName ?? null,
    action,
    entityType,
    entityId: entityId ?? null,
    description,
    oldValue: oldValue ? JSON.stringify(oldValue) : null,
    newValue: newValue ? JSON.stringify(newValue) : null,
    ipAddress,
  }).catch((err) => {
    console.error("[Audit] Failed to write log:", err?.message ?? err);
  });
}

/** Snapshot helper — strips internal Drizzle cruft, converts dates to strings. */
export function snap(obj: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!obj) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v instanceof Date) out[k] = v.toISOString();
    else out[k] = v;
  }
  return out;
}
