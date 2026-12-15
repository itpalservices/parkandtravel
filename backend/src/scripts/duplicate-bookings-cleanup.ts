/**
 * Cleans up the duplicate bookings created by the online-payment race (fixed on 2026-12-16): several
 * requests for one Wallee payment each created a copy of the booking, within about a second.
 *
 * 1. Dry run (changes nothing). Writes a review folder with an Excel file and plan.json:
 *      node dist/scripts/duplicate-bookings-cleanup.js [--out <folder>]
 * 2. After the Excel file has been reviewed, apply the plan from that folder:
 *      node dist/scripts/duplicate-bookings-cleanup.js --apply <folder>
 *    Only marks the planned copies as deleted (deleteflag = 1, the same as deleting a booking in the
 *    app). Receipts, payments and everything else stay untouched. A group is skipped when the copy to
 *    keep is no longer active. What was changed is saved to <folder>/applied.json.
 * 3. To reverse step 2:
 *      node dist/scripts/duplicate-bookings-cleanup.js --undo <folder>
 *
 * Uses DATABASE_URL from .env. Against a database whose certificate is self-signed, prefix the command
 * with NODE_TLS_REJECT_UNAUTHORIZED=0.
 *
 * The folder contains customer names and plates: keep it out of git and delete it when done.
 *
 * Which copy is kept, per group:
 *   1. the copy staff worked on (not Created any more, desk payment, photos, park place, check-in);
 *   2. otherwise the copy holding the online payment;
 *   3. otherwise the first copy created.
 * Groups where that is not clear-cut are listed for a person to decide and are not touched.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';
import { Client } from 'pg';

/** Copies of one booking created this close together (and otherwise identical) form a group. */
const MAX_GAP_SECONDS = 10;

interface CopyRow {
  id: string;
  booking_seq: number;
  booking_reference: string | null;
  customer: string;
  email: string | null;
  plate: string | null;
  auth: boolean;
  date_from: string;
  date_to: string | null;
  final_price: string | null;
  status: string | null;
  status_id: string | null;
  deleteflag: number;
  created_at: string;
  park_place: string | null;
  checked_in: boolean;
  group_key: string;
  online_paid: string;
  wallee_ids: string | null;
  checkin_paid: string;
  completion_paid: string;
  images: number;
  receipts: string | null; // "number|transaction|amount;..."
}

type Action = 'KEEP' | 'DELETE' | 'ALREADY DELETED' | 'MANUAL';

interface Group {
  no: number;
  copies: CopyRow[];
  keeper: CopyRow | null;
  toDelete: CopyRow[];
  manualReason: string | null;
}

