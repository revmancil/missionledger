import { pgTable, text, boolean, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { roleEnum } from "./companies";

export const users = pgTable("users", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  companyId: text("company_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name"),
  email: text("email").notNull(),
  password: text("password").notNull(),
  role: roleEnum("role").notNull().default("VIEWER"),
  isActive: boolean("is_active").notNull().default(true),
  isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
  passwordChangedAt: timestamp("password_changed_at"),
  /** The current password was chosen by someone else (an admin). The API is locked until the user picks their own. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /** AES-GCM encrypted TOTP seed (see lib/secretBox). Never returned by the API. */
  totpSecret: text("totp_secret"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  /** Last accepted TOTP time-step, so a code cannot be replayed within its validity window. */
  totpLastStep: integer("totp_last_step"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertUserSchema = createInsertSchema(users).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;
