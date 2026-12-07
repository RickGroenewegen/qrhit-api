import fs from 'fs/promises';
import PrismaInstance from './prisma';

/**
 * Make one digital order line's PDF again from what is stored and mail it to the customer (the qrsong toolkit's
 * `order rebuild-digital`; first: Angela Heisterkamp, 100010088, 2026-12-07). It runs the job "Change design" in
 * My Account queues (Generator.regenerateDigitalLine): QR codes and the PDF from the stored tracks and the line's
 * design, only this line, the old file replaced only once the new one is written, then the usual digital mail
 * ("Hier ist dein PDF für …") with the download.
 *
 * Why not the order's regenerate: Generator.generate() deletes every PDF of the payment first and then fetches each
 * playlist from the music service again. Angela deleted her own Spotify playlist after ordering, so every
 * regenerate of her order wiped the PDFs of all three lines and then stopped at "playlistNotFound", leaving her
 * download links on "PDF not found". This needs neither the music service nor the other lines.
 *
 * Without `apply` it only answers what it would do.
 */

export class DigitalRebuildError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export interface DigitalLineState {
  orderId: string;
  status: string;
  type: string;
  playlistType: string;
  qrSubDir: string | null;
  storedTracks: number;
}

/** Why this line's digital PDF cannot be made again from what is stored, or null when it can. */
export function digitalRebuildRefusal(line: DigitalLineState): string | null {
  if (line.status !== 'paid') return `order ${line.orderId} is not paid (${line.status})`;
  if (line.playlistType === 'giftcard') return 'this line is a gift card: it has no cards';
  if (line.type !== 'digital') {
    return `this line is ${line.type}: its printer PDF is rebuilt with rebuild-printer-pdfs (on hold) or the order's regenerate`;
  }
  if (!line.qrSubDir) return `order ${line.orderId} was never generated (no QR code directory): regenerate the order`;
  if (line.storedTracks < 1) return 'this line has no stored tracks to make cards of';
  return null;
}

export interface DigitalRebuildPlan {
  lineId: number;
  orderId: string;
  paymentId: string;
  playlist: string;
  numberOfTracks: number;
  storedTracks: number;
  filenameDigital: string | null;
  pdfPresent: boolean;
  effects: string[];
}

export interface DigitalRebuildResult extends DigitalRebuildPlan {
  applied: boolean;
  jobId: string | null;
}

export const REBUILD_EFFECTS = [
  "the line's QR codes and digital PDF made again from the stored tracks and the line's design (no music service)",
  'no other line of the order is touched; the order is not finalized again',
  'the old PDF is replaced only once the new one is written',
  'the customer gets the digital mail with the download ("Hier ist dein PDF für …"), as after "Change design"',
];

/** Plan, and with `apply` queue, the rebuild of digital line `lineId`. `queue` returns the job id (null: no queue). */
export async function rebuildDigitalLine(
  lineId: number,
  apply: boolean,
  queue: (paymentId: string, lineId: number) => Promise<string | null>
): Promise<DigitalRebuildResult> {
  if (!Number.isInteger(lineId) || lineId <= 0) throw new DigitalRebuildError('invalid line id');
  const prisma = PrismaInstance.getInstance();
  const line = await prisma.paymentHasPlaylist.findUnique({
    where: { id: lineId },
    select: {
      id: true,
      type: true,
      numberOfTracks: true,
      filenameDigital: true,
      playlistId: true,
      payment: { select: { paymentId: true, orderId: true, status: true, qrSubDir: true } },
      playlist: { select: { name: true, type: true } },
    },
  });
  if (!line) throw new DigitalRebuildError(`no order line ${lineId}`, 404);

  const storedTracks = await prisma.playlistHasTrack.count({ where: { playlistId: line.playlistId } });
  const refusal = digitalRebuildRefusal({
    orderId: line.payment.orderId,
    status: line.payment.status,
    type: line.type,
    playlistType: line.playlist.type,
    qrSubDir: line.payment.qrSubDir,
    storedTracks,
  });
  if (refusal) throw new DigitalRebuildError(refusal, 409);

  const pdfPresent = line.filenameDigital
    ? await fs
        .access(`${process.env['PUBLIC_DIR']}/pdf/${line.filenameDigital}`)
        .then(() => true)
        .catch(() => false)
    : false;

  const plan: DigitalRebuildPlan = {
    lineId: line.id,
    orderId: line.payment.orderId,
    paymentId: line.payment.paymentId,
    playlist: line.playlist.name,
    numberOfTracks: line.numberOfTracks,
    storedTracks,
    filenameDigital: line.filenameDigital,
    pdfPresent,
    effects: REBUILD_EFFECTS,
  };
  if (!apply) return { ...plan, applied: false, jobId: null };

  const jobId = await queue(line.payment.paymentId, line.id);
  return { ...plan, applied: true, jobId };
}