const DETECT_SQL = `
WITH b AS (
  SELECT b.id, b.booking_seq, b.booking_reference,
         trim(coalesce(b.name, '') || ' ' || coalesce(b.surname, '')) AS customer,
         b.email, b."plateNo" AS plate, (b."userId" IS NOT NULL) AS auth,
         to_char(b."dateFrom", 'YYYY-MM-DD') AS date_from, to_char(b."dateTo", 'YYYY-MM-DD') AS date_to,
         b."finalPrice"::text AS final_price, bs.value AS status, b."bookingStatusId" AS status_id,
         b.deleteflag, b."createdAt" AS created_ts,
         to_char(b."createdAt", 'YYYY-MM-DD HH24:MI:SS.MS') AS created_at,
         b."parkPlace" AS park_place, (b."actualCheckIn" IS NOT NULL) AS checked_in,
         coalesce(b."userId", '') || '|' ||
           upper(regexp_replace(coalesce(b."plateNo", ''), '[^A-Za-z0-9]', '', 'g')) || '|' ||
           b."dateFrom"::text || '|' || coalesce(b."dateTo"::text, '') || '|' ||
           lower(regexp_replace(coalesce(b.name, '') || coalesce(b.surname, ''), '\\s', '', 'g')) AS k
  FROM bookings b
  LEFT JOIN booking_statuses bs ON bs.id = b."bookingStatusId"
), islands AS (
  SELECT *, CASE WHEN created_ts - lag(created_ts) OVER (PARTITION BY k ORDER BY created_ts)
                      <= interval '${MAX_GAP_SECONDS} seconds' THEN 0 ELSE 1 END AS starts_group
  FROM b
), grouped AS (
  SELECT *, k || '#' || sum(starts_group) OVER (PARTITION BY k ORDER BY created_ts) AS group_key
  FROM islands
), sized AS (
  SELECT *, count(*) OVER (PARTITION BY group_key) AS n FROM grouped
)
SELECT s.id, s.booking_seq, s.booking_reference, s.customer, s.email, s.plate, s.auth, s.date_from, s.date_to,
       s.final_price, s.status, s.status_id, s.deleteflag, s.created_at, s.park_place, s.checked_in, s.group_key,
       (SELECT coalesce(sum(amount), 0)::text FROM wallee_transactions w WHERE w."bookingId" = s.id) AS online_paid,
       (SELECT string_agg(w.id::text, ', ') FROM wallee_transactions w WHERE w."bookingId" = s.id) AS wallee_ids,
       (SELECT coalesce(sum(amount), 0)::text FROM checkin_transactions c WHERE c.booking_id = s.id) AS checkin_paid,
       (SELECT coalesce(sum(amount), 0)::text FROM completion_transactions c WHERE c.booking_id = s.id) AS completion_paid,
       (SELECT count(*)::int FROM booking_images i WHERE i."bookingId" = s.id) AS images,
       (SELECT string_agg(coalesce(r.receipt_number, '?') || '|' || coalesce(r.transaction_id::text, '') || '|' || r.total_amount::text,
                          ';' ORDER BY r.receipt_seq)
          FROM receipts_header r WHERE r.booking_id = s.id) AS receipts
FROM sized s
WHERE s.n > 1
ORDER BY s.group_key, s.created_ts`;

const num = (v: string | null | undefined) => Number(v || 0);
const deskPaid = (c: CopyRow) => num(c.checkin_paid) + num(c.completion_paid);
const isPaidOnline = (c: CopyRow) => !!c.wallee_ids;
const isLive = (c: CopyRow) => c.deleteflag === 0;
/** Staff did something with this copy, so it is the real one. */
const hasActivity = (c: CopyRow) =>
  (c.status_id !== null && c.status_id !== 'bookingStatus_created') ||
  deskPaid(c) > 0 || c.images > 0 || !!c.park_place || c.checked_in;
const ref = (c: CopyRow) => c.booking_reference || `#${c.booking_seq}`;

function decide(no: number, copies: CopyRow[]): Group {
  const group: Group = { no, copies, keeper: null, toDelete: [], manualReason: null };
  const manual = (reason: string) => {
    group.manualReason = reason;
    return group;
  };
  const active = copies.filter(hasActivity);
  const paid = copies.filter(isPaidOnline);

  if (active.length > 1) return manual('More than one copy was worked on by staff.');
  if (paid.length > 1) return manual('More than one copy holds an online payment.');

  if (active.length === 1) {
    const a = active[0];
    if (!isLive(a)) return manual('The copy staff worked on has been deleted.');
    if (paid.length === 1 && paid[0] !== a) {
      const extra = deskPaid(a) > 0
        ? ` Staff also took €${deskPaid(a).toFixed(2)} at the desk on it: the customer may have paid twice.`
        : '';
      return manual(`Staff worked on a copy without the online payment; the payment (€${num(paid[0].online_paid).toFixed(2)}) is on another copy${isLive(paid[0]) ? '' : ' that has been deleted'}.${extra}`);
    }
    group.keeper = a;
  } else if (paid.length === 1) {
    const p = paid[0];
    if (!isLive(p)) {
      const anyLive = copies.some(isLive);
      return manual(`The copy with the online payment (€${num(p.online_paid).toFixed(2)}) has been deleted${anyLive ? '; unpaid copies are still active' : ' and no copy is active: the customer paid but has no booking'}.`);
    }
    group.keeper = p;
  } else {
    group.keeper = copies.find(isLive) ?? null; // no payment: keep the first active copy
  }

  group.toDelete = copies.filter((c) => isLive(c) && c !== group.keeper);
  return group;
}

