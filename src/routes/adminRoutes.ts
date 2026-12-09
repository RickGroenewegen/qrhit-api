import { FastifyInstance } from 'fastify';
import CardTemplates, { CardTemplateError } from '../cardTemplates';
import CardPreviews, { CardPreviewError } from '../cardPreview';
import * as crypto from 'crypto';
import Logger from '../logger';
import { color } from 'console-log-colors';
import { createOrUpdateAdminUser, deleteUserById, generateToken } from '../auth';
import Generator from '../generator';
import GeneratorQueue from '../generatorQueue';
import ExcelQueue from '../excelQueue';
import AnalyticsClient from '../analytics';
import Data from '../data';
import Charts from '../charts';
import Push from '../push';
import WebPush from '../webPush';
import PushStatsService from '../pushStats';
import PushSchedule, { ScheduleResult } from '../pushSchedule';
import Printer from '../printer';
import Utils from '../utils';
import Mollie from '../mollie';
import Bookkeeping from '../bookkeeping';
import Order from '../order';
import Suggestion from '../suggestion';
import Copy from '../copy';
import Excel from '../excel';
import PlaylistFromExcel from '../playlistFromExcel';
import Review from '../review';
import Shipping from '../shipping';
import SiteSettings from '../sitesettings';
import ShippingConfig from '../shippingconfig';
import Spotify from '../spotify';
import Cache from '../cache';
import GoogleFonts from '../googleFonts';
import { sendCatalogue } from '../http-cache';
import PrismaInstance from '../prisma';
import { PrinterRedoError, takeLineBackFromPrinter } from '../printerRedo';
import Designer from '../designer';
import { ChatService } from '../chat';
import ChatWebSocketServer from '../chat-websocket';
import { chatToken } from '../chatToken';
import { AiTasks } from '../aiTasks';
import Mail from '../mail';
import BusinessContacts from '../businessContacts';
import Promotional from '../promotional';
import AbuseGuard from '../abuse_guard';
import IpAllowlist from '../ipAllowlist';
import BlockedIp from '../blockedIp';
import Translation from '../translation';
import PostNL, { postnlTrackingUrl } from '../postnl';
import MusicProviderFactory, { serviceTypeMap } from '../providers/MusicProviderFactory';
import { TidalProvider } from '../providers';
import CalendarService from '../calendarService';
import Settings from '../settings';
import {
  BANDS_PER_SHEET,
  suppliesAddressError,
  suppliesDefaultAddress,
  suppliesQuantitiesError,
} from '../printers/printenbindSupplies';
import SeoDescriptions from '../seoDescriptions';
import PaymentTurnover, { PaymentTurnoverError } from '../paymentTurnover';
import { parseSalesSegment } from '../businessSales';
import { parseSalesChannel } from '../salesChannel';
import {
  getCustomerReport,
  parseCustomerReportPeriod,
  parseCustomerReportSort,
} from '../customerReport';
import {
  PRINTER_TYPES,
  SPOTIFY_REFRESH_TOKEN_TTL_DAYS,
  TIDAL_REFRESH_TOKEN_TTL_DAYS,
} from '../config/constants';
import path from 'path';
import fs from 'fs';
import fsPromises from 'fs/promises';
import sharp from 'sharp';

