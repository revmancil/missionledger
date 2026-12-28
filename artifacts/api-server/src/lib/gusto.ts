/**
 * The connection to a church's own Gusto account (Gusto "App Integration", OAuth2).
 * https://docs.gusto.com/app-integrations
 *
 * Gusto runs payroll and pays people; MissionLedger only reads what was run. Tokens are stored
 * encrypted. Responses hold pay details, so they are never logged.
 */
import { pool } from "@workspace/db";
import { decryptSecret, encryptSecret, isEncryptionConfigured } from "./secretBox";

export const GUSTO_API_VERSION = "2026-12-01";

export interface GustoConfig {
  base: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  demo: boolean;
}

/** Null until the server has its Gusto keys and an encryption key for the tokens. */
export function gustoConfig(): GustoConfig | null {
  const clientId = process.env.GUSTO_CLIENT_ID?.trim();
  const clientSecret = process.env.GUSTO_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GUSTO_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri || !isEncryptionConfigured()) return null;
  // A stand-in server on this computer, for testing. Anything else is ignored.
  const override = process.env.GUSTO_API_BASE?.trim();
  const local = override && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(override) ? override : null;
  const production = process.env.GUSTO_ENVIRONMENT === "production";
  return {
    base: local ?? (production ? "https://api.gusto.com" : "https://api.gusto-demo.com"),
    clientId,
    clientSecret,
    redirectUri,
    demo: !production,
  };
}

export class GustoError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

const RECONNECT = "Gusto no longer accepts this connection. Disconnect and connect again.";

