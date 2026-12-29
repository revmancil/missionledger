/**
 * Member records (Enterprise). A member and a giver are the same record in the directory, so gifts
 * and pledges stay attached. Profiles need member access; giving shows only with finance access and
 * pastoral notes only to people named for them.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { pool } from "@workspace/db";
import { requireAuth } from "../lib/auth";
import { requireEnterprise } from "../lib/entitlements";
import { logAudit } from "../lib/audit";
import { decryptSecret, encryptSecret, isEncryptionConfigured } from "../lib/secretBox";
import { decodeUpload, ImportFileError, readTable } from "../lib/qboFiles";
import { assignGifts, loadGifts, loadPeople, personKey } from "../lib/giving";
import {
  HOUSEHOLD_ROLES, STATUSES, parseMemberList, planImport, readDate,
  type Decision, type ImportRow,
} from "../lib/memberImport";

type PoolClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
  release: () => void;
};

const router = Router();
const PAGE = 100;

class MemberError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof MemberError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof ImportFileError) return void res.status(400).json({ error: err.message });
  console.error(`[members] ${what} failed:`, err);
  res.status(500).json({ error: "Internal server error" });
}

function requireMemberAccess(req: Request<any>, res: Response, next: NextFunction): void {
  if ((req as any).user?.memberAccess !== true) {
    res.status(403).json({ error: "MEMBER_ACCESS_REQUIRED", message: "Member records require member access. Ask a Primary Admin to grant it." });
    return;
  }
  next();
}

function requirePastoralAccess(req: Request<any>, res: Response, next: NextFunction): void {
  if ((req as any).user?.pastoralAccess !== true) {
    res.status(403).json({ error: "PASTORAL_ACCESS_REQUIRED", message: "Pastoral notes are limited to the people named for them." });
    return;
  }
  next();
}

/** Counts only, so the pastor and board can have them without seeing anyone's record. */
function requireOverviewAccess(req: Request<any>, res: Response, next: NextFunction): void {
  const user = (req as any).user;
  if (user?.memberAccess !== true && user?.role !== "PASTOR" && user?.role !== "OFFICER") {
    res.status(403).json({ error: "MEMBER_ACCESS_REQUIRED", message: "The membership overview is for the pastor, the board and people with member access." });
    return;
  }
  next();
}

// Ahead of the member-access rule below, which would shut out the pastor and board.
router.get("/overview", requireAuth, requireEnterprise, requireOverviewAccess, async (req, res) => {
  try {
    const active = "member_status = 'MEMBER' AND is_active";
    const adult = `${active} AND (birth_date <= CURRENT_DATE - INTERVAL '18 years' OR (birth_date IS NULL AND household_role IN ('HEAD', 'SPOUSE')))`;
    const child = `${active} AND (birth_date > CURRENT_DATE - INTERVAL '18 years' OR (birth_date IS NULL AND household_role = 'CHILD'))`;
    const count = (where: string, what = "*") => `COUNT(${what}) FILTER (WHERE ${where})::int`;
    const { rows } = await pool.query(
      `SELECT ${count(active)} AS "activeMembers",
              ${count("member_status = 'MEMBER' AND NOT is_active")} AS "inactiveMembers",
              ${count(active, "DISTINCT household_id")} AS families,
              ${count(`${active} AND household_id IS NULL`)} AS "membersWithoutFamily",
              ${count(adult)} AS adults,
              ${count(child)} AS children,
              ${count("member_status = 'VISITOR' AND is_active")} AS visitors,
              ${count("member_status = 'FORMER'")} AS "formerMembers"
         FROM donors WHERE company_id = $1`,
      [(req as any).user.companyId],
    );
    const counts = rows[0];
    res.json({ ...counts, ageNotRecorded: counts.activeMembers - counts.adults - counts.children });
  } catch (err) { fail(res, err, "overview"); }
});

router.use(requireAuth, requireEnterprise, requireMemberAccess);

const userOf = (req: Request<any>) => (req as any).user as {
  id: string; companyId: string; email: string; name: string | null; financeAccess?: boolean; pastoralAccess?: boolean;
};