export default async function adminRoutes(
  fastify: FastifyInstance,
  verifyTokenMiddleware: any,
  getAuthHandler: any
) {
  const generator = Generator.getInstance();
  const data = Data.getInstance();
  const translation = new Translation();
  const designer = Designer.getInstance();
  const push = Push.getInstance();
  const calendar = CalendarService.getInstance();
  const utils = new Utils();
  const mollie = new Mollie();
  const bookkeeping = Bookkeeping.getInstance();
  const order = Order.getInstance();
  const suggestion = Suggestion.getInstance();
  const copy = Copy.getInstance();
  const review = Review.getInstance();
  const shipping = Shipping.getInstance();
  const spotify = Spotify.getInstance();
  const aiTasks = new AiTasks();
  const mail = Mail.getInstance();
  const prisma = PrismaInstance.getInstance();
  const promotional = Promotional.getInstance();
  const blockedIp = BlockedIp.getInstance();
  const postnl = PostNL.getInstance();
  const logger = new Logger();

  // Create order (admin only)
  fastify.post(
    '/create_order',
    getAuthHandler(['admin']),
    async (request: any, reply) => {
      const result = await generator.sendToPrinterFromAdmin(
        request.body.paymentId,
        request.clientIp,
        request.body.inlayOnly === true
      );

      if (!result.success) {
        return reply.status(409).send({
          success: false,
          error: result.reason || 'Order could not be sent',
        });
      }

      return result;
    }
  );

  // Create/update admin user
  fastify.post(
    '/admin/create',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { email, password, displayName, companyId, userGroup, id, phone } =
        request.body;

      if (!email || !displayName) {
        reply.status(400).send({ error: 'Missing required fields' });
        return;
      }

      // For new users, generate a random password if none was supplied.
      // Editing an existing user may pass an empty password to keep the current one.
      const effectivePassword =
        password || (id ? '' : crypto.randomBytes(16).toString('hex'));

      try {
        const user = await createOrUpdateAdminUser(
          email,
          effectivePassword,
          displayName,
          companyId,
          userGroup,
          id,
          request.user?.userGroups,
          phone
        );
        reply.send({
          success: true,
          message: 'User created/updated successfully',
          userId: user.userId,
        });
      } catch (error) {
        console.error('Error creating admin user:', error);
        reply.status(500).send({ error: 'Failed to create admin user' });
      }
    }
  );

  // Delete user by ID
  fastify.delete(
    '/admin/user/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        reply.status(400).send({ success: false, error: 'Invalid user id' });
        return;
      }
      const result = await deleteUserById(id);
      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(500).send({ success: false, error: result.error });
      }
    }
  );

  // Verify payment
  fastify.get(
    '/verify/:paymentId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      data.verifyPayment(request.params.paymentId);
      reply.send({ success: true });
    }
  );

  // Get last plays
  fastify.get(
    '/lastplays',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const lastPlays = await data.getLastPlays();
      reply.send({ success: true, data: lastPlays });
    }
  );

  // Most played: last 24 hours, last 7 days and all time. Per order line, or
  // with ?group=playlist every order of a playlist added up.
  fastify.get(
    '/playlist-plays',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const group = request.query?.group === 'playlist' ? 'playlist' : 'order';
      const ranking = await data.getPlaylistPlayRanking(group);
      reply.send({ success: true, data: ranking });
    }
  );

  // The Analytics page's chart: plays per hour over the last ?days, with the
  // rolling 24-hour figure and its 24-hour moving average
  fastify.get(
    '/playlist-plays/history',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const days = parseInt(request.query?.days, 10) || 30;
      const history = await AnalyticsClient.getInstance().getPlayHistory(days);
      reply.send({ success: true, data: history });
    }
  );

  // Broadcast push notification
  fastify.post(
    '/push/broadcast',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { title, message, test, dry } = request.body;
      await push.broadcastNotification(
        title,
        message,
        utils.parseBoolean(test),
        utils.parseBoolean(dry)
      );
      reply.send({ success: true });
    }
  );

  // Get push messages
  fastify.get(
    '/push/messages',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      return await push.getMessages();
    }
  );

  // Scheduled broadcasts (pushSchedule.ts): written now, sent by the main
  // server's minute cron at sendAt (ISO with a zone, or epoch ms). Edit and
  // cancel only while still waiting (409 once the scheduler took it).
  const pushSchedule = PushSchedule.getInstance();
  const sendScheduleResult = (reply: any, result: ScheduleResult) => {
    if (result.ok) return { success: true, schedule: result.row };
    reply.status(result.status);
    return { success: false, error: result.error, message: result.message };
  };

  fastify.get(
    '/push/schedules',
    getAuthHandler(['admin']),
    async (_request: any, _reply: any) => {
      return { success: true, schedules: await pushSchedule.list() };
    }
  );

  fastify.post(
    '/push/schedule',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      return sendScheduleResult(reply, await pushSchedule.create(request.body || {}));
    }
  );

  fastify.put(
    '/push/schedule/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id, 10);
      if (!id) {
        reply.status(400);
        return { success: false, error: 'invalid_id', message: 'Invalid id' };
      }
      return sendScheduleResult(reply, await pushSchedule.update(id, request.body || {}));
    }
  );

  fastify.post(
    '/push/schedule/:id/cancel',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id, 10);
      if (!id) {
        reply.status(400);
        return { success: false, error: 'invalid_id', message: 'Invalid id' };
      }
      return sendScheduleResult(reply, await pushSchedule.cancel(id));
    }
  );

  // Who a broadcast reaches right now: app devices per platform and browsers,
  // for everyone and for the test devices only
  fastify.get(
    '/push/audience',
    getAuthHandler(['admin']),
    async (_request: any, _reply: any) => {
      return { success: true, ...(await push.getAudience()) };
    }
  );

  // The Broadcasts page's statistics: devices per platform, new ones per
  // month, and the ones each live broadcast found unreachable (pushStats.ts)
  fastify.get(
    '/push/stats',
    getAuthHandler(['admin']),
    async (_request: any, _reply: any) => {
      return { success: true, ...(await PushStatsService.getInstance().get()) };
    }
  );

  // Marks the admin's own browser as a test device (after it subscribed
  // through /push/web/subscribe), so test broadcasts reach it
  fastify.post(
    '/push/web/test-device',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { endpoint, test } = request.body || {};
      if (typeof endpoint !== 'string') {
        reply.status(400);
        return { success: false, error: 'invalid_endpoint' };
      }
      const found = await WebPush.getInstance().setTest(endpoint, utils.parseBoolean(test));
      return { success: found };
    }
  );

  // Whether the admin's browser is subscribed, and as a test device
  fastify.post(
    '/push/web/device',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const endpoint = request.body?.endpoint;
      if (typeof endpoint !== 'string') {
        reply.status(400);
        return { success: false, error: 'invalid_endpoint' };
      }
      return { success: true, ...(await WebPush.getInstance().device(endpoint)) };
    }
  );

  // Regenerate order
  fastify.get(
    '/regenerate/:paymentId/:email',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      // Old PDFs are automatically cleared by generator.generate()
      const userAgent = request.headers['user-agent'] || '';
      const jobId = await generator.queueGenerate(
        request.params.paymentId,
        request.clientIp,
        '',
        true, // Force finalize
        !utils.parseBoolean(request.params.email), // Skip main mail
        false,
        userAgent
      );
      return { success: true, jobId };
    }
  );

  // Regenerate order (Only product email)
  fastify.get(
    '/regenerate-product-only/:paymentId',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      // Old PDFs are automatically cleared by generator.generate()
      const userAgent = request.headers['user-agent'] || '';
      // This will skip the main "order received" email but still send product emails
      const jobId = await generator.queueGenerate(
        request.params.paymentId,
        request.clientIp,
        '',
        true, // Force finalize
        false, // Don't skip main mail (but onlyProductMail will handle it)
        true, // Only product mail
        userAgent
      );
      return { success: true, jobId };
    }
  );

  // Manually send the gift box folding instructions email
  fastify.get(
    '/send-box-instructions/:paymentId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const payment = await prisma.payment.findUnique({
        where: { paymentId: request.params.paymentId },
      });

      if (!payment) {
        reply.status(404).send({ success: false, error: 'Payment not found' });
        return;
      }

      await mail.sendBoxInstructionsEmail(payment);

      await prisma.payment.update({
        where: { id: payment.id },
        data: { boxInstructionsMailSent: true },
      });

      reply.send({ success: true });
    }
  );

  // Generation job status (the qrsong toolkit polls it)
  fastify.get(
    '/queue/job/:jobId',
    getAuthHandler(['admin']),
    async (request: any) => {
      if (!process.env['REDIS_URL']) {
        return { error: 'Queue not configured' };
      }

      const generatorQueue = GeneratorQueue.getInstance();
      const job = await generatorQueue.getJobStatus(request.params.jobId);

      if (!job) {
        return { error: 'Job not found' };
      }

      return { success: true, job };
    }
  );

  // Get orders with search
  fastify.post(
    '/orders',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const search = {
        ...request.body,
        page: request.body.page || 1,
        itemsPerPage: request.body.itemsPerPage || 10,
      };

      const { payments, totalItems, needsAttentionCount, printerHoldCount } =
        await mollie.getPaymentList(search);

      reply.send({
        data: payments,
        totalItems,
        needsAttentionCount,
        printerHoldCount,
        currentPage: search.page,
        itemsPerPage: search.itemsPerPage,
      });
    }
  );

  // Delete payment permanently
  fastify.delete(
    '/payment/:paymentId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;

      if (!paymentId) {
        reply
          .status(400)
          .send({ success: false, error: 'Payment ID is required' });
        return;
      }

      try {
        const result = await mollie.deletePayment(paymentId);

        if (result.success) {
          reply.send({
            success: true,
            message: 'Payment deleted successfully',
          });
        } else {
          reply.status(404).send({ success: false, error: result.error });
        }
      } catch (error) {
        console.error('Error deleting payment:', error);
        reply
          .status(500)
          .send({ success: false, error: 'Failed to delete payment' });
      }
    }
  );

  // What a duplicate would be (the qrsong toolkit's `order duplicate` dry run;
  // writes nothing). An API without this route answers 404, so the toolkit
  // never POSTs to a Duplicate that still copies the printer state (src/copy.ts).
  fastify.get(
    '/admin/payment/:paymentId/duplicate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const plan = await copy.planDuplicate(request.params.paymentId);
      if (!plan) {
        reply.status(404).send({ success: false, error: 'Payment not found' });
        return;
      }
      reply.send({ success: true, plan });
    }
  );

  // Duplicate payment and regenerate: a free copy on printer hold, made
  // without mail (src/copy.ts)
  fastify.post(
    '/admin/payment/:paymentId/duplicate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;

      if (!paymentId) {
        reply.status(400).send({
          success: false,
          error: 'Payment ID is required',
        });
        return;
      }

      try {
        // Duplicate the payment
        const result = await copy.duplicatePayment(paymentId);

        if (!result.success) {
          reply
            .status(result.refused ? 409 : 404)
            .send({ success: false, error: result.error });
          return;
        }

        // Queue regeneration for the new payment. Skipping the main mail also
        // skips the finalize mails and the KA-CHING: the customer hears from
        // us, not from a second order confirmation with an invoice.
        const userAgent = request.headers['user-agent'] || '';
        const jobId = await generator.queueGenerate(
          result.newPaymentId!,
          request.clientIp,
          '',
          true, // Force finalize
          true, // Skip main mail (and the finalize mails)
          false, // Not only product mail
          userAgent
        );

        reply.send({
          success: true,
          message: `Copied as order ${result.newOrderId}: free, on printer hold, no mails; generation queued`,
          newPaymentId: result.newPaymentId,
          newOrderId: result.newOrderId,
          onHold: true,
          free: true,
          mails: false,
          jobId: jobId,
        });
      } catch (error) {
        console.error('Error duplicating payment:', error);
        reply.status(500).send({
          success: false,
          error: 'Failed to duplicate payment',
        });
      }
    }
  );

  // Mark users for Mail Octopus sync and trigger the contact upload.
  // Body { limit?: number } — leave empty to resync the entire user base,
  // or set a number (e.g. 10) to test with a small batch first.
  fastify.post(
    '/admin/mail-octopus/resync',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { limit } = request.body || {};
      const parsedLimit =
        typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? Math.floor(limit)
          : undefined;
      try {
        const result = await mail.resyncMailOctopusContacts(parsedLimit);
        reply.send({
          success: true,
          flagged: result.flagged,
          limit: parsedLimit ?? null,
        });
      } catch (error: any) {
        logger.log(
          color.red.bold(
            `mail-octopus/resync failed: ${error.message || error}`
          )
        );
        reply
          .status(500)
          .send({ success: false, error: error.message || String(error) });
      }
    }
  );

  // Reconcile the NL/EN/DE business lists with the company contacts now,
  // instead of at 03:30. Body { dryRun?: boolean }: a dry run answers with
  // what would change; a real run starts in the background (a first fill is
  // a few hundred paced writes, longer than the load balancer waits) and
  // logs its result.
  fastify.post(
    '/admin/mail-octopus/business-sync',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const dryRun = request.body?.dryRun === true;
      const businessContacts = BusinessContacts.getInstance();
      if (businessContacts.isRunning()) {
        reply.status(409).send({ success: false, error: 'already_running' });
        return;
      }
      try {
        if (dryRun) {
          const result = await businessContacts.sync({ dryRun });
          reply.send({ success: true, started: false, ...result });
        } else {
          businessContacts.sync().catch(() => {});
          reply.send({ success: true, started: true });
        }
      } catch (error: any) {
        reply
          .status(500)
          .send({ success: false, error: error.message || String(error) });
      }
    }
  );

  // Manually run the print&bind eligibility / finalCheck / send pipeline
  // that the hourly cron normally runs. Optional body { paymentId, force }
  // narrows the run to a single payment (force=true bypasses the eligibility
  // filter, useful when re-checking an order that's currently on hold).
  fastify.post(
    '/admin/run-printer-pass',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId, force } = request.body || {};
      try {
        const summary = await generator.runSendToPrinterPass({
          paymentId: paymentId || undefined,
          force: !!force,
        });
        reply.send({ success: true, summary });
      } catch (error: any) {
        logger.log(
          color.red.bold(
            `run-printer-pass failed: ${error.message || error}`
          )
        );
        reply
          .status(500)
          .send({ success: false, error: error.message || String(error) });
      }
    }
  );

  // Update printer hold status for payment
  fastify.post(
    '/payment/:paymentId/printer-hold',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;
      const { printerHold } = request.body;

      if (!paymentId) {
        reply.status(400).send({
          success: false,
          error: 'Payment ID is required',
        });
        return;
      }

      if (typeof printerHold !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'printerHold must be a boolean',
        });
        return;
      }

      const result = await data.updatePaymentPrinterHold(
        paymentId,
        printerHold
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Payment not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Update express status for payment
  fastify.post(
    '/payment/:paymentId/express',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;
      const { fast } = request.body;

      if (!paymentId) {
        reply.status(400).send({
          success: false,
          error: 'Payment ID is required',
        });
        return;
      }

      if (typeof fast !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'fast must be a boolean',
        });
        return;
      }

      const result = await data.updatePaymentExpress(paymentId, fast);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Payment not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // The line's first card as the printer gets it, front and back as PNGs
  // (src/cardPreview.ts): the dashboard shows it for lines with a card
  // template, which its in-browser preview cannot draw. Pictures that are not
  // there yet are made in the background: 202 `generating` until they are,
  // 502 `failed` when that went wrong (?retry=1 tries again).
  fastify.get(
    '/admin/playlist/:paymentHasPlaylistId/card-preview',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const paymentHasPlaylistId = parseInt(request.params.paymentHasPlaylistId, 10);
      if (!Number.isFinite(paymentHasPlaylistId)) {
        reply.status(400).send({ success: false, error: 'Playlist ID is required' });
        return;
      }
      try {
        const retry = request.query?.retry === '1' || request.query?.retry === 'true';
        const state = await CardPreviews.getInstance().forLine(paymentHasPlaylistId, { retry });
        if (state.status === 'failed') {
          reply.status(502).send({ success: false, ...state });
          return;
        }
        reply.status(state.status === 'generating' ? 202 : 200).send({ success: true, ...state });
      } catch (error) {
        if (error instanceof CardPreviewError) {
          reply.status(error.statusCode).send({ success: false, error: error.message });
          return;
        }
        logger.log(color.red.bold(`Card preview of php ${paymentHasPlaylistId} failed: ${(error as Error).message}`));
        reply.status(502).send({ success: false, error: `The card could not be rendered: ${(error as Error).message}` });
      }
    }
  );

  // Pictures with the printer's guides (die line, bleed, safe zone) of an
  // uploaded card or an order line's first card, for the qrsong toolkit's
  // `design cut-check` (src/cardPreview.ts dieLines). Multipart: `file` or
  // `paymentHasPlaylistId`, and optionally `pages`, `cardMm`, `pageMm` and
  // `views` (JSON). The pictures come back as base64 PNGs.
  fastify.post(
    '/admin/card-preview/die-lines',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      if (!request.isMultipart()) {
        reply.status(400).send({ success: false, error: 'send multipart/form-data: a file or a paymentHasPlaylistId' });
        return;
      }
      try {
        const fields: Record<string, string> = {};
        let file: Buffer | null = null;
        for await (const part of request.parts({ limits: { fileSize: 100 * 1024 * 1024, files: 1 } })) {
          if (part.type === 'file') {
            const bytes = await part.toBuffer();
            if (part.fieldname === 'file') file = bytes;
          } else if (typeof part.value === 'string') {
            fields[part.fieldname] = part.value;
          }
        }
        const phpId = fields['paymentHasPlaylistId'] ? parseInt(fields['paymentHasPlaylistId'], 10) : null;
        if (phpId !== null && !Number.isFinite(phpId)) {
          reply.status(400).send({ success: false, error: 'paymentHasPlaylistId must be a number' });
          return;
        }
        const result = await CardPreviews.getInstance().dieLines({
          file,
          paymentHasPlaylistId: phpId,
          pages: fields['pages'],
          cardMm: fields['cardMm'],
          pageMm: fields['pageMm'],
          views: fields['views'],
        });
        reply.send({
          success: true,
          ...result,
          pages: result.pages.map((page) => ({
            ...page,
            views: page.views.map((view) => ({ ...view, png: view.png.toString('base64') })),
          })),
        });
      } catch (error: any) {
        if (error instanceof CardPreviewError) {
          reply.status(error.statusCode).send({ success: false, error: error.message });
          return;
        }
        if (error?.code === 'FST_REQ_FILE_TOO_LARGE') {
          reply.status(413).send({ success: false, error: 'file larger than 100 MB' });
          return;
        }
        logger.log(color.red.bold(`Die lines failed: ${error?.message || error}`));
        reply.status(502).send({ success: false, error: `The pictures could not be made: ${error?.message || error}` });
      }
    }
  );

  // Track order for a playlist (admin drag/drop reordering)
  fastify.get(
    '/admin/playlist/:paymentHasPlaylistId/track-order',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const paymentHasPlaylistId = parseInt(
        request.params.paymentHasPlaylistId,
        10
      );

      if (!Number.isFinite(paymentHasPlaylistId)) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.getPlaylistTrackOrder(paymentHasPlaylistId);

      if (result.success) {
        reply.send({ success: true, tracks: result.tracks, mode: result.mode });
      } else {
        reply
          .status(result.error === 'PaymentHasPlaylist not found' ? 404 : 500)
          .send({ success: false, error: result.error });
      }
    }
  );

  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/track-order',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const paymentHasPlaylistId = parseInt(
        request.params.paymentHasPlaylistId,
        10
      );
      const { trackIds } = request.body;

      if (!Number.isFinite(paymentHasPlaylistId)) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      if (
        !Array.isArray(trackIds) ||
        trackIds.some((id: any) => !Number.isInteger(id))
      ) {
        reply.status(400).send({
          success: false,
          error: 'trackIds must be an array of track ids',
        });
        return;
      }

      const result = await data.updatePlaylistTrackOrder(
        paymentHasPlaylistId,
        trackIds
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        const status =
          result.error === 'PaymentHasPlaylist not found'
            ? 404
            : result.error ===
                'Track list does not match the tracks on this playlist'
              ? 400
              : 500;
        reply.status(status).send({ success: false, error: result.error });
      }
    }
  );

  // "Mix years": a fresh year-mixed order, which regenerations then keep
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/track-order/mix',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const paymentHasPlaylistId = parseInt(
        request.params.paymentHasPlaylistId,
        10
      );

      if (!Number.isFinite(paymentHasPlaylistId)) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.mixPlaylistTrackOrder(paymentHasPlaylistId);

      if (result.success) {
        reply.send({ success: true, tracks: result.tracks, mode: result.mode });
      } else {
        reply
          .status(result.error === 'PaymentHasPlaylist not found' ? 404 : 500)
          .send({ success: false, error: result.error });
      }
    }
  );

  // Update blocked status for playlist
  fastify.post(
    '/admin/playlist/:playlistId/blocked',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;
      const { blocked, reason } = request.body;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      if (typeof blocked !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'blocked must be a boolean',
        });
        return;
      }

      if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        reply.status(400).send({
          success: false,
          error: 'reason must be a string',
        });
        return;
      }

      // Why it is blocked, shown in the dashboard; unblocking clears it
      const result = await data.updatePlaylistBlocked(
        parseInt(playlistId, 10),
        blocked,
        reason
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Update featured status for playlist
  fastify.post(
    '/admin/playlist/:playlistId/featured',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;
      const { featured } = request.body;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      if (typeof featured !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'featured must be a boolean',
        });
        return;
      }

      const result = await data.updatePlaylistFeatured(playlistId, featured);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Get pending promotional playlists count (for menu badge)
  fastify.get(
    '/admin/promotional/pending-count',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const playlists = await data.getPendingPromotionalPlaylists();
      reply.send({ success: true, count: playlists.length });
    }
  );

  // Accept promotional playlist (translates description to all locales and sends approval email)
  fastify.post(
    '/admin/promotional/:playlistId/accept',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await promotional.acceptPromotionalPlaylist(playlistId);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Decline promotional playlist
  fastify.post(
    '/admin/promotional/:playlistId/decline',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.declinePromotionalPlaylist(playlistId);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Reload promotional playlist cache (clears cache for already approved playlists)
  fastify.post(
    '/admin/promotional/:playlistId/reload',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.clearPlaylistCache(playlistId);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Resend approval email for an approved promotional playlist
  fastify.post(
    '/admin/promotional/:playlistId/resend-email',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await promotional.resendApprovalEmail(playlistId);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Retranslate description for a playlist (used after editing description)
  fastify.post(
    '/admin/promotional/:playlistId/translate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await promotional.translateDescription(playlistId);

      if (result.success) {
        reply.send({ success: true, literal: result.literal });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Edit promotional playlist (name, description, locale, slug, keep description)
  fastify.post(
    '/admin/promotional/:playlistId/edit',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;
      const { name, description, featuredLocale, slug, preserveDescription } = request.body;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.updatePromotionalPlaylist(playlistId, {
        name,
        description,
        featuredLocale: featuredLocale || null,
        slug,
        preserveDescription:
          typeof preserveDescription === 'boolean' ? preserveDescription : undefined,
      });

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(400).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Search featured playlists with pagination, filtering, and sorting
  fastify.post(
    '/admin/featured/search',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const {
        searchTerm = '',
        locale = null,
        page = 1,
        limit = 20,
        sortColumn = 'id',
        sortDirection = 'desc',
      } = request.body || {};

      const result = await data.searchFeaturedPlaylists(
        searchTerm,
        locale,
        page,
        limit,
        sortColumn,
        sortDirection
      );
      reply.send({ success: true, ...result });
    }
  );

  // Update featured hidden status for a playlist
  fastify.post(
    '/admin/playlist/:playlistId/featured-hidden',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;
      const { featuredHidden } = request.body;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      const result = await data.updateFeaturedHidden(
        playlistId,
        featuredHidden === true
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // The "Own design" switch on the Featured page: the admin's veto on the
  // customer's card design, for one that is ugly or carries personal photos
  // or text. The customer's own answer on the form is left as it is.
  fastify.post(
    '/admin/playlist/:playlistId/design-hidden',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;
      const { hidden } = request.body;

      if (!playlistId || typeof hidden !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID and hidden (boolean) are required',
        });
        return;
      }

      const result = await data.updateDesignHidden(playlistId, hidden);

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Remove a playlist from the catalogue (list, product page, sitemap, Merchant
  // Center) or bring a removed one back. The row keeps `unfeaturedAt` so the
  // Featured page can still show it.
  for (const action of ['unfeature', 'refeature'] as const) {
    fastify.post(
      `/admin/playlist/:playlistId/${action}`,
      getAuthHandler(['admin']),
      async (request: any, reply: any) => {
        const { playlistId } = request.params;

        if (!playlistId) {
          reply.status(400).send({
            success: false,
            error: 'Playlist ID is required',
          });
          return;
        }

        const result =
          action === 'unfeature'
            ? await data.unfeaturePlaylist(playlistId)
            : await data.refeaturePlaylist(playlistId);

        if (result.success) {
          reply.send({ success: true });
        } else {
          reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
            success: false,
            error: result.error,
          });
        }
      }
    );
  }

  // Clear cache for all non-featured playlists (to free Redis memory)
  fastify.post(
    '/admin/playlists/clear-non-featured-cache',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const result = await data.clearNonFeaturedPlaylistCaches();

      if (result.success) {
        reply.send({ success: true, processed: result.processed });
      } else {
        reply.status(500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Upload custom image for a featured playlist
  fastify.post(
    '/admin/featured/:playlistId/upload-image',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      try {
        // Check if the playlist exists
        const playlist = await prisma.playlist.findUnique({
          where: { playlistId },
          select: { id: true, customImage: true },
        });

        if (!playlist) {
          reply.status(404).send({
            success: false,
            error: 'Playlist not found',
          });
          return;
        }

        // Process multipart data
        const parts = request.parts();
        let imageBuffer: Buffer | null = null;

        for await (const part of parts) {
          if (part.type === 'file' && part.fieldname === 'image') {
            imageBuffer = await part.toBuffer();
          }
        }

        if (!imageBuffer) {
          reply.status(400).send({
            success: false,
            error: 'No image file provided',
          });
          return;
        }

        // Create playlist_images directory if it doesn't exist
        const imagesDir = path.join(
          process.env['PUBLIC_DIR'] as string,
          'playlist_images'
        );
        await fsPromises.mkdir(imagesDir, { recursive: true });

        // Generate unique filename
        const uniqueId = utils.generateRandomString(32);
        const filename = `${uniqueId}.png`;
        const filePath = path.join(imagesDir, filename);

        // Process image with Sharp: resize if larger than 1600px, maintain aspect ratio
        const processedBuffer = await sharp(imageBuffer)
          .resize(1600, 1600, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .png({ compressionLevel: 9, quality: 90 })
          .toBuffer();

        // Write the processed file
        await fsPromises.writeFile(filePath, processedBuffer);

        // Delete old custom image if exists
        if (playlist.customImage) {
          const oldImagePath = path.join(
            process.env['PUBLIC_DIR'] as string,
            playlist.customImage.replace('/public/', '')
          );
          try {
            await fsPromises.unlink(oldImagePath);
          } catch {
            // Ignore if old file doesn't exist
          }
        }

        // Update database with new custom image path
        const customImagePath = `/public/playlist_images/${filename}`;
        await prisma.playlist.update({
          where: { playlistId },
          data: { customImage: customImagePath, markedForMerchantCenter: true },
        });

        reply.send({
          success: true,
          customImage: customImagePath,
        });
      } catch (error: any) {
        console.error('Error uploading playlist image:', error);
        reply.status(500).send({
          success: false,
          error: 'Failed to upload image',
        });
      }
    }
  );

  // Remove custom image from a featured playlist
  fastify.post(
    '/admin/featured/:playlistId/remove-image',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { playlistId } = request.params;

      if (!playlistId) {
        reply.status(400).send({
          success: false,
          error: 'Playlist ID is required',
        });
        return;
      }

      try {
        // Get the playlist to find the current custom image
        const playlist = await prisma.playlist.findUnique({
          where: { playlistId },
          select: { customImage: true },
        });

        if (!playlist) {
          reply.status(404).send({
            success: false,
            error: 'Playlist not found',
          });
          return;
        }

        // Delete the file if it exists
        if (playlist.customImage) {
          const imagePath = path.join(
            process.env['PUBLIC_DIR'] as string,
            playlist.customImage.replace('/public/', '')
          );
          try {
            await fsPromises.unlink(imagePath);
          } catch {
            // Ignore if file doesn't exist
          }
        }

        // Update database to remove custom image
        await prisma.playlist.update({
          where: { playlistId },
          data: { customImage: null, markedForMerchantCenter: true },
        });

        reply.send({ success: true });
      } catch (error: any) {
        console.error('Error removing playlist image:', error);
        reply.status(500).send({
          success: false,
          error: 'Failed to remove image',
        });
      }
    }
  );

  // Reset judged status for payment_has_playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/judged',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      // A printed line whose order is at Print&Bind: the corrections page
      // only opens once the row says "not at the printer" again, so the
      // admin confirms the order they cancelled there (src/printerRedo.ts).
      let printerReset = false;
      try {
        printerReset = await takeLineBackFromPrinter(
          parseInt(paymentHasPlaylistId, 10),
          String(request.body?.cancelledPrintApiOrderId ?? '').trim()
        );
      } catch (error: any) {
        if (error instanceof PrinterRedoError) {
          reply.status(error.status).send({ success: false, error: error.message });
          return;
        }
        throw error;
      }

      const result = await data.resetJudgedStatus(
        parseInt(paymentHasPlaylistId, 10)
      );

      if (result.success) {
        reply.send({ success: true, printerReset });
      } else {
        reply.status(result.error === 'PaymentHasPlaylist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Toggle gamesEnabled for payment_has_playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/games-enabled',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { gamesEnabled } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (typeof gamesEnabled !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'gamesEnabled must be a boolean',
        });
        return;
      }

      const result = await data.updateGamesEnabled(
        parseInt(paymentHasPlaylistId, 10),
        gamesEnabled
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Toggle allowDuplicates for payment_has_playlist. Only takes effect on the next
  // regeneration of the playlist, since the track list is already stored.
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/allow-duplicates',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { allowDuplicates } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (typeof allowDuplicates !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'allowDuplicates must be a boolean',
        });
        return;
      }

      const result = await data.updateAllowDuplicates(
        parseInt(paymentHasPlaylistId, 10),
        allowDuplicates
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Update box design for payment_has_playlist (admin)
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/box-design',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const phpId = parseInt(request.params.paymentHasPlaylistId, 10);
      if (isNaN(phpId)) {
        return reply.status(400).send({ success: false, error: 'Invalid ID' });
      }
      try {
        const d = request.body;
        await prisma.paymentHasPlaylist.update({
          where: { id: phpId },
          data: {
            boxFrontBackgroundType: d.boxFrontBackgroundType,
            boxFrontBackground: d.boxFrontBackground,
            boxFrontBackgroundColor: d.boxFrontBackgroundColor,
            boxFrontUseFrontGradient: d.boxFrontUseFrontGradient,
            boxFrontGradientColor: d.boxFrontGradientColor,
            boxFrontGradientDegrees: d.boxFrontGradientDegrees,
            boxFrontGradientPosition: d.boxFrontGradientPosition,
            boxFrontOpacity: d.boxFrontOpacity,
            boxFrontLogo: d.boxFrontLogo,
            boxFrontLogoScale: d.boxFrontLogoScale,
            boxFrontLogoPositionX: d.boxFrontLogoPositionX,
            boxFrontLogoPositionY: d.boxFrontLogoPositionY,
            boxFrontEmoji: d.boxFrontEmoji,
            boxBackBackgroundType: d.boxBackBackgroundType,
            boxBackBackground: d.boxBackBackground,
            boxBackBackgroundColor: d.boxBackBackgroundColor,
            boxBackFontColor: d.boxBackFontColor,
            boxBackUseGradient: d.boxBackUseGradient,
            boxBackGradientColor: d.boxBackGradientColor,
            boxBackGradientDegrees: d.boxBackGradientDegrees,
            boxBackGradientPosition: d.boxBackGradientPosition,
            boxBackOpacity: d.boxBackOpacity,
            boxBackText: d.boxBackText,
            boxBackSelectedFont: d.boxBackSelectedFont,
            boxBackSelectedFontSize: d.boxBackSelectedFontSize,
          },
        });
        reply.send({ success: true });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // Regenerate box insert PDF for payment_has_playlist (admin)
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/regenerate-box-pdf',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const phpId = parseInt(request.params.paymentHasPlaylistId, 10);
      if (isNaN(phpId)) {
        return reply.status(400).send({ success: false, error: 'Invalid ID' });
      }
      try {
        const php = await prisma.paymentHasPlaylist.findUnique({
          where: { id: phpId },
          include: { payment: true },
        });

        if (!php) {
          return reply.status(404).send({ success: false, error: 'PaymentHasPlaylist not found' });
        }

        if (!php.payment) {
          return reply.status(404).send({ success: false, error: 'Payment not found' });
        }

        // Optional explicit insert count. Default derives boxQuantity ×
        // amount from the php record; pass count for legacy orders whose
        // boxQuantity was stored as a TOTAL (old my-account box upgrades).
        const count = parseInt(request.body?.count, 10) || 0;
        const boxFilename = await generator.generateBoxInsertPdf(
          phpId,
          php.payment.paymentId,
          count > 0 ? count : undefined
        );
        reply.send({ success: true, boxFilename });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message });
      }
    }
  );

  // Toggle addHowToCard for payment_has_playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/howto-card',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { addHowToCard, addHowToCardLocale, howToCardNumberColor } =
        request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (typeof addHowToCard !== 'boolean') {
        reply.status(400).send({
          success: false,
          error: 'addHowToCard must be a boolean',
        });
        return;
      }

      // Optional: hex color for the list numbers, null/empty clears it, undefined leaves it unchanged
      let numberColor: string | null | undefined = undefined;
      if (howToCardNumberColor === null || howToCardNumberColor === '') {
        numberColor = null;
      } else if (typeof howToCardNumberColor === 'string') {
        if (!/^#[0-9a-fA-F]{6}$/.test(howToCardNumberColor)) {
          reply.status(400).send({
            success: false,
            error: 'howToCardNumberColor must be a hex color like #ffffff',
          });
          return;
        }
        numberColor = howToCardNumberColor.toLowerCase();
      }

      const result = await data.updateAddHowToCard(
        parseInt(paymentHasPlaylistId, 10),
        addHowToCard,
        addHowToCardLocale,
        numberColor
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Upload or clear a custom image for one side of the how-to card: side 'cover' (default)
  // is the "How to play" side, 'rules' replaces the standard rules on the other side.
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/howto-card-image',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { image, side = 'cover' } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (side !== 'cover' && side !== 'rules') {
        reply.status(400).send({
          success: false,
          error: "side must be 'cover' or 'rules'",
        });
        return;
      }

      const phpId = parseInt(paymentHasPlaylistId, 10);

      // Empty/null image clears the custom image
      if (!image) {
        const result = await data.updateHowToCardImage(phpId, null, side);
        if (result.success) {
          reply.send({ success: true, filename: null });
        } else {
          reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
            success: false,
            error: result.error,
          });
        }
        return;
      }

      // Process and store the uploaded square image (reuses the background pipeline)
      const upload = await designer.uploadBackgroundImage(
        image,
        undefined,
        'square',
        'card'
      );

      if (!upload.success || !upload.filename) {
        reply.status(400).send({
          success: false,
          error: upload.error || 'Failed to process image',
        });
        return;
      }

      const result = await data.updateHowToCardImage(phpId, upload.filename, side);

      if (result.success) {
        reply.send({ success: true, filename: upload.filename });
      } else {
        reply.status(result.error === 'Playlist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Update track count for payment_has_playlist and playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/track-count',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { numberOfTracks, appleStoreFront } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (typeof numberOfTracks !== 'number' || numberOfTracks < 0) {
        reply.status(400).send({
          success: false,
          error: 'Valid numberOfTracks is required',
        });
        return;
      }

      const result = await data.updatePlaylistDetails(
        parseInt(paymentHasPlaylistId, 10),
        numberOfTracks,
        appleStoreFront !== undefined ? appleStoreFront : undefined
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'PaymentHasPlaylist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Update amount for payment_has_playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/amount',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { amount } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (typeof amount !== 'number' || amount < 1) {
        reply.status(400).send({
          success: false,
          error: 'Valid amount (minimum 1) is required',
        });
        return;
      }

      const result = await data.updatePlaylistAmount(
        parseInt(paymentHasPlaylistId, 10),
        amount
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        reply.status(result.error === 'PaymentHasPlaylist not found' ? 404 : 500).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // Change the product type (digital / cards / sheets) of a payment_has_playlist
  fastify.post(
    '/admin/playlist/:paymentHasPlaylistId/type',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;
      const { productType } = request.body;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      if (!['digital', 'cards', 'sheets'].includes(productType)) {
        reply.status(400).send({
          success: false,
          error: 'Valid productType is required (digital, cards or sheets)',
        });
        return;
      }

      const result = await data.changePlaylistType(
        parseInt(paymentHasPlaylistId, 10),
        productType
      );

      if (!result.success) {
        reply.status(result.error === 'PaymentHasPlaylist not found' ? 404 : 400).send({
          success: false,
          error: result.error,
        });
        return;
      }

      // No type change happened — nothing to regenerate.
      if (!result.changed) {
        reply.send({ success: true, changed: false });
        return;
      }

      // Regenerate all PDFs for the order so they match the new product type.
      const userAgent = request.headers['user-agent'] || '';
      const jobId = await generator.queueGenerate(
        result.paymentId!,
        request.clientIp,
        '',
        true, // Force finalize
        true, // Skip main "order received" mail — this is an admin change
        false,
        userAgent
      );

      reply.send({ success: true, changed: true, jobId });
    }
  );

  // Analytics
  fastify.get(
    '/analytics',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      // The Finance card takes turnover and profit from the sales report, so
      // the dashboard and the day and month reports agree.
      const [analytics, finance] = await Promise.all([
        AnalyticsClient.getInstance().getAllCounters(),
        mollie.getSalesTotals(),
      ]);
      reply.send({ success: true, data: { ...analytics, finance } });
    }
  );

  // Chart data - 30-day moving average
  const charts = Charts.getInstance();

  fastify.get(
    '/admin/charts/moving-average',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { days, startDate, endDate, channel } = request.query;
        const daysNum = days ? parseInt(days as string) : undefined;

        const chartData = await charts.getMovingAverage(
          daysNum,
          startDate as string | undefined,
          endDate as string | undefined,
          parseSalesChannel(channel)
        );

        reply.send({
          success: true,
          data: chartData
        });
      } catch (error: any) {
        console.error('Error fetching chart data:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch chart data'
        });
      }
    }
  );

  // Chart data - Hourly sales average
  fastify.get(
    '/admin/charts/hourly-sales',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { days, startDate, endDate, channel } = request.query;
        const daysNum = days ? parseInt(days as string) : undefined;

        const chartData = await charts.getHourlySales(
          daysNum,
          startDate as string | undefined,
          endDate as string | undefined,
          parseSalesChannel(channel)
        );

        reply.send({
          success: true,
          data: chartData
        });
      } catch (error: any) {
        console.error('Error fetching hourly chart data:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch hourly chart data'
        });
      }
    }
  );

  // Chart data - Daily sales average (by day of week)
  fastify.get(
    '/admin/charts/daily-sales',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { days, startDate, endDate, channel } = request.query;
        const daysNum = days ? parseInt(days as string) : undefined;

        const chartData = await charts.getDailySales(
          daysNum,
          startDate as string | undefined,
          endDate as string | undefined,
          parseSalesChannel(channel)
        );

        reply.send({
          success: true,
          data: chartData
        });
      } catch (error: any) {
        console.error('Error fetching daily chart data:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch daily chart data'
        });
      }
    }
  );

  // Search tracks
  fastify.post(
    '/tracks/search',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      const { searchTerm = '', missingService, playlistItemId, page = 1, limit = 50 } = request.body;
      const result = await data.searchTracks(
        searchTerm,
        missingService || undefined,
        playlistItemId ? Number(playlistItemId) : undefined,
        Number(page),
        Number(limit)
      );
      return {
        success: true,
        data: result.tracks,
        total: result.total,
        page: result.page,
        totalPages: result.totalPages,
      };
    }
  );

  // Update track
  fastify.post(
    '/tracks/update',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      const {
        id,
        artist,
        name,
        year,
        spotifyLink,
        youtubeMusicLink,
        appleMusicLink,
        tidalLink,
        deezerLink,
        amazonMusicLink,
      } = request.body;

      if (!id || !artist || !name || year === undefined || year === null) {
        return { success: false, error: 'Missing required fields' };
      }
      const result = await data.updateTrack(
        id,
        artist,
        name,
        year,
        spotifyLink || '',
        youtubeMusicLink || '',
        appleMusicLink || '',
        tidalLink || '',
        deezerLink || '',
        amazonMusicLink || '',
        request.clientIp
      );
      return result;
    }
  );

  // Get count of tracks missing Spotify link
  fastify.get(
    '/tracks/missing-spotify-count',
    getAuthHandler(['admin']),
    async (_request: any, _reply) => {
      const count = await data.getTracksMissingSpotifyLinkCount();
      return { success: true, count };
    }
  );

  // Toggle spotifyLinkIgnored flag on a track
  fastify.post(
    '/tracks/toggle-spotify-ignored',
    getAuthHandler(['admin']),
    async (request: any, reply) => {
      const { id } = request.body;
      if (!id) {
        return reply.status(400).send({ success: false, error: 'Missing track id' });
      }
      try {
        const result = await data.toggleSpotifyLinkIgnored(Number(id));
        return { success: true, spotifyLinkIgnored: result.spotifyLinkIgnored };
      } catch (error: any) {
        return reply.status(404).send({ success: false, error: error.message });
      }
    }
  );

  // Force fetch MusicFetch links for a single track (bypasses attempt limit)
  fastify.post(
    '/tracks/musicfetch',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      const { trackId } = request.body;
      if (!trackId) {
        return { success: false, error: 'Missing trackId' };
      }

      try {
        const MusicFetch = (await import('../musicfetch')).default;
        const musicFetch = MusicFetch.getInstance();
        const success = await musicFetch.updateTrackWithLinks(trackId, true);

        if (success) {
          // Fetch the updated track data to return
          const track = await data.getTrackById(trackId);
          return { success: true, track };
        } else {
          return { success: false, error: 'Failed to fetch links - track may not have any existing links to use as source' };
        }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
      }
    }
  );

  // Search Spotify tracks (for admin track management)
  fastify.post(
    '/tracks/spotify-search',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      const { searchTerm, limit = 10 } = request.body;
      if (!searchTerm || searchTerm.length < 2) {
        return { success: false, error: 'Search term too short' };
      }

      try {
        const result = await spotify.searchTracks(searchTerm, limit, 0);
        return result;
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
      }
    }
  );

  // Generic service search for admin track management
  fastify.post(
    '/tracks/service-search',
    getAuthHandler(['admin']),
    async (request: any, _reply) => {
      const { service, searchTerm, limit = 10 } = request.body;
      if (!searchTerm || searchTerm.length < 2) {
        return { success: false, error: 'Search term too short' };
      }

      const serviceType = serviceTypeMap[service];
      if (!serviceType) {
        return { success: false, error: 'Unsupported service for search' };
      }

      try {
        const factory = MusicProviderFactory.getInstance();
        const provider = factory.getProvider(serviceType);

        if (!provider.config.supportsSearch || !provider.searchTracks) {
          return { success: false, error: `${provider.config.displayName} does not support search` };
        }

        const result = await provider.searchTracks(searchTerm, limit, 0);
        if (!result.success || !result.data) {
          return { success: false, error: result.error || 'Search failed' };
        }

        const tracks = result.data.tracks.map((t: any) => ({
          id: t.id,
          trackId: t.id,
          name: t.name,
          artist: t.artist,
          image: t.albumImageUrl || '',
          serviceLink: t.serviceLink,
        }));

        return { success: true, data: { tracks } };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
      }
    }
  );

  // Year check queue
  fastify.get(
    '/yearcheck/queue',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const queue = await data.getYearCheckQueue();
      reply.send({
        success: true,
        queue,
      });
    }
  );

  // Year check
  fastify.get(
    '/yearcheck',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const result = await data.getFirstUncheckedTrack();
      reply.send({
        success: true,
        track: result.track,
        totalUnchecked: result.totalUnchecked,
        currentPlaylistId: result.currentPlaylistId,
        serviceType: result.serviceType,
      });
    }
  );

  // Update year check
  fastify.post(
    '/yearcheck',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const result = await data.updateTrackCheck(
        request.body.trackId,
        request.body.year
      );
      if (result.success && result.checkedPaymentIds!.length > 0) {
        for (const paymentId of result.checkedPaymentIds!) {
          generator.finalizeOrder(paymentId, mollie);
        }
      }
      reply.send({ success: true });
    }
  );

  // Process playback counts for review eligibility
  fastify.post(
    '/admin/process_playback_counts',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const result = await review.processPlaybackCounts();
      reply.send(result);
    }
  );

  // Month report
  fastify.get(
    '/month_report/:yearMonth',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { yearMonth } = request.params;
      const year = parseInt(yearMonth.substring(0, 4));
      const month = parseInt(yearMonth.substring(4, 6));

      const startDate = new Date(year, month - 1, 1);
      const endDate = new Date(year, month, 0, 23, 59, 59);

      const report = await mollie.getPaymentsByMonth(
        startDate,
        endDate,
        parseSalesSegment(request.query?.segment),
        parseSalesChannel(request.query?.channel)
      );

      reply.send({
        success: true,
        data: report,
      });
    }
  );

  // Tax report
  // Period accepts:
  //   YYYYMM  -> calendar month
  //   YYYYQn  -> calendar quarter (n = 1..4)
  fastify.get(
    '/tax_report/:period',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { period } = request.params;
      const year = parseInt(period.substring(0, 4));
      const tail = period.substring(4);
      let startDate: Date;
      let endDate: Date;

      const quarterMatch = /^Q([1-4])$/i.exec(tail);
      if (quarterMatch) {
        const quarter = parseInt(quarterMatch[1]);
        const startMonth = (quarter - 1) * 3;
        startDate = new Date(year, startMonth, 1);
        endDate = new Date(year, startMonth + 3, 0, 23, 59, 59);
      } else {
        const month = parseInt(tail);
        startDate = new Date(year, month - 1, 1);
        endDate = new Date(year, month, 0, 23, 59, 59);
      }

      const report = await mollie.getPaymentsByTaxRate(startDate, endDate);

      reply.send({
        success: true,
        data: report.rows,
        ossBreakdown: report.ossBreakdown,
        reverseCharge: report.reverseCharge,
      });
    }
  );

  fastify.post(
    '/tax_report/:period/invoice',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { period } = request.params;
        const year = parseInt(period.substring(0, 4));
        const tail = period.substring(4);
        let startDate: Date;
        let endDate: Date;
        let label: string;

        const quarterMatch = /^Q([1-4])$/i.exec(tail);
        if (quarterMatch) {
          const quarter = parseInt(quarterMatch[1]);
          const startMonth = (quarter - 1) * 3;
          startDate = new Date(year, startMonth, 1);
          endDate = new Date(year, startMonth + 3, 0, 23, 59, 59);
          label = `${year} Q${quarter}`;
        } else {
          const month = parseInt(tail);
          startDate = new Date(year, month - 1, 1);
          endDate = new Date(year, month, 0, 23, 59, 59);
          label = `${year}-${String(month).padStart(2, '0')}`;
        }

        const status = await bookkeeping.getStatus();
        if (!status.connected) {
          reply.status(409).send({
            success: false,
            error: 'Bookkeeping provider not connected',
            reason: status.reason,
          });
          return;
        }

        const reference = `Tax report ${label}`;

        const existing = await bookkeeping.findInvoiceByReference(reference);
        if (existing?.id) {
          reply.status(409).send({
            success: false,
            error: `Invoice for ${label} already exists`,
            invoice: existing,
          });
          return;
        }

        const report = await mollie.getPaymentsByTaxRate(startDate, endDate);
        const rows = report.rows.filter(
          (r: any) =>
            (r.numberOfSales || 0) > 0 || (r.appDesignAmount || 0) > 0
        );
        if (rows.length === 0) {
          reply
            .status(400)
            .send({ success: false, error: 'No sales in this period' });
          return;
        }

        // Pre-flight: every (country, percentage) combo we need must already
        // exist in MoneyBird, since the API does not allow creating tax
        // rates. Collect any missing combos and abort with a clear list.
        const resolved: Array<{ row: any; taxRateId?: string }> = [];
        const missing: Array<{
          country: string;
          percentage: number;
          suggestedName: string;
        }> = [];
        const seen = new Set<string>();
        // Sales outside the EU go on the export rate ("Product buiten EU"),
        // not on the plain 0% (Rick corrected the July and August 2026
        // invoices by hand). A non-zero export row asks for its country's
        // rate as before, which does not exist, so it is reported.
        for (const r of rows) {
          const pct = Number(r.taxRate) || 0;
          const country = (r.countrycode || '').toUpperCase();
          const isExport = r.zone === 'EXPORT' && pct === 0;
          const taxRateId = await bookkeeping.findTaxRateId({
            percentage: pct,
            countryCode: country || undefined,
            ...(isExport ? { scope: 'export' as const } : {}),
          });
          resolved.push({ row: r, taxRateId });
          if (!taxRateId) {
            const key = isExport ? 'export' : `${country}|${pct}`;
            if (!seen.has(key)) {
              seen.add(key);
              missing.push({
                country: isExport ? 'outside the EU' : country || '—',
                percentage: pct,
                suggestedName: isExport
                  ? 'Product buiten EU (btw verlegd)'
                  : country
                    ? `VAT ${pct}% ${country} (sales)`
                    : `VAT ${pct}% (sales)`,
              });
            }
          }
        }
        if (missing.length > 0) {
          reply.status(422).send({
            success: false,
            error:
              'Some required tax rates do not exist in MoneyBird. Create them manually under Instellingen → BTW-tarieven, then try again.',
            missing,
          });
          return;
        }

        const contact = await bookkeeping.findContactByCompanyName('QRSong!');
        if (!contact?.id) {
          reply.status(404).send({
            success: false,
            error: 'QRSong! contact not found in MoneyBird',
          });
          return;
        }

        const countryDisplay = (() => {
          try {
            return new Intl.DisplayNames(['en'], { type: 'region' });
          } catch {
            return null;
          }
        })();
        const countryName = (code: string): string => {
          if (!code) return 'Unknown';
          try {
            return countryDisplay?.of(code) || code;
          } catch {
            return code;
          }
        };

        // Book every line on 8010 "Omzet QRSong - particulier" so the
        // invoice doesn't land in an unassigned grootboekrekening.
        const ledgerAccountId =
          await bookkeeping.findLedgerAccountIdByCode('8010');
        if (!ledgerAccountId) {
          reply.status(422).send({
            success: false,
            error:
              'Ledger account 8010 ("Omzet QRSong - particulier") not found in MoneyBird',
          });
          return;
        }

        // A row's totalPriceWithoutTax includes App Designer, which gets a
        // line of its own, so the sales line carries the rest. App Designer
        // bought at checkout is inside its orders' sales; it moves to the App
        // Designer line too, as long as those orders are in this row (a
        // purchase paid just after the period's end can land in the next).
        const items: any[] = [];
        for (const { row: r, taxRateId } of resolved) {
          const country = countryName(r.countrycode);
          const hasSales = (r.numberOfSales || 0) > 0;
          const accountExVat = r.appDesignExVat || 0;
          const checkoutExVat = hasSales
            ? Math.min(
                r.appDesignCheckoutExVat || 0,
                Math.max(0, (r.totalPriceWithoutTax || 0) - accountExVat)
              )
            : 0;
          const appDesignExVat = accountExVat + checkoutExVat;
          if (hasSales) {
            items.push({
              description: `Sales ${country} ${label} (${r.zone}, ${r.taxRate}%)`,
              amount: '1 x',
              price: ((r.totalPriceWithoutTax || 0) - appDesignExVat).toFixed(2),
              ...(taxRateId ? { tax_rate_id: taxRateId } : {}),
              ledger_account_id: ledgerAccountId,
            });
          }
          if (appDesignExVat > 0) {
            items.push({
              description: `App Designer ${country} ${label} (${r.zone}, ${r.taxRate}%)`,
              amount: '1 x',
              price: appDesignExVat.toFixed(2),
              ...(taxRateId ? { tax_rate_id: taxRateId } : {}),
              ledger_account_id: ledgerAccountId,
            });
          }
        }

        const now = new Date();
        const invoiceDate = [
          now.getFullYear(),
          String(now.getMonth() + 1).padStart(2, '0'),
          String(now.getDate()).padStart(2, '0'),
        ].join('-');

        const draft = await bookkeeping.createInvoice({
          contactId: contact.id,
          reference,
          invoiceDate,
          items,
        });

        // Move the draft out of "Concept" — finalize so MoneyBird assigns a
        // number and books it. Falls back to the draft if finalize fails so
        // the admin still has a result to inspect.
        const finalized =
          draft?.id != null
            ? await bookkeeping.finalizeInvoice(draft.id)
            : null;
        const invoice = finalized || draft;

        reply.send({
          success: true,
          invoice,
          contact: { id: contact.id, company_name: contact.company_name },
        });
      } catch (error: any) {
        console.error(
          'Tax-report invoice error:',
          error?.response?.data || error
        );
        reply.status(500).send({
          success: false,
          error: 'Failed to create tax-report invoice',
          details: error?.response?.data || error?.message,
        });
      }
    }
  );

  // Day report
  fastify.get(
    '/day_report',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const filter = request.query?.filter || 'all';
      const report = await mollie.getSalesReport(
        'day',
        filter,
        parseSalesSegment(request.query?.segment),
        parseSalesChannel(request.query?.channel)
      );
      reply.send({
        success: true,
        data: report,
      });
    }
  );

  // Monthly report
  fastify.get(
    '/monthly_report',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const filter = request.query?.filter || 'all';
      const report = await mollie.getSalesReport(
        'month',
        filter,
        parseSalesSegment(request.query?.segment),
        parseSalesChannel(request.query?.channel)
      );
      reply.send({
        success: true,
        data: report,
      });
    }
  );

  // Customer report: the top customers of the site, consumer orders only
  fastify.get(
    '/customer_report',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const report = await getCustomerReport(
        parseCustomerReportPeriod(request.query?.period),
        parseCustomerReportSort(request.query?.sort),
        parseSalesChannel(request.query?.channel)
      );
      reply.send({
        success: true,
        data: report,
      });
    }
  );

  // Get corrections
  fastify.get(
    '/corrections',
    getAuthHandler(['admin']),
    async (_request: any, reply) => {
      const corrections = await suggestion.getCorrections();
      return { success: true, data: corrections };
    }
  );

  // Process corrections
  fastify.post(
    '/correction/:paymentId/:userHash/:playlistId/:andSend',
    getAuthHandler(['admin']),
    async (request: any, reply) => {
      const { artistOnlyForMe, titleOnlyForMe, yearOnlyForMe } = request.body;
      await suggestion.processCorrections(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        artistOnlyForMe,
        titleOnlyForMe,
        yearOnlyForMe,
        utils.parseBoolean(request.params.andSend),
        request.clientIp
      );
      return { success: true };
    }
  );

  // Finalize order
  fastify.post(
    '/finalize',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      generator.finalizeOrder(request.body.paymentId, mollie);
      reply.send({ success: true });
    }
  );

  // Download invoice
  fastify.get(
    '/download_invoice/:invoiceId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { invoiceId } = request.params;
      const orderInstance = order;

      try {
        const invoicePath = await orderInstance.getInvoice(invoiceId);
        // Ensure the file exists and is readable
        try {
          await fsPromises.access(invoicePath, fs.constants.R_OK);
        } catch (error) {
          reply.code(404).send('File not found.');
          return;
        }

        // Serve the file for download
        reply.header(
          'Content-Disposition',
          'attachment; filename=' + path.basename(invoicePath)
        );
        reply.type('application/pdf');

        // Read the file into memory and send it as a buffer
        try {
          const fileContent = await fsPromises.readFile(invoicePath);
          reply.send(fileContent);
        } catch (error) {
          reply.code(500).send('Error reading file.');
        }
      } catch (error) {
        console.log(error);
        reply.status(500).send({ error: 'Failed to download invoice' });
      }
    }
  );

  // Get payment info
  fastify.get(
    '/payment/:paymentId/info',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;

      try {
        const payment = await mollie.getPayment(paymentId);

        if (!payment) {
          reply.code(404).send({ error: 'Payment not found' });
          return;
        }

        reply.send({
          fullname: payment.fullname || '',
          email: payment.email || '',
          isBusinessOrder: payment.isBusinessOrder || false,
          companyName: payment.companyName || '',
          vatId: payment.vatId || '',
          address: payment.address || '',
          housenumber: payment.housenumber || '',
          city: payment.city || '',
          zipcode: payment.zipcode || '',
          countrycode: payment.countrycode || '',
          differentInvoiceAddress: payment.differentInvoiceAddress || false,
          invoiceAddress: payment.invoiceAddress || '',
          invoiceHousenumber: payment.invoiceHousenumber || '',
          invoiceCity: payment.invoiceCity || '',
          invoiceZipcode: payment.invoiceZipcode || '',
          invoiceCountrycode: payment.invoiceCountrycode || '',
        });
      } catch (error) {
        console.error(error);
        reply.status(500).send({ error: 'Failed to get payment info' });
      }
    }
  );

  // Update payment info
  fastify.put(
    '/payment/:paymentId/info',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;
      const {
        fullname,
        email,
        isBusinessOrder,
        companyName,
        vatId,
        address,
        housenumber,
        city,
        zipcode,
        countrycode,
        differentInvoiceAddress,
        invoiceAddress,
        invoiceHousenumber,
        invoiceCity,
        invoiceZipcode,
        invoiceCountrycode,
      } = request.body;

      try {
        await order.updatePaymentInfo(paymentId, {
          fullname,
          email,
          isBusinessOrder,
          companyName,
          vatId,
          address,
          housenumber,
          city,
          zipcode,
          countrycode,
          differentInvoiceAddress,
          invoiceAddress,
          invoiceHousenumber,
          invoiceCity,
          invoiceZipcode,
          invoiceCountrycode,
        });

        reply.send({ success: true });
      } catch (error) {
        console.error(error);
        reply.status(500).send({ error: 'Failed to update payment info' });
      }
    }
  );

  // Update PaymentHasPlaylist
  fastify.post(
    '/php/:paymentHasPlaylistId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const paymentHasPlaylistId = parseInt(
          request.params.paymentHasPlaylistId
        );
        const {
          eco,
          doubleSided,
          printerType,
          template,
          templateVersion,
          theme,
          themeName,
          boxQuantity,
        } = request.body;

        if (isNaN(paymentHasPlaylistId)) {
          reply
            .status(400)
            .send({ success: false, error: 'Invalid paymentHasPlaylistId' });
          return;
        }

        // Validate required boolean fields
        if (typeof eco !== 'boolean' || typeof doubleSided !== 'boolean') {
          reply.status(400).send({
            success: false,
            error: 'Invalid eco or doubleSided value. Must be boolean.',
          });
          return;
        }

        // Validate printerType if provided
        if (printerType !== undefined && typeof printerType !== 'string') {
          reply.status(400).send({
            success: false,
            error: 'Invalid printerType value. Must be string.',
          });
          return;
        }

        if (
          printerType &&
          !(PRINTER_TYPES as string[]).includes(printerType)
        ) {
          reply.status(400).send({
            success: false,
            error: `Invalid printerType value. Must be one of: ${PRINTER_TYPES.map(
              (t) => `"${t}"`
            ).join(', ')}.`,
          });
          return;
        }

        // Validate template if provided
        if (template !== undefined && template !== null && typeof template !== 'string') {
          reply.status(400).send({
            success: false,
            error: 'Invalid template value. Must be string or null.',
          });
          return;
        }

        // A file template (views/pdf_<name>.ejs) or a stored one, pinned
        // to a version (src/cardTemplates.ts); anything else is refused.
        let assignment: { template: string | null; templateVersion: number | null } | undefined;
        try {
          assignment = await CardTemplates.getInstance().resolveForLine(
            paymentHasPlaylistId,
            template,
            templateVersion,
            printerType
          );
        } catch (error) {
          if (!(error instanceof CardTemplateError)) throw error;
          reply.status(400).send({ success: false, error: error.message });
          return;
        }

        // Validate theme if provided
        if (theme !== undefined && theme !== null && typeof theme !== 'string') {
          reply.status(400).send({
            success: false,
            error: 'Invalid theme value. Must be string or null.',
          });
          return;
        }

        // Validate themeName if provided
        if (themeName !== undefined && themeName !== null && typeof themeName !== 'string') {
          reply.status(400).send({
            success: false,
            error: 'Invalid themeName value. Must be string or null.',
          });
          return;
        }

        // Validate boxQuantity if provided
        if (
          boxQuantity !== undefined &&
          (typeof boxQuantity !== 'number' ||
            !Number.isInteger(boxQuantity) ||
            boxQuantity < 0)
        ) {
          reply.status(400).send({
            success: false,
            error:
              'Invalid boxQuantity value. Must be a non-negative integer.',
          });
          return;
        }

        const result = await data.updatePaymentHasPlaylist(
          paymentHasPlaylistId,
          eco,
          doubleSided,
          printerType,
          assignment?.template,
          theme,
          themeName,
          boxQuantity,
          assignment?.templateVersion
        );

        if (!result.success) {
          reply.status(500).send(result);
          return;
        }

        reply.send({ success: true });
      } catch (error) {
        console.error(
          `Error in /php/:paymentHasPlaylistId route: ${
            (error as Error).message
          }`
        );
        reply
          .status(500)
          .send({ success: false, error: 'Internal server error' });
      }
    }
  );

  // Export playlist to Excel
  fastify.get(
    '/admin/playlist-excel/:paymentId/:paymentHasPlaylistId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { paymentId, paymentHasPlaylistId } = request.params;
        const paymentHasPlaylistIdInt = parseInt(paymentHasPlaylistId);

        if (isNaN(paymentHasPlaylistIdInt)) {
          reply.status(400).send({
            success: false,
            error: 'Invalid paymentHasPlaylistId',
          });
          return;
        }

        // Generate Excel file
        const excelBuffer = await data.generatePlaylistExcel(
          paymentId,
          paymentHasPlaylistIdInt
        );

        if (!excelBuffer) {
          reply.status(404).send({
            success: false,
            error: 'Playlist not found',
          });
          return;
        }

        // Set response headers for Excel file download
        reply
          .header(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          )
          .header(
            'Content-Disposition',
            `attachment; filename="playlist-${paymentId}-${paymentHasPlaylistId}.xlsx"`
          )
          .send(excelBuffer);
      } catch (error) {
        console.error('Error generating Excel file:', error);
        reply.status(500).send({
          success: false,
          error: 'Failed to generate Excel file',
        });
      }
    }
  );

  // Discount code management lives in discountRoutes.ts.

  // Event calendar management
  fastify.post(
    '/admin/calendar/search',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { searchTerm = '', country = '', upcomingOnly = false, page = 1, limit = 25 } =
          request.body || {};
        const result = await calendar.searchEvents({
          searchTerm,
          country,
          upcomingOnly: !!upcomingOnly,
          page: Number(page),
          limit: Number(limit),
        });
        reply.send({ success: true, ...result });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Search failed' });
      }
    }
  );

  fastify.post(
    '/admin/calendar/event',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { name, country, date, baseEventId } = request.body || {};
      if (!name || !country || !date || !baseEventId) {
        reply.status(400).send({ success: false, error: 'Missing required fields' });
        return;
      }
      try {
        const event = await calendar.createEvent(request.body);
        reply.send({ success: true, event });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Create failed' });
      }
    }
  );

  fastify.put(
    '/admin/calendar/event/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        reply.status(400).send({ success: false, error: 'Invalid id' });
        return;
      }
      try {
        const event = await calendar.updateEvent(id, request.body || {});
        reply.send({ success: true, event });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Update failed' });
      }
    }
  );

  fastify.delete(
    '/admin/calendar/event/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        reply.status(400).send({ success: false, error: 'Invalid id' });
        return;
      }
      try {
        await calendar.deleteEvent(id);
        reply.send({ success: true });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Delete failed' });
      }
    }
  );

  // Bulk-action: prefill the event calendar on demand (also works in dev,
  // where the monthly cron is intentionally disabled).
  fastify.post(
    '/admin/calendar/prefill',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const summary = await calendar.prefillEvents();
        reply.send({ success: true, summary });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Prefill failed' });
      }
    }
  );

  // Bulk-action: regenerate the XML sitemaps on demand. Normally only built on
  // server startup, so this picks up newly added blogs/occasions/products
  // without a restart.
  fastify.post(
    '/admin/sitemap/regenerate',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const summary = await data.createSiteMap();
        reply.send({ success: true, summary });
      } catch (error: any) {
        reply
          .status(500)
          .send({ success: false, error: error.message || 'Sitemap regeneration failed' });
      }
    }
  );

  // Base events (canonical occasions that calendar events link to)
  fastify.get(
    '/admin/calendar/bases',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const bases = await calendar.listBaseEvents();
        reply.send({ success: true, bases });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'List failed' });
      }
    }
  );

  fastify.post(
    '/admin/calendar/base',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { name } = request.body || {};
      if (!name) {
        reply.status(400).send({ success: false, error: 'Name is required' });
        return;
      }
      try {
        const base = await calendar.createBaseEvent(request.body);
        reply.send({ success: true, base });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Create failed' });
      }
    }
  );

  // Start a background hero-image job for a base event (name + description).
  // Returns a jobId immediately — generation can take 30s+, which would time
  // out behind CloudFront on a synchronous request — and the client polls the
  // status route below. Stateless w.r.t. the DB so it works for "add" too; the
  // resulting filename is persisted when the form is saved.
  fastify.post(
    '/admin/calendar/base/generate-image',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { name, description, baseEventId } = request.body || {};
      if (!name || !String(name).trim()) {
        reply.status(400).send({ success: false, error: 'Name is required' });
        return;
      }
      const parsedId =
        baseEventId != null && Number.isInteger(parseInt(baseEventId))
          ? parseInt(baseEventId)
          : null;
      try {
        const jobId = await calendar.startEventImageJob(
          String(name).trim(),
          description ?? null,
          parsedId
        );
        reply.send({ success: true, jobId });
      } catch (error: any) {
        reply
          .status(500)
          .send({ success: false, error: error.message || 'Generate failed' });
      }
    }
  );

  // Poll a hero-image job: { status: 'pending' | 'done' | 'error', image?, error? }.
  fastify.get(
    '/admin/calendar/base/generate-image/:jobId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const job = await calendar.getEventImageJob(request.params.jobId);
        if (!job) {
          reply.send({ success: true, status: 'pending' });
          return;
        }
        reply.send({ success: true, ...job });
      } catch (error: any) {
        reply
          .status(500)
          .send({ success: false, error: error.message || 'Status failed' });
      }
    }
  );

  fastify.put(
    '/admin/calendar/base/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        reply.status(400).send({ success: false, error: 'Invalid id' });
        return;
      }
      try {
        const base = await calendar.updateBaseEvent(id, request.body || {});
        reply.send({ success: true, base });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Update failed' });
      }
    }
  );

  fastify.delete(
    '/admin/calendar/base/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        reply.status(400).send({ success: false, error: 'Invalid id' });
        return;
      }
      try {
        await calendar.deleteBaseEvent(id);
        reply.send({ success: true });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Delete failed' });
      }
    }
  );

  // Playlist <-> base event links (manual curation on the Featured page)
  fastify.get(
    '/admin/playlist/:playlistId/base-events',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const baseEvents = await calendar.getPlaylistBaseEvents(request.params.playlistId);
        reply.send({ success: true, baseEvents });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Failed' });
      }
    }
  );

  fastify.put(
    '/admin/playlist/:playlistId/base-events',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { baseEventIds } = request.body || {};
        const baseEvents = await calendar.setPlaylistBaseEvents(
          request.params.playlistId,
          Array.isArray(baseEventIds) ? baseEventIds : []
        );
        reply.send({ success: true, baseEvents });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Failed' });
      }
    }
  );

  // Bulk-action: one-time AI backfill of playlist <-> base event links.
  // Fire-and-forget: the job logs progress and sends a Pushover summary.
  fastify.post(
    '/admin/calendar/backfill-playlist-events',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const count = await calendar.countUntaggedFeatured();
        void calendar.backfillPlaylistBaseEvents();
        reply.send({ success: true, started: true, count });
      } catch (error: any) {
        reply.status(500).send({ success: false, error: error.message || 'Backfill failed' });
      }
    }
  );

  // Print & Bind API version toggle (bulk actions): v1 = legacy JSON API,
  // v2 = REST API. Stored as an app setting so it survives restarts.
  fastify.get(
    '/admin/printenbind/api-version',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const PrintEnBind = (await import('../printers/printenbind')).default;
        const info = await PrintEnBind.getInstance().getApiInfo();
        reply.send({ success: true, ...info });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to read the Print&Bind API version',
        });
      }
    }
  );

  fastify.post(
    '/admin/printenbind/api-version',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { version } = request.body || {};
      if (version !== 'v1' && version !== 'v2') {
        return reply.status(400).send({
          success: false,
          error: "version must be 'v1' or 'v2'",
        });
      }
      try {
        const PrintEnBind = (await import('../printers/printenbind')).default;
        const printEnBind = PrintEnBind.getInstance();
        if (!printEnBind.apiUrlFor(version)) {
          return reply.status(400).send({
            success: false,
            error: `${
              version === 'v1' ? 'PRINTENBIND_V1_API_URL' : 'PRINTENBIND_API_URL'
            } is not set on this server`,
          });
        }
        await printEnBind.setApiVersion(version);
        reply.send({ success: true, ...(await printEnBind.getApiInfo()) });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to switch the Print&Bind API version',
        });
      }
    }
  );

  // Print & Bind API
  fastify.post(
    '/admin/printenbind/update-payments',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const PrintEnBind = (await import('../printers/printenbind')).default;
      const printEnBind = PrintEnBind.getInstance();
      printEnBind.updateAllPaymentsWithPrintApiOrderId();
      reply.send({
        success: true,
        message: 'Updated all payments with printApiOrderId',
      });
    }
  );

  // Packing supplies (bulk actions, "Order bands & stickers"): bands and
  // closing stickers for our own use, one Print&Bind order through the REST
  // API whatever the v1/v2 toggle says. Nothing here touches a customer
  // order. See printers/printenbindSupplies.ts.
  const suppliesInput = (body: any) => {
    const quantities = {
      bands: body?.bands,
      stickers: body?.stickers,
    };
    const address = {
      ...suppliesDefaultAddress(),
      ...(body?.address && typeof body.address === 'object'
        ? body.address
        : {}),
    };
    return {
      quantities,
      address,
      error:
        suppliesQuantitiesError(quantities) || suppliesAddressError(address),
    };
  };

  fastify.get(
    '/admin/printenbind/supplies',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const PrintEnBindV2 = (await import('../printers/printenbindV2'))
          .default;
        const lastOrder = await Settings.getInstance().getSetting(
          'supplies_last_order'
        );
        reply.send({
          success: true,
          address: suppliesDefaultAddress(),
          previews: await PrintEnBindV2.getInstance().suppliesPreviewPaths(),
          bandsPerSheet: BANDS_PER_SHEET,
          lastOrder: lastOrder ? JSON.parse(lastOrder) : null,
        });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to load the supplies form',
        });
      }
    }
  );

  fastify.post(
    '/admin/printenbind/supplies/calculate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { quantities, address, error } = suppliesInput(request.body);
      if (error) {
        return reply.status(400).send({ success: false, error });
      }
      try {
        const PrintEnBindV2 = (await import('../printers/printenbindV2'))
          .default;
        const result = await PrintEnBindV2.getInstance().calculateSupplies(
          address,
          quantities
        );
        reply.status(result.success ? 200 : 502).send(result);
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to calculate the supplies order',
        });
      }
    }
  );

  fastify.post(
    '/admin/printenbind/supplies/order',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { quantities, address, error } = suppliesInput(request.body);
      if (error) {
        return reply.status(400).send({ success: false, error });
      }
      try {
        const PrintEnBindV2 = (await import('../printers/printenbindV2'))
          .default;
        const result = await PrintEnBindV2.getInstance().orderSupplies(
          address,
          quantities
        );
        let lastOrder = null;
        if (result.success && result.placed) {
          lastOrder = {
            orderId: result.orderId,
            placedAt: new Date().toISOString(),
            bands: quantities.bands,
            stickers: quantities.stickers,
            total: result.quote?.total,
            totalInclVat: result.quote?.totalInclVat,
          };
          await Settings.getInstance().setSetting(
            'supplies_last_order',
            JSON.stringify(lastOrder)
          );
        }
        reply
          .status(result.success ? 200 : 502)
          .send({ ...result, lastOrder });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to place the supplies order',
        });
      }
    }
  );

  // Shipment check - fast DB-only list of all Submitted Print&Bind orders.
  // Delivery data per order is fetched separately (see the route below) so the
  // table can render immediately without waiting on many Print&Bind calls.
  fastify.get(
    '/admin/printenbind/shipment-check',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const PrintEnBind = (await import('../printers/printenbind')).default;
        const printEnBind = PrintEnBind.getInstance();
        const data = await printEnBind.getSubmittedOrders();
        reply.send({ success: true, data });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to load shipment check',
        });
      }
    }
  );

  // Shipment check - retrieve the delivery status for a single Print&Bind order.
  // Called one order at a time by the admin table.
  fastify.get(
    '/admin/printenbind/shipment-check/:orderId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { orderId } = request.params;
        const PrintEnBind = (await import('../printers/printenbind')).default;
        const printEnBind = PrintEnBind.getInstance();
        const data = await printEnBind.checkDeliveryForOrder(orderId);
        reply.send({ success: true, data });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to check delivery',
        });
      }
    }
  );

  // Handle tracking mails - check shipped orders and send tracking emails
  fastify.post(
    '/admin/printenbind/handle-tracking-mails',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const PrintEnBind = (await import('../printers/printenbind')).default;
      const printEnBind = PrintEnBind.getInstance();
      printEnBind.handleTrackingMails();
      reply.send({
        success: true,
        message: 'Tracking mail handler started in background',
      });
    }
  );

  // Google Merchant Center routes
  fastify.post(
    '/admin/merchant-center/upload-featured',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { merchantCenter } = await import('../merchantcenter');
        merchantCenter.uploadFeaturedPlaylists();
        reply.send({
          success: true,
          message: 'Merchant Center upload initiated',
        });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to upload to Merchant Center',
        });
      }
    }
  );

  // Generate AI product images for all featured playlists. Long-running, so
  // fire-and-forget and let the admin watch the API logs.
  // Channable feed routes
  fastify.post(
    '/admin/channable/generate-feed',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const { channable } = await import('../channable');
        // Fire-and-forget: a full build takes minutes, so don't hold the
        // request open. Progress goes to the log.
        channable.generateFeed();
        reply.send({
          success: true,
          message: 'Channable feed build initiated',
        });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to build Channable feed',
        });
      }
    }
  );

  fastify.post(
    '/admin/merchant-center/generate-product-images',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const { merchantCenter } = await import('../merchantcenter');
        merchantCenter.generateAllFeaturedAIProductImages();
        reply.send({
          success: true,
          message: 'AI product image generation started',
        });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to start AI product image generation',
        });
      }
    }
  );

  // Create gameset ZIP with QR codes
  fastify.post(
    '/admin/gameset/create',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { paymentId, paymentHasPlaylistId } = request.body;

        if (!paymentId || !paymentHasPlaylistId) {
          reply.status(400).send({
            success: false,
            error:
              'Missing required parameters: paymentId and paymentHasPlaylistId',
          });
          return;
        }

        const downloadUrl = await generator.createGameset(
          paymentId,
          paymentHasPlaylistId
        );
        reply.send({
          success: true,
          downloadUrl: downloadUrl,
          message: 'Gameset ZIP created successfully',
        });
      } catch (error: any) {
        console.error('Error creating gameset:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to create gameset',
        });
      }
    }
  );

  // Auto-mode: resolve undecidable release years and approve customer
  // corrections without an admin in the loop. Off by default.
  fastify.get(
    '/admin/auto-mode',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const enabled = await Settings.getInstance().isAutoMode();
        reply.send({ success: true, enabled });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to read auto-mode',
        });
      }
    }
  );

  fastify.post(
    '/admin/auto-mode',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { enabled } = request.body ?? {};

      if (typeof enabled !== 'boolean') {
        return reply.status(400).send({
          success: false,
          error: 'enabled must be a boolean',
        });
      }

      try {
        await Settings.getInstance().setSetting(
          'auto_mode',
          enabled ? 'true' : 'false'
        );
        reply.send({ success: true, enabled });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to update auto-mode',
        });
      }
    }
  );

  // Abuse protection: playlist loads need a reCAPTCHA while this is on
  // (plugins/playlistGuardPlugin.ts). Off by default.
  fastify.get(
    '/admin/captcha-required',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const enabled = await Settings.getInstance().isCaptchaRequired();
        reply.send({ success: true, enabled });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to read the reCAPTCHA setting',
        });
      }
    }
  );

  fastify.post(
    '/admin/captcha-required',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { enabled } = request.body ?? {};

      if (typeof enabled !== 'boolean') {
        return reply.status(400).send({
          success: false,
          error: 'enabled must be a boolean',
        });
      }

      try {
        await Settings.getInstance().setSetting(
          'captcha_required',
          enabled ? 'true' : 'false'
        );
        reply.send({ success: true, enabled });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to update the reCAPTCHA setting',
        });
      }
    }
  );

  // MusicFetch bulk action endpoints
  fastify.post(
    '/admin/tracks/fetch-music-links',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { trackIds } = request.body;

        // Dynamically import MusicFetch
        const MusicFetch = (await import('../musicfetch')).default;
        const musicFetch = MusicFetch.getInstance();

        // Start processing in background (don't wait for result)
        musicFetch.processBulkTracks(trackIds).catch((error) => {
          console.error('Error in background MusicFetch processing:', error);
        });

        // Send immediate response
        reply.send({
          success: true,
          message: 'MusicFetch bulk processing started in background',
        });
      } catch (error: any) {
        console.error('Error starting MusicFetch bulk action:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to start MusicFetch bulk action',
        });
      }
    }
  );

  // ============ EXTERNAL CARDS ROUTES ============

  // Import external cards from sources (Jumbo API, country JSON files, MusicMatch JSON)
  fastify.post(
    '/admin/external-cards/import',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const ExternalCardService = (await import('../externalCardService')).default;
        const externalCardService = ExternalCardService.getInstance();

        // Start import in background
        externalCardService.importAllExternalCards().catch((error) => {
          console.error('Error in background external card import:', error);
        });

        reply.send({
          success: true,
          message: 'External card import started in background',
        });
      } catch (error: any) {
        console.error('Error starting external card import:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to start external card import',
        });
      }
    }
  );

  // Fetch music links for external cards via MusicFetch
  fastify.post(
    '/admin/external-cards/fetch-music-links',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { cardIds } = request.body;

        const MusicFetch = (await import('../musicfetch')).default;
        const musicFetch = MusicFetch.getInstance();

        // Start processing in background
        musicFetch.processExternalCards(cardIds).catch((error) => {
          console.error('Error in background external card MusicFetch processing:', error);
        });

        reply.send({
          success: true,
          message: 'External card music link fetching started in background',
        });
      } catch (error: any) {
        console.error('Error starting external card music link fetch:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to start external card music link fetch',
        });
      }
    }
  );

  // Drop every cached card scan result (Hitster, MusicMatch, Hitify) so the
  // next scan of any card re-reads its links from the database.
  fastify.post(
    '/admin/external-cards/clear-cache',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const ExternalCardService = (await import('../externalCardService')).default;
        const cleared = await ExternalCardService.getInstance().clearAllCardCaches();

        reply.send({ success: true, cleared });
      } catch (error: any) {
        console.error('Error clearing external card cache:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to clear external card cache',
        });
      }
    }
  );

  // Get external cards with search and filters
  fastify.get(
    '/admin/external-cards',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { search, missingLink, cardType, page = 1, limit = 50 } = request.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);

        // Build where clause
        const where: any = {};

        // Search filter
        if (search) {
          where.OR = [
            { sku: { contains: search } },
            { countryCode: { contains: search } },
            { playlistId: { contains: search } },
            { cardNumber: { contains: search } },
            { spotifyId: { contains: search } },
          ];
        }

        // Card type filter
        if (cardType) {
          where.cardType = cardType;
        }

        // Missing link filter
        if (missingLink) {
          switch (missingLink) {
            case 'appleMusic':
              where.appleMusicLink = null;
              break;
            case 'tidal':
              where.tidalLink = null;
              break;
            case 'youtubeMusic':
              where.youtubeMusicLink = null;
              break;
            case 'deezer':
              where.deezerLink = null;
              break;
            case 'amazonMusic':
              where.amazonMusicLink = null;
              break;
          }
        }

        const [cards, total] = await Promise.all([
          prisma.externalCard.findMany({
            where,
            skip,
            take: parseInt(limit),
            orderBy: { id: 'desc' },
          }),
          prisma.externalCard.count({ where }),
        ]);

        // Get track info for cards that have spotifyId
        const spotifyIds = cards
          .map((c) => c.spotifyId)
          .filter((id): id is string => id !== null);

        const tracks =
          spotifyIds.length > 0
            ? await prisma.track.findMany({
                where: { trackId: { in: spotifyIds } },
                select: { trackId: true, artist: true, name: true },
              })
            : [];

        const trackMap = new Map(tracks.map((t) => [t.trackId, t]));

        // Merge track info into cards
        const cardsWithTrackInfo = cards.map((card) => ({
          ...card,
          trackArtist: card.spotifyId ? trackMap.get(card.spotifyId)?.artist || null : null,
          trackName: card.spotifyId ? trackMap.get(card.spotifyId)?.name || null : null,
        }));

        reply.send({
          data: cardsWithTrackInfo,
          total,
          page: parseInt(page),
          totalPages: Math.ceil(total / parseInt(limit)),
        });
      } catch (error: any) {
        console.error('Error fetching external cards:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch external cards',
        });
      }
    }
  );

  // Update a single external card
  fastify.put(
    '/admin/external-cards/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { id } = request.params;
        const {
          spotifyLink,
          appleMusicLink,
          tidalLink,
          youtubeMusicLink,
          deezerLink,
          amazonMusicLink,
        } = request.body;

        const updated = await prisma.externalCard.update({
          where: { id: parseInt(id) },
          data: {
            ...(spotifyLink !== undefined && { spotifyLink }),
            ...(appleMusicLink !== undefined && { appleMusicLink }),
            ...(tidalLink !== undefined && { tidalLink }),
            ...(youtubeMusicLink !== undefined && { youtubeMusicLink }),
            ...(deezerLink !== undefined && { deezerLink }),
            ...(amazonMusicLink !== undefined && { amazonMusicLink }),
          },
        });

        // Scans are served from Redis; drop this card's entry so the edited
        // links are returned on the next scan.
        const ExternalCardService = (await import('../externalCardService')).default;
        await ExternalCardService.getInstance().clearCacheForCard(updated);

        reply.send({
          success: true,
          card: updated,
        });
      } catch (error: any) {
        console.error('Error updating external card:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to update external card',
        });
      }
    }
  );

  // Fetch music links for a single external card via MusicFetch
  fastify.post(
    '/admin/external-cards/:id/musicfetch',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { id } = request.params;
        const cardId = parseInt(id);

        // Get the card
        const card = await prisma.externalCard.findUnique({
          where: { id: cardId },
        });

        if (!card) {
          return reply.status(404).send({
            success: false,
            error: 'External card not found',
          });
        }

        if (!card.spotifyId) {
          return reply.status(400).send({
            success: false,
            error: 'Card has no Spotify ID to search with',
          });
        }

        const MusicFetch = (await import('../musicfetch')).default;
        const musicFetch = MusicFetch.getInstance();

        // Use the processSingleExternalCard method
        const result = await musicFetch.processSingleExternalCard(card);

        if (result.success) {
          // Fetch the updated card
          const updatedCard = await prisma.externalCard.findUnique({
            where: { id: cardId },
          });

          reply.send({
            success: true,
            card: updatedCard,
            linksAdded: result.linksAdded,
          });
        } else {
          reply.send({
            success: false,
            error: result.error || 'No new links found',
          });
        }
      } catch (error: any) {
        console.error('Error fetching music links for external card:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch music links',
        });
      }
    }
  );

  // Supplement Excel with QRSong links (async via queue)
  fastify.post(
    '/admin/supplement-excel',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const excel = Excel.getInstance();
        const { jobId, filename } = await excel.queueExcelProcessing(
          request.parts(),
          request.clientIp
        );

        reply.send({
          success: true,
          jobId,
          filename,
          message: 'Excel processing job queued successfully',
        });
      } catch (error: any) {
        console.error('Error queueing Excel job:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to queue Excel processing',
        });
      }
    }
  );

  // Get Excel job status
  fastify.get(
    '/admin/supplement-excel/status/:jobId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { jobId } = request.params;
        const excelQueue = ExcelQueue.getInstance();
        const jobStatus = await excelQueue.getJobStatus(jobId);

        if (!jobStatus) {
          reply.status(404).send({
            success: false,
            error: 'Job not found',
          });
          return;
        }

        reply.send({
          success: true,
          jobId: jobStatus.id,
          state: jobStatus.state,
          progress: jobStatus.progress,
          filename: jobStatus.returnvalue?.filename,
          error: jobStatus.failedReason,
        });
      } catch (error: any) {
        console.error('Error getting Excel job status:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to get job status',
        });
      }
    }
  );

  // Create a Spotify playlist in our account from an artist/title Excel sheet.
  // The sheet is parsed inline; the matching + playlist creation runs in the
  // background and is polled via the status route (CloudFront 30s limit).
  fastify.post(
    '/admin/playlist-from-excel',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const playlistFromExcel = PlaylistFromExcel.getInstance();
        const upload = await playlistFromExcel.parseUpload(request.parts());
        const jobId = playlistFromExcel.startJob(upload);

        reply.send({
          success: true,
          jobId,
          playlistName: upload.playlistName,
          rows: upload.rows.length,
        });
      } catch (error: any) {
        reply.status(400).send({
          success: false,
          error: error.message || 'Failed to start playlist creation',
        });
      }
    }
  );

  fastify.get(
    '/admin/playlist-from-excel/status/:jobId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { jobId } = request.params;
        const job = await PlaylistFromExcel.getInstance().getJob(jobId);
        if (!job) {
          reply.status(404).send({ success: false, error: 'Job not found' });
          return;
        }
        reply.send({ success: true, job });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to get job status',
        });
      }
    }
  );

  // Download completed Excel file
  fastify.get(
    '/admin/supplement-excel/download/:filename',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { filename } = request.params;

        // Validate filename to prevent directory traversal
        if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
          reply.status(400).send({
            success: false,
            error: 'Invalid filename',
          });
          return;
        }

        const publicDir = process.env['PUBLIC_DIR'];
        if (!publicDir) {
          reply.status(500).send({
            success: false,
            error: 'PUBLIC_DIR not configured',
          });
          return;
        }

        const filePath = path.join(publicDir, 'excel', filename);

        // Check if file exists
        try {
          await fsPromises.access(filePath, fs.constants.R_OK);
        } catch (error) {
          reply.status(404).send({
            success: false,
            error: 'File not found',
          });
          return;
        }

        // Read and send the file
        const fileBuffer = await fsPromises.readFile(filePath);

        reply
          .header(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          )
          .header(
            'Content-Disposition',
            `attachment; filename="${filename}"`
          )
          .send(fileBuffer);
      } catch (error: any) {
        console.error('Error downloading Excel file:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to download file',
        });
      }
    }
  );

  // Create MusicMatch links in an uploaded Excel file (synchronous, returns the file)
  fastify.post(
    '/admin/create-musicmatch-links',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const excel = Excel.getInstance();
        const { buffer, filename, stats } = await excel.createMusicMatchLinks(
          request.parts()
        );

        reply
          .header(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          )
          .header('Content-Disposition', `attachment; filename="${filename}"`)
          .header('X-MusicMatch-Stats', JSON.stringify(stats))
          .send(buffer);
      } catch (error: any) {
        console.error('Error creating MusicMatch links:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to create MusicMatch links',
        });
      }
    }
  );

  // Bulk create shipments in TrackingMore
  fastify.post(
    '/admin/shipping/create-all',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const result = await shipping.createAllShipments();
        reply.send({
          success: true,
          ...result,
          message: `Processed ${result.processed} payment(s): ${result.successful} successful, ${result.failed} failed`,
        });
      } catch (error: any) {
        console.error('Error creating bulk shipments:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to create shipments',
        });
      }
    }
  );

  // Get tracking data for 'In Transit' tab (admin dashboard)
  fastify.post(
    '/admin/tracking/in-transit',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { page = 1, itemsPerPage = 100, textSearch, countryCode } = request.body;
        const result = await shipping.getTracking('Shipped', page, itemsPerPage, textSearch, countryCode);
        reply.send({
          success: true,
          ...result,
        });
      } catch (error: any) {
        console.error('Error fetching in-transit tracking:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch tracking data',
        });
      }
    }
  );

  // Get tracking data for 'Delivered' tab (admin dashboard)
  fastify.post(
    '/admin/tracking/delivered',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { page = 1, itemsPerPage = 100, textSearch, countryCode } = request.body;
        const result = await shipping.getTracking('Delivered', page, itemsPerPage, textSearch, countryCode);
        reply.send({
          success: true,
          ...result,
        });
      } catch (error: any) {
        console.error('Error fetching delivered tracking:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch tracking data',
        });
      }
    }
  );

  // Get available country codes for filter
  fastify.get(
    '/admin/tracking/country-codes',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const countryCodes = await shipping.getAvailableCountryCodes();
        reply.send({
          success: true,
          data: countryCodes,
        });
      } catch (error: any) {
        console.error('Error fetching country codes:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to fetch country codes',
        });
      }
    }
  );

  // Export tracking data to Excel
  fastify.post(
    '/admin/tracking/export',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { status, textSearch, countryCode } = request.body;

        if (!status || (status !== 'Shipped' && status !== 'Delivered')) {
          reply.status(400).send({
            success: false,
            error: 'Invalid status. Must be "Shipped" or "Delivered"',
          });
          return;
        }

        const excelBuffer = await shipping.exportTrackingToExcel(
          status,
          textSearch,
          countryCode
        );

        const filename = `tracking-${status.toLowerCase()}-${new Date().toISOString().split('T')[0]}.xlsx`;

        reply
          .header(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          )
          .header('Content-Disposition', `attachment; filename="${filename}"`)
          .send(excelBuffer);
      } catch (error: any) {
        console.error('Error exporting tracking data:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to export tracking data',
        });
      }
    }
  );

  // Toggle shippingIgnore status for a payment
  fastify.post(
    '/admin/tracking/toggle-ignore',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { paymentId, ignore } = request.body;

        if (!paymentId || typeof ignore !== 'boolean') {
          reply.status(400).send({
            success: false,
            error: 'paymentId and ignore (boolean) are required',
          });
          return;
        }

        const updatedPayment = await shipping.toggleIgnoreStatus(
          paymentId,
          ignore
        );

        reply.send({
          success: true,
          data: updatedPayment,
          message: `Shipment ${ignore ? 'ignored' : 'unignored'} successfully`,
        });
      } catch (error: any) {
        console.error('Error toggling shipping ignore:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to update shipping ignore status',
        });
      }
    }
  );

  // Get site settings
  fastify.get(
    '/admin/settings',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const siteSettings = SiteSettings.getInstance();
        const settings = await siteSettings.getSettings();

        if (!settings) {
          return reply.status(404).send({
            success: false,
            error: 'Settings not found',
          });
        }

        return { success: true, data: settings };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // Update site settings
  fastify.put(
    '/admin/settings',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { productionDays, productionMessage } = request.body;

        // Validation
        if (
          productionDays !== undefined &&
          (typeof productionDays !== 'number' || productionDays < 0)
        ) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid productionDays value',
          });
        }

        const siteSettings = SiteSettings.getInstance();
        const updatedSettings = await siteSettings.updateSettings({
          productionDays,
          productionMessage,
        });

        if (!updatedSettings) {
          return reply.status(500).send({
            success: false,
            error: 'Failed to update settings',
          });
        }

        return { success: true, data: updatedSettings };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // Get all shipping config offsets
  fastify.get(
    '/admin/shipping-config',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const shippingConfig = ShippingConfig.getInstance();
        const configs = await shippingConfig.getAllConfigs();
        return { success: true, data: configs };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // Create or update shipping config offset for a country
  fastify.put(
    '/admin/shipping-config/:countryCode',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { countryCode } = request.params;
        const { minDaysOffset, maxDaysOffset } = request.body;

        // Validation
        if (!countryCode || countryCode.length !== 2) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid country code. Must be a 2-letter ISO code.',
          });
        }

        if (typeof minDaysOffset !== 'number' || typeof maxDaysOffset !== 'number') {
          return reply.status(400).send({
            success: false,
            error: 'minDaysOffset and maxDaysOffset must be numbers',
          });
        }

        const shippingConfig = ShippingConfig.getInstance();
        const config = await shippingConfig.upsertConfig(
          countryCode,
          minDaysOffset,
          maxDaysOffset
        );

        if (!config) {
          return reply.status(500).send({
            success: false,
            error: 'Failed to update shipping config',
          });
        }

        return { success: true, data: config };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // Delete shipping config offset for a country
  fastify.delete(
    '/admin/shipping-config/:countryCode',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { countryCode } = request.params;

        if (!countryCode || countryCode.length !== 2) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid country code. Must be a 2-letter ISO code.',
          });
        }

        const shippingConfig = ShippingConfig.getInstance();
        const success = await shippingConfig.deleteConfig(countryCode);

        if (!success) {
          return reply.status(404).send({
            success: false,
            error: 'Config not found or failed to delete',
          });
        }

        return { success: true };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // Generate playlist JSON
  fastify.post(
    '/admin/generate-playlist-json',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { filename, playlistUrl } = request.body;

        if (!filename || !playlistUrl) {
          return reply.status(400).send({
            success: false,
            error: 'Missing required fields: filename and playlistUrl',
          });
        }

        // Extract name from filename (e.g., "en.json" -> "en")
        const name = filename.replace(/\.json$/i, '');

        // Extract playlist ID from Spotify URL
        const playlistIdMatch = playlistUrl.match(
          /spotify\.com\/playlist\/([a-zA-Z0-9]+)/
        );
        if (!playlistIdMatch) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid Spotify playlist URL',
          });
        }
        const playlistId = playlistIdMatch[1];

        // Fetch tracks from Spotify
        const tracksResult = await spotify.getTracks(
          playlistId,
          false, // Don't use cache
          '', // No captcha token
          false, // Don't check captcha
          false // Not a slug
        );

        if (!tracksResult.success || !tracksResult.data) {
          return reply.status(500).send({
            success: false,
            error: tracksResult.error || 'Failed to fetch playlist tracks',
          });
        }

        // Generate the JSON mapping
        const cards: { [key: string]: string } = {};
        const tracks = tracksResult.data.tracks || [];

        tracks.forEach((track: any, index: number) => {
          // Zero-pad the index to 5 digits (00001, 00002, etc.)
          const paddedIndex = String(index + 1).padStart(5, '0');
          cards[paddedIndex] = track.id;
        });

        const result = {
          name,
          cards,
        };

        return { success: true, data: result };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message || 'Internal server error',
        });
      }
    }
  );

  // Create MusicMatch JSON (musicmatch playlists, compact format)
  fastify.post(
    '/admin/create-musicmatch-json',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const result = await data.buildMusicMatchExport();
        return { success: true, data: result };
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message || 'Internal server error',
        });
      }
    }
  );

  // Get all chats for admin dashboard
  fastify.get('/admin/chats', getAuthHandler(['admin']), async (_request: any, reply) => {
    try {
      const chats = await prisma.chat.findMany({
        where: {
          messages: {
            some: {}, // Only include chats with at least one message
          },
        },
        orderBy: [
          { lastActivityAt: 'desc' },
          { createdAt: 'desc' },
        ],
        include: {
          _count: {
            select: { messages: true },
          },
        },
      });

      const formattedChats = chats.map((chat) => ({
        id: chat.id,
        email: chat.email,
        username: chat.username,
        locale: chat.locale,
        supportNeeded: chat.supportNeeded,
        hijacked: chat.hijacked,
        unseenMessages: chat.unseenMessages,
        messageCount: chat._count.messages,
        lastActivityAt: chat.lastActivityAt,
        createdAt: chat.createdAt,
      }));

      return { success: true, data: formattedChats };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to fetch chats',
      });
    }
  });

  // Get support needed count for badge
  fastify.get('/admin/chats/support-count', getAuthHandler(['admin']), async (_request: any, reply) => {
    try {
      const count = await prisma.chat.count({
        where: {
          unseenMessages: true,
          messages: {
            some: {}, // Only count chats that have at least one message
          },
        },
      });

      return { success: true, count };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to fetch count',
      });
    }
  });

  // Get messages for a specific chat
  fastify.get('/admin/chats/:id/messages', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);

      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: {
          messages: {
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      if (!chat) {
        return reply.status(404).send({
          success: false,
          error: 'Chat not found',
        });
      }

      return {
        success: true,
        data: {
          id: chat.id,
          email: chat.email,
          username: chat.username,
          locale: chat.locale,
          supportNeeded: chat.supportNeeded,
          hijacked: chat.hijacked,
          createdAt: chat.createdAt,
          // What the chat's socket asks for (chatToken.ts)
          chatToken: chatToken(chat.id),
          messages: chat.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            translatedContent: m.translatedContent,
            createdAt: m.createdAt,
          })),
        },
      };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to fetch chat messages',
      });
    }
  });

  // Mark chat as seen by admin
  fastify.post('/admin/chats/:id/mark-seen', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);

      const chatService = new ChatService();
      await chatService.markChatAsSeen(chatId);

      return { success: true };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to mark chat as seen',
      });
    }
  });

  // Toggle hijack status for a chat
  fastify.post('/admin/chats/:id/hijack', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);
      const { hijacked } = request.body;

      if (typeof hijacked !== 'boolean') {
        return reply.status(400).send({
          success: false,
          error: 'hijacked must be a boolean',
        });
      }

      const chatService = new ChatService();
      await chatService.toggleHijack(chatId, hijacked);

      // Notify connected user about hijack status change via WebSocket
      const wsServer = ChatWebSocketServer.getInstance();
      console.log('[hijack] WebSocket server instance:', wsServer ? 'found' : 'NOT FOUND');
      if (wsServer) {
        wsServer.broadcastToChat(chatId, { type: 'hijack', hijacked });
      }

      return { success: true, hijacked };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to toggle hijack status',
      });
    }
  });

  // Toggle support needed status for a chat
  fastify.post('/admin/chats/:id/support-needed', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);
      const { supportNeeded } = request.body;

      if (typeof supportNeeded !== 'boolean') {
        return reply.status(400).send({
          success: false,
          error: 'supportNeeded must be a boolean',
        });
      }

      const chatService = new ChatService();
      await chatService.toggleSupportNeeded(chatId, supportNeeded);

      return { success: true, supportNeeded };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to toggle support needed status',
      });
    }
  });

  // Send admin message to a chat
  fastify.post('/admin/chats/:id/message', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);
      const { content } = request.body;

      if (!content || typeof content !== 'string') {
        return reply.status(400).send({
          success: false,
          error: 'content is required',
        });
      }

      // Get chat to find user's locale
      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        select: { locale: true },
      });

      if (!chat) {
        return reply.status(404).send({
          success: false,
          error: 'Chat not found',
        });
      }

      const chatService = new ChatService();
      const { id: messageId, translatedContent } = await chatService.saveAdminMessage(
        chatId,
        content,
        chat.locale || 'en'
      );

      // Broadcast to user via WebSocket
      const wsServer = ChatWebSocketServer.getInstance();
      if (wsServer) {
        wsServer.broadcastToChat(chatId, {
          type: 'admin_message',
          content: translatedContent, // User sees translated content
          role: 'admin',
        });
      }

      return {
        success: true,
        message: {
          id: messageId,
          content,
          translatedContent,
        },
      };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to send message',
      });
    }
  });

  // Admin typing indicator
  fastify.post('/admin/chats/:id/typing', getAuthHandler(['admin']), async (request: any, reply) => {
    const chatId = parseInt(request.params.id, 10);
    const wsServer = ChatWebSocketServer.getInstance();
    if (wsServer) {
      wsServer.broadcastToChat(chatId, { type: 'admin_typing' });
    }
    return { success: true };
  });

  // Delete a chat
  fastify.delete('/admin/chats/:id', getAuthHandler(['admin']), async (request: any, reply) => {
    try {
      const chatId = parseInt(request.params.id, 10);

      // Delete messages first (due to foreign key constraint)
      await prisma.chatMessage.deleteMany({
        where: { chatId },
      });

      // Delete the chat
      await prisma.chat.delete({
        where: { id: chatId },
      });

      // Invalidate cache
      const chatService = new ChatService();
      await chatService.invalidateChatCache(chatId);

      return { success: true };
    } catch (error: any) {
      return reply.status(500).send({
        success: false,
        error: error.message || 'Failed to delete chat',
      });
    }
  });

  const loadEmailTemplates = (): any[] => {
    const appRoot = process.env['APP_ROOT'] || path.join(__dirname, '..');
    const mailJsonPath = path.join(appRoot, '_data', 'mail.json');
    return JSON.parse(fs.readFileSync(mailJsonPath, 'utf-8')).templates || [];
  };

  // Get email templates from mail.json
  fastify.get(
    '/admin/email-templates',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        return reply.send({
          success: true,
          templates: loadEmailTemplates()
        });
      } catch (error: any) {
        console.error('Error loading email templates:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to load email templates'
        });
      }
    }
  );

  // Send custom email to customer
  fastify.post(
    '/admin/send-custom-email',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const {
          paymentId,
          subject,
          message,
          targetLocale,
          templateId,
          resetJudgedPlaylistIds
        } = request.body;

        // Validate required fields
        if (!paymentId || !subject || !message) {
          return reply.status(400).send({
            success: false,
            error: 'Missing required fields: paymentId, subject, message'
          });
        }

        // Fetch payment with user details
        const payment = await prisma.payment.findUnique({
          where: { paymentId },
          select: {
            id: true,
            paymentId: true,
            email: true,
            fullname: true,
            locale: true,
            userId: true,
            user: { select: { hash: true } }
          }
        });

        if (!payment) {
          return reply.status(404).send({
            success: false,
            error: 'Payment not found'
          });
        }

        // Determine target locale (use provided or fallback to payment locale)
        const locale = targetLocale || payment.locale || 'en';

        const template = templateId
          ? loadEmailTemplates().find((t: any) => t.id === templateId)
          : undefined;

        // A preset flagged `correctionLinks` in mail.json gets a button to
        // the correction form of every playlist holding corrections the
        // customer has not approved, the ones the printer pass waits for.
        // With no such playlist the buttons would be missing, so it sends
        // nothing.
        let correctionLinks: Array<{ name: string; link: string }> = [];
        if (template?.correctionLinks === true) {
          correctionLinks = await generator.openCorrectionLinks(payment, locale);
          if (correctionLinks.length === 0) {
            return reply.status(400).send({
              success: false,
              error: 'This order has no corrections waiting for the customer to approve'
            });
          }
        }

        // Translate message if not Dutch
        let translatedSubject = subject;
        let translatedMessage = message;

        if (locale !== 'nl') {
          const translated = await aiTasks.translateMessage(message, subject, locale);
          translatedSubject = translated.subject;
          translatedMessage = translated.message;
        }

        // A preset flagged `resetsJudged` in mail.json asks the customer to
        // change their design, which user-suggestions only allows while that
        // playlist is not judged. Judged lives per playlist, so the admin
        // picks which ones to re-open. Reset ahead of the send, so the mail
        // never points at a locked page; a failed reset sends nothing.
        const resetsJudged = template?.resetsJudged === true;

        const judgedResetPlaylistIds: number[] =
          resetsJudged && Array.isArray(resetJudgedPlaylistIds)
            ? [
                ...new Set<number>(
                  resetJudgedPlaylistIds
                    .map((id: any) => parseInt(id, 10))
                    .filter((id: number) => Number.isInteger(id))
                ),
              ]
            : [];

        if (judgedResetPlaylistIds.length > 0) {
          const owned = await prisma.paymentHasPlaylist.count({
            where: {
              id: { in: judgedResetPlaylistIds },
              paymentId: payment.id
            }
          });

          if (owned !== judgedResetPlaylistIds.length) {
            return reply.status(400).send({
              success: false,
              error: 'resetJudgedPlaylistIds must all belong to this payment'
            });
          }

          for (const paymentHasPlaylistId of judgedResetPlaylistIds) {
            const reset = await data.resetJudgedStatus(paymentHasPlaylistId);
            if (!reset.success) {
              return reply.status(500).send({
                success: false,
                error: reset.error || 'Failed to reset judged status'
              });
            }
          }
        }

        // Send email
        await mail.sendCustomMail(
          payment.email,
          payment.fullname,
          translatedSubject,
          translatedMessage,
          locale,
          { correctionLinks }
        );

        return reply.send({
          success: true,
          message: 'Email sent successfully',
          judgedResetPlaylistIds
        });
      } catch (error: any) {
        console.error('Error sending custom email:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to send email'
        });
      }
    }
  );

  // Calculate shipping costs for specified countries
  fastify.post(
    '/admin/calculate-shipping-costs',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { countryCodes } = request.body;

        if (!countryCodes || !Array.isArray(countryCodes) || countryCodes.length === 0) {
          return reply.status(400).send({
            success: false,
            error: 'Country codes array required'
          });
        }

        // Validate country codes format (2-letter uppercase)
        const validCodes = countryCodes.filter(
          (code: string) => typeof code === 'string' && /^[A-Z]{2}$/.test(code)
        );

        if (validCodes.length === 0) {
          return reply.status(400).send({
            success: false,
            error: 'No valid country codes provided (must be 2-letter uppercase codes like DE, NL, BE)'
          });
        }

        // Start calculation in background
        order.calculateShippingCosts(validCodes);

        return reply.send({
          success: true,
          message: `Processing ${validCodes.length} countries: ${validCodes.join(', ')}`
        });
      } catch (error: any) {
        console.error('Error calculating shipping costs:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to calculate shipping costs'
        });
      }
    }
  );

  // Update featured playlist stats (the rankings per market + decade percentages)
  fastify.post(
    '/admin/calculate-playlist-scores',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const result = await data.updateFeaturedPlaylistStats();

        if (!result.success) {
          return reply.status(500).send({
            success: false,
            error: result.error || 'Failed to update playlist stats'
          });
        }

        return reply.send({
          success: true,
          message: `Ranked ${result.scoresProcessed} playlists for every market; decades of ${result.decadesProcessed} playlists`,
          scoresProcessed: result.scoresProcessed,
          decadesProcessed: result.decadesProcessed
        });
      } catch (error: any) {
        console.error('Error updating playlist stats:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to update playlist stats'
        });
      }
    }
  );

  // Find featured playlist covers that no longer load and fetch the current one
  fastify.post(
    '/admin/repair-playlist-covers',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const result = await data.repairFeaturedPlaylistCovers();
        return reply.send({ success: true, ...result });
      } catch (error: any) {
        console.error('Error repairing playlist covers:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to repair playlist covers'
        });
      }
    }
  );

  // SEO descriptions for featured playlists (see seoDescriptions.ts). The run
  // is started here and polled through the status route: hundreds of
  // playlists times two model calls does not fit in one request.
  fastify.get(
    '/admin/seo-descriptions/status',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const seo = SeoDescriptions.getInstance();
        const [status, pending] = await Promise.all([
          seo.getBulkStatus(),
          seo.countPending(),
        ]);
        return reply.send({ success: true, status, pending });
      } catch (error: any) {
        console.error('Error reading SEO description status:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to read status'
        });
      }
    }
  );

  fastify.post(
    '/admin/seo-descriptions/run',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const result = await SeoDescriptions.getInstance().startBulkRun();
        return reply.send({ success: true, ...result });
      } catch (error: any) {
        console.error('Error starting SEO description run:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to start the run'
        });
      }
    }
  );

  // Rewrite one playlist's description, whether or not it has one already
  fastify.post(
    '/admin/playlist/:playlistId/seo-description',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const result = await SeoDescriptions.getInstance().generateForPlaylist(
          request.params.playlistId
        );
        return reply.send({ success: true, ...result });
      } catch (error: any) {
        console.error('Error writing SEO description:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to write the description'
        });
      }
    }
  );

  // Create Mollie payment link
  fastify.post(
    '/admin/create-payment-link',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { amount, description } = request.body;

        if (!amount || typeof amount !== 'number' || amount <= 0) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid amount. Must be a positive number.',
          });
        }

        const result = await mollie.createPaymentLink(amount, description);

        if (!result.success) {
          return reply.status(500).send({
            success: false,
            error: result.error || 'Failed to create payment link',
          });
        }

        return reply.send({
          success: true,
          paymentLink: result.data.paymentLink,
          paymentLinkId: result.data.paymentLinkId,
          amount: result.data.amount,
          description: result.data.description,
        });
      } catch (error: any) {
        console.error('Error creating payment link:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to create payment link',
        });
      }
    }
  );

  // Create Mollie refund for a payment
  fastify.post(
    '/admin/payment/:paymentId/refund',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { paymentId } = request.params;
        const { amount, reason } = request.body;

        if (!paymentId) {
          return reply.status(400).send({
            success: false,
            error: 'Payment ID is required.',
          });
        }

        if (!amount || typeof amount !== 'number' || amount <= 0) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid amount. Must be a positive number.',
          });
        }

        // Get the payment from database to verify it exists and get Mollie payment ID
        const payment = await prisma.payment.findUnique({
          where: { paymentId },
          select: {
            id: true,
            paymentId: true,
            totalPrice: true,
            refundAmount: true,
            status: true,
          },
        });

        if (!payment) {
          return reply.status(404).send({
            success: false,
            error: 'Payment not found.',
          });
        }

        // Check if payment status allows refund
        if (payment.status !== 'paid') {
          return reply.status(400).send({
            success: false,
            error: `Cannot refund a payment with status "${payment.status}". Only paid payments can be refunded.`,
          });
        }

        // Check if amount exceeds total price
        if (amount > payment.totalPrice) {
          return reply.status(400).send({
            success: false,
            error: `Refund amount (€${amount.toFixed(2)}) exceeds total payment amount (€${payment.totalPrice.toFixed(2)}).`,
          });
        }

        // Check if there's already a refund and the combined amount would exceed the total
        const existingRefund = payment.refundAmount || 0;
        if (existingRefund + amount > payment.totalPrice) {
          return reply.status(400).send({
            success: false,
            error: `Combined refund amount would exceed total payment. Already refunded: €${existingRefund.toFixed(2)}, requested: €${amount.toFixed(2)}, total: €${payment.totalPrice.toFixed(2)}.`,
          });
        }

        // Create refund via Mollie
        const result = await mollie.createRefund(payment.paymentId, amount);

        if (!result.success) {
          return reply.status(500).send({
            success: false,
            error: result.error || 'Failed to create refund with Mollie.',
          });
        }

        // Update payment in database with refund amount and reason
        const newRefundAmount = existingRefund + amount;
        await prisma.payment.update({
          where: { paymentId },
          data: {
            refundAmount: newRefundAmount,
            refundedAt: new Date(),
            refundReason: reason || null,
          },
        });

        return reply.send({
          success: true,
          refundId: result.data.refundId,
          amount: result.data.amount,
          status: result.data.status,
          totalRefunded: newRefundAmount.toFixed(2),
          isFullRefund: newRefundAmount >= payment.totalPrice,
        });
      } catch (error: any) {
        console.error('Error creating refund:', error);
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to create refund.',
        });
      }
    }
  );

  // Book a paid printed order's ex-VAT turnover and profit again from what
  // was paid, at the rate it was charged, with the printer step's own
  // formula (src/paymentTurnover.ts): for a row booked wrong before a fix,
  // e.g. order 100009253 (reverse charge booked at 19%). Recompute only, no
  // amounts from the caller. Body { dryRun?: boolean }: a dry run answers the
  // same before → after and writes nothing. The qrsong toolkit's
  // `order turnover` calls it.
  fastify.post(
    '/admin/payment/:paymentId/recompute-turnover',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;
      const dryRun = request.body?.dryRun;
      if (dryRun !== undefined && typeof dryRun !== 'boolean') {
        return reply
          .status(400)
          .send({ success: false, error: 'dryRun must be a boolean' });
      }
      try {
        const result = await PaymentTurnover.getInstance().recompute(paymentId, {
          dryRun: dryRun === true,
        });
        return reply.send({ success: true, ...result });
      } catch (error: any) {
        if (error instanceof PaymentTurnoverError) {
          return reply
            .status(error.status)
            .send({ success: false, error: error.message });
        }
        logger.log(
          color.red.bold('Recomputing the turnover of ') +
            color.white.bold(paymentId) +
            color.red.bold(' failed: ') +
            color.white.bold(error?.message || String(error))
        );
        return reply.status(500).send({
          success: false,
          error: error?.message || 'Failed to recompute the turnover',
        });
      }
    }
  );

  // ============ HITLIST ROUTES ============

  // Import hitlist data (e.g., Dutch Top 40)
  fastify.post(
    '/admin/hitlists/import',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { hitlistType } = request.body;

        if (hitlistType !== 'nl-top40') {
          return reply.status(400).send({
            success: false,
            error: 'Invalid hitlist type. Supported: nl-top40',
          });
        }

        const Top40 = (await import('../top40')).default;
        const top40 = Top40.getInstance();
        const result = await top40.importTop40Data();

        reply.send({
          success: result.success,
          totalRows: result.totalRows,
          imported: result.imported,
          errors: result.errors,
          error: result.error,
        });
      } catch (error: any) {
        console.error('Error importing hitlist:', error);
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to import hitlist',
        });
      }
    }
  );

  // Blocked IPs, newest first (admin only)
  fastify.get(
    '/admin/blocked-ips',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { ip, reason, limit, offset } = request.query;

        const result = await blockedIp.getBlockedIps({
          ip,
          reason,
          limit: limit ? parseInt(limit) : undefined,
          offset: offset ? parseInt(offset) : undefined,
        });

        if (result.success) {
          return reply.send({
            success: true,
            data: result.data,
            total: result.total,
          });
        } else {
          return reply.status(500).send({ success: false, error: result.error });
        }
      } catch (error: any) {
        console.error('Error fetching blocked ips:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch blocked ips',
        });
      }
    }
  );

  // Lift a ban (admin only). Clears Redis and the per-IP counters, so the
  // address is free immediately rather than tripping the limiter again.
  fastify.post(
    '/admin/blocked-ips/unblock',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const ip = (request.body?.ip || '').trim();
      if (!ip) {
        return reply.status(400).send({ success: false, error: 'No IP given' });
      }

      const result = await AbuseGuard.getInstance().unban(ip);
      if (result.success) {
        logger.log(
          color.green.bold(`Admin unblocked ip=${color.white.bold(ip)}`)
        );
        return reply.send({ success: true });
      }
      return reply.status(400).send({ success: false, error: result.error });
    }
  );

  // The whitelist: addresses that are never banned (admin only)
  fastify.get(
    '/admin/allowed-ips',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const result = await IpAllowlist.getInstance().list();
      if (result.success) {
        return reply.send({ success: true, data: result.data });
      }
      return reply.status(500).send({ success: false, error: result.error });
    }
  );

  // Whitelist an address. Also lifts any ban it currently has, so a customer
  // who is locked out is let back in straight away.
  fastify.post(
    '/admin/allowed-ips',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const ip = (request.body?.ip || '').trim();
      const note = request.body?.note || null;
      if (!ip) {
        return reply.status(400).send({ success: false, error: 'No IP given' });
      }

      const result = await AbuseGuard.getInstance().allow(ip, note);
      if (result.success) {
        logger.log(
          color.green.bold(`Admin whitelisted ip=${color.white.bold(ip)}`)
        );
        return reply.send({ success: true });
      }
      return reply.status(400).send({ success: false, error: result.error });
    }
  );

  // Take an address off the whitelist (admin only)
  fastify.delete(
    '/admin/allowed-ips',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const ip = (request.query?.ip || request.body?.ip || '').trim();
      if (!ip) {
        return reply.status(400).send({ success: false, error: 'No IP given' });
      }

      const result = await AbuseGuard.getInstance().disallow(ip);
      if (result.success) {
        return reply.send({ success: true });
      }
      return reply.status(400).send({ success: false, error: result.error });
    }
  );

  // Delete a blocked IP record (admin only). Bookkeeping only: the ban itself
  // lives in Redis and expires on its own.
  fastify.delete(
    '/admin/blocked-ips/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        return reply.status(400).send({ success: false, error: 'Invalid id' });
      }

      const result = await blockedIp.deleteBlockedIp(id);
      if (result.success) {
        return reply.send({ success: true });
      } else {
        return reply.status(500).send({ success: false, error: result.error });
      }
    }
  );

  // ==================== UNKNOWN LINKS ====================

  // Get unknown links (admin only)
  fastify.get(
    '/admin/unknown-links',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { limit = 50, offset = 0 } = request.query;

        const [data, total] = await Promise.all([
          prisma.unknownLink.findMany({
            orderBy: { createdAt: 'desc' },
            take: parseInt(limit),
            skip: parseInt(offset),
          }),
          prisma.unknownLink.count(),
        ]);

        return reply.send({ success: true, data, total });
      } catch (error: any) {
        console.error('Error fetching unknown links:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to fetch unknown links',
        });
      }
    }
  );

  // Get unknown links count (admin only) - excludes ignored
  fastify.get(
    '/admin/unknown-links/count',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const count = await prisma.unknownLink.count({
          where: { ignored: false },
        });
        return reply.send({ success: true, count });
      } catch (error: any) {
        console.error('Error counting unknown links:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to count unknown links',
        });
      }
    }
  );

  // Delete an unknown link (admin only)
  fastify.delete(
    '/admin/unknown-links/:id',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        return reply.status(400).send({ success: false, error: 'Invalid id' });
      }

      try {
        await prisma.unknownLink.delete({ where: { id } });
        return reply.send({ success: true });
      } catch (error: any) {
        console.error('Error deleting unknown link:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to delete unknown link',
        });
      }
    }
  );

  // Toggle ignored status of an unknown link (admin only)
  fastify.patch(
    '/admin/unknown-links/:id/ignore',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const id = parseInt(request.params.id);
      if (isNaN(id)) {
        return reply.status(400).send({ success: false, error: 'Invalid id' });
      }

      try {
        const link = await prisma.unknownLink.findUnique({
          where: { id },
          select: { ignored: true },
        });

        if (!link) {
          return reply.status(404).send({ success: false, error: 'Unknown link not found' });
        }

        const updated = await prisma.unknownLink.update({
          where: { id },
          data: { ignored: !link.ignored },
        });

        return reply.send({ success: true, ignored: updated.ignored });
      } catch (error: any) {
        console.error('Error toggling ignored status:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to toggle ignored status',
        });
      }
    }
  );

  // Delete all unknown links (admin only)
  fastify.delete(
    '/admin/unknown-links',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const result = await prisma.unknownLink.deleteMany();
        return reply.send({ success: true, deleted: result.count });
      } catch (error: any) {
        console.error('Error deleting all unknown links:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to delete unknown links',
        });
      }
    }
  );

  // ============ SPOTIFY PROVIDER TOGGLES ============

  // Get current Spotify provider status (playlist + tracks)
  fastify.get(
    '/admin/spotify/provider-status',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const cache = Cache.getInstance();
        const playlistProvider = await cache.get('spotify_playlist_provider');
        const tracksProvider = await cache.get('spotify_tracks_provider');
        const searchProvider = await cache.get('spotify_search_provider');
        return reply.send({
          success: true,
          playlistProvider: playlistProvider || 'v1',
          tracksProvider: tracksProvider || 'v1',
          searchProvider: searchProvider || 'v1',
        });
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to get provider status',
        });
      }
    }
  );

  // Music service token status (refresh-token lifetime + access-token validity).
  // Used by the admin bulk-actions panel to show when a manual re-login is due.
  fastify.get(
    '/admin/music-token-status',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const settings = Settings.getInstance();
        const DAY_MS = 24 * 60 * 60 * 1000;

        const parseTs = (value: string | null): number | null => {
          if (!value) return null;
          const n = parseInt(value, 10);
          return Number.isFinite(n) && n > 0 ? n : null;
        };

        const buildStatus = async (
          prefix: 'spotify' | 'tidal',
          ttlDays: number
        ) => {
          const [refreshToken, expiresAtStr, obtainedAtStr] = await Promise.all([
            settings.getSetting(`${prefix}_refresh_token` as any),
            settings.getSetting(`${prefix}_token_expires_at` as any),
            settings.getSetting(`${prefix}_refresh_token_obtained_at` as any),
          ]);

          const obtainedAt = parseTs(obtainedAtStr);
          return {
            connected: !!refreshToken, // empty string or null both mean "not connected"
            accessTokenExpiresAt: parseTs(expiresAtStr),
            refreshTokenObtainedAt: obtainedAt,
            refreshTokenExpiresAt:
              obtainedAt !== null ? obtainedAt + ttlDays * DAY_MS : null,
            refreshTokenTtlDays: ttlDays,
          };
        };

        const [spotify, tidal] = await Promise.all([
          buildStatus('spotify', SPOTIFY_REFRESH_TOKEN_TTL_DAYS),
          buildStatus('tidal', TIDAL_REFRESH_TOKEN_TTL_DAYS),
        ]);

        return reply.send({
          success: true,
          now: Date.now(),
          services: { spotify, tidal },
        });
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to get music token status',
        });
      }
    }
  );

  // Login URLs that connect the API's own Spotify and Tidal accounts, opened
  // by the admin bulk-actions panel. Each carries a one-time state that the
  // callback requires, so only an admin can replace those accounts.
  fastify.get(
    '/spotify/auth-url',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const authUrl = await spotify.createAuthorizationUrl();
      if (!authUrl) {
        return reply.send({ success: false, error: 'Missing Spotify Client ID' });
      }
      return reply.send({ success: true, authUrl });
    }
  );

  fastify.get(
    '/tidal/auth',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      const authUrl = await TidalProvider.getInstance().createAuthorizationUrl();
      return reply.send({ success: true, authUrl });
    }
  );

  // Disconnect the shop's Tidal account (clears its tokens). It used to sit
  // among the public Tidal routes, where anyone could call it.
  fastify.post(
    '/tidal/disconnect',
    getAuthHandler(['admin']),
    async (_request: any, _reply: any) => {
      await TidalProvider.getInstance().disconnect();
      logger.log(color.yellow.bold('Tidal account disconnected'));
      return { success: true, message: 'Tidal account disconnected' };
    }
  );

  // Set a Spotify provider (playlist or tracks)
  fastify.post(
    '/admin/spotify/toggle-provider',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const { provider, target } = request.body;
        const validProviders = ['v1', 'v2', 'scraper', 'graphql'];
        const validTargets = ['playlist', 'tracks', 'search'];

        if (!validTargets.includes(target)) {
          return reply.status(400).send({
            success: false,
            error: `Invalid target. Must be one of: ${validTargets.join(', ')}`,
          });
        }

        if (!validProviders.includes(provider)) {
          return reply.status(400).send({
            success: false,
            error: `Invalid provider. Must be one of: ${validProviders.join(', ')}`,
          });
        }

        const cache = Cache.getInstance();
        const cacheKey = `spotify_${target}_provider`;

        if (provider === 'v1') {
          await cache.del(cacheKey);
        } else {
          await cache.set(cacheKey, provider);
        }

        return reply.send({ success: true, provider, target });
      } catch (error: any) {
        return reply.status(500).send({
          success: false,
          error: error.message || 'Failed to set provider',
        });
      }
    }
  );

  // Delete a playlist from an order (only if order has more than 1 playlist)
  fastify.delete(
    '/admin/playlist/:paymentHasPlaylistId',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentHasPlaylistId } = request.params;

      if (!paymentHasPlaylistId) {
        reply.status(400).send({
          success: false,
          error: 'PaymentHasPlaylist ID is required',
        });
        return;
      }

      const result = await data.deletePlaylistFromOrder(
        parseInt(paymentHasPlaylistId, 10)
      );

      if (result.success) {
        reply.send({ success: true });
      } else {
        const status = result.error === 'PaymentHasPlaylist not found' ? 404
          : result.error === 'Cannot delete the last playlist from an order' ? 400
          : 500;
        reply.status(status).send({
          success: false,
          error: result.error,
        });
      }
    }
  );

  // ============ DATABASE MAINTENANCE ============

  // Flush blocked hosts (unblocks IPs blocked by too many connection errors).
  // Emptying the host cache is what FLUSH HOSTS did; that statement was
  // deprecated in MySQL 8.0.23 and removed in 8.4, this works on both.
  fastify.post(
    '/admin/db/flush-hosts',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      try {
        const PrismaInstance = (await import('../prisma')).default;
        const prisma = PrismaInstance.getInstance();
        await prisma.$executeRawUnsafe(
          'TRUNCATE TABLE performance_schema.host_cache'
        );
        reply.send({ success: true, message: 'Host cache flushed' });
      } catch (error: any) {
        reply.status(500).send({
          success: false,
          error: error.message || 'Failed to flush hosts',
        });
      }
    }
  );

  // ============ PRINTER COST CALCULATOR ============

  const printer = Printer.getInstance();

  fastify.post(
    '/admin/printer-costs/calculate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { inputs, result } = await printer.calculate(request.body || {});
      reply.send({ success: true, data: result, inputs });
    }
  );

  // ============ FIND MISSING SERVICE LINKS ============

  fastify.post(
    '/admin/tracks/find-missing-service-links',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { service } = request.body || {};

      if (!service) {
        return reply.status(400).send({ success: false, error: 'Service is required' });
      }

      // Run in background — respond immediately so CloudFront doesn't time out
      data.findMissingServiceLinks(service).catch((error: any) => {
        logger.log(color.red.bold(`[${color.white.bold('find-links')}] Background task failed for ${color.white.bold(service)}: ${error.message}`));
      });

      reply.send({ success: true, message: `Finding missing ${service} links started in background` });
    }
  );

  // Impersonate a customer (admin only)
  fastify.post(
    '/admin/impersonate',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { email } = request.body || {};

      if (!email) {
        return reply.status(400).send({ success: false, error: 'Email is required' });
      }

      const user = await prisma.user.findFirst({
        where: { email: email.toLowerCase().trim() },
        include: {
          UserGroupUser: {
            include: {
              UserGroup: true,
            },
          },
        },
      });

      if (!user) {
        return reply.status(404).send({ success: false, error: 'User not found' });
      }

      const rawGroups = user.UserGroupUser.map((ugu: any) => ugu.UserGroup.name);

      if (rawGroups.includes('admin')) {
        return reply.status(403).send({ success: false, error: 'Cannot impersonate admin users' });
      }

      const userGroups = [...new Set([...rawGroups, 'users'])];

      const token = generateToken(
        user.userId,
        userGroups,
        user.companyId || undefined,
        user.id,
        user.displayName || undefined
      );

      return reply.send({
        success: true,
        token,
        userGroups,
        displayName: user.displayName || '',
        email: user.email,
      });
    }
  );

  // Translate empty language fields across all models (fire-and-forget)
  fastify.post(
    '/admin/translate-fields',
    getAuthHandler(['admin']),
    async (request: any, reply) => {
      const body = request.body as { locales?: string[]; locale?: string };
      const translation = new Translation();

      // Accept a `locales` array (multi-select) or a single `locale` (back-compat).
      const requested =
        body.locales && body.locales.length ? body.locales : body.locale ? [body.locale] : [];
      const locales = [...new Set(requested)].filter(
        (l) => l && l !== 'en' && translation.isValidLocale(l)
      );

      if (locales.length === 0) {
        return reply.status(400).send({ success: false, error: 'No valid locales' });
      }

      // Fire and forget: every row is translated into all selected locales in
      // one call; progress is logged to stdout.
      translation.translateEmptyFields(locales).catch((err) => {
        logger.log(color.red.bold(`[translate-fields] Fatal error: ${err.message}`));
      });

      return reply.send({
        success: true,
        message: `Translation to ${locales
          .map((l) => translation.getLanguageName(l))
          .join(', ')} started in background. Check server logs for progress.`,
      });
    }
  );

  // Everyone a shipment label can go to: each company plus the users on its
  // Contacts tab. Contacts have no address of their own, they ship to the
  // company's.
  fastify.get(
    '/admin/shipment-labels/recipients',
    getAuthHandler(['admin']),
    async (_request: any, reply: any) => {
      try {
        const companies = await prisma.company.findMany({
          orderBy: { name: 'asc' },
          select: {
            id: true,
            name: true,
            address: true,
            housenumber: true,
            city: true,
            zipcode: true,
            countrycode: true,
            contact: true,
            contactemail: true,
            User: {
              orderBy: { displayName: 'asc' },
              select: { id: true, displayName: true, email: true },
            },
          },
        });

        return reply.send({
          companies: companies.map(({ User, ...company }) => ({
            ...company,
            contacts: User,
          })),
        });
      } catch (error: any) {
        logger.log(color.red.bold(`Error loading shipment label recipients: ${error.message}`));
        return reply.status(500).send({ error: 'Failed to load recipients' });
      }
    }
  );

  // Create PostNL shipment labels for selected companies
  fastify.post(
    '/admin/shipment-labels',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { companies } = request.body;

      if (!companies || !Array.isArray(companies) || companies.length === 0) {
        return reply.status(400).send({ error: 'No companies provided' });
      }

      const result = await postnl.createShipmentLabels(companies);

      if (!result.success) {
        if (result.errors) {
          return reply.status(422).send({
            error: 'Some companies have incomplete address data',
            validationErrors: result.errors,
          });
        }
        return reply.status(500).send({ error: result.error || 'Failed to create shipment labels' });
      }

      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', `attachment; filename="shipment_labels_${Date.now()}.pdf"`);
      return reply.send(result.pdfBuffer);
    }
  );

  // A PostNL label for one order's customer, to send a returned parcel again.
  // The address is the payment's, with whatever the admin corrected in the
  // modal on top; the address itself is not saved to the payment. The
  // label's barcode and track & trace link are, as the order's own tracking
  // next to the printer's. Answers JSON so the modal can show the link next
  // to the download.
  fastify.post(
    '/admin/payment/:paymentId/shipment-label',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const { paymentId } = request.params;
      const { productCode, recipient = {} } = request.body || {};

      const payment = await prisma.payment.findUnique({
        where: { paymentId },
        select: {
          id: true,
          orderId: true,
          fullname: true,
          email: true,
          companyName: true,
          address: true,
          housenumber: true,
          city: true,
          zipcode: true,
          countrycode: true,
        },
      });

      if (!payment) {
        return reply.status(404).send({ error: 'Payment not found' });
      }

      const field = (value: unknown, fallback: string | null) =>
        typeof value === 'string' ? value.trim() : (fallback || '').trim();

      const label = {
        id: payment.id,
        name: field(recipient.companyName, payment.companyName),
        contact: field(recipient.name, payment.fullname),
        contactemail: field(recipient.email, payment.email),
        address: field(recipient.address, payment.address),
        housenumber: field(recipient.housenumber, payment.housenumber),
        city: field(recipient.city, payment.city),
        zipcode: field(recipient.zipcode, payment.zipcode),
        countrycode: field(recipient.countrycode, payment.countrycode).toUpperCase(),
        productCode: typeof productCode === 'string' ? productCode : undefined,
      };
      const result = await postnl.createShipmentLabels([label]);

      if (!result.success || !result.pdfBuffer) {
        if (result.errors) {
          return reply.status(422).send({
            error: 'The address is incomplete',
            missingFields: result.errors[0]?.missingFields || [],
          });
        }
        logger.log(
          color.red.bold('Shipment label for order ') +
            color.white.bold(payment.orderId) +
            color.red.bold(' failed: ') +
            color.white.bold(result.error || 'unknown error')
        );
        return reply.status(500).send({ error: result.error || 'Failed to create the shipment label' });
      }

      const barcode = result.barcodes?.[0] || null;
      // The link follows the address on the label, which may be a corrected one
      const trackingLink = barcode
        ? postnlTrackingUrl(barcode, label.countrycode, label.zipcode)
        : null;
      logger.log(
        color.green.bold('Shipment label ') +
          color.white.bold(barcode || '(no barcode)') +
          color.green.bold(' created for order ') +
          color.white.bold(payment.orderId)
      );

      // The label is paid for by now: a failed save must not cost the PDF
      if (barcode) {
        try {
          await prisma.payment.update({
            where: { id: payment.id },
            data: {
              ownTrackingCode: barcode,
              ownTrackingLink: trackingLink,
              ownTrackingCreatedAt: new Date(),
            },
          });
        } catch (error: any) {
          logger.log(
            color.red.bold('Could not store tracking code ') +
              color.white.bold(barcode) +
              color.red.bold(' on order ') +
              color.white.bold(payment.orderId) +
              color.red.bold(': ') +
              color.white.bold(error.message)
          );
        }
      }

      return reply.send({
        success: true,
        barcode,
        trackingLink,
        filename: `shipment_label_${payment.orderId}.pdf`,
        pdf: result.pdfBuffer.toString('base64'),
      });
    }
  );

  // Full Google Fonts catalogue for the admin-only font picker in the card
  // designer. Customers keep the fixed list from GET /fonts.
  fastify.get(
    '/admin/google-fonts',
    getAuthHandler(['admin']),
    async (request: any, reply: any) => {
      const fonts = await GoogleFonts.getInstance().getCatalogue();
      return sendCatalogue(request, reply, { success: true, data: fonts });
    }
  );
}