async function send(
  config: GustoConfig,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<any> {
  let response: Response;
  try {
    response = await fetch(config.base + path, {
      method: options.method ?? "GET",
      headers: {
        Accept: "application/json",
        "X-Gusto-API-Version": GUSTO_API_VERSION,
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new GustoError("Gusto couldn't be reached. Try again in a few minutes.");
  }
  if (!response.ok) {
    console.error(`[gusto] ${options.method ?? "GET"} ${path.split("?")[0]} answered ${response.status}`);
    if (response.status === 401) throw new GustoError(RECONNECT, 409);
    if (response.status === 403) throw new GustoError("Gusto didn't allow that. The connection is missing a permission.", 502);
    if (response.status === 404) throw new GustoError("Gusto didn't find that payroll.", 404);
    if (response.status === 429) throw new GustoError("Gusto is limiting requests. Wait a minute and try again.", 429);
    throw new GustoError(`Gusto returned an error (${response.status}). Try again later.`);
  }
  return response.status === 204 ? null : response.json().catch(() => null);
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
}

const expiry = (tokens: Tokens) => new Date(Date.now() + (tokens.expires_in ?? 7200) * 1000);

export function authorizeUrl(config: GustoConfig, state: string): string {
  const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code", state });
  return `${config.base}/oauth/authorize?${query}`;
}

const credentials = (config: GustoConfig) => ({
  client_id: config.clientId,
  client_secret: config.clientSecret,
  redirect_uri: config.redirectUri,
});

/** Finishes the connection: trades the code for tokens and finds which Gusto company said yes. */
export async function completeConnection(config: GustoConfig, companyId: string, userId: string, code: string): Promise<void> {
  const tokens = (await send(config, "/oauth/token", {
    method: "POST",
    body: { ...credentials(config), code, grant_type: "authorization_code" },
  }).catch((err) => {
    throw err instanceof GustoError && err.status !== 429 ? new GustoError("Gusto didn't accept the sign-in. Start the connection again.", 400) : err;
  })) as Tokens;
  const info = await send(config, "/v1/token_info", { token: tokens.access_token });
  const uuid = info?.resource?.type === "Company" ? String(info.resource.uuid) : null;
  if (!uuid) throw new GustoError("Gusto didn't say which company was connected.");
  const company = await send(config, `/v1/companies/${encodeURIComponent(uuid)}`, { token: tokens.access_token }).catch(() => null);
  await pool.query(
    `UPDATE gusto_connections
        SET gusto_company_uuid = $2, gusto_company_name = $3, access_token = $4, refresh_token = $5,
            token_expires_at = $6, connected_by = $7, connected_at = NOW(), oauth_state = NULL, oauth_state_expires = NULL
      WHERE company_id = $1`,
    [
      companyId, uuid, company?.name ?? company?.trade_name ?? null,
      encryptSecret(tokens.access_token, { required: true }), encryptSecret(tokens.refresh_token, { required: true }),
      expiry(tokens), userId,
    ],
  );
}

/**
 * A current access token and the Gusto company it is for. A refresh token works only once, so
 * renewing holds a lock on the row and saves the new one before anyone else can use the old.
 */
export async function gustoAccess(config: GustoConfig, companyId: string): Promise<{ token: string; company: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT gusto_company_uuid AS company, access_token, refresh_token, token_expires_at FROM gusto_connections
        WHERE company_id = $1 FOR UPDATE`,
      [companyId],
    );
    const row = rows[0];
    if (!row?.refresh_token) throw new GustoError("Gusto isn't connected.", 409);
    let token: string = decryptSecret(row.access_token);
    if (new Date(row.token_expires_at).getTime() < Date.now() + 60_000) {
      const tokens = (await send(config, "/oauth/token", {
        method: "POST",
        body: { ...credentials(config), refresh_token: decryptSecret(row.refresh_token), grant_type: "refresh_token" },
      }).catch((err) => {
        // Only a refusal means the connection is dead; an outage must not look like one.
        throw err instanceof GustoError && err.message.includes("(400)") ? new GustoError(RECONNECT, 409) : err;
      })) as Tokens;
      token = tokens.access_token;
      await client.query(
        `UPDATE gusto_connections SET access_token = $2, refresh_token = $3, token_expires_at = $4 WHERE company_id = $1`,
        [companyId, encryptSecret(tokens.access_token, { required: true }), encryptSecret(tokens.refresh_token, { required: true }), expiry(tokens)],
      );
    }
    await client.query("COMMIT");
    return { token, company: row.company };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Tells Gusto to forget the token. Disconnecting here goes ahead even if Gusto can't be told. */
export async function revokeAccess(config: GustoConfig, accessToken: string): Promise<void> {
  await send(config, "/oauth/revoke", {
    method: "POST",
    body: { client_id: config.clientId, client_secret: config.clientSecret, token: decryptSecret(accessToken) },
  }).catch(() => {});
}

/** Payrolls Gusto has processed, paid between the two dates. Ones run outside Gusto are left out. */
export async function listPayrolls(config: GustoConfig, companyId: string, from: string, to: string): Promise<any[]> {
  const { token, company } = await gustoAccess(config, companyId);
  const all: any[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const query = new URLSearchParams({
      processing_statuses: "processed", payroll_types: "regular,off_cycle", include: "totals",
      start_date: from, end_date: to, date_filter_by: "check_date", page: String(page), per: "100",
    });
    const rows = await send(config, `/v1/companies/${encodeURIComponent(company)}/payrolls?${query}`, { token });
    if (!Array.isArray(rows)) throw new GustoError("Gusto's list of payrolls wasn't in the expected form.");
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}

/** One payroll with every employee's amounts. */
export async function getPayroll(config: GustoConfig, companyId: string, payrollId: string): Promise<any> {
  const { token, company } = await gustoAccess(config, companyId);
  let payroll: any = null;
  for (let page = 1; page <= 20; page += 1) {
    const query = new URLSearchParams({ include: "taxes,benefits,deductions", page: String(page), per: "100" });
    const part = await send(config, `/v1/companies/${encodeURIComponent(company)}/payrolls/${encodeURIComponent(payrollId)}?${query}`, { token });
    const rows = part?.employee_compensations ?? [];
    if (!payroll) payroll = { ...part, employee_compensations: [...rows] };
    else payroll.employee_compensations.push(...rows);
    if (rows.length < 100) break;
  }
  return payroll;
}