const PERSON_COLUMNS = `d.id::text AS id, d.name, d.email, d.phone, d.address, d.notes, d.is_active AS "isActive",
  d.member_status AS status, d.household_id AS "householdId", d.household_role AS "householdRole",
  to_char(d.birth_date, 'YYYY-MM-DD') AS "birthDate", to_char(d.join_date, 'YYYY-MM-DD') AS "joinDate",
  to_char(d.baptism_date, 'YYYY-MM-DD') AS "baptismDate"`;

type Db = Pick<PoolClient, "query">;

async function findPerson(db: Db, companyId: string, id: string) {
  const { rows } = await db.query(
    `SELECT ${PERSON_COLUMNS} FROM donors d WHERE d.company_id = $1 AND d.id::text = $2`,
    [companyId, id],
  );
  if (!rows[0]) throw new MemberError("That person wasn't found.", 404);
  return rows[0] as Record<string, any>;
}

/** Text fields a person can be given, with the column each goes in and its longest length. */
const TEXT_FIELDS = { email: ["email", 200], phone: ["phone", 50], address: ["address", 500], notes: ["notes", 4000] } as const;
const DATE_FIELDS = { birthDate: "birth_date", joinDate: "join_date", baptismDate: "baptism_date" } as const;

/** Column/value pairs for whatever the request actually sent. */
function readChanges(body: Record<string, unknown>, creating: boolean): Map<string, unknown> {
  const changes = new Map<string, unknown>();
  if (creating || body.name !== undefined) {
    const name = String(body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!name) throw new MemberError("A name is required.");
    changes.set("name", name);
  }
  for (const [key, [column, max]] of Object.entries(TEXT_FIELDS)) {
    if (body[key] !== undefined) changes.set(column, String(body[key] ?? "").trim().slice(0, max) || null);
  }
  for (const [key, column] of Object.entries(DATE_FIELDS)) {
    if (body[key] === undefined) continue;
    const raw = String(body[key] ?? "").trim();
    const date = raw ? readDate(raw) : null;
    if (raw && !date) throw new MemberError("Enter dates as a real calendar date.");
    changes.set(column, date);
  }
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status as never)) throw new MemberError("Choose a member status.");
    changes.set("member_status", body.status);
  }
  if (body.householdRole !== undefined) {
    const role = body.householdRole || null;
    if (role && !HOUSEHOLD_ROLES.includes(role as never)) throw new MemberError("Choose a household role.");
    changes.set("household_role", role);
  }
  if (body.isActive !== undefined) changes.set("is_active", body.isActive === true);
  return changes;
}

async function newHousehold(db: Db, companyId: string, name: string): Promise<string> {
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO member_households (id, company_id, name) VALUES ($1, $2, $3)`, [id, companyId, name]);
  return id;
}

/** Resolves the household the request asks for, if it asks. */
async function applyHousehold(db: Db, companyId: string, body: Record<string, unknown>, changes: Map<string, unknown>) {
  const created = String(body.newHousehold ?? "").trim().slice(0, 200);
  if (created) return void changes.set("household_id", await newHousehold(db, companyId, created));
  if (body.householdId === undefined) return;
  const id = body.householdId ? String(body.householdId) : null;
  if (id) {
    const { rows } = await db.query(`SELECT 1 FROM member_households WHERE company_id = $1 AND id = $2`, [companyId, id]);
    if (!rows.length) throw new MemberError("That household wasn't found.");
  }
  changes.set("household_id", id);
  if (!id) changes.set("household_role", null);
}

async function applyGroups(db: Db, companyId: string, personId: string, groupIds: unknown) {
  if (!Array.isArray(groupIds)) return;
  const ids = [...new Set(groupIds.map(String))];
  const { rows } = await db.query(`SELECT id FROM member_groups WHERE company_id = $1 AND id = ANY($2::text[])`, [companyId, ids]);
  if (rows.length !== ids.length) throw new MemberError("One of those groups wasn't found.");
  await db.query(`DELETE FROM member_group_people WHERE company_id = $1 AND donor_id = $2`, [companyId, personId]);
  for (const groupId of ids) {
    await db.query(`INSERT INTO member_group_people (group_id, donor_id, company_id) VALUES ($1, $2, $3)`, [groupId, personId, companyId]);
  }
}

/** Gifts and pledges are stored with a name. Keep them attached when a person is renamed or merged. */
async function moveGifts(db: Db, companyId: string, from: { id: string; name: string }, to: { id: string; name: string }) {
  // Another person with the old name keeps their gifts: only those carrying this person's id move.
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM donors
      WHERE company_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2)) AND id::text <> ALL($3::text[])`,
    [companyId, from.name, [from.id, to.id]],
  );
  const byName = rows[0].n === 0;
  for (const table of ["donations", "pledges"]) {
    await db.query(
      `UPDATE ${table} SET donor_id = $1, donor_name = $2, updated_at = NOW()
        WHERE company_id = $3 AND (donor_id::text = $4
          OR ($5 AND donor_id IS NULL AND LOWER(TRIM(donor_name)) = LOWER(TRIM($6))))`,
      [to.id, to.name, companyId, from.id, byName, from.name],
    );
  }
  if (byName) {
    await db.query(
      `UPDATE transactions SET donor_name = $1, updated_at = NOW()
        WHERE company_id = $2 AND LOWER(TRIM(donor_name)) = LOWER(TRIM($3))`,
      [to.name, companyId, from.name],
    );
  }
}