function actionOf(group: Group, c: CopyRow): Action {
  if (group.manualReason) return 'MANUAL';
  if (c === group.keeper) return 'KEEP';
  if (!isLive(c)) return 'ALREADY DELETED';
  return 'DELETE';
}

async function connect(): Promise<Client> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
}

function dbLabel(): string {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    return `${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`; // never the user or password
  } catch {
    return 'unknown';
  }
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ---------------------------------------------------------------- dry run

async function dryRun(outDir: string): Promise<void> {
  const client = await connect();
  let rows: CopyRow[];
  try {
    rows = (await client.query<CopyRow>(DETECT_SQL)).rows;
  } finally {
    await client.end();
  }

  const byKey = new Map<string, CopyRow[]>();
  for (const r of rows) {
    if (!byKey.has(r.group_key)) byKey.set(r.group_key, []);
    byKey.get(r.group_key)!.push(r);
  }
  const groups = [...byKey.values()]
    .sort((a, b) => a[0].created_at.localeCompare(b[0].created_at))
    .map((copies, i) => decide(i + 1, copies));

  const toClean = groups.filter((g) => !g.manualReason && g.toDelete.length > 0);
  const alreadyClean = groups.filter((g) => !g.manualReason && g.toDelete.length === 0);
  const manual = groups.filter((g) => g.manualReason);

  fs.mkdirSync(outDir, { recursive: true });
  const plan = {
    generatedAt: new Date().toISOString(),
    database: dbLabel(),
    groups: toClean.map((g) => ({
      group: g.no,
      keepId: g.keeper!.id,
      keepReference: ref(g.keeper!),
      deleteIds: g.toDelete.map((c) => c.id),
    })),
  };
  fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(plan, null, 2));
  await writeWorkbook(path.join(outDir, 'duplicate-bookings-review.xlsx'), groups, { toClean, alreadyClean, manual });

  const deleteCount = toClean.reduce((n, g) => n + g.toDelete.length, 0);
  console.log(`Database: ${dbLabel()}`);
  console.log(`Duplicate groups found: ${groups.length} (${rows.length} copies)`);
  console.log(`  to clean up:          ${toClean.length} groups -> ${deleteCount} copies would be marked deleted`);
  console.log(`  already clean:        ${alreadyClean.length} groups (staff already deleted the extra copies)`);
  console.log(`  for a person to check: ${manual.length} groups (not touched)`);
  console.log(`\nReview: ${path.resolve(outDir, 'duplicate-bookings-review.xlsx')}`);
  console.log('Nothing was changed. After the review, run with --apply ' + outDir);
}

