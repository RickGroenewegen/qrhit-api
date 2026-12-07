import { FastifyInstance } from 'fastify';
import Spotify from '../spotify';
import SpotifyApi from '../spotify_api';
import { readPlaylistItems } from '../playlistItems';
import ToolkitOrder, { ToolkitOrderError } from '../toolkitOrder';
import Generator from '../generator';
import PrismaInstance from '../prisma';
import {
  deleteShare,
  downloadMail,
  findShare,
  listShares,
  recordDownload,
  saveShare,
  shareStream,
  ShareError,
} from '../toolkitShare';
import Mail from '../mail';
import { PRINTER_TYPE } from '../config/constants';
import { parseAllowOpenOrders, PlaylistReplaceError, replaceSpotifyPlaylist } from '../playlistReplace';
import { LineSwapError, swapLinePlaylist } from '../orderLineSwap';
import { copyLineDesign, LineDesignError } from '../orderLineDesign';
import { PrinterRedoError, printerRow, rebuildRefusal, resetPrinterState, rowState } from '../printerRedo';
import { changeLineSets, LineSetsError } from '../orderLineSets';
import { DigitalRebuildError, rebuildDigitalLine } from '../digitalLineRebuild';
import { LooseInlayError, orderLooseInlay } from '../looseInlay';
import PrintEnBind from '../printers/printenbind';

/**
 * Routes for Rick's qrsong toolkit (~/Sites/skills/skill-qrsong), a CLI the agent
 * runs with the admin bearer token. Admin only: there is no dashboard screen
 * behind them, and none of them is meant for a customer or a company admin.
 *
 * - POST /admin/toolkit/playlist                  make or refill a playlist in our Spotify account from exact track ids
 *                                                  (optional `playlistId`: refill exactly that one of ours; `description`)
 * - GET  /admin/toolkit/playlist/:playlistId/items  the playlist exactly as Spotify holds it (for verifying)
 * - POST /admin/toolkit/playlist/:playlistId/replace-spotify  point a playlist row (featured page, orders) at another
 *                                                  Spotify playlist and load its tracks (src/playlistReplace.ts);
 *                                                  `apply: true` writes, without it only the check;
 *                                                  `allowOpenOrders` (orderIds) lets those open orders through
 * - POST /admin/toolkit/order-line/:lineId/swap-playlist  one order line onto another Spotify playlist (src/orderLineSwap.ts)
 * - POST /admin/toolkit/order-line/:lineId/design/:position  copy the front, back or all of another design of the
 *                                                  same line onto this one (src/orderLineDesign.ts); `apply: true` writes
 * - POST /admin/toolkit/order-line/:lineId/sets  the number of sets of a printed line after payment (src/orderLineSets.ts):
 *                                                  set rows, line price and order totals; `apply: true` writes and
 *                                                  makes the new set's PDF; on printer hold only
 * - POST /admin/toolkit/order-line/:lineId/rebuild-digital  a digital line's PDF made again from the stored tracks
 *                                                  and mailed, as "Change design" does (src/digitalLineRebuild.ts);
 *                                                  `apply: true` queues it (answers the job id), without it the check
 * - POST /admin/toolkit/order-line/:lineId/inlay-order  the gift box inlay cards of a digital line printed at
 *                                                  Print&Bind on their own (src/looseInlay.ts; Rick, 2026-12-07, for
 *                                                  Jasmin Kisch); without `apply` the check (v2: Print&Bind's price)
 * - POST /admin/toolkit/order/:paymentId/printer-reset  after cancelling at Print&Bind: the row says "not at the
 *                                                  printer" again (src/printerRedo.ts); on hold only, names the cancelled order
 * - POST /admin/toolkit/order/:paymentId/rebuild-printer-pdfs  rebuild stale printer PDFs from the stored tracks, no mail
 * - POST /admin/toolkit/tracks                    Spotify metadata for track ids (for a hand-picked match)
 * - POST /admin/toolkit/order                     a Schneiders/Tromp order without Mollie or mails, on printer hold (src/toolkitOrder.ts)
 * - GET  /admin/toolkit/order/:paymentId          order, design, print files and every card's track + year check
 * - PUT  /admin/toolkit/order/:paymentId/design   change design / template of the order line
 * - POST /admin/toolkit/order/:paymentId/regenerate  rebuild QR codes and PDFs without any mail
 * - POST /admin/toolkit/share, GET, DELETE /:token  a secret download link for a zip or PDF too large to mail (src/toolkitShare.ts)
 * - GET  /share/:token/:name                      PUBLIC: the download itself; mails the share's notify address
 *
 * The order routes were approved by Rick on 2026-10-03 (option A in the
 * Revant session): orders for printers we mail ourselves, never Print&Bind.
 */