async function inTransaction<T>(companyId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = (await pool.connect()) as unknown as PoolClient;
  try {
    await client.query("BEGIN");
    // One change to a church's member records at a time, so imports and merges can't interleave.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`members:${companyId}`]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function audit(req: Request<any>, action: "CREATE" | "UPDATE" | "DELETE", entityId: string, description: string) {
  const user = userOf(req);
  logAudit({
    req, companyId: user.companyId, userId: user.id, userEmail: user.email, userName: user.name,
    action, entityType: "MEMBER", entityId, description,
  });
}

// ─── List ───────────────────────────────────────────────────────────────────────────────

router.get("/", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const params: unknown[] = [companyId];
    const where = ["d.company_id = $1"];
    const add = (sql: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(sql(`$${params.length}`));
    };
    if (req.query.inactive !== "true") where.push("d.is_active = TRUE");
    const search = String(req.query.search ?? "").trim();
    if (search) add((n) => `(d.name ILIKE ${n} OR d.email ILIKE ${n} OR d.phone ILIKE ${n} OR h.name ILIKE ${n})`, `%${search}%`);
    const status = String(req.query.status ?? "");
    if (STATUSES.includes(status as never)) add((n) => `d.member_status = ${n}`, status);
    const groupId = String(req.query.groupId ?? "");
    if (groupId) add((n) => `EXISTS (SELECT 1 FROM member_group_people g WHERE g.donor_id = d.id::text AND g.group_id = ${n})`, groupId);
    const page = Math.max(1, Number(req.query.page) || 1);
    const from = `FROM donors d LEFT JOIN member_households h ON h.id = d.household_id AND h.company_id::text = d.company_id::text
                  WHERE ${where.join(" AND ")}`;
    const [{ rows }, { rows: count }] = await Promise.all([
      pool.query(`SELECT ${PERSON_COLUMNS}, h.name AS "householdName" ${from} ORDER BY LOWER(d.name), d.id LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, params),
      pool.query(`SELECT COUNT(*)::int AS n ${from}`, params),
    ]);
    res.json({ people: rows, total: count[0].n, page, pageSize: PAGE });
  } catch (err) { fail(res, err, "list"); }
});

// ─── Households and groups ──────────────────────────────────────────────────────────────

router.get("/households", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT h.id, h.name,
              COALESCE(array_agg(d.name ORDER BY d.name) FILTER (WHERE d.id IS NOT NULL), '{}') AS members
         FROM member_households h
         LEFT JOIN donors d ON d.household_id = h.id AND d.company_id::text = h.company_id::text
        WHERE h.company_id = $1
        GROUP BY h.id, h.name ORDER BY LOWER(h.name)`,
      [userOf(req).companyId],
    );
    res.json(rows);
  } catch (err) { fail(res, err, "households"); }
});

router.get("/groups", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT g.id, g.name, COUNT(p.donor_id)::int AS count
         FROM member_groups g LEFT JOIN member_group_people p ON p.group_id = g.id
        WHERE g.company_id = $1 GROUP BY g.id, g.name ORDER BY LOWER(g.name)`,
      [userOf(req).companyId],
    );
    res.json(rows);
  } catch (err) { fail(res, err, "groups"); }
});

async function findOrCreateGroup(db: Db, companyId: string, name: string): Promise<{ id: string; created: boolean }> {
  const { rows } = await db.query(`SELECT id FROM member_groups WHERE company_id = $1 AND LOWER(name) = LOWER($2)`, [companyId, name]);
  if (rows[0]) return { id: rows[0].id, created: false };
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO member_groups (id, company_id, name) VALUES ($1, $2, $3)`, [id, companyId, name]);
  return { id, created: true };
}

