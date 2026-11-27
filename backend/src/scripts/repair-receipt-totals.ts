/**
 * One-off repair: online-payment receipts whose total doesn't match what the payment provider
 * charged (caused by the old day-counting copy in payment.service.ts — e.g. "Parking for 3 days,
 * €15" when €20 was paid for 4 days).
 *
 * For each mismatched receipt it rebuilds the lines with the current pricing rules and only fixes
 * it when the rebuilt receipt reproduces the charged amount exactly. The receipt keeps its number
 * and date; the PDF is regenerated and overwrites the same S3 file. NO EMAIL IS SENT.
 *
 *   Dry run (default, changes nothing):
 *     npx ts-node src/scripts/repair-receipt-totals.ts
 *     node dist/scripts/repair-receipt-totals.js
 *   Apply:
 *     ... --apply
 *   Options:
 *     --since=YYYY-MM-DD   only receipts created on/after this date (default 2026-11-05)
 *     --receipt=REC-...    only this receipt number
 */
import { prisma } from '../lib/prisma';
import { getPriceSettings, receiptPaidTotal } from '../services/pricing.service';
import { buildLinesForNewBooking } from '../services/payment.service';
import { generateReceiptPdf } from '../services/pdf.service';
import { uploadPdfToS3 } from '../services/upload.service';
import { ReceiptLineInput } from '../services/receipt.service';

const NEW_BOOKING_LINE_TYPES = new Set(['GUARDING', 'WASHING', 'DELIVERY']);
const TOLERANCE = 0.01;

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

const eur = (n: number) => `€${n.toFixed(2)}`;

/** Same receipt number and date; overwrites the existing S3 file. Returns the S3 key. */
async function regeneratePdf(
  receiptNumber: string,
  receiptDate: Date,
  booking: { id: string; bookingReference: string | null; name: string; surname: string },
  totalAmount: number,
  discount: number | null,
  lines: ReceiptLineInput[],
  receiptId: string,
): Promise<string> {
  const pdf = await generateReceiptPdf({
    receiptNumber,
    receiptDate,
    bookingReference: booking.bookingReference || booking.id,
    customerName: `${booking.name} ${booking.surname}`.trim(),
    totalAmount,
    discount,
    lines,
  });
  const key = await uploadPdfToS3(booking.id, pdf, receiptNumber);
  await prisma.receiptHeader.update({ where: { id: receiptId }, data: { pdfKey: key } });
  return key;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const since = new Date(`${arg('since') ?? '2026-11-05'}T00:00:00Z`);
  const onlyReceipt = arg('receipt');

  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN (nothing will be changed)'} — receipts since ${since.toISOString().slice(0, 10)}${onlyReceipt ? `, receipt ${onlyReceipt}` : ''}`);
  console.log('No emails are sent by this script.\n');

  const receipts = await prisma.receiptHeader.findMany({
    where: {
      createdAt: { gte: since },
      transactionId: { not: null },
      ...(onlyReceipt ? { receiptNumber: onlyReceipt } : {}),
    },
    include: { lines: true, booking: true },
    orderBy: { createdAt: 'asc' },
  });

  const ps = await getPriceSettings();
  let ok = 0, fixed = 0, toFix = 0, manual = 0, noPayment = 0;

  for (const r of receipts) {
    const label = r.receiptNumber ?? r.id;
    const tx = await prisma.walleeTransaction.findUnique({ where: { id: r.transactionId! } });
    if (!tx) { noPayment++; continue; }

    const charged = Number(tx.amount);
    const discount = r.discount;
    const shown = receiptPaidTotal(Number(r.totalAmount), discount);
    const b = r.booking;

    if (Math.abs(shown - charged) <= TOLERANCE) {
      ok++;
      // Recovery path: totals already right but an earlier --apply failed on the PDF step.
      if (apply && onlyReceipt) {
        await regeneratePdf(r.receiptNumber!, r.createdAt, b, Number(r.totalAmount), discount,
          r.lines.map((l) => ({ lineType: l.lineType as any, description: l.description, amount: Number(l.amount) })), r.id);
        console.log(`${label}: totals already correct — PDF regenerated`);
      }
      continue;
    }

    const header = `${label}  booking ${b.bookingReference ?? b.id}  receipt shows ${eur(shown)}, charged ${eur(charged)}`;

    const isNewBookingReceipt =
      r.lines.length > 0 &&
      r.lines.every((l) => NEW_BOOKING_LINE_TYPES.has(l.lineType)) &&
      r.lines.some((l) => l.lineType === 'GUARDING' && l.description.startsWith('Parking for'));

    if (!isNewBookingReceipt) {
      manual++;
      console.log(`MANUAL  ${header}\n        not a new-booking receipt (lines: ${r.lines.map((l) => `${l.description} ${eur(Number(l.amount))}`).join('; ')})\n`);
      continue;
    }

    const newLines = buildLinesForNewBooking(
      {
        dateFrom: b.dateFrom,
        dateTo: b.dateTo,
        parkingTypeId: b.parkingTypeId,
        washService: b.washService,
        dropOffOption: b.dropOffOption,
      },
      ps,
    );
    const newTotal = parseFloat(newLines.reduce((s, l) => s + l.amount, 0).toFixed(2));
    const newShown = receiptPaidTotal(newTotal, discount);

    if (newLines.length === 0 || Math.abs(newShown - charged) > TOLERANCE) {
      manual++;
      console.log(`MANUAL  ${header}\n        rebuilt receipt would show ${eur(newShown)} — booking or price settings changed since; needs a manual look\n`);
      continue;
    }

    const before = r.lines.map((l) => `${l.description} ${eur(Number(l.amount))}`).join('; ');
    const after = newLines.map((l) => `${l.description} ${eur(l.amount)}`).join('; ');
    console.log(`${apply ? 'FIX    ' : 'WOULD FIX'} ${header}\n        before: ${before}\n        after:  ${after}`);

    if (!apply) { toFix++; console.log(''); continue; }

    await prisma.$transaction(async (db) => {
      await db.receiptLine.deleteMany({ where: { receiptId: r.id } });
      await db.receiptLine.createMany({
        data: newLines.map((l) => ({ receiptId: r.id, lineType: l.lineType, description: l.description, amount: l.amount })),
      });
      await db.receiptHeader.update({ where: { id: r.id }, data: { totalAmount: newTotal } });
    });

    try {
      const key = await regeneratePdf(r.receiptNumber!, r.createdAt, b, newTotal, discount, newLines, r.id);
      console.log(`        receipt corrected, PDF regenerated → ${key}\n`);
      fixed++;
    } catch (err) {
      manual++;
      console.error(`        receipt totals corrected but PDF regeneration FAILED — rerun with --apply --receipt=${label}:`, err, '\n');
    }
  }

  console.log('Summary');
  console.log(`  receipts checked:          ${receipts.length}`);
  console.log(`  already correct:           ${ok}`);
  console.log(apply ? `  fixed:                     ${fixed}` : `  would fix:                 ${toFix}`);
  console.log(`  need manual review:        ${manual}`);
  console.log(`  no recorded payment:       ${noPayment}`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