export default async function toolkitRoutes(fastify: FastifyInstance, getAuthHandler: any) {
  const adminOnly = getAuthHandler(['admin']);
  const spotify = Spotify.getInstance();
  const spotifyApi = new SpotifyApi();
  const toolkitOrder = ToolkitOrder.getInstance();
  const generator = Generator.getInstance();
  const prisma = PrismaInstance.getInstance();

  const fail = (reply: any, error: any) => {
    if (error instanceof ToolkitOrderError) return reply.status(error.status).send({ success: false, error: error.message });
    return reply.status(500).send({ success: false, error: error?.message || 'Internal error' });
  };

  const TRACK_ID = /^[A-Za-z0-9]{22}$/;
  const PLAYLIST_ID = /^[A-Za-z0-9]{22}$/;

  fastify.post('/admin/toolkit/playlist', adminOnly, async (request: any, reply: any) => {
    const name = String(request.body?.name ?? '').trim();
    const trackIds: unknown = request.body?.trackIds;
    const playlistId: unknown = request.body?.playlistId;
    const description: unknown = request.body?.description;
    if (!name) return reply.status(400).send({ success: false, error: 'name is required' });
    if (!Array.isArray(trackIds) || trackIds.length === 0) {
      return reply.status(400).send({ success: false, error: 'trackIds must be a non-empty array' });
    }
    const bad = trackIds.filter((id) => typeof id !== 'string' || !TRACK_ID.test(id));
    if (bad.length) return reply.status(400).send({ success: false, error: `not track ids: ${bad.slice(0, 5).join(', ')}` });
    if (new Set(trackIds).size !== trackIds.length) {
      return reply.status(400).send({ success: false, error: 'trackIds contains duplicates' });
    }
    if (playlistId !== undefined && (typeof playlistId !== 'string' || !PLAYLIST_ID.test(playlistId))) {
      return reply.status(400).send({ success: false, error: 'playlistId must be a Spotify playlist id' });
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 2000)) {
      return reply.status(400).send({ success: false, error: 'description must be a string (Spotify keeps 300 characters)' });
    }
    // Without playlistId, createOrUpdatePlaylist replaces the tracks of an
    // existing playlist with this name (among the account's first 50). With
    // it, exactly that playlist is refilled and renamed to `name`, and only
    // when our account owns it (the default playlists, 2026-10-16).
    const ownId = await spotifyApi.getOwnUserId().catch(() => null);
    const result = await spotify.createOrUpdatePlaylist(name, trackIds as string[], {
      ...(playlistId !== undefined ? { playlistId: playlistId as string } : {}),
      ...(description !== undefined ? { description: description as string } : {}),
    });
    if (!result?.success) {
      const status = result?.data?.reason === 'not_found' ? 404 : result?.data?.reason === 'not_owned' ? 403 : 502;
      return reply.status(status).send({ success: false, error: result?.error || 'Spotify refused the playlist' });
    }
    return {
      success: true,
      playlistId: result.data?.playlistId,
      playlistUrl: result.data?.playlistUrl,
      playlistName: result.data?.playlistName ?? name,
      owner: ownId ?? null,
      trackCount: trackIds.length,
    };
  });

  fastify.get('/admin/toolkit/playlist/:playlistId/items', adminOnly, async (request: any, reply: any) => {
    const playlistId = String(request.params.playlistId ?? '');
    if (!PLAYLIST_ID.test(playlistId)) return reply.status(400).send({ success: false, error: 'invalid playlist id' });
    try {
      const pl = await readPlaylistItems(playlistId);
      return { success: true, ...pl };
    } catch (error: any) {
      const status = error?.response?.status;
      return reply
        .status(status === 404 ? 404 : 502)
        .send({ success: false, error: error?.response?.data?.error?.message || error?.message || 'Spotify error' });
    }
  });

  fastify.post('/admin/toolkit/playlist/:playlistId/replace-spotify', adminOnly, async (request: any, reply: any) => {
    const oldId = String(request.params.playlistId ?? '');
    const newId = String(request.body?.spotifyPlaylistId ?? '');
    try {
      const allowOpenOrders = parseAllowOpenOrders(request.body?.allowOpenOrders);
      const result = await replaceSpotifyPlaylist(oldId, newId, request.body?.apply === true, allowOpenOrders);
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof PlaylistReplaceError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  // One order line onto another Spotify playlist before printing (src/orderLineSwap.ts); without apply only the check
  fastify.post('/admin/toolkit/order-line/:lineId/swap-playlist', adminOnly, async (request: any, reply: any) => {
    const lineId = Number(request.params.lineId);
    const newId = String(request.body?.spotifyPlaylistId ?? '');
    try {
      const result = await swapLinePlaylist(lineId, newId, request.body?.apply === true);
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof LineSwapError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  fastify.post('/admin/toolkit/order-line/:lineId/inlay-order', adminOnly, async (request: any, reply: any) => {
    try {
      const printer = PrintEnBind.getInstance();
      const result = await orderLooseInlay(
        Number(request.params.lineId),
        { apply: request.body?.apply === true, again: request.body?.again === true },
        (req) => printer.orderLooseInlay(req)
      );
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof LooseInlayError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  fastify.post('/admin/toolkit/order-line/:lineId/design/:position', adminOnly, async (request: any, reply: any) => {
    try {
      const result = await copyLineDesign(Number(request.params.lineId), {
        position: Number(request.params.position),
        copyFrom: Number(request.body?.copyFrom),
        side: String(request.body?.side ?? ''),
        apply: request.body?.apply === true,
      });
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof LineDesignError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  fastify.post('/admin/toolkit/order-line/:lineId/sets', adminOnly, async (request: any, reply: any) => {
    try {
      const result = await changeLineSets(
        Number(request.params.lineId),
        { amount: Number(request.body?.amount), apply: request.body?.apply === true },
        (paymentId) => generator.rebuildStalePrinterPdfs(paymentId)
      );
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof LineSetsError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  // A digital line's PDF from the stored tracks, without the music service or the other lines, then the digital mail
  // (src/digitalLineRebuild.ts); without apply only the check
  fastify.post('/admin/toolkit/order-line/:lineId/rebuild-digital', adminOnly, async (request: any, reply: any) => {
    try {
      const result = await rebuildDigitalLine(
        Number(request.params.lineId),
        request.body?.apply === true,
        (paymentId, lineId) => generator.queueDigitalRedesign(paymentId, lineId)
      );
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof DigitalRebuildError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  fastify.post('/admin/toolkit/order/:paymentId/printer-reset', adminOnly, async (request: any, reply: any) => {
    try {
      const result = await resetPrinterState(
        String(request.params.paymentId),
        String(request.body?.cancelledPrintApiOrderId ?? '').trim(),
        request.body?.apply === true
      );
      return { success: true, ...result };
    } catch (error: any) {
      if (error instanceof PrinterRedoError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  // From the stored tracks and the live design, without a mail and without the printer: the printer pass's own
  // rebuild (Generator.rebuildStalePrinterPdfs). Only on hold and not at the printer (src/printerRedo.ts).
  fastify.post('/admin/toolkit/order/:paymentId/rebuild-printer-pdfs', adminOnly, async (request: any, reply: any) => {
    const paymentId = String(request.params.paymentId);
    try {
      const refusal = rebuildRefusal(rowState(await printerRow(paymentId)));
      if (refusal) return reply.status(409).send({ success: false, error: refusal });
      const lines = await generator.rebuildStalePrinterPdfs(paymentId);
      return { success: true, lines };
    } catch (error: any) {
      if (error instanceof PrinterRedoError) return reply.status(error.status).send({ success: false, error: error.message });
      return fail(reply, error);
    }
  });

  fastify.post('/admin/toolkit/tracks', adminOnly, async (request: any, reply: any) => {
    const trackIds: unknown = request.body?.trackIds;
    if (!Array.isArray(trackIds) || trackIds.length === 0 || trackIds.length > 200) {
      return reply.status(400).send({ success: false, error: 'trackIds: 1 to 200 ids' });
    }
    if (trackIds.some((id) => typeof id !== 'string' || !TRACK_ID.test(id))) {
      return reply.status(400).send({ success: false, error: 'trackIds must be Spotify track ids' });
    }
    const result = await spotifyApi.getTracksByIds(trackIds as string[]);
    if (!result?.success) return reply.status(502).send({ success: false, error: result?.error || 'Spotify error' });
    const raw: any[] = result.data?.tracks ?? result.data ?? [];
    const tracks = raw.filter(Boolean).map((t: any) => ({
      id: t.id,
      name: t.name,
      artists: Array.isArray(t.artists) ? t.artists.map((a: any) => a?.name ?? a).filter(Boolean) : [],
      album: t.album?.name ?? null,
      releaseDate: t.album?.release_date ?? null,
      isrc: t.external_ids?.isrc ?? null,
    }));
    return { success: true, tracks };
  });

  fastify.post('/admin/toolkit/order', adminOnly, async (request: any, reply: any) => {
    try {
      const result = await toolkitOrder.create(request.body ?? {});
      return { success: true, ...result };
    } catch (error: any) {
      return fail(reply, error);
    }
  });

  fastify.get('/admin/toolkit/order/:paymentId', adminOnly, async (request: any, reply: any) => {
    try {
      return { success: true, order: await toolkitOrder.status(String(request.params.paymentId)) };
    } catch (error: any) {
      return fail(reply, error);
    }
  });

  fastify.put('/admin/toolkit/order/:paymentId/design', adminOnly, async (request: any, reply: any) => {
    try {
      await toolkitOrder.updateDesign(String(request.params.paymentId), request.body ?? {});
      return { success: true };
    } catch (error: any) {
      return fail(reply, error);
    }
  });

  // The same generation as GET /regenerate/:id/0 (forced finalize, no mail),
  // but only for an order the hourly pass cannot send meanwhile: one with no
  // Print&Bind playlist (the toolkit's own Schneiders/Tromp orders) or one on
  // printer hold, and not at a printer yet.
  fastify.post('/admin/toolkit/order/:paymentId/regenerate', adminOnly, async (request: any, reply: any) => {
    const paymentId = String(request.params.paymentId);
    const payment = await prisma.payment.findUnique({
      where: { paymentId },
      select: {
        printerHold: true,
        sentToPrinter: true,
        PaymentHasPlaylist: { select: { type: true, printerType: true } },
      },
    });
    if (!payment) return reply.status(404).send({ success: false, error: 'order not found' });
    const forPrintNBind = payment.PaymentHasPlaylist.some(
      (php) => php.type === 'physical' && php.printerType === PRINTER_TYPE.PRINTNBIND
    );
    if ((forPrintNBind && !payment.printerHold) || payment.sentToPrinter) {
      return reply.status(409).send({
        success: false,
        error: 'only an order that is not at a printer yet and has no Print&Bind playlist, or is on printer hold',
      });
    }
    const jobId = await generator.queueGenerate(paymentId, request.clientIp, '', true, true, false);
    return { success: true, jobId };
  });

  fastify.post('/admin/toolkit/share', adminOnly, async (request: any, reply: any) => {
    if (!request.isMultipart()) return reply.status(400).send({ success: false, error: 'send the file as multipart/form-data' });
    try {
      const fields: Record<string, string> = {};
      let file: { filename: string; buffer: Buffer } | null = null;
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer();
          if (part.fieldname === 'file' && !file) file = { filename: part.filename, buffer };
        } else if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
      }
      if (!file) return reply.status(400).send({ success: false, error: 'no file' });
      return { success: true, ...(await saveShare(file.filename, file.buffer, { label: fields['label'], notify: fields['notify'] })) };
    } catch (error: any) {
      if (error instanceof ShareError) return reply.status(error.status).send({ success: false, error: error.message });
      const tooLarge = error?.code === 'FST_REQ_FILE_TOO_LARGE';
      return reply.status(tooLarge ? 413 : 500).send({ success: false, error: tooLarge ? 'file larger than 100 MB' : error?.message || 'upload failed' });
    }
  });

  // Public: whoever has the link downloads the file. Every GET is logged; the
  // share's notify address (info@ by default) gets a mail in the standard
  // custom_email template (Mail.sendCustomMail), at most one per 10 minutes.
  fastify.get('/share/:token/:name', async (request: any, reply: any) => {
    const found = await findShare(String(request.params.token), String(request.params.name));
    if (!found) return reply.status(404).send('Not found');
    const userAgent = String(request.headers['user-agent'] || '');
    const ip = String(request.clientIp || request.ip || '');
    try {
      const { notify, count } = await recordDownload(found.meta, { ip, userAgent, method: request.method });
      if (notify && found.meta.notify) {
        const { subject, message } = downloadMail(found.meta, { ip, userAgent }, count);
        Mail.getInstance()
          .sendCustomMail(found.meta.notify, 'Rick', subject, message, 'nl', { escapeMessage: true })
          .catch(() => {});
      }
    } catch {
      // Logging or the mail failing must never block the download.
    }
    reply
      .header('Content-Type', found.meta.name.endsWith('.pdf') ? 'application/pdf' : 'application/zip')
      .header('Content-Disposition', `attachment; filename="${found.meta.name}"`)
      .header('Content-Length', String(found.meta.size))
      .header('X-Robots-Tag', 'noindex, nofollow')
      .header('Cache-Control', 'private, no-store');
    return reply.send(shareStream(found.file));
  });

  fastify.get('/admin/toolkit/share', adminOnly, async () => ({ success: true, shares: await listShares() }));

  fastify.delete('/admin/toolkit/share/:token', adminOnly, async (request: any, reply: any) => {
    try {
      await deleteShare(String(request.params.token));
      return { success: true };
    } catch (error: any) {
      if (error instanceof ShareError) return reply.status(error.status).send({ success: false, error: error.message });
      return reply.status(500).send({ success: false, error: error?.message || 'delete failed' });
    }
  });
}