router.post("/groups", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const name = String(req.body?.name ?? "").trim().slice(0, 100);
    if (!name) throw new MemberError("Name the group.");
    const group = await inTransaction(companyId, (client) => findOrCreateGroup(client, companyId, name));
    res.status(group.created ? 201 : 200).json({ id: group.id, name });
  } catch (err) { fail(res, err, "add group"); }
});

router.delete("/groups/:groupId", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    await inTransaction(companyId, async (client) => {
      const { rowCount } = await client.query(`DELETE FROM member_groups WHERE company_id = $1 AND id = $2`, [companyId, req.params.groupId]);
      if (!rowCount) throw new MemberError("That group wasn't found.", 404);
      await client.query(`DELETE FROM member_group_people WHERE company_id = $1 AND group_id = $2`, [companyId, req.params.groupId]);
    });
    res.json({ success: true });
  } catch (err) { fail(res, err, "delete group"); }
});

// ─── Merge ──────────────────────────────────────────────────────────────────────────────

router.post("/merge", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const keepId = String(req.body?.keepId ?? "");
    const removeId = String(req.body?.removeId ?? "");
    if (!keepId || !removeId || keepId === removeId) throw new MemberError("Choose two different people to merge.");
    const names = await inTransaction(companyId, async (client) => {
      const keep = await findPerson(client, companyId, keepId);
      const gone = await findPerson(client, companyId, removeId);
      await moveGifts(client, companyId, gone as never, keep as never);
      // Fill the blanks on the record being kept; never overwrite what it already has.
      await client.query(
        `UPDATE donors k SET
           email = COALESCE(k.email, g.email), phone = COALESCE(k.phone, g.phone),
           address = COALESCE(k.address, g.address), household_id = COALESCE(k.household_id, g.household_id),
           household_role = COALESCE(k.household_role, g.household_role), birth_date = COALESCE(k.birth_date, g.birth_date),
           join_date = COALESCE(k.join_date, g.join_date), baptism_date = COALESCE(k.baptism_date, g.baptism_date),
           notes = NULLIF(CONCAT_WS(E'\\n', k.notes, g.notes), ''),
           member_status = CASE WHEN k.member_status = 'GIVER' THEN g.member_status ELSE k.member_status END,
           updated_at = NOW()
         FROM donors g
         WHERE k.company_id = $1 AND g.company_id = $1 AND k.id::text = $2 AND g.id::text = $3`,
        [companyId, keepId, removeId],
      );
      await client.query(
        `INSERT INTO member_group_people (group_id, donor_id, company_id)
         SELECT group_id, $2, company_id FROM member_group_people WHERE company_id = $1 AND donor_id = $3
         ON CONFLICT DO NOTHING`,
        [companyId, keepId, removeId],
      );
      await client.query(`DELETE FROM member_group_people WHERE company_id = $1 AND donor_id = $2`, [companyId, removeId]);
      await client.query(`UPDATE pastoral_notes SET donor_id = $2 WHERE company_id = $1 AND donor_id = $3`, [companyId, keepId, removeId]);
      await client.query(`UPDATE giver_matches SET donor_id = $2 WHERE company_id = $1 AND donor_id = $3`, [companyId, keepId, removeId]);
      await client.query(`DELETE FROM donors WHERE company_id = $1 AND id::text = $2`, [companyId, removeId]);
      return { keep: keep.name as string, gone: gone.name as string };
    });
    audit(req, "UPDATE", keepId, `Merged "${names.gone}" into "${names.keep}"`);
    res.json({ success: true });
  } catch (err) { fail(res, err, "merge"); }
});

// ─── Import ─────────────────────────────────────────────────────────────────────────────

async function decide(db: Db, companyId: string, fileBase64: unknown) {
  const { rows, columns } = parseMemberList(await readTable(decodeUpload(fileBase64)));
  const { rows: existing } = await db.query(
    `SELECT id::text AS id, name, email, to_char(birth_date, 'YYYY-MM-DD') AS "birthDate" FROM donors WHERE company_id = $1`,
    [companyId],
  );
  return { decisions: planImport(rows, existing as never), columns };
}

