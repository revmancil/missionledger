import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import dashboardRouter from "./dashboard";
import donationsRouter from "./donations";
import donorsRouter from "./donors";
import expensesRouter from "./expenses";
import fundsRouter from "./funds";
import accountsRouter from "./accounts";
import vendorsRouter from "./vendors";
import billsRouter from "./bills";
import checksRouter from "./checks";
import payrollRouter from "./payroll";
import payrollTaxesRouter from "./payrollTaxes";
import pledgesRouter from "./pledges";
import journalEntriesRouter from "./journal-entries";
import bankAccountsRouter from "./bank-accounts";
import bankTransactionsRouter from "./bank-transactions";
import reportsRouter from "./reports";
import companiesRouter from "./companies";
import usersRouter from "./users";
import budgetsRouter from "./budgets";
import reconciliationRouter from "./reconciliation";
import chartOfAccountsRouter from "./chart-of-accounts";
import transactionsRouter from "./transactions";
import openingBalanceRouter from "./opening-balance";
import trialBalanceRouter from "./trial-balance";
import periodCloseRouter from "./period-close";
import masterAdminRouter from "./master-admin";
import helpMessagesRouter from "./help-messages";
import stripeRouter from "./stripe";
import plaidRouter from "./plaid";
import financialSummaryRouter from "./financial-summary";
import passwordResetRouter from "./password-reset";
import customReportsRouter from "./custom-reports";
import zeffyRouter from "./zeffy";
import boardReportRouter from "./board-report";
import donorDirectoryRouter from "./donor-directory";
import pledgeCampaignsRouter from "./pledge-campaigns";
import attachmentsRouter from "./attachments";
import entitlementsRouter from "./entitlements";
import w9sRouter from "./w9s";
import form1099Router from "./form1099";
import qboImportRouter from "./qbo-import";
import { authLimiter } from "../lib/rateLimiters";

const router: IRouter = Router();

router.use("/healthz", healthRouter);
// Throttle only the credential-handling endpoints. Session endpoints like /auth/me are
// hit on every page load and must not share a 20-per-15-minutes budget.
router.post(
  [
    "/auth/login",
    "/auth/admin-login",
    "/auth/register",
    "/auth/find-user-id",
    "/auth/forgot-password",
    "/auth/reset-password",
    "/auth/change-password",
    "/auth/mfa/enable",
    "/auth/mfa/disable",
  ],
  authLimiter,
);
router.use("/auth", authRouter);
router.use("/dashboard", dashboardRouter);
router.use("/donations", donationsRouter);
router.use("/donors", donorsRouter);
router.use("/expenses", expensesRouter);
router.use("/funds", fundsRouter);
router.use("/accounts", accountsRouter);
router.use("/vendors", vendorsRouter);
router.use("/bills", billsRouter);
router.use("/checks", checksRouter);
router.use("/payroll/taxes", payrollTaxesRouter);
router.use("/payroll", payrollRouter);
router.use("/pledges", pledgesRouter);
router.use("/journal-entries", journalEntriesRouter);
router.use("/bank-accounts", bankAccountsRouter);
router.use("/bank-transactions", bankTransactionsRouter);
router.use("/reports", reportsRouter);
router.use("/companies", companiesRouter);
router.use("/users", usersRouter);
router.use("/budgets", budgetsRouter);
router.use("/reconciliation", reconciliationRouter);
router.use("/chart-of-accounts", chartOfAccountsRouter);
router.use("/transactions", transactionsRouter);
router.use("/opening-balance", openingBalanceRouter);
router.use("/trial-balance", trialBalanceRouter);
router.use("/period-close", periodCloseRouter);
router.use("/master-admin", masterAdminRouter);
router.use("/help-messages", helpMessagesRouter);
router.use("/stripe", stripeRouter);
router.use("/plaid", plaidRouter);
router.use("/financial-summary", financialSummaryRouter);
router.use("/auth", passwordResetRouter);
router.use("/custom-reports", customReportsRouter);
router.use("/zeffy", zeffyRouter);
router.use("/board-report", boardReportRouter);
router.use("/donor-directory", donorDirectoryRouter);
router.use("/pledge-campaigns", pledgeCampaignsRouter);
router.use("/attachments", attachmentsRouter);
router.use("/entitlements", entitlementsRouter);
router.use("/w9s", w9sRouter);
router.use("/1099s", form1099Router);
router.use("/qbo-import", qboImportRouter);

export default router;
