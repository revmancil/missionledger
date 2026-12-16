import { pool } from "@workspace/db";
import { decryptSecret, encryptSecret, isEncrypted, isEncryptionConfigured } from "./secretBox";

/** Display form of a stored tax ID: last four characters only. Null when none is on file. */
export function maskStoredTaxId(stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    const chars = decryptSecret(stored).replace(/[^a-zA-Z0-9]/g, "");
    return chars.length > 4 ? `••••${chars.slice(-4)}` : "••••";
  } catch (err) {
    console.error("[taxId] stored value could not be decrypted:", (err as Error).message);
    return "••••";
  }
}

/**
 * Boot-time cleanup, safe to run repeatedly:
 *  - encrypts vendor tax IDs saved before encryption existed (when APP_ENCRYPTION_KEY is set);
 *  - removes tax IDs that the invoice scanner used to copy into attachment metadata.
 */
export async function protectStoredTaxIds(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, tax_id FROM vendors WHERE tax_id IS NOT NULL AND tax_id <> ''`,
  );
  const plaintext = rows.filter((r) => !isEncrypted(r.tax_id as string));
  if (isEncryptionConfigured()) {
    for (const r of plaintext) {
      await pool.query(`UPDATE vendors SET tax_id = $1 WHERE id = $2 AND tax_id = $3`, [
        encryptSecret(r.tax_id as string, { required: true }),
        r.id,
        r.tax_id,
      ]);
    }
    console.log(`[taxId] ${rows.length} vendor tax ID(s) on file; ${plaintext.length} newly encrypted.`);
  } else if (plaintext.length > 0) {
    console.warn(
      `[taxId] APP_ENCRYPTION_KEY is not set: ${plaintext.length} vendor tax ID(s) are stored UNENCRYPTED. ` +
        "They are hidden from unauthorized users, but set the key to encrypt them.",
    );
  }

  const { rows: scans } = await pool.query(
    `SELECT id, extracted_json FROM attachments WHERE extracted_json LIKE '%vendorTaxId%'`,
  );
  for (const s of scans) {
    let cleaned: string | null = null;
    try {
      const parsed = JSON.parse(s.extracted_json as string);
      delete parsed.vendorTaxId;
      cleaned = JSON.stringify(parsed);
    } catch {
      cleaned = null;
    }
    await pool.query(`UPDATE attachments SET extracted_json = $1 WHERE id = $2`, [cleaned, s.id]);
  }
  if (scans.length > 0) console.log(`[taxId] Removed tax IDs from ${scans.length} saved invoice scan(s).`);
}