function countDecisions(decisions: Decision[]) {
  return {
    new: decisions.filter((d) => d.action === "NEW").length,
    update: decisions.filter((d) => d.action === "UPDATE").length,
    skip: decisions.filter((d) => d.action === "SKIP").length,
  };
}

router.post("/import/preview", async (req, res) => {
  try {
    const { decisions, columns } = await decide(pool as unknown as Db, userOf(req).companyId, req.body?.fileBase64);
    res.json({
      columns,
      counts: countDecisions(decisions),
      rows: decisions.map((d) => ({
        line: d.row.line, name: d.row.name, status: d.row.status, inactive: d.row.inactive,
        household: d.row.household, action: d.action,
        note: [d.action === "SKIP" ? d.reason : null, d.action === "NEW" && d.sameName ? "Shares a name with someone else" : null, ...d.row.warnings]
          .filter(Boolean).join(". "),
      })),
    });
  } catch (err) { fail(res, err, "import preview"); }
});

/** Columns an import may fill, and where each value comes from. */
const FILLABLE: Array<[column: string, value: (r: ImportRow) => string | null]> = [
  ["email", (r) => r.email], ["phone", (r) => r.phone], ["address", (r) => r.address], ["notes", (r) => r.notes],
  ["household_role", (r) => r.householdRole], ["birth_date", (r) => r.birthDate],
  ["join_date", (r) => r.joinDate], ["baptism_date", (r) => r.baptismDate],
];

router.post("/import/commit", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const fileName = String(req.body?.fileName ?? "Member list").slice(0, 200);
    const summary = await inTransaction(companyId, async (client) => {
      const { decisions } = await decide(client, companyId, req.body?.fileBase64);
      const batchId = crypto.randomUUID();
      await client.query(`INSERT INTO member_import_batches (id, company_id, file_name, created_by) VALUES ($1, $2, $3, $4)`,
        [batchId, companyId, fileName, user.email ?? user.id]);
      const item = (type: string, id: string, previous: unknown = null) =>
        client.query(`INSERT INTO member_import_items (batch_id, company_id, entity_type, entity_id, previous) VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [batchId, companyId, type, id, previous === null ? null : JSON.stringify(previous)]);

      // Households already on file. Two families can share a name, so different addresses keep them apart.
      const { rows: known } = await client.query(
        `SELECT h.id, h.name, d.address FROM member_households h
           LEFT JOIN donors d ON d.household_id = h.id AND d.company_id::text = h.company_id::text
          WHERE h.company_id = $1`,
        [companyId],
      );
      const households = new Map<string, Array<{ id: string; addresses: Set<string> }>>();
      const remember = (name: string, id: string, address: string | null) => {
        const list = households.get(personKey(name)) ?? [];
        let found = list.find((h) => h.id === id);
        if (!found) list.push((found = { id, addresses: new Set() }));
        if (address) found.addresses.add(personKey(address));
        households.set(personKey(name), list);
      };
      for (const h of known) remember(h.name, h.id, h.address);
      const householdFor = async (row: ImportRow) => {
        if (!row.household) return null;
        const address = personKey(row.address ?? "");
        let id = households.get(personKey(row.household))
          ?.find((h) => !address || !h.addresses.size || h.addresses.has(address))?.id;
        if (!id) {
          id = await newHousehold(client, companyId, row.household);
          await item("HOUSEHOLD", id);
        }
        remember(row.household, id, row.address);
        return id;
      };
      const joinGroups = async (personId: string, names: string[]) => {
        for (const name of names) {
          const group = await findOrCreateGroup(client, companyId, name);
          if (group.created) await item("GROUP", group.id);
          const { rowCount } = await client.query(
            `INSERT INTO member_group_people (group_id, donor_id, company_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [group.id, personId, companyId],
          );
          if (rowCount) await item("GROUP_LINK", personId, { groupId: group.id });
        }
      };

      for (const d of decisions) {
        if (d.action === "SKIP") continue;
        const { row } = d;
        const householdId = await householdFor(row);
        if (d.action === "NEW") {
          const id = crypto.randomUUID();
          const values = FILLABLE.map(([, value]) => value(row));
          await client.query(
            `INSERT INTO donors (id, company_id, name, member_status, household_id, is_active, ${FILLABLE.map(([c]) => c).join(", ")})
             VALUES ($1, $2, $3, $4, $5, $6, ${FILLABLE.map((_, i) => `$${i + 7}`).join(", ")})`,
            [id, companyId, row.name, row.status, householdId, !row.inactive, ...values],
          );
          await item("PERSON_CREATED", id);
          await joinGroups(id, row.groups);
          continue;
        }
        // Existing people: fill blanks only, and remember what was filled so undo can take it back.
        const person = await findPerson(client, companyId, d.personId);
        const current: Record<string, unknown> = {
          email: person.email, phone: person.phone, address: person.address, notes: person.notes,
          household_role: person.householdRole, birth_date: person.birthDate, join_date: person.joinDate,
          baptism_date: person.baptismDate,
        };
        const filled: Record<string, { from: string | null; to: string }> = {};
        for (const [column, value] of FILLABLE) {
          const next = value(row);
          if (next && !current[column]) filled[column] = { from: null, to: next };
        }
        if (householdId && !person.householdId) filled.household_id = { from: null, to: householdId };
        if (person.status === "GIVER" && row.status !== "GIVER") {
          filled.member_status = { from: "GIVER", to: row.status };
          // Someone known only as a giver has no standing on file yet, so the list decides it.
          if (row.inactive && person.isActive) filled.is_active = { from: "true", to: "false" };
        }
        const columns = Object.keys(filled);
        if (columns.length) {
          await client.query(
            `UPDATE donors SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = NOW()
              WHERE company_id = $1 AND id::text = $2`,
            [companyId, d.personId, ...columns.map((c) => filled[c]!.to)],
          );
          await item("PERSON_UPDATED", d.personId, filled);
        }
        await joinGroups(d.personId, row.groups);
      }

      const result = { batchId, ...countDecisions(decisions) };
      await client.query(`UPDATE member_import_batches SET summary = $2::jsonb WHERE id = $1`, [batchId, JSON.stringify(result)]);
      return result;
    });
    audit(req, "CREATE", summary.batchId, `Imported a member list: ${summary.new} added, ${summary.update} matched, ${summary.skip} skipped`);
    res.status(201).json(summary);
  } catch (err) { fail(res, err, "import"); }
});

