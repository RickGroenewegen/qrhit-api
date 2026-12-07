import fs from 'fs/promises';
import PrismaInstance from './prisma';
import Cache from './cache';
import PDF from './pdf';

/**
 * The gift box inlay cards of one order line printed at Print&Bind on their own, for a line that has no Print&Bind
 * print run to ride along with: a digital order whose customer wants gift boxes after all (the box designer offers
 * them only for physical orders). The qrsong toolkit's `order inlay-order`; first: Jasmin Kisch, 100010726,
 * 2026-12-07: three boxes for her digital "QRSong! Balkan", paid through a payment link. We post the boxes
 * ourselves; Print&Bind prints the three inlay cards and ships them to her.
 *
 * Before this, the line's box design is set and its insert PDF is built through the dashboard's own routes
 * (`/admin/playlist/:id/box-design`, then `regenerate-box-pdf` with `count` = the number of inlays). This orders
 * that PDF as one `werkblad` 120 × 120 article (front + back per inlay, no packaging accessory) to the order's
 * shipping address. The order's own printer fields (sentToPrinter, printApiOrderId, printApiPrice) stay as they
 * are; Print&Bind's price is booked as extraPrintCost, as for a box shipped on its own.
 *
 * Without `apply` nothing is ordered: with Print&Bind API v2 the article is priced through /orders/calculate,
 * with v1 Print&Bind is not asked at all (v1 has no calculate: every request opens a real order).
 * A placed order is remembered per line for 60 days; another order for the line needs `again`.
 */

export class LooseInlayError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** What the printer integration (v1 or v2) is asked to do. */
export interface LooseInlayPrintRequest {
  /** The payments row: shipping address, email, paymentId, id. */
  payment: any;
  lineId: number;
  boxFilename: string;
  pageCount: number;
  /** true: place nothing (v2 asks /orders/calculate, v1 asks nothing). */
  dryRun: boolean;
}

export interface LooseInlayPrintResult {
  success: boolean;
  /** Print&Bind's order id; null on a dry run. */
  orderId: string | null;
  /** Print&Bind's amount ex VAT for the whole order (print + delivery); null when Print&Bind was not asked. */
  supplierAmount: number | null;
  apiVersion: 'v1' | 'v2';
  error?: string;
  note?: string;
}

export const SHIP_TO_FIELDS = ['fullname', 'email', 'address', 'housenumber', 'zipcode', 'city', 'countrycode'] as const;
export type ShipTo = Record<(typeof SHIP_TO_FIELDS)[number], string>;

export interface LooseInlayState {
  orderId: string;
  status: string;
  lineType: string;
  playlistType: string;
  boxFilename: string | null;
  /** Pages of the insert PDF on the server; null when the file is not there. */
  pdfPages: number | null;
  shipTo: Partial<Record<(typeof SHIP_TO_FIELDS)[number], string | null>>;
  /** Print&Bind order id of an earlier loose inlay order for this line (remembered 60 days). */
  earlierOrder: string | null;
  again: boolean;
}

/** The shipping address fields that are empty. */
export function missingShipTo(shipTo: LooseInlayState['shipTo']): string[] {
  return SHIP_TO_FIELDS.filter((f) => !String(shipTo[f] ?? '').trim());
}

/** Why the inlays of this line cannot be ordered on their own, or null when they can. */
export function looseInlayRefusal(s: LooseInlayState): string | null {
  if (s.status !== 'paid') return `order ${s.orderId} is not paid (${s.status})`;
  if (s.playlistType === 'giftcard') return 'this line is a gift card: it has no cards and no box';
  if (s.lineType !== 'digital') {
    return `this line is ${s.lineType}: its inlay goes with its print run (or the dashboard's "Send inlay only" once that has shipped)`;
  }
  if (!s.boxFilename) {
    return 'this line has no inlay PDF yet: save its box design and build it (regenerate-box-pdf with count = the number of inlays)';
  }
  if (s.pdfPages === null) return `the inlay PDF ${s.boxFilename} is not on the server: build it again (regenerate-box-pdf)`;
  if (s.pdfPages < 2 || s.pdfPages % 2 !== 0) {
    return `the inlay PDF has ${s.pdfPages} page(s): it must hold a front and a back per inlay`;
  }
  const missing = missingShipTo(s.shipTo);
  if (missing.length) {
    return `the order has no complete shipping address (empty: ${missing.join(', ')}): set it first (PUT /payment/:paymentId/info)`;
  }
  if (s.earlierOrder && !s.again) {
    return `the inlays of this line were already ordered at Print&Bind (${s.earlierOrder}): pass again to order them once more`;
  }
  return null;
}

export const LOOSE_INLAY_EFFECTS = [
  "a new Print&Bind order: the line's inlay PDF as one werkblad 120 × 120 article (front + back per inlay, card, loose, no box)",
  "shipped by Print&Bind to the order's shipping address (above); the customer gets no mail from us",
  "the order's own printer fields stay as they are; Print&Bind's price is booked as extraPrintCost (off the order's profit)",
];