async function writeWorkbook(
  file: string,
  groups: Group[],
  parts: { toClean: Group[]; alreadyClean: Group[]; manual: Group[] },
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const header = (ws: ExcelJS.Worksheet) => {
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  };
  const copyColumns = [
    { header: 'Group', key: 'group', width: 7 },
    { header: 'Action', key: 'action', width: 16 },
    { header: 'Reference', key: 'reference', width: 17 },
    { header: 'Customer', key: 'customer', width: 26 },
    { header: 'Plate', key: 'plate', width: 11 },
    { header: 'Logged in', key: 'auth', width: 9 },
    { header: 'Check-in', key: 'dateFrom', width: 11 },
    { header: 'Check-out', key: 'dateTo', width: 11 },
    { header: 'Price €', key: 'price', width: 9 },
    { header: 'Status', key: 'status', width: 11 },
    { header: 'Deleted', key: 'deleted', width: 8 },
    { header: 'Online paid €', key: 'online', width: 12 },
    { header: 'Desk paid €', key: 'desk', width: 11 },
    { header: 'Photos', key: 'images', width: 7 },
    { header: 'Park place', key: 'park', width: 10 },
    { header: 'Receipts', key: 'receipts', width: 30 },
    { header: 'Created', key: 'created', width: 24 },
  ];
  const copyRow = (g: Group, c: CopyRow) => ({
    group: g.no,
    action: actionOf(g, c),
    reference: ref(c),
    customer: c.customer,
    plate: c.plate,
    auth: c.auth ? 'yes' : '',
    dateFrom: c.date_from,
    dateTo: c.date_to,
    price: num(c.final_price),
    status: c.status,
    deleted: c.deleteflag ? 'yes' : '',
    online: num(c.online_paid) || null,
    desk: deskPaid(c) || null,
    images: c.images || null,
    park: c.park_place,
    receipts: (c.receipts || '').split(';').filter(Boolean).map((r) => r.split('|')[0]).join(', '),
    created: c.created_at,
  });
  const colour = (row: ExcelJS.Row, action: Action) => {
    const argb = { KEEP: 'FFDCFCE7', DELETE: 'FFFEE2E2', 'ALREADY DELETED': 'FFF3F4F6', MANUAL: 'FFFEF3C7' }[action];
    row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
  };

  // Summary
  const summary = wb.addWorksheet('Summary');
  summary.columns = [{ width: 60 }, { width: 12 }];
  const deleteCount = parts.toClean.reduce((n, g) => n + g.toDelete.length, 0);
  [
    ['Duplicate bookings review', ''],
    [`Database: ${dbLabel()}`, ''],
    [`Generated: ${new Date().toLocaleString()}`, ''],
    ['', ''],
    ['Duplicate groups found', groups.length],
    ['Groups to clean up', parts.toClean.length],
    ['  copies that would be marked deleted', deleteCount],
    ['Groups already clean (staff deleted the extra copies)', parts.alreadyClean.length],
    ['Groups for a person to check (not touched)', parts.manual.length],
    ['', ''],
    ['Kept copy: the one staff worked on, else the one with the online payment, else the first created.', ''],
    ['Deleting = the same "deleted" flag as deleting a booking in the app; it can be undone.', ''],
    ['Receipts and payments are not changed. Colours: green = keep, red = delete, yellow = check, grey = already deleted.', ''],
  ].forEach((r) => summary.addRow(r));
  summary.getRow(1).font = { bold: true, size: 14 };

  // To clean up
  const clean = wb.addWorksheet('To clean up');
  clean.columns = copyColumns;
  header(clean);
  for (const g of parts.toClean) for (const c of g.copies) colour(clean.addRow(copyRow(g, c)), actionOf(g, c));

  // Manual review
  const man = wb.addWorksheet('Check manually');
  man.columns = [{ header: 'Reason', key: 'reason', width: 70 }, ...copyColumns];
  header(man);
  for (const g of parts.manual) for (const c of g.copies) colour(man.addRow({ reason: g.manualReason, ...copyRow(g, c) }), 'MANUAL');

  // Already clean
  const done = wb.addWorksheet('Already clean');
  done.columns = copyColumns;
  header(done);
  for (const g of parts.alreadyClean) for (const c of g.copies) colour(done.addRow(copyRow(g, c)), actionOf(g, c));

  // Extra receipts: every receipt of a group, flagged when it is not on the kept copy
  const rec = wb.addWorksheet('Receipts');
  rec.columns = [
    { header: 'Group', key: 'group', width: 7 },
    { header: 'Receipt', key: 'receipt', width: 16 },
    { header: 'Amount €', key: 'amount', width: 10 },
    { header: 'Wallee payment', key: 'tx', width: 15 },
    { header: 'On booking', key: 'reference', width: 17 },
    { header: 'Customer', key: 'customer', width: 26 },
    { header: 'Plate', key: 'plate', width: 11 },
    { header: 'Receipt is', key: 'kind', width: 52 },
  ];
  header(rec);
  for (const g of groups) {
    for (const c of g.copies) {
      for (const r of (c.receipts || '').split(';').filter(Boolean)) {
        const [receipt, tx, amount] = r.split('|');
        const kind = g.manualReason
          ? 'Decide with the manual check of this group'
          : c === g.keeper
            ? 'On the kept booking (genuine)'
            : 'EXTRA: issued for a duplicate copy';
        const row = rec.addRow({ group: g.no, receipt, amount: Number(amount), tx, reference: ref(c), customer: c.customer, plate: c.plate, kind });
        if (kind.startsWith('EXTRA')) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      }
    }
  }

  await wb.xlsx.writeFile(file);
}