router.get("/imports", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, file_name AS "fileName", summary, created_by AS "createdBy", created_at AS "createdAt", undone_at AS "undoneAt"
         FROM member_import_batches WHERE company_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [userOf(req).companyId],
    );
    res.json(rows);
  } catch (err) { fail(res, err, "imports"); }
});

router.post("/imports/:batchId/undo", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const batchId = req.params.batchId;
    const outcome = await inTransaction(companyId, async (client) => {
      const { rows: batch } = await client.query(
        `SELECT undone_at FROM member_import_batches WHERE id = $1 AND company_id = $2 FOR UPDATE`, [batchId, companyId]);
      if (!batch[0]) throw new MemberError("That import wasn't found.", 404);
      if (batch[0].undone_at) throw new MemberError("That import was already undone.", 409);
      const { rows: items } = await client.query(
        `SELECT entity_type AS type, entity_id AS id, previous FROM member_import_items WHERE batch_id = $1`, [batchId]);
      const of = (type: string) => items.filter((i) => i.type === type);

      for (const link of of("GROUP_LINK")) {
        await client.query(`DELETE FROM member_group_people WHERE company_id = $1 AND donor_id = $2 AND group_id = $3`,
          [companyId, link.id, link.previous.groupId]);
      }
      // Put back the blanks, but leave anything someone has changed since.
      for (const update of of("PERSON_UPDATED")) {
        for (const [column, change] of Object.entries(update.previous as Record<string, { from: string | null; to: string }>)) {
          if (![...FILLABLE.map(([c]) => c), "household_id", "member_status", "is_active"].includes(column)) continue;
          await client.query(
            `UPDATE donors SET ${column} = $3, updated_at = NOW() WHERE company_id = $1 AND id::text = $2 AND ${column}::text = $4`,
            [companyId, update.id, change.from, change.to],
          );
        }
      }
      // Remove the people it added, except those something has since been recorded against.
      const created = of("PERSON_CREATED").map((i) => i.id as string);
      const { rows: used } = await client.query(
        `SELECT donor_id::text AS id FROM donations WHERE company_id::text = $1 AND donor_id::text = ANY($2::text[])
         UNION SELECT donor_id::text FROM pledges WHERE company_id::text = $1 AND donor_id::text = ANY($2::text[])
         UNION SELECT donor_id FROM pastoral_notes WHERE company_id::text = $1 AND donor_id = ANY($2::text[])
         UNION SELECT donor_id FROM giver_matches WHERE company_id::text = $1 AND donor_id = ANY($2::text[])`,
        [companyId, created],
      );
      const keep = new Set(used.map((u) => u.id as string));
      const remove = created.filter((id) => !keep.has(id));
      await client.query(`DELETE FROM member_group_people WHERE company_id = $1 AND donor_id = ANY($2::text[])`, [companyId, remove]);
      await client.query(`DELETE FROM donors WHERE company_id = $1 AND id::text = ANY($2::text[])`, [companyId, remove]);
      await client.query(
        `DELETE FROM member_households h WHERE h.company_id = $1 AND h.id = ANY($2::text[])
           AND NOT EXISTS (SELECT 1 FROM donors d WHERE d.household_id = h.id)`,
        [companyId, of("HOUSEHOLD").map((i) => i.id)],
      );
      await client.query(
        `DELETE FROM member_groups g WHERE g.company_id = $1 AND g.id = ANY($2::text[])
           AND NOT EXISTS (SELECT 1 FROM member_group_people p WHERE p.group_id = g.id)`,
        [companyId, of("GROUP").map((i) => i.id)],
      );
      await client.query(`UPDATE member_import_batches SET undone_at = NOW() WHERE id = $1`, [batchId]);
      return { removed: remove.length, kept: keep.size };
    });
    audit(req, "DELETE", batchId, `Undid a member import: removed ${outcome.removed} people, kept ${outcome.kept} with records`);
    res.json(outcome);
  } catch (err) { fail(res, err, "undo import"); }
});