export interface LooseInlayPlan {
  lineId: number;
  orderId: string;
  paymentId: string;
  playlist: string;
  boxFilename: string;
  fileUrl: string;
  pages: number;
  inlays: number;
  shipTo: ShipTo;
  reference: string;
  earlierOrder: string | null;
  effects: string[];
}

export interface LooseInlayResult extends LooseInlayPlan {
  applied: boolean;
  apiVersion: 'v1' | 'v2';
  printApiOrderId: string | null;
  supplierAmount: number | null;
  note: string | null;
}

export const looseInlayKey = (lineId: number) => `looseInlayOrder:${lineId}`;
const REMEMBER_SECONDS = 60 * 24 * 3600;

/**
 * Check, and with `apply` place, the Print&Bind order of line `lineId`'s inlay cards. `print` is the printer
 * integration (PrintEnBind.orderLooseInlay); `again` allows a second order for a line.
 */
export async function orderLooseInlay(
  lineId: number,
  o: { apply: boolean; again?: boolean },
  print: (req: LooseInlayPrintRequest) => Promise<LooseInlayPrintResult>
): Promise<LooseInlayResult> {
  if (!Number.isInteger(lineId) || lineId <= 0) throw new LooseInlayError('invalid line id');
  const prisma = PrismaInstance.getInstance();
  const cache = Cache.getInstance();
  const line = await prisma.paymentHasPlaylist.findUnique({
    where: { id: lineId },
    select: {
      id: true,
      type: true,
      boxFilename: true,
      payment: true,
      playlist: { select: { name: true, type: true } },
    },
  });
  if (!line || !line.payment) throw new LooseInlayError(`no order line ${lineId}`, 404);
  const payment: any = line.payment;

  const filePath = line.boxFilename ? `${process.env['PUBLIC_DIR']}/box-insert/${line.boxFilename}` : null;
  const pdfPages = filePath
    ? await fs
        .access(filePath)
        .then(() => new PDF().countPDFPages(filePath))
        .catch(() => null)
    : null;
  const earlierOrder = await cache.get(looseInlayKey(lineId));
  const shipTo = Object.fromEntries(SHIP_TO_FIELDS.map((f) => [f, payment[f] ?? null]));

  const refusal = looseInlayRefusal({
    orderId: payment.orderId,
    status: payment.status,
    lineType: line.type,
    playlistType: line.playlist.type,
    boxFilename: line.boxFilename,
    pdfPages,
    shipTo,
    earlierOrder,
    again: o.again === true,
  });
  if (refusal) throw new LooseInlayError(refusal, 409);

  const plan: LooseInlayPlan = {
    lineId: line.id,
    orderId: payment.orderId,
    paymentId: payment.paymentId,
    playlist: line.playlist.name,
    boxFilename: line.boxFilename!,
    fileUrl: `${process.env['API_URI']}/public/box-insert/${line.boxFilename}`,
    pages: pdfPages!,
    inlays: pdfPages! / 2,
    shipTo: shipTo as ShipTo,
    reference: `${payment.paymentId}-inlay-${line.id}`,
    earlierOrder,
    effects: LOOSE_INLAY_EFFECTS,
  };
  const request: LooseInlayPrintRequest = {
    payment,
    lineId: line.id,
    boxFilename: line.boxFilename!,
    pageCount: pdfPages!,
    dryRun: !o.apply,
  };

  if (!o.apply) {
    const check = await print(request);
    if (!check.success) throw new LooseInlayError(`Print&Bind refused the check: ${check.error || 'no reason given'}`, 502);
    return { ...plan, applied: false, apiVersion: check.apiVersion, printApiOrderId: null, supplierAmount: check.supplierAmount, note: check.note ?? null };
  }

  if (!(await cache.acquireLock(looseInlayKey(lineId), 300))) {
    throw new LooseInlayError('an inlay order for this line is already being placed', 409);
  }
  try {
    // Again under the lock: a call that passed the check above while another was ordering.
    const placedMeanwhile = await cache.get(looseInlayKey(lineId));
    if (placedMeanwhile && placedMeanwhile !== earlierOrder) {
      throw new LooseInlayError(`the inlays of this line were just ordered at Print&Bind (${placedMeanwhile})`, 409);
    }
    const placed = await print(request);
    if (!placed.success || !placed.orderId) {
      throw new LooseInlayError(`Print&Bind did not take the order: ${placed.error || 'no order id'}`, 502);
    }
    await cache.set(looseInlayKey(lineId), placed.orderId, REMEMBER_SECONDS);
    return {
      ...plan,
      applied: true,
      apiVersion: placed.apiVersion,
      printApiOrderId: placed.orderId,
      supplierAmount: placed.supplierAmount,
      note: placed.note ?? null,
    };
  } finally {
    await cache.releaseLock(looseInlayKey(lineId));
  }
}