// ---------------------------------------------------------------- apply / undo

async function apply(dir: string): Promise<void> {
  const planFile = path.join(dir, 'plan.json');
  const appliedFile = path.join(dir, 'applied.json');
  if (fs.existsSync(appliedFile)) throw new Error(`${appliedFile} exists: this plan was already applied (use --undo first to redo it).`);
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')) as {
    database: string;
    groups: { group: number; keepId: string; keepReference: string; deleteIds: string[] }[];
  };
  if (plan.database !== dbLabel()) throw new Error(`The plan was made for ${plan.database}, but DATABASE_URL is ${dbLabel()}.`);

  const client = await connect();
  const deleted: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query('BEGIN');
    for (const g of plan.groups) {
      const keep = await client.query('SELECT 1 FROM bookings WHERE id = $1 AND deleteflag = 0', [g.keepId]);
      if (!keep.rowCount) {
        skipped.push(`group ${g.group}: the copy to keep (${g.keepReference}) is no longer active`);
        continue;
      }
      const res = await client.query<{ id: string }>(
        'UPDATE bookings SET deleteflag = 1 WHERE id = ANY($1::uuid[]) AND deleteflag = 0 RETURNING id',
        [g.deleteIds],
      );
      deleted.push(...res.rows.map((r) => r.id));
    }
    fs.writeFileSync(appliedFile, JSON.stringify({ appliedAt: new Date().toISOString(), database: dbLabel(), deletedIds: deleted, skipped }, null, 2));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (fs.existsSync(appliedFile)) fs.unlinkSync(appliedFile);
    throw err;
  } finally {
    await client.end();
  }
  console.log(`Marked ${deleted.length} duplicate copies as deleted (${plan.groups.length - skipped.length} groups).`);
  if (skipped.length) console.log(`Skipped:\n  ${skipped.join('\n  ')}`);
  console.log(`Saved what was changed to ${appliedFile} (use --undo ${dir} to reverse it).`);
}

async function undo(dir: string): Promise<void> {
  const appliedFile = path.join(dir, 'applied.json');
  const applied = JSON.parse(fs.readFileSync(appliedFile, 'utf8')) as { database: string; deletedIds: string[] };
  if (applied.database !== dbLabel()) throw new Error(`The changes were made on ${applied.database}, but DATABASE_URL is ${dbLabel()}.`);
  const client = await connect();
  try {
    const res = await client.query('UPDATE bookings SET deleteflag = 0 WHERE id = ANY($1::uuid[]) AND deleteflag = 1', [applied.deletedIds]);
    console.log(`Restored ${res.rowCount} bookings.`);
  } finally {
    await client.end();
  }
  fs.renameSync(appliedFile, path.join(dir, `applied-undone-${stamp()}.json`));
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--apply')) {
    const dir = arg('--apply');
    if (!dir) throw new Error('Usage: --apply <review folder>');
    return apply(dir);
  }
  if (args.includes('--undo')) {
    const dir = arg('--undo');
    if (!dir) throw new Error('Usage: --undo <review folder>');
    return undo(dir);
  }
  return dryRun(arg('--out') || `duplicate-cleanup-${stamp()}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