// ─── Pastoral notes ─────────────────────────────────────────────────────────────────────

router.post("/:id/notes", requirePastoralAccess, async (req: Request<{ id: string }>, res) => {
  try {
    const user = userOf(req);
    const note = String(req.body?.note ?? "").trim().slice(0, 8000);
    if (!note) throw new MemberError("Write the note first.");
    if (!isEncryptionConfigured()) throw new MemberError("Pastoral notes can't be saved until encryption is set up on the server.", 503);
    await findPerson(pool as unknown as Db, user.companyId, req.params.id);
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO pastoral_notes (id, company_id, donor_id, note, author_id, author_name) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, user.companyId, req.params.id, encryptSecret(note, { required: true }), user.id, user.name ?? user.email],
    );
    audit(req, "CREATE", req.params.id, "Added a pastoral note");
    res.status(201).json({ id });
  } catch (err) { fail(res, err, "add note"); }
});

router.delete("/notes/:noteId", requirePastoralAccess, async (req: Request<{ noteId: string }>, res) => {
  try {
    const { companyId, id: userId } = userOf(req);
    const { rows } = await pool.query(
      `DELETE FROM pastoral_notes WHERE company_id = $1 AND id = $2 AND author_id = $3 RETURNING donor_id`,
      [companyId, req.params.noteId, userId],
    );
    if (!rows[0]) throw new MemberError("Only the person who wrote a note can delete it.", 403);
    audit(req, "DELETE", rows[0].donor_id, "Deleted a pastoral note");
    res.json({ success: true });
  } catch (err) { fail(res, err, "delete note"); }
});

// ─── One person ─────────────────────────────────────────────────────────────────────────

router.post("/", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const body = req.body ?? {};
    const changes = readChanges(body, true);
    if (!changes.has("member_status")) changes.set("member_status", "MEMBER");
    const id = await inTransaction(companyId, async (client) => {
      await applyHousehold(client, companyId, body, changes);
      const personId = crypto.randomUUID();
      const columns = ["id", "company_id", ...changes.keys()];
      await client.query(
        `INSERT INTO donors (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
        [personId, companyId, ...changes.values()],
      );
      await applyGroups(client, companyId, personId, body.groupIds);
      return personId;
    });
    audit(req, "CREATE", id, `Added ${changes.get("name")} to member records`);
    res.status(201).json({ id });
  } catch (err) { fail(res, err, "add person"); }
});

router.put("/:id", async (req, res) => {
  try {
    const { companyId } = userOf(req);
    const body = req.body ?? {};
    const changes = readChanges(body, false);
    const name = await inTransaction(companyId, async (client) => {
      const before = await findPerson(client, companyId, req.params.id);
      await applyHousehold(client, companyId, body, changes);
      if (changes.size) {
        const columns = [...changes.keys()];
        await client.query(
          `UPDATE donors SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = NOW()
            WHERE company_id = $1 AND id::text = $2`,
          [companyId, req.params.id, ...changes.values()],
        );
      }
      const next = changes.get("name") as string | undefined;
      if (next && next !== before.name) await moveGifts(client, companyId, before as never, { id: req.params.id, name: next });
      await applyGroups(client, companyId, req.params.id, body.groupIds);
      return next ?? (before.name as string);
    });
    audit(req, "UPDATE", req.params.id, `Updated member record for ${name}`);
    res.json({ success: true });
  } catch (err) { fail(res, err, "update person"); }
});

router.get("/:id", async (req, res) => {
  try {
    const user = userOf(req);
    const { companyId } = user;
    const person = await findPerson(pool as unknown as Db, companyId, req.params.id);

    const [household, groups] = await Promise.all([
      person.householdId
        ? pool.query(
            `SELECT h.id, h.name,
                    COALESCE(json_agg(json_build_object('id', d.id::text, 'name', d.name, 'role', d.household_role) ORDER BY d.name)
                             FILTER (WHERE d.id IS NOT NULL), '[]') AS members
               FROM member_households h LEFT JOIN donors d ON d.household_id = h.id AND d.company_id::text = h.company_id::text
              WHERE h.company_id = $1 AND h.id = $2 GROUP BY h.id, h.name`,
            [companyId, person.householdId],
          )
        : null,
      pool.query(
        `SELECT g.id, g.name FROM member_groups g JOIN member_group_people p ON p.group_id = g.id
          WHERE g.company_id = $1 AND p.donor_id = $2 ORDER BY LOWER(g.name)`,
        [companyId, req.params.id],
      ),
    ]);

    // Left out entirely, not just hidden on screen, for people who may not see them.
    let giving: unknown;
    if (user.financeAccess) {
      const [gifts, people] = await Promise.all([loadGifts(companyId), loadPeople(companyId)]);
      const assigned = assignGifts(gifts, people);
      const mine = assigned.filter((a) => a.person?.id === req.params.id).map((a) => a.gift);
      const unclear = assigned.filter((a) => a.shared && personKey(a.gift.name) === personKey(person.name)).length;
      const { rows: pledges } = await pool.query(
        `SELECT id::text AS id, total_amount::float8 AS "totalAmount", paid_amount::float8 AS "paidAmount",
                status::text AS status, to_char(pledge_date, 'YYYY-MM-DD') AS "pledgeDate"
           FROM pledges WHERE company_id = $1 AND (donor_id::text = $2 OR (donor_id IS NULL AND LOWER(TRIM(donor_name)) = LOWER(TRIM($3))))
          ORDER BY pledge_date DESC`,
        [companyId, req.params.id, person.name],
      );
      giving = {
        total: Math.round(mine.reduce((s, g) => s + g.amount, 0) * 100) / 100,
        gifts: mine.reverse(),
        pledges,
        unclearGifts: unclear,
      };
    }

    let pastoralNotes: unknown;
    if (user.pastoralAccess) {
      const { rows } = await pool.query(
        `SELECT id, note, author_id, author_name AS "authorName", created_at AS "createdAt"
           FROM pastoral_notes WHERE company_id = $1 AND donor_id = $2 ORDER BY created_at DESC`,
        [companyId, req.params.id],
      );
      pastoralNotes = rows.map(({ author_id, note, ...rest }) => ({ ...rest, note: decryptSecret(note), mine: author_id === user.id }));
    }

    res.json({
      person,
      household: household?.rows[0] ?? null,
      groups: groups.rows,
      ...(giving ? { giving } : {}),
      ...(pastoralNotes ? { pastoralNotes } : {}),
    });
  } catch (err) { fail(res, err, "profile"); }
});

export default router;
