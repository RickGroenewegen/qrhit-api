import { color, blue, white } from 'console-log-colors';
import Logger from './logger';
import {
  maxCardsFor,
  PRINTER_TYPE,
  DEFAULT_PRINTER_TYPE,
} from './config/constants';
import PrismaInstance from './prisma';
import Utils from './utils';
import Mollie from './mollie';
import crypto from 'crypto';
import sanitizeFilename from 'sanitize-filename';
import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as path from 'path';
import Data from './data';
import PushoverClient from './pushover';
import { MusicProviderFactory } from './providers';
import Mail from './mail';
import QR from './qr';
import { applyQrLogo, qrLogoOptionsFor } from './qr-logo';
import PDF, { printerTemplateFor } from './pdf';
import Order from './order';
import AnalyticsClient from './analytics';
import { CronJob } from 'cron';
import cluster from 'cluster';
import Discount from './discount';
import { ApiResult } from './interfaces/ApiResult';
import Cache from './cache';
import { ZipArchive } from 'archiver';
import GeneratorQueue from './generatorQueue';
import AppleStorefront from './appleStorefront';
import AppleMusicProvider from './providers/AppleMusicProvider';
import FinalCheck, { FinalCheckResult } from './finalCheck';
import { finalCheckHoldDetails, finalCheckHoldReason } from './finalCheckHoldReason';
import { qrSubDirForItem, resolveQrSubDir } from './qrPaths';
import { computePrintFingerprint } from './printFingerprint';
import { deckDesigns, designIndexForCard, getExtraDesigns } from './cardDesigns';
import { isBusinessDeck } from './trackMix';
import { isStorePayment } from './storeProducts';
import { APP_CHANNEL, AppPlatform, appPlatformOf } from './salesChannel';
import OrderProgress from './orderProgress';
import { shippedOrderResend } from './printers/printerResend';

// The only lines sendToPrinter sends to Print&Bind. Schneiders, Tromp,
// reseller and MusicMatch decks are printed elsewhere.
const PRINTNBIND_PHYSICAL_LINE = {
  type: 'physical',
  printerType: PRINTER_TYPE.PRINTNBIND,
};

// Where an app sale was paid, after the app it was placed in.
const APP_SALE_PAID_BY: Record<string, string> = {
  appstore: 'via de App Store',
  googleplay: 'via Google Play',
  mollie: 'via Mollie',
};

// The app an app sale was placed in, in its Pushover's title and first words.
const APP_SALE_PLATFORM: Record<AppPlatform, { title: string; app: string }> = {
  ios: { title: 'iOS-APP', app: 'In de iOS-app' },
  android: { title: 'ANDROID-APP', app: 'In de Android-app' },
};

class Generator {
  private static instance: Generator;
  private logger = new Logger();
  private utils = new Utils();
  private prisma = PrismaInstance.getInstance();
  private data = Data.getInstance();
  private pushover = new PushoverClient();
  private musicProviderFactory = MusicProviderFactory.getInstance();
  private mail = Mail.getInstance();
  private qr = new QR();
  private pdf = new PDF();
  private order = Order.getInstance();
  private analytics = AnalyticsClient.getInstance();
  private discount = new Discount();
  private cache = Cache.getInstance();
  private generatorQueue: GeneratorQueue | null = null;
  private finalCheck = FinalCheck.getInstance();
  private progress = OrderProgress.getInstance();

  private constructor() {
    this.setCron();
  }

  private getGeneratorQueue(): GeneratorQueue | null {
    if (!this.generatorQueue && process.env['REDIS_URL']) {
      this.generatorQueue = GeneratorQueue.getInstance();
    }
    return this.generatorQueue;
  }

  public static getInstance(): Generator {
    if (!Generator.instance) {
      Generator.instance = new Generator();
    }
    return Generator.instance;
  }

  private setCron() {
    const isPrimary = cluster.isPrimary;

    if (isPrimary) {
      this.utils.isMainServer().then(async (isMainServer) => {
        if (isMainServer || process.env['ENVIRONMENT'] === 'development') {
          this.setSendToPrinterCron();
        }
      });
    }
  }

  public setSendToPrinterCron() {
    // Setup printer check cron
    new CronJob(
      '0 * * * *',
      async () => {
        await this.runSendToPrinterPass();
      },
      null,
      true,
      'Europe/Amsterdam'
    );
  }

  /**
   * Run one pass of the print&bind eligibility/finalCheck/send pipeline.
   * Used by the hourly cron and by the admin "run now" trigger.
   *
   * If `paymentId` is supplied, only that payment is considered (still
   * subject to the same eligibility filters and finalCheck gate). Pass
   * `force=true` to bypass the eligibility filter for that single payment
   * (useful for re-checking a payment that's already on hold).
   */
  public async runSendToPrinterPass(
    options: { paymentId?: string; force?: boolean } = {}
  ): Promise<{
    checked: number;
    sent: number;
    held: number;
    results: Array<{
      paymentId: string;
      outcome: 'sent' | 'held' | 'send-failed' | 'skipped';
      reason?: string;
    }>;
  }> {
    const { paymentId, force = false } = options;
    const summary = {
      checked: 0,
      sent: 0,
      held: 0,
      results: [] as Array<{
        paymentId: string;
        outcome: 'sent' | 'held' | 'send-failed' | 'skipped';
        reason?: string;
      }>,
    };

    const baseWhere: any = paymentId
      ? { paymentId }
      : {
          sentToPrinter: false,
          printerHold: false,
          // Only orders with something for Print&Bind (sendToPrinter sends
          // the printnbind playlists alone).
          PaymentHasPlaylist: {
            none: {
              printerType: PRINTER_TYPE.RESELLER,
            },
            some: PRINTNBIND_PHYSICAL_LINE,
          },
          OR: [
            {
              // The customer's approval. userAgreedToPrinting is set on the
              // order as soon as one playlist is approved, so on its own it
              // sent a three-playlist order after two approvals, with the
              // third still being corrected (100010964, 2026-12-11). Every
              // Print&Bind playlist has to be approved (userConfirmedPrinting)
              // and have its PDF rebuilt since (eligableForPrinter).
              canBeSentToPrinter: true,
              userAgreedToPrinting: true,
              NOT: {
                PaymentHasPlaylist: {
                  some: {
                    ...PRINTNBIND_PHYSICAL_LINE,
                    OR: [
                      { userConfirmedPrinting: false },
                      { eligableForPrinter: false },
                    ],
                  },
                },
              },
            },
            {
              canBeSentToPrinter: true,
              canBeSentToPrinterAt: {
                lte: new Date(),
              },
            },
          ],
        };

    const payments = await this.prisma.payment.findMany({
      where: baseWhere,
      include: {
        PaymentHasPlaylist: {
          select: {
            suggestionsPending: true,
            playlistId: true,
          },
        },
      },
    });

    // Track payments dropped because the user still has open suggestions.
    // We warn the customer (us) once via Pushover when this happens — many
    // users wait out the 36h countdown thinking it auto-processes their
    // pending suggestions, but it doesn't.
    const blockedByPendingSuggestions: Array<{
      paymentId: string;
      reason: string;
    }> = [];

    let eligiblePayments: typeof payments;
    if (paymentId && force) {
      eligiblePayments = payments;
    } else {
      eligiblePayments = [];
      for (const payment of payments) {
        const hasPendingPhp = payment.PaymentHasPlaylist.some(
          (php) => php.suggestionsPending === true
        );

        let userSuggestionCount = 0;
        if (!hasPendingPhp) {
          const playlistIds = payment.PaymentHasPlaylist.map(
            (php) => php.playlistId
          );
          userSuggestionCount = await this.prisma.userSuggestion.count({
            where: { playlistId: { in: playlistIds } },
          });
        }

        if (!hasPendingPhp && userSuggestionCount === 0) {
          eligiblePayments.push(payment);
        } else {
          blockedByPendingSuggestions.push({
            paymentId: payment.paymentId,
            reason: hasPendingPhp
              ? 'PaymentHasPlaylist.suggestionsPending=true'
              : `${userSuggestionCount} unresolved UserSuggestion row(s)`,
          });
        }
      }
    }

    // Warn once per payment that's stuck on user suggestions past its window.
    if (blockedByPendingSuggestions.length > 0) {
      const stuckPaymentIds = blockedByPendingSuggestions.map(
        (b) => b.paymentId
      );
      const needWarning = await this.prisma.payment.findMany({
        where: {
          paymentId: { in: stuckPaymentIds },
          suggestionWarningSent: false,
        },
        select: {
          id: true,
          paymentId: true,
          orderId: true,
          fullname: true,
          email: true,
          locale: true,
          userId: true,
          user: { select: { hash: true } },
        },
      });

      for (const p of needWarning) {
        const blocker = blockedByPendingSuggestions.find(
          (b) => b.paymentId === p.paymentId
        );
        this.pushover.sendMessage(
          {
            title: '⏳ Order stuck on user suggestions',
            message: `Payment ${p.paymentId} (${
              p.fullname || p.email || 'unknown'
            }) cannot be sent to printer: ${
              blocker?.reason || 'open suggestions'
            }. The 36h countdown does NOT auto-resolve these — the user must accept/reject their suggestions in their dashboard.`,
            sound: 'incoming',
            priority: 0,
          },
          ''
        );
        try {
          await this.mailOpenCorrections(p);
        } catch (error) {
          this.logger.log(
            color.red.bold(
              `Could not mail open corrections for ${white.bold(
                p.paymentId
              )}: ${error}`
            )
          );
        }
        await this.prisma.payment.update({
          where: { id: p.id },
          data: {
            suggestionWarningSent: true,
            suggestionWarningSentAt: new Date(),
          },
        });
        this.logger.log(
          color.yellow.bold(
            `Pushover warning sent for stuck payment ${white.bold(
              p.paymentId
            )} (${blocker?.reason})`
          )
        );
      }
    }

    if (eligiblePayments.length === 0) {
      return summary;
    }

    this.logger.log(
      blue.bold(
        `Found ${white.bold(
          eligiblePayments.length.toString()
        )} payment(s) to run finalCheck on before sending to printer`
      )
    );

    for (const payment of eligiblePayments) {
      summary.checked++;

      try {
        const result = await this.sendToPrinter(payment.paymentId, '');
        if (result.success) {
          summary.sent++;
          summary.results.push({
            paymentId: payment.paymentId,
            outcome: 'sent',
          });
          this.logger.log(
            color.green.bold(
              `Successfully sent payment ${white.bold(
                payment.paymentId
              )} to printer`
            )
          );
        } else if (result.reason && result.reason.startsWith('finalCheck:')) {
          summary.held++;
          summary.results.push({
            paymentId: payment.paymentId,
            outcome: 'held',
            reason: result.reason,
          });
        } else {
          summary.results.push({
            paymentId: payment.paymentId,
            outcome: 'send-failed',
            reason: result.reason,
          });
          this.logger.log(
            color.red.bold(
              `sendToPrinter returned failure for ${white.bold(
                payment.paymentId
              )}: ${result.reason}`
            )
          );
        }
      } catch (error) {
        summary.results.push({
          paymentId: payment.paymentId,
          outcome: 'send-failed',
          reason: (error as Error).message,
        });
        this.logger.log(
          color.red.bold(
            `Error sending payment ${white.bold(
              payment.paymentId
            )} to printer: ${error}`
          )
        );
      }
    }

    return summary;
  }

  /**
   * Mail the customer of an order the printer pass just skipped, with a link
   * to the correction form of every playlist that holds corrections they typed
   * but never approved. Corrections that are already submitted and wait for us
   * (suggestionsPending), or that belong to somebody else, are not the
   * customer's to fix, so those send nothing.
   */
  private async mailOpenCorrections(payment: {
    id: number;
    paymentId: string;
    orderId: string;
    fullname: string | null;
    email: string;
    locale: string | null;
    userId: number;
    user: { hash: string } | null;
  }): Promise<void> {
    if (!payment.email) return;

    const locale = payment.locale || 'en';
    const playlists = await this.openCorrectionLinks(payment, locale);
    if (playlists.length === 0) return;

    await this.mail.sendOpenCorrectionsMail(
      {
        email: payment.email,
        fullname: payment.fullname,
        locale,
        orderId: payment.orderId,
      },
      playlists
    );
  }

  /**
   * The correction form links of an order's playlists that hold corrections
   * the customer typed but never approved, in `locale`. Also used by the
   * admin's "open corrections" mail preset.
   */
  public async openCorrectionLinks(
    payment: {
      id: number;
      paymentId: string;
      userId: number;
      user: { hash: string } | null;
    },
    locale: string
  ): Promise<Array<{ name: string; link: string }>> {
    if (!payment.user) return [];

    // A set given away is no longer the buyer's to correct
    const lines = await this.prisma.paymentHasPlaylist.findMany({
      where: { paymentId: payment.id, suggestionsPending: false, ownerUserId: null },
      select: {
        type: true,
        playlist: { select: { id: true, playlistId: true, name: true } },
      },
    });
    if (lines.length === 0) return [];

    const counts = await this.prisma.userSuggestion.groupBy({
      by: ['playlistId'],
      where: {
        userId: payment.userId,
        playlistId: { in: lines.map((line) => line.playlist.id) },
      },
      _count: { _all: true },
    });
    const countByPlaylist = new Map(
      counts.map((row) => [row.playlistId, row._count._all])
    );

    const seen = new Set<number>();
    const playlists: Array<{ name: string; link: string }> = [];
    for (const line of lines) {
      const count = countByPlaylist.get(line.playlist.id) ?? 0;
      if (count === 0 || seen.has(line.playlist.id)) continue;
      seen.add(line.playlist.id);
      playlists.push({
        name: line.playlist.name,
        // The last segment is the correction form's digital flag
        link: `${process.env['FRONTEND_URI']}/${locale}/usersuggestions/${
          payment.paymentId
        }/${payment.user.hash}/${line.playlist.playlistId}/${
          line.type === 'digital' ? 1 : 0
        }`,
      });
    }
    return playlists;
  }

  /**
   * Apply the consequences of a failed finalCheck:
   *  - Always: set printerHold=true (so the cron won't pick it up again)
   *           and send a Pushover alert.
   *  - User-actionable failures (hitster): also reset the
   *           "Judged" flag for the offending playlist and email the customer.
   */
  private async handleFinalCheckFailure(
    payment: any,
    check: Extract<FinalCheckResult, { ok: false }>
  ): Promise<void> {
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        printerHold: true,
        printerHoldReason: finalCheckHoldReason(check),
        // What the dashboard shows under the hold: every problem, on which
        // order line, design and side.
        printerHoldDetails: finalCheckHoldDetails(check) as any,
      },
    });

    this.pushover.sendMessage(
      {
        title: '🚨 finalCheck failed - order on hold',
        message: `Payment ${payment.paymentId} put on printer hold.\nReason: ${check.reason}\nDetails: ${check.details}`,
        sound: 'siren',
        priority: 1,
      },
      ''
    );

    this.logger.log(
      color.red.bold(
        `finalCheck failed for ${white.bold(
          payment.paymentId
        )} (${check.reason}): ${check.details}`
      )
    );

    if (!check.userActionable) return;

    if (check.paymentHasPlaylistId) {
      await this.data.resetJudgedStatus(check.paymentHasPlaylistId);
    }

    const fullPayment = await this.prisma.payment.findFirst({
      where: { id: payment.id },
      include: { user: { select: { hash: true } } },
    });

    if (
      fullPayment &&
      fullPayment.email &&
      fullPayment.user &&
      check.playlistId
    ) {
      await this.mail.sendDesignAlterMail(
        fullPayment.email,
        fullPayment.fullname || '',
        fullPayment.locale || 'en',
        fullPayment.paymentId,
        fullPayment.user.hash,
        check.playlistId,
        check.reason === 'hitster' ? 'hitster' : 'inappropriate',
        check.flaggedImages,
        check.correctionTab,
        [
          ...new Set(
            check.problems
              .map((problem) => problem.design)
              .filter((design): design is number => design !== null)
          ),
        ].sort((a, b) => a - b)
      );
    }
  }

  public async queueGenerate(
    paymentId: string,
    ip: string,
    refreshPlaylists: string,
    forceFinalize: boolean = false,
    skipMainMail: boolean = false,
    onlyProductMail: boolean = false,
    userAgent: string = '',
    onCompleteData?:
      | {
          type: 'checkPrinter';
          paymentId: string;
          clientIp: string;
          paymentHasPlaylistId?: number;
        }
      | {
          type: 'sendDigitalEmail';
          paymentId: string;
          playlistId: string;
          userHash: string;
        }
  ): Promise<string> {
    const queue = this.getGeneratorQueue();
    if (!queue) {
      this.logger.log(
        color.yellow.bold('Queue not available, processing directly')
      );
      const mollie = new Mollie();
      await this.generate(
        paymentId,
        ip,
        refreshPlaylists,
        mollie,
        forceFinalize,
        skipMainMail,
        onlyProductMail,
        userAgent
      );
      // If processing directly, execute the callback immediately
      if (onCompleteData?.type === 'checkPrinter') {
        // Set eligableForPrinter to true now that PDFs are regenerated
        if (onCompleteData.paymentHasPlaylistId) {
          await this.prisma.paymentHasPlaylist.update({
            where: { id: onCompleteData.paymentHasPlaylistId },
            data: {
              eligableForPrinter: true,
              eligableForPrinterAt: new Date(),
            },
          });
        }

        const Suggestion = (await import('./suggestion')).default;
        const suggestion = Suggestion.getInstance();
        await (suggestion as any).checkIfReadyForPrinter(
          onCompleteData.paymentId,
          onCompleteData.clientIp
        );
      }
      return 'direct';
    }

    const jobId = await queue.addGenerateJob({
      paymentId,
      ip,
      refreshPlaylists,
      forceFinalize,
      skipMainMail,
      onlyProductMail,
      userAgent,
      onCompleteData,
    });

    return jobId;
  }

  public async generate(
    paymentId: string,
    ip: string,
    refreshPlaylists: string,
    mollie: Mollie,
    forceFinalize: boolean = false,
    skipMainMail: boolean = false,
    onlyProductMail: boolean = false,
    userAgent: string = ''
  ): Promise<void> {
    this.logger.log(
      blue.bold(`Starting generation for payment: ${white.bold(paymentId)}`)
    );

    let orderType = 'digital';
    let productType = 'cards';

    const refreshPlaylistArray = refreshPlaylists.split(',');

    const paymentStatus = await mollie.checkPaymentStatus(paymentId);

    if (!paymentStatus.success) {
      this.logger.log(color.red.bold(`Payment not successful: ${paymentStatus.data?.status || 'unknown'}`));
      return;
    }

    const userId = paymentStatus.data.payment.user.userId;
    let payment = await mollie.getPayment(paymentId);

    const user = await this.data.getUserByUserId(userId);

    // Check if the user is the same as the one who made the payment
    if (user.userId !== userId) {
      this.logger.log(
        color.red.bold('User is not the same as the one who made the payment')
      );
      return;
    }

    // Whoever watches this order (the scan app's done screen) sees it start
    this.progress.report(paymentId, 'started');

    // Get all playlists associated with the payment
    const playlists = await this.data.getPlaylistsByPaymentId(paymentId);

    // Determine order type and product type
    for (const playlist of playlists) {
      if (playlist.orderType !== 'digital') {
        orderType = 'physical';
      }
      if (playlist.productType == 'giftcard') {
        productType = 'giftcard';
      }
    }

    // Generate invoice and send the main mail for cards
    if (productType == 'cards' && !skipMainMail && !onlyProductMail) {
      // Every order gets an invoice, digital or physical, personal or
      // business, except one an app store sold: the store is the seller and
      // sends the buyer its own receipt.
      const invoicePath = isStorePayment(payment.paymentMethod)
        ? ''
        : await this.order.createInvoice(payment);

      // Send confirmation email with the invoice attached
      await this.mail.sendEmail('main_' + orderType, payment, playlists, '', '', invoicePath);
    }

    // Create a random 16 character string for the QR codes directory
    const subdir = sanitizeFilename(crypto.randomBytes(8).toString('hex'));

    // Store data and generate QR codes for each playlist
    for (const [line, playlist] of playlists.entries()) {
      if (productType == 'cards') {
        this.progress.report(paymentId, 'playlist', {
          line,
          lines: playlists.length,
        });

        // Store playlist data
        await this.storePlaylistData(
          payment,
          playlist,
          refreshPlaylistArray.includes(playlist.playlistId),
          ip,
          userAgent
        );

        // Get tracks for QR generation. Pass the item explicitly so the QR links
        // point at this deck and not at another order for the same playlist.
        const dbTracks = await this.data.getTracks(
          playlist.id,
          payment.userId,
          playlist.paymentHasPlaylistId
        );

        // Generate QR codes
        await this.generateQRCodes(playlist, dbTracks, subdir, (current, total) =>
          this.progress.report(paymentId, 'qr', { current, total })
        );

        // Update analytics
        this.analytics.increaseCounter(
          'qr',
          'generated',
          playlist.numberOfTracks
        );
        if (playlist.orderType === 'digital') {
          this.analytics.increaseCounter('purchase', 'digital', 1);
        } else {
          this.analytics.increaseCounter('purchase', 'physical', 1);
          this.analytics.increaseCounter(
            'purchase',
            'cards',
            playlist.numberOfTracks
          );
        }
      }
    }

    // Clear the old PDFs (the one deletion point), only now that every
    // playlist was fetched and stored: a fetch that fails (a customer's own
    // playlist deleted after ordering, a music service that is down) throws
    // above and leaves the PDFs the customer already has. Clearing them first
    // left Angela Heisterkamp (100010088, 2026-12-07) without the PDFs of all
    // three lines once her playlist was gone from Spotify.
    this.logger.log(
      blue.bold(`Clearing old PDFs for payment: ${white.bold(paymentId)}`)
    );
    await mollie.clearPDFs(paymentId);

    // Update the payment with the QR code directory. From here on its tracks
    // are stored and their QR codes made, so a year saved on the Year check
    // page may finalize it (checkUnfinalizedPayments only looks at processed
    // orders). Set before the check below, or a year saved in between would
    // find the order neither finished nor processed and leave it waiting.
    await this.prisma.payment.update({
      where: {
        id: payment.id,
      },
      data: {
        qrSubDir: subdir,
        processedFirstTime: true,
        processedFirstTimeAt: new Date(),
      },
    });

    const allTracksChecked = await this.data.areAllTracksManuallyChecked(
      payment.paymentId
    );

    // Generate PDFs and finalize order
    if (
      productType == 'giftcard' ||
      (productType == 'cards' && allTracksChecked)
    ) {
      await this.finalizeOrder(
        payment.paymentId,
        mollie,
        forceFinalize,
        skipMainMail && !onlyProductMail
      );
    } else {
      // The PDF comes once the year check is done (POST /yearcheck)
      this.progress.report(paymentId, 'yearcheck');
    }

    let orderName = `${payment.fullname} (${payment.countrycode})`;

    let totalNumberOfTracks = 0;
    // Loop through the playlists and update the total number of tracks
    for (const playlist of playlists) {
      totalNumberOfTracks += playlist.numberOfTracks;
    }

    // An app store test purchase (App Review, TestFlight, Play license
    // testers) is paid by nobody: no turnover, and no KA-CHING.
    const storeTest = payment.storeEnvironment === 'sandbox';

    if (!storeTest) {
      this.analytics.increaseCounter(
        'finance',
        'profit',
        parseInt(payment.profit)
      );
      this.analytics.increaseCounter(
        'finance',
        'turnover',
        parseInt(payment.totalPrice)
      );
    }

    this.logger.log(
      color.green.bold(
        `Order processed successfully for payment: ${white.bold(paymentId)}`
      )
    );

    if (!skipMainMail && !storeTest) {
      let message = `${orderName} heeft ${
        payment.PaymentHasPlaylist.length
      } set(s) met in totaal ${totalNumberOfTracks} kaarten besteld voor totaal € ${payment.totalPrice
        .toString()
        .replace('.', ',')}.`;
      let title = `KA-CHING! € ${payment.profit
        .toString()
        .replace('.', ',')} verdiend!`;

      if (productType == 'giftcard') {
        message = `${orderName} heeft een cadeaubon van € ${(
          payment.totalPrice - (payment.shipping ? payment.shipping : 0)
        ).toFixed(2)} besteld.`;
      }

      // A sale in the scan app gets a Pushover of its own: its title, the
      // app (iOS or Android) and where it was paid, and the cash register
      // instead of the usual sound. An app order from before appPlatform
      // was stored, paid through Mollie, names no platform.
      const appSale = payment.channel === APP_CHANNEL;
      if (appSale) {
        const platform = appPlatformOf(payment);
        const app = platform
          ? APP_SALE_PLATFORM[platform]
          : { title: 'APP', app: 'In de app' };
        const paidBy =
          APP_SALE_PAID_BY[payment.paymentMethod] ?? APP_SALE_PAID_BY['mollie'];
        title = `📱 ${app.title}-${title}`;
        message = `${app.app}, ${paidBy}: ${message}`;
      }

      // Pushover
      this.pushover.sendMessage(
        {
          title,
          message,
          sound: appSale ? 'cashregister' : 'incoming',
        },
        ip
      );
    }
  }

  private async storePlaylistData(
    payment: any,
    playlist: any,
    refreshCache: boolean = false,
    clientIp: string = '',
    userAgent: string = ''
  ): Promise<void> {
    const serviceType = playlist.serviceType || 'spotify';

    this.logger.log(
      blue.bold(
        `Retrieving tracks for playlist: ${white.bold(playlist.playlistId)} (service: ${serviceType})`
      )
    );

    if (refreshCache) {
      this.logger.log(
        color.yellow.bold(
          `User has refreshed the playlist cache for playlist: ${white.bold(
            playlist.playlistId
          )} so we are regenerating the PDFs`
        )
      );
    }

    // Retrieve tracks using the appropriate provider via factory
    const provider = this.musicProviderFactory.getProvider(serviceType);

    // The customer may have opted out of the artist+title duplicate filter on
    // the summary page. That choice lives on payment_has_playlist so every
    // regeneration rebuilds the exact same track list they paid for — it must
    // be passed for EVERY provider, not just Spotify, or a regeneration
    // silently produces a different (shorter) set of cards than was ordered.
    const response = await provider.getTracks(playlist.playlistId, {
      cache: true,
      allowDuplicates: !!playlist.allowDuplicates,
      // Apple Music resolves the playlist against a storefront; every other
      // provider ignores this.
      storefront:
        serviceType === 'apple_music'
          ? (provider as AppleMusicProvider).getStorefrontForLocale(payment.locale)
          : undefined,
    });

    if (!response.success || !response.data) {
      throw new Error(`Failed to fetch tracks from ${serviceType}: ${response.error || 'Unknown error'}`);
    }

    const tracks = response.data.tracks;
    this.progress.report(payment.paymentId, 'songs');

    // Trim anything past the cap for this order type. orderType is only ever
    // 'digital' or 'physical' (sheets orders are stored as 'physical'), so the
    // non-digital branch covers sheets too.
    const maxCards = maxCardsFor(playlist.orderType == 'digital');
    if (tracks.length > maxCards) {
      tracks.splice(maxCards);
    }

    this.logger.log(
      blue.bold(
        `Storing ${white.bold(tracks.length)} tracks for playlist: ${white.bold(
          playlist.playlistId
        )}`
      )
    );

    // A business deck is put in a year-mixed order instead (src/trackMix.ts).
    // The seed is set once and kept, so every later regeneration, whichever
    // order triggers it, reproduces the same deck; storeTracks applies it.
    if (isBusinessDeck(playlist.printerType)) {
      await this.prisma.playlist.updateMany({
        where: { id: playlist.id, trackMixSeed: null },
        data: { trackMixSeed: crypto.randomInt(1, 2 ** 31 - 1) },
      });
    }

    // Create trackOrder map from array index to preserve playlist order
    const trackOrder = new Map<string, number>();
    tracks.forEach((track: any, index: number) => {
      trackOrder.set(track.id, index + 1);
    });
    await this.data.storeTracks(
      playlist.id,
      playlist.playlistId,
      tracks,
      trackOrder,
      serviceType,
      payment.locale || 'en',
      (current, total) =>
        this.progress.report(payment.paymentId, 'years', { current, total })
    );

    // Extract and store Apple Music storefront from track URLs
    if (serviceType === 'apple_music' && tracks.length > 0 && playlist.paymentHasPlaylistId) {
      const sampleLink = tracks[0].serviceLink || '';
      const sfMatch = sampleLink.match(/music\.apple\.com\/([a-z]{2})\//i);
      if (sfMatch) {
        const appleStoreFront = sfMatch[1].toLowerCase();
        this.logger.log(
          blue.bold(
            `Storing Apple Music storefront ${white.bold(appleStoreFront)} for php ${white.bold(playlist.paymentHasPlaylistId)}`
          )
        );
        await this.prisma.paymentHasPlaylist.update({
          where: { id: playlist.paymentHasPlaylistId },
          data: { appleStoreFront },
        });
        AppleStorefront.getInstance().setStorefront(playlist.paymentHasPlaylistId, appleStoreFront);
      }
    }

    // Trigger MusicFetch processing asynchronously (non-blocking)
    this.triggerMusicFetchForPlaylist(playlist.id);

    this.logger.log(
      blue.bold(
        `Retrieving ${white.bold(
          tracks.length
        )} tracks for playlist: ${white.bold(playlist.playlistId)}`
      )
    );
    const dbTracks = await this.data.getTracks(playlist.id);
    const paidNumberOfTracks = playlist.numberOfTracks;
    playlist.numberOfTracks = dbTracks.length;

    // payment_has_playlist.numberOfTracks is a copy of the count the BROWSER
    // sent in the cart at checkout (mollie.ts builds the PaymentHasPlaylist
    // rows straight from params.cart.items). It can disagree with the track
    // list we just stored — the customer toggling "keep duplicates", the
    // source playlist changing between add-to-cart and payment, or a stale
    // cart all cause drift. pdf.ts paginates on that column
    // (`Math.min(..., numberOfTracks) - 1`), so a stale value silently
    // truncates the PDF and the customer never receives the missing cards.
    // Persist what we actually stored so the PDF matches the real playlist.
    if (playlist.paymentHasPlaylistId && dbTracks.length !== paidNumberOfTracks) {
      this.logger.log(
        color.yellow.bold(
          `Track count drift for paymentHasPlaylist ${white.bold(
            playlist.paymentHasPlaylistId
          )}: paid for ${white.bold(paidNumberOfTracks)}, playlist holds ${white.bold(
            dbTracks.length
          )} — correcting so the PDF is complete`
        )
      );
      await this.data.updatePlaylistDetails(
        playlist.paymentHasPlaylistId,
        dbTracks.length
      );
    }
  }

  /**
   * Trigger MusicFetch processing for a playlist asynchronously
   * This runs in the background and doesn't block playlist generation
   */
  private triggerMusicFetchForPlaylist(playlistId: number): void {
    if (!process.env['MUSICFETCH_API_KEY']) {
      return; // Skip if API key not configured
    }

    // Import and run asynchronously without blocking
    import('./musicfetch')
      .then((module) => {
        const musicFetch = module.default.getInstance();
        // Process in background without waiting
        musicFetch.processPlaylistTracks(playlistId).catch((error) => {
          this.logger.log(
            color.red.bold(
              `Error processing MusicFetch for playlist ${playlistId}: ${error}`
            )
          );
        });
      })
      .catch((error) => {
        this.logger.log(
          color.red.bold(`Error loading MusicFetch module: ${error}`)
        );
      });
  }

  private async generateQRCodes(
    playlist: any,
    dbTracks: any[],
    subdir: string,
    onProgress?: (current: number, total: number) => void
  ): Promise<void> {
    this.logger.log(
      blue.bold(
        `Creating QR codes for ${white.bold(
          dbTracks.length
        )} tracks for playlist: ${white.bold(playlist.playlistId)}`
      )
    );

    // Per playlist item, never the payment-wide subdir: the filenames are
    // Spotify track ids, so two decks in one order that share a song would
    // otherwise overwrite each other's QR codes. See qrPaths.ts.
    const outputDir = `${process.env['PUBLIC_DIR']}/qr/${qrSubDirForItem(
      subdir,
      playlist.paymentHasPlaylistId
    )}`;
    await this.utils.createDir(outputDir);

    // Alternating designs: card i takes design i % n, QR colour and centre
    // logo included. dbTracks is in deck order (data.getTracks), the same
    // order the PDF route numbers its cards in. One design is the row itself.
    const designs = deckDesigns(
      playlist,
      await getExtraDesigns(playlist.paymentHasPlaylistId, this.prisma)
    );
    const qrLogoOptions = designs.map((design) => qrLogoOptionsFor(design, this.logger));
    const designOf = (index: number) =>
      designIndexForCard(designs.length, index);
    const drawLogo = async (outputPath: string, link: string, index: number) => {
      const options = qrLogoOptions[designOf(index)];
      if (!options) return;
      await applyQrLogo(outputPath, link, options, this.logger);
    };

    onProgress?.(0, dbTracks.length);
    if (process.env['ENVIRONMENT'] === 'development') {
      // Use old method in series
      for (const [index, track] of dbTracks.entries()) {
        const link = `${process.env['API_URI']}/qr2/${track.id}/${track.paymentHasPlaylistId}`;
        const outputPath = `${outputDir}/${track.trackId}.png`;
        await this.qr.generateQR(link, outputPath, designs[designOf(index)].qrColor);
        await drawLogo(outputPath, link, index);
        onProgress?.(index + 1, dbTracks.length);
      }
    } else {
      // Use new method in parallel batches of 25
      const batchSize = 25;
      for (let i = 0; i < dbTracks.length; i += batchSize) {
        const batch = dbTracks.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (track: any, offset: number) => {
            const index = i + offset;
            const link = `${process.env['API_URI']}/qr2/${track.id}/${track.paymentHasPlaylistId}`;
            const outputPath = `${outputDir}/${track.trackId}.png`;
            await this.qr.generateQRLambda(
              link,
              outputPath,
              designs[designOf(index)].qrColor
            );
            await drawLogo(outputPath, link, index);
          })
        );
        onProgress?.(i + batch.length, dbTracks.length);
      }
    }
  }

  /**
   * Make sure every card of one order line has its QR code on disk before
   * anything renders it, and return whether any had to be made.
   *
   * QR codes are only made by generate() and regenerateDigitalLine(). A
   * customer's playlist reload stores new tracks and nothing else, and the
   * card templates point at `qr/<dir>/<trackId>.png` with no fallback, so a
   * PDF rebuilt afterwards (the printer pass, finalizeOrder from "regenerate
   * and mail") printed those cards without a QR code. finalCheck reads only
   * the first card of each design and the page count still matched, so
   * nothing held it: order 100009458 was a printer pass away from that on
   * 2026-10-27.
   *
   * When one is missing the whole line is made again, not just the gap: a
   * card's QR colour and logo follow its place in the deck, and a reload can
   * move cards. The Lambda swallows its own errors, so the files are checked
   * again afterwards and a gap that is still there is an error.
   */
  private async ensureQrCodes(payment: any, playlist: any): Promise<boolean> {
    if (!payment.qrSubDir || playlist.productType === 'giftcard') {
      return false;
    }

    const dbTracks = await this.data.getTracks(
      playlist.id,
      payment.userId,
      playlist.paymentHasPlaylistId
    );
    const missing = await this.missingQrCodes(payment.qrSubDir, playlist, dbTracks);
    if (missing.length === 0) {
      return false;
    }

    this.logger.log(
      color.yellow.bold(
        `${white.bold(String(missing.length))} of ${white.bold(
          String(dbTracks.length)
        )} QR codes missing for line ${white.bold(
          String(playlist.paymentHasPlaylistId)
        )} of payment ${white.bold(payment.paymentId)}, making them`
      )
    );
    await this.generateQRCodes(playlist, dbTracks, payment.qrSubDir);

    const stillMissing = await this.missingQrCodes(payment.qrSubDir, playlist, dbTracks);
    if (stillMissing.length > 0) {
      throw new Error(
        `${stillMissing.length} QR codes of line ${playlist.paymentHasPlaylistId} of payment ${payment.paymentId} could not be made (first: ${stillMissing[0]})`
      );
    }
    return true;
  }

  /** Track ids of the line's cards whose QR code is not on disk. */
  private async missingQrCodes(
    baseSubDir: string,
    playlist: any,
    dbTracks: any[]
  ): Promise<string[]> {
    const dir = await resolveQrSubDir(baseSubDir, playlist.paymentHasPlaylistId);
    const missing: string[] = [];
    for (const track of dbTracks) {
      try {
        await fs.access(`${process.env['PUBLIC_DIR']}/qr/${dir}/${track.trackId}.png`);
      } catch {
        missing.push(String(track.trackId));
      }
    }
    return missing;
  }

  /**
   * ensureQrCodes for one line, by ids, for a playlist reload. An order that
   * was never generated has no QR directory yet and is left alone: generate()
   * makes them all.
   */
  public async ensureLineQrCodes(
    paymentId: string,
    paymentHasPlaylistId: number,
    mollie: Mollie = new Mollie()
  ): Promise<boolean> {
    const payment = await mollie.getPayment(paymentId);
    const playlists = await this.data.getPlaylistsByPaymentId(paymentId);
    const playlist = playlists.find(
      (line: any) => line.paymentHasPlaylistId === paymentHasPlaylistId
    );
    if (!payment || !playlist) {
      return false;
    }
    return this.ensureQrCodes(payment, playlist);
  }

  public async finalizeOrder(
    paymentId: string,
    mollie: Mollie,
    forceFinalize: boolean = false,
    skipMail: boolean = false
  ): Promise<ApiResult> {
    // Try to acquire a lock for this payment
    const lockAcquired = await this.cache.acquireLock(
      `finalizeOrder:${paymentId}`
    );
    if (!lockAcquired) {
      this.logger.log(
        color.yellow.bold(
          'Order finalization already in progress for payment: ' +
            color.white.bold(paymentId)
        )
      );
      return {
        success: false,
        error: 'Order finalization already in progress',
      };
    }

    try {
      const payment = await mollie.getPayment(paymentId);

      if (
        !payment.finalized ||
        forceFinalize ||
        process.env['ENVIRONMENT'] === 'development'
      ) {
        const playlists = await this.data.getPlaylistsByPaymentId(
          payment.paymentId
        );

        // generate() names the QR code directory once the codes are made. A
        // cards order without one is still being generated: its PDFs would
        // point at QR codes that do not exist, and the mail would go out
        // with them. Its own generation finalizes it.
        if (
          !payment.qrSubDir &&
          playlists.some((playlist: any) => playlist.productType !== 'giftcard')
        ) {
          this.logger.log(
            color.red.bold(
              `Not finalizing payment ${white.bold(
                paymentId
              )}: its QR codes have not been made yet`
            )
          );
          return {
            success: false,
            error: 'QR codes not made yet',
          };
        }

        // update payment finalized
        await this.prisma.payment.update({
          where: {
            id: payment.id,
          },
          data: {
            finalized: true,
            finalizedAt: new Date(),
          },
        });

        this.progress.report(paymentId, 'pdf');

        const physicalPlaylists = [];
        const emailedPlaylistIds = new Set<number>();
        // The first digital line's PDF, for whoever watches the order
        let downloadUrl: string | undefined;

        for (const playlist of playlists) {
          if (playlist.productType === 'giftcard') {
            await this.finalizeGiftcardOrder(
              payment,
              playlist,
              physicalPlaylists
            );
            continue;
          }

          // Backward compatibility: Ensure payment_has_playlist_item records exist
          let items = await this.prisma.paymentHasPlaylistItem.findMany({
            where: {
              paymentHasPlaylistId: playlist.paymentHasPlaylistId,
            },
            orderBy: {
              index: 'asc',
            },
          });

          // If no items exist, create them based on the amount field
          if (items.length === 0) {
            const amount = playlist.amount || 1;
            const itemsToCreate = [];

            for (let i = 1; i <= amount; i++) {
              itemsToCreate.push({
                paymentHasPlaylistId: playlist.paymentHasPlaylistId,
                index: i,
              });
            }

            await this.prisma.paymentHasPlaylistItem.createMany({
              data: itemsToCreate,
            });

            // Fetch the newly created items
            items = await this.prisma.paymentHasPlaylistItem.findMany({
              where: {
                paymentHasPlaylistId: playlist.paymentHasPlaylistId,
              },
              orderBy: {
                index: 'asc',
              },
            });
          }

          const eco = playlist.eco == 1;
          const digitalTemplate = this.digitalTemplateFor(playlist, payment);

          // An admin-chosen order template (see forcedPrinterTemplate).
          const printerTemplate = printerTemplateFor(playlist.orderTemplate, playlist.printerType);

          // Generate PDFs for each item
          let firstPrinterFilename = '';
          let firstDigitalFilename = '';

          // After generate() they are all there; after a playlist reload the
          // new cards have none yet
          await this.ensureQrCodes(payment, playlist);

          const qrSubDir = await resolveQrSubDir(
            payment.qrSubDir,
            playlist.paymentHasPlaylistId
          );

          for (const item of items) {
            const filename = this.linePdfFilename(payment, playlist, 'printer', item.index);
            const filenameDigital = this.linePdfFilename(payment, playlist, 'digital', item.index);

            const [generatedFilenameDigital, generatedFilename] =
              await Promise.all([
                this.pdf.generatePDF(
                  filenameDigital,
                  playlist,
                  payment,
                  digitalTemplate,
                  qrSubDir,
                  eco,
                  playlist.printerType || DEFAULT_PRINTER_TYPE,
                  item.index
                ),
                playlist.orderType == 'physical'
                  ? this.pdf.generatePDF(
                      filename,
                      playlist,
                      payment,
                      playlist.subType == 'sheets'
                        ? 'printer_sheets'
                        : printerTemplate,
                      qrSubDir,
                      false,
                      playlist.printerType || DEFAULT_PRINTER_TYPE,
                      item.index,
                      playlist.addHowToCard || false
                    )
                  : Promise.resolve(''),
              ]);

            // Update item with filenames
            await this.prisma.paymentHasPlaylistItem.update({
              where: {
                id: item.id,
              },
              data: {
                filename: generatedFilename,
                filenameDigital: generatedFilenameDigital,
              },
            });

            // Store first filenames for parent record (backward compatibility)
            if (item.index === 1) {
              firstPrinterFilename = generatedFilename;
              firstDigitalFilename = generatedFilenameDigital;
            }

            if (playlist.orderType == 'physical') {
              physicalPlaylists.push({
                playlist,
                filename: generatedFilename,
                item: item,
              });
            }
          }

          // Record what these PDFs were built from, so sendToPrinter can tell
          // later whether the files on disk still match the live design. See
          // src/printFingerprint.ts for why a hash rather than a timestamp.
          const fingerprint = await this.computePrintFingerprintFor(playlist);

          // Update parent record with first item's filenames (backward compatibility)
          await this.prisma.paymentHasPlaylist.update({
            where: {
              id: playlist.paymentHasPlaylistId,
            },
            data: {
              filename: firstPrinterFilename,
              filenameDigital: firstDigitalFilename,
              pdfFingerprint: fingerprint,
            },
          });

          // Generate box insert PDF if box is enabled
          if (playlist.boxEnabled && playlist.boxQuantity > 0) {
            await this.generateBoxInsertPdf(
              playlist.paymentHasPlaylistId,
              payment.paymentId
            );
          }

          if (playlist.orderType == 'digital' && !downloadUrl && payment.user?.hash) {
            // The link the digital mail carries
            downloadUrl = `${process.env['API_URI']}/download/${payment.paymentId}/${payment.user.hash}/${playlist.playlistId}/digital`;
          }

          if (playlist.orderType == 'digital' && !skipMail) {
            // Only send email if this playlist hasn't been emailed yet
            if (!emailedPlaylistIds.has(playlist.id)) {
              this.progress.report(paymentId, 'mail');
              // If bingo is enabled, link to My Account where users can create their own bingo cards
              const bingoDownloadUrl = playlist.gamesEnabled
                ? `${process.env['FRONTEND_URI']}/${payment.locale}/my-account`
                : undefined;

              await this.mail.sendEmail(
                'digital',
                payment,
                [playlist],
                firstPrinterFilename,
                firstDigitalFilename,
                '',
                bingoDownloadUrl
              );
              emailedPlaylistIds.add(playlist.id);
            }
          }
        }

        // TODO: Implement API
        if (physicalPlaylists.length > 0) {
          // 36 real hours: setHours() counts the local clock, which made the
          // window 35 or 37 hours around a daylight saving change
          const sendToPrinterAt = new Date(Date.now() + 36 * 3600 * 1000);
          await this.prisma.payment.update({
            where: {
              id: payment.id,
            },
            data: {
              canBeSentToPrinter: true,
              canBeSentToPrinterAt: sendToPrinterAt,
            },
          });

          // Loop over the physical playlists and send finalized mail
          if (!skipMail) {
            // Deduplicate playlists to send only one email per unique playlist (not per copy)
            const uniquePhysicalPlaylists = new Map();
            for (const playlistItem of physicalPlaylists) {
              if (!uniquePhysicalPlaylists.has(playlistItem.playlist.id)) {
                uniquePhysicalPlaylists.set(playlistItem.playlist.id, playlistItem);
              }
            }

            for (const playlistItem of uniquePhysicalPlaylists.values()) {
              const playlist = playlistItem.playlist;
              this.mail.sendFinalizedMail(
                payment,
                `${process.env['FRONTEND_URI']}/${payment.locale}/usersuggestions/${payment.paymentId}/${payment.user.hash}/${playlist.playlistId}/0`,
                playlist
              );
            }
          }
        }

        this.logger.log(
          color.green.bold(
            `Order finalized for payment: ${white.bold(paymentId)}`
          )
        );
        this.progress.report(paymentId, 'done', { downloadUrl });

        return {
          success: true,
        };
      } else {
        this.logger.log(
          color.yellow.bold(
            'Order already finalized for payment: ' +
              color.white.bold(paymentId)
          )
        );
        return {
          success: false,
          error: 'Order already finalized',
        };
      }
    } finally {
      // Always release the lock when done
      await this.cache.releaseLock(`finalizeOrder:${paymentId}`);
    }
  }

  /** Template of a line's digital PDF: one or both sides, US Letter for US customers. */
  private digitalTemplateFor(playlist: any, payment: any): string {
    const template = playlist.doubleSided == 1 ? 'digital_double' : 'digital';
    return payment.countrycode === 'US' ? `${template}_us` : template;
  }

  /**
   * File name of an order line's PDF for card set `index` (1-based): payment,
   * playlist, kind of file, cards or sheets, and eco.
   */
  private linePdfFilename(
    payment: any,
    playlist: any,
    kind: 'printer' | 'digital',
    index: number
  ): string {
    const hash = (
      payment.paymentId +
      '_' +
      playlist.id +
      '_' +
      playlist.name.replace(/ /g, '_')
    )
      .replace(/[^a-zA-Z0-9_]/g, '') // Keep underscores
      .toLowerCase();
    const productType = playlist.subType === 'sheets' ? '_sheets' : '_cards';
    const eco = playlist.eco == 1 ? '_eco' : '';
    return sanitizeFilename(
      `${hash}_${kind}${productType}${eco}_${index}.pdf`.replace(/ /g, '_')
    ).toLowerCase();
  }

  /**
   * Queue regenerateDigitalLine for a design the customer changed in their
   * account (or the toolkit's rebuild-digital, src/digitalLineRebuild.ts).
   * Without a queue it runs in the background here. Returns the job id, null
   * without a queue.
   */
  public async queueDigitalRedesign(
    paymentId: string,
    paymentHasPlaylistId: number
  ): Promise<string | null> {
    const queue = this.getGeneratorQueue();
    if (!queue) {
      this.regenerateDigitalLine(paymentId, paymentHasPlaylistId).catch((error) => {
        this.logger.log(
          color.red.bold(
            `Rebuilding digital line ${white.bold(
              String(paymentHasPlaylistId)
            )} of payment ${white.bold(paymentId)} failed: ${white.bold(String(error))}`
          )
        );
      });
      return null;
    }
    return (await queue.addDigitalRedesignJob(paymentId, paymentHasPlaylistId)) || null;
  }

  /**
   * Rebuild the QR codes and digital PDF of one digital order line from what
   * is stored, then send the customer the usual digital mail with the new
   * download. For a card design changed in the customer's account, which can
   * be months after the order.
   *
   * Deliberately not generate(): that deletes every PDF of the payment first,
   * fetches the playlist from the music service again (it may have changed or
   * gone since) and finalizes every line, the physical ones included. Here the
   * stored track list is used, no other line is touched, and the old PDF is
   * only replaced once the new one is written.
   */
  public async regenerateDigitalLine(
    paymentId: string,
    paymentHasPlaylistId: number,
    mollie: Mollie = new Mollie()
  ): Promise<void> {
    // finalizeOrder's lock: both write this payment's PDFs. A redesign saved
    // while another is rendering waits for it and then renders the newest.
    const lockKey = `finalizeOrder:${paymentId}`;
    const giveUpAt = Date.now() + 10 * 60 * 1000;
    while (!(await this.cache.acquireLock(lockKey, 900))) {
      if (Date.now() > giveUpAt) {
        throw new Error(
          `PDFs of payment ${paymentId} have been generating for over 10 minutes`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }

    try {
      const payment = await mollie.getPayment(paymentId);
      const playlists = await this.data.getPlaylistsByPaymentId(paymentId);
      const playlist = playlists.find(
        (line: any) => line.paymentHasPlaylistId === paymentHasPlaylistId
      );
      if (!payment || !playlist || playlist.orderType !== 'digital') {
        throw new Error(
          `Payment ${paymentId} has no digital line ${paymentHasPlaylistId}`
        );
      }
      // Never a new directory: every other line of the order reads its QR
      // codes from this one
      if (!payment.qrSubDir) {
        throw new Error(`Payment ${paymentId} has no QR code directory`);
      }

      this.logger.log(
        blue.bold(
          `Rebuilding the digital cards of ${white.bold(
            playlist.name
          )} for payment ${white.bold(paymentId)} after a design change`
        )
      );

      // The QR codes carry the design's QR colour and centre logo
      const dbTracks = await this.data.getTracks(
        playlist.id,
        payment.userId,
        paymentHasPlaylistId
      );
      await this.generateQRCodes(playlist, dbTracks, payment.qrSubDir);
      const qrSubDir = await resolveQrSubDir(
        payment.qrSubDir,
        paymentHasPlaylistId
      );

      // Lines from before card sets had rows of their own are one set
      const items = await this.prisma.paymentHasPlaylistItem.findMany({
        where: { paymentHasPlaylistId },
        orderBy: { index: 'asc' },
      });
      const line = await this.prisma.paymentHasPlaylist.findUnique({
        where: { id: paymentHasPlaylistId },
        select: { filenameDigital: true },
      });
      const sets: { id: number | null; index: number; filenameDigital: string | null }[] =
        items.length > 0
          ? items
          : [{ id: null, index: 1, filenameDigital: line?.filenameDigital ?? null }];

      const template = this.digitalTemplateFor(playlist, payment);
      const replaced: string[] = [];
      let firstFilename = '';
      for (const set of sets) {
        // Eco or a renamed playlist changes the name
        const filename = await this.pdf.generatePDF(
          this.linePdfFilename(payment, playlist, 'digital', set.index),
          playlist,
          payment,
          template,
          qrSubDir,
          playlist.eco == 1,
          playlist.printerType || DEFAULT_PRINTER_TYPE,
          set.index
        );
        if (set.filenameDigital && set.filenameDigital !== filename) {
          replaced.push(set.filenameDigital);
        }
        if (set.id !== null) {
          await this.prisma.paymentHasPlaylistItem.update({
            where: { id: set.id },
            data: { filenameDigital: filename },
          });
        }
        if (set.index === 1) {
          firstFilename = filename;
        }
      }
      if (firstFilename) {
        await this.prisma.paymentHasPlaylist.update({
          where: { id: paymentHasPlaylistId },
          data: { filenameDigital: firstFilename },
        });
      }
      for (const filename of replaced) {
        await fs
          .unlink(`${process.env['PUBLIC_DIR']}/pdf/${filename}`)
          .catch(() => undefined);
      }

      const bingoDownloadUrl = playlist.gamesEnabled
        ? `${process.env['FRONTEND_URI']}/${payment.locale}/my-account`
        : undefined;
      await this.mail.sendEmail(
        'digital',
        payment,
        [playlist],
        '',
        firstFilename,
        '',
        bingoDownloadUrl
      );

      this.logger.log(
        color.green.bold(
          `Mailed the new digital cards of ${white.bold(
            playlist.name
          )} for payment ${white.bold(paymentId)}`
        )
      );
    } finally {
      await this.cache.releaseLock(lockKey);
    }
  }

  /**
   * Sync track counts before validation - updates playlist.numberOfTracks and
   * payment_has_playlist.numberOfTracks if the actual track count is lower
   */
  private async syncTrackCounts(
    physicalPlaylists: Array<{ playlist: any; filename: string }>
  ): Promise<void> {
    for (const physicalPlaylist of physicalPlaylists) {
      const { playlist } = physicalPlaylist;

      // Count actual tracks in playlist_has_tracks table
      const actualTrackCount = await this.prisma.playlistHasTrack.count({
        where: { playlistId: playlist.id },
      });

      // Check if actual count is less than stored counts
      if (
        actualTrackCount < playlist.numberOfTracks ||
        actualTrackCount < playlist.paymentHasPlaylistNumberOfTracks
      ) {
        this.logger.log(
          color.yellow.bold(
            `Track count mismatch for playlist ${white.bold(
              playlist.name
            )}: stored=${white.bold(
              playlist.numberOfTracks.toString()
            )}, payment_has_playlist=${white.bold(
              (playlist.paymentHasPlaylistNumberOfTracks || 0).toString()
            )}, actual=${white.bold(actualTrackCount.toString())}. Updating...`
          )
        );

        // Update playlist.numberOfTracks
        await this.prisma.playlist.update({
          where: { id: playlist.id },
          data: { numberOfTracks: actualTrackCount },
        });

        // Update payment_has_playlist.numberOfTracks
        if (playlist.paymentHasPlaylistId) {
          await this.prisma.paymentHasPlaylist.update({
            where: { id: playlist.paymentHasPlaylistId },
            data: { numberOfTracks: actualTrackCount },
          });
        }

        // Update the local playlist object for subsequent validation
        playlist.numberOfTracks = actualTrackCount;
        playlist.paymentHasPlaylistNumberOfTracks = actualTrackCount;

        this.logger.log(
          color.green.bold(
            `Updated track counts for playlist ${white.bold(
              playlist.name
            )} to ${white.bold(actualTrackCount.toString())}`
          )
        );
      }
    }
  }

  private async validatePDFPageCounts(
    physicalPlaylists: Array<{ playlist: any; filename: string }>
  ): Promise<{ isValid: boolean; errors: string[] }> {
    // Sync track counts before validation
    await this.syncTrackCounts(physicalPlaylists);

    const validationErrors: string[] = [];

    for (const physicalPlaylist of physicalPlaylists) {
      const { playlist, filename } = physicalPlaylist;
      const pdfPath = `${process.env['PUBLIC_DIR']}/pdf/${filename}`;

      try {
        // Count pages in the physical PDF
        const pageCount = await this.pdf.countPDFPages(pdfPath);

        // Get actual track count for this playlist
        const actualTracks = playlist.numberOfTracks;

        // Calculate expected pages based on format
        let expectedPages: number;
        let formatType: string;

        if (playlist.subType === 'sheets') {
          // Sheets format: 12 cards processed per iteration (6 cards per page, 3x2 layout)
          // Each iteration creates 2 pages: one for fronts, one for backs
          // Example: 25 tracks = Math.ceil(25/12) = 3 iterations = 6 pages
          expectedPages = Math.ceil(actualTracks / 12) * 2;
          formatType = 'sheets';
        } else {
          // Cards format: 1 card per page, 2 pages per track (front and back)
          expectedPages = actualTracks * 2;
          formatType = 'cards';
        }

        // Accept if page count matches expected pages OR if it's odd and one higher than expected
        const isAcceptable =
          pageCount === expectedPages ||
          (pageCount % 2 === 1 && pageCount === expectedPages + 1);

        if (!isAcceptable) {
          const errorMessage = `PDF validation failed for playlist ${white.bold(
            playlist.name
          )} (${white.bold(
            playlist.playlistId
          )}) [${formatType}]: Expected ${white.bold(
            expectedPages.toString()
          )} pages for ${white.bold(
            actualTracks.toString()
          )} tracks but PDF has ${white.bold(pageCount.toString())} pages`;
          validationErrors.push(errorMessage);
          this.logger.log(color.red.bold(errorMessage));
        } else {
          this.logger.log(
            color.green.bold(
              `PDF validation passed for playlist ${white.bold(
                playlist.name
              )} [${formatType}]: ${white.bold(
                actualTracks.toString()
              )} tracks, ${white.bold(pageCount.toString())} pages`
            )
          );
        }
      } catch (error) {
        // Check if the error is a file not found error (ENOENT)
        const isFileNotFound =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'ENOENT';

        if (isFileNotFound) {
          const errorMessage = `PDF file not found for playlist ${white.bold(
            playlist.name
          )} (${white.bold(playlist.playlistId)}): ${pdfPath}`;
          validationErrors.push(errorMessage);
          this.logger.log(color.red.bold(errorMessage));
        } else {
          const errorMessage = `Failed to validate PDF for playlist ${white.bold(
            playlist.name
          )} (${white.bold(playlist.playlistId)}): ${error}`;
          validationErrors.push(errorMessage);
          this.logger.log(color.red.bold(errorMessage));
        }
      }
    }

    return {
      isValid: validationErrors.length === 0,
      errors: validationErrors,
    };
  }

  /**
   * The dashboard's "Send to printer": reset the print status, then send,
   * skipping the final check. An order with nothing for Print&Bind (Schneiders,
   * Tromp) is refused first: sendToPrinter refuses it too, but only after
   * setupForPrinter has cleared its status and tracking link.
   */
  public async sendToPrinterFromAdmin(
    paymentId: string,
    clientIp: string,
    inlayOnly: boolean
  ): Promise<{ success: boolean; reason?: string }> {
    const printnbindLines = await this.prisma.paymentHasPlaylist.count({
      where: { payment: { paymentId }, ...PRINTNBIND_PHYSICAL_LINE },
    });
    if (printnbindLines === 0) {
      return { success: false, reason: 'No Print&Bind playlists' };
    }

    await this.setupForPrinter(paymentId);
    return this.sendToPrinter(paymentId, clientIp, true, true, inlayOnly);
  }

  public async setupForPrinter(paymentId: string): Promise<void> {
    this.logger.log(
      blue.bold(
        `Setting up payment ${white.bold(paymentId)} for printer submission`
      )
    );

    // A reprint of an order that already shipped: its print cost moves to
    // extraPrintCost and its shipment's tracking state is cleared, so the
    // tracking poll follows the new order (src/printers/printerResend.ts).
    // Guarded on the row as read, so a double click books the cost once.
    const previous = await this.prisma.payment.findFirst({
      where: { paymentId },
      select: { printApiOrderId: true, printApiShipped: true, printApiPrice: true },
    });
    const resend = shippedOrderResend(previous);
    if (previous && resend) {
      const { count } = await this.prisma.payment.updateMany({
        where: {
          paymentId,
          printApiShipped: true,
          printApiOrderId: previous.printApiOrderId,
        },
        data: resend,
      });
      if (count > 0) {
        this.logger.log(
          blue.bold(
            `Payment ${white.bold(paymentId)} is reprinted after shipped order ${white.bold(
              previous.printApiOrderId
            )}: its print cost ${white.bold(
              (Number(previous.printApiPrice) || 0).toFixed(2)
            )} moved to extraPrintCost, tracking state cleared`
          )
        );
      }
    }

    await this.prisma.payment.update({
      where: {
        paymentId,
      },
      data: {
        printApiStatus: 'Submitted',
        printApiTrackingLink: null,
        // A new printer order starts without the old one's waiting state
        printApiWaitingAt: null,
        printApiWaitingDetail: null,
      },
    });

    this.logger.log(
      color.green.bold(
        `Payment ${white.bold(
          paymentId
        )} set up for printer - status reset to Submitted, tracking link cleared`
      )
    );
  }

  /**
   * Fingerprint of the current design + track content for one playlist in one
   * order. Tracks come from `data.getTracks`, which already folds per-order
   * corrections in, so this reflects what would be printed right now.
   */
  private async computePrintFingerprintFor(playlist: any): Promise<string> {
    const tracks = await this.data.getTracks(
      playlist.id,
      0,
      playlist.paymentHasPlaylistId
    );
    const extraDesigns = await getExtraDesigns(
      playlist.paymentHasPlaylistId,
      this.prisma
    );
    return computePrintFingerprint(playlist, tracks || [], extraDesigns);
  }

  /**
   * Rebuild the printer PDFs for any physical playlist whose files on disk no
   * longer match the live design, or whose cards were missing QR codes (see
   * ensureQrCodes), and return the refreshed filenames.
   *
   * Runs *before* validation and finalCheck rather than after, so the pages
   * that get counted, the pages the vision check inspects and the bytes the
   * print API receives are all the same file. Regenerating after the check
   * would ship an artifact nothing had verified, which is the whole thing
   * finalCheck exists to prevent: it rasterises the stored PDF and compares it
   * against a fresh render precisely to catch this drift.
   *
   * This calls `pdf.generatePDF` directly rather than `generate()`. That is
   * deliberate: `generate()` goes through the queue and fires the
   * `checkPrinter` completion callback, which ends in `sendToPrinter` again, so
   * using it here would make this method re-enter itself. Going straight to the
   * PDF layer means no queue, no customer email and no callback.
   */
  private async regenerateStalePrinterPdfs(
    payment: any,
    playlists: any[]
  ): Promise<void> {
    for (const playlist of playlists) {
      if (playlist.orderType !== 'physical') continue;

      // A PDF rendered while QR codes were missing has blank cards whatever
      // its fingerprint says, so making any means rendering it again
      const madeQrCodes = await this.ensureQrCodes(payment, playlist);

      const current = await this.computePrintFingerprintFor(playlist);
      const stored = await this.prisma.paymentHasPlaylist.findUnique({
        where: { id: playlist.paymentHasPlaylistId },
        select: { pdfFingerprint: true },
      });

      if (!madeQrCodes && stored?.pdfFingerprint && stored.pdfFingerprint === current) {
        // Up to date, but a set added since (the toolkit's `order sets`) still needs its files
        await this.makeMissingSetPdfs(payment, playlist);
        continue;
      }

      this.logger.log(
        color.yellow.bold(
          `[${white.bold('printer')}] PDF for ${white.bold(
            payment.paymentId
          )} playlist ${white.bold(String(playlist.paymentHasPlaylistId))} ${
            madeQrCodes
              ? 'was missing QR codes'
              : stored?.pdfFingerprint
                ? 'is stale'
                : 'is unfingerprinted'
          }, regenerating before verification`
        )
      );

      const items = await this.prisma.paymentHasPlaylistItem.findMany({
        where: { paymentHasPlaylistId: playlist.paymentHasPlaylistId },
        orderBy: { index: 'asc' },
      });

      const qrSubDir = await resolveQrSubDir(
        payment.qrSubDir,
        playlist.paymentHasPlaylistId
      );

      const printerTemplate = printerTemplateFor(playlist.orderTemplate, playlist.printerType);

      for (const item of items) {
        // Reuse the stored filename so the print API and every existing
        // reference keep pointing at the same path; only the bytes change.
        if (!item.filename) continue;

        const regenerated = await this.pdf.generatePDF(
          item.filename,
          playlist,
          payment,
          playlist.subType === 'sheets' ? 'printer_sheets' : printerTemplate,
          qrSubDir,
          false,
          playlist.printerType || DEFAULT_PRINTER_TYPE,
          item.index,
          playlist.addHowToCard || false
        );

        if (regenerated) {
          await this.prisma.paymentHasPlaylistItem.update({
            where: { id: item.id },
            data: { filename: regenerated },
          });
        }
      }

      // The loop above only rebuilds files that exist; a set added since gets its own now, in the current design
      await this.makeMissingSetPdfs(payment, playlist);

      await this.prisma.paymentHasPlaylist.update({
        where: { id: playlist.paymentHasPlaylistId },
        data: { pdfFingerprint: current },
      });
    }
  }

  /**
   * The printer and digital PDF of every set of a line that has none yet: an item row added after generation,
   * when the toolkit raised the line's number of sets (`POST /admin/toolkit/order-line/:lineId/sets`,
   * src/orderLineSets.ts). generate() only makes item rows when a line has none, and the stale rebuild above
   * skips items without a file, so without this a second set went to Print&Bind as `/public/pdf/null`.
   * A set whose printer PDF cannot be made throws: the send holds the order rather than print without it.
   */
  private async makeMissingSetPdfs(payment: any, playlist: any): Promise<number> {
    const missing = (
      await this.prisma.paymentHasPlaylistItem.findMany({
        where: {
          paymentHasPlaylistId: playlist.paymentHasPlaylistId,
          OR: [{ filename: null }, { filename: '' }],
        },
        orderBy: { index: 'asc' },
      })
    ).filter((item) => !item.filename);
    if (!missing.length) return 0;

    const qrSubDir = await resolveQrSubDir(payment.qrSubDir, playlist.paymentHasPlaylistId);
    const printerTemplate = printerTemplateFor(playlist.orderTemplate, playlist.printerType);
    const digitalTemplate = this.digitalTemplateFor(playlist, payment);
    const printerType = playlist.printerType || DEFAULT_PRINTER_TYPE;

    for (const item of missing) {
      this.logger.log(
        color.yellow.bold(
          `[${white.bold('printer')}] set ${white.bold(String(item.index))} of playlist ${white.bold(
            String(playlist.paymentHasPlaylistId)
          )} (${white.bold(payment.paymentId)}) has no PDF yet, making it`
        )
      );
      const [digital, printer] = await Promise.all([
        this.pdf.generatePDF(
          this.linePdfFilename(payment, playlist, 'digital', item.index),
          playlist,
          payment,
          digitalTemplate,
          qrSubDir,
          playlist.eco == 1,
          printerType,
          item.index
        ),
        this.pdf.generatePDF(
          this.linePdfFilename(payment, playlist, 'printer', item.index),
          playlist,
          payment,
          playlist.subType == 'sheets' ? 'printer_sheets' : printerTemplate,
          qrSubDir,
          false,
          printerType,
          item.index,
          playlist.addHowToCard || false
        ),
      ]);
      if (!printer) {
        throw new Error(`no printer PDF for set ${item.index} of playlist ${playlist.paymentHasPlaylistId}`);
      }
      await this.prisma.paymentHasPlaylistItem.update({
        where: { id: item.id },
        data: { filename: printer, filenameDigital: digital || null },
      });
    }
    return missing.length;
  }

  /**
   * The same rebuild for the toolkit (`POST /admin/toolkit/order/:paymentId/rebuild-printer-pdfs`,
   * src/printerRedo.ts): after a design fix on an order on printer hold, so Rick can check the new file before
   * the order goes. Under the printer lock, so it never runs next to a send of the same order. The caller checks
   * that the order is on hold and not at the printer.
   */
  public async rebuildStalePrinterPdfs(
    paymentId: string
  ): Promise<
    Array<{
      lineId: number;
      name: string;
      rebuilt: boolean;
      filename: string | null;
      sets: { index: number; filename: string | null; made: boolean }[];
    }>
  > {
    const lockKey = `printer:${paymentId}`;
    if (!(await this.cache.acquireLock(lockKey, 900))) {
      throw new Error(`order ${paymentId} is being sent or rebuilt right now: try again in a few minutes`);
    }
    try {
      const payment = await this.prisma.payment.findFirst({
        where: { paymentId },
        include: { user: { select: { hash: true } } },
      });
      if (!payment) throw new Error(`no order ${paymentId}`);
      const playlists = (await this.data.getPlaylistsByPaymentId(payment.paymentId)).filter(
        (playlist: any) => playlist.orderType === 'physical' && playlist.printerType === PRINTER_TYPE.PRINTNBIND
      );
      const lineIds = playlists.map((p: any) => p.paymentHasPlaylistId);
      const before = await this.prisma.paymentHasPlaylist.findMany({
        where: { id: { in: lineIds } },
        select: { id: true, pdfFingerprint: true },
      });
      const setsBefore = await this.prisma.paymentHasPlaylistItem.findMany({
        where: { paymentHasPlaylistId: { in: lineIds } },
        select: { id: true, filename: true },
      });
      await this.regenerateStalePrinterPdfs(payment, playlists);
      const after = await this.prisma.paymentHasPlaylist.findMany({
        where: { id: { in: lineIds } },
        select: { id: true, pdfFingerprint: true, filename: true },
      });
      const setsAfter = await this.prisma.paymentHasPlaylistItem.findMany({
        where: { paymentHasPlaylistId: { in: lineIds } },
        orderBy: { index: 'asc' },
        select: { id: true, paymentHasPlaylistId: true, index: true, filename: true },
      });
      return playlists.map((playlist: any) => {
        const id = playlist.paymentHasPlaylistId;
        const was = before.find((row) => row.id === id)?.pdfFingerprint ?? null;
        const now = after.find((row) => row.id === id);
        const sets = setsAfter
          .filter((set) => set.paymentHasPlaylistId === id)
          .map((set) => ({
            index: set.index,
            filename: set.filename,
            made: !setsBefore.find((old) => old.id === set.id)?.filename && !!set.filename,
          }));
        return {
          lineId: id,
          name: playlist.name,
          rebuilt: (now?.pdfFingerprint ?? null) !== was || sets.some((set) => set.made),
          filename: now?.filename ?? null,
          sets,
        };
      });
    } finally {
      await this.cache.releaseLock(lockKey);
    }
  }

  public async sendToPrinter(
    paymentId: string,
    clientIp: string,
    force: boolean = false,
    skipFinalCheck: boolean = false,
    inlayOnly: boolean = false
  ): Promise<{ success: boolean; reason?: string }> {
    // Acquire distributed lock to prevent concurrent processing
    const lockKey = `printer:${paymentId}`;
    const lockAcquired = await this.cache.acquireLock(lockKey, 120);
    if (!lockAcquired) {
      this.logger.log(
        color.yellow.bold(
          `Skipping ${paymentId} - already being processed by another instance`
        )
      );
      return { success: false, reason: 'Already being processed' };
    }

    try {
      let printApiOrderId = '';
      let printApiOrderRequest = '';
      let printApiOrderResponse = '';

      // Only reset sentToPrinter when force=true (admin manual retry)
      if (force) {
        await this.prisma.payment.update({
          where: {
            paymentId,
          },
          data: { sentToPrinter: false },
        });
      }

    const payment = await this.prisma.payment.findFirst({
      where: {
        paymentId,
      },
      include: {
        user: {
          select: {
            hash: true,
          },
        },
      },
    });

    if (
      (payment &&
        payment.canBeSentToPrinter &&
        !payment.sentToPrinter &&
        !payment.printerHold) ||
      (payment && process.env['ENVIRONMENT'] === 'development')
    ) {
      const playlists = await this.data.getPlaylistsByPaymentId(
        payment.paymentId
      );

      // Only a playlist whose printerType is printnbind goes to Print&Bind,
      // whichever path asks (hourly pass, customer approval, admin). Schneiders,
      // Tromp, reseller and MusicMatch decks are printed elsewhere; orders 8194
      // and 8237 (Schneiders) were placed at Print&Bind because nothing here
      // looked at the printer type.
      const printNBindPlaylists = playlists.filter(
        (playlist: any) =>
          playlist.orderType === 'physical' &&
          playlist.printerType === PRINTER_TYPE.PRINTNBIND
      );
      if (printNBindPlaylists.length === 0) {
        this.logger.log(
          color.yellow.bold(
            `Order ${white.bold(
              paymentId
            )} not sent to Print&Bind: no physical playlist has printer type ${white.bold(
              PRINTER_TYPE.PRINTNBIND
            )}`
          )
        );
        return { success: false, reason: 'No Print&Bind playlists' };
      }

      // Rebuild any PDF that no longer matches the live design before anything
      // reads it. Everything below (page-count validation, finalCheck, the
      // print API upload) then operates on the same, current file.
      // Inlay-only sends ship the box insert, not the card PDFs, so they skip it.
      if (!inlayOnly) {
        try {
          await this.regenerateStalePrinterPdfs(payment, printNBindPlaylists);
        } catch (error) {
          // A failed rebuild must not send the stale file instead. Hold the
          // order and let the existing Pushover/printerHold path surface it.
          this.logger.log(
            color.red.bold(
              `Regeneration before printing failed for ${white.bold(
                paymentId
              )}: ${(error as Error).message}`
            )
          );
          return {
            success: false,
            reason: `regeneration-failed: ${(error as Error).message}`,
          };
        }
      }

      const physicalPlaylists: any[] = [];

      // Get the Print&Bind playlists' filenames
      for (const playlist of printNBindPlaylists) {
        const paymentHasPlaylist =
          await this.prisma.paymentHasPlaylist.findFirst({
            select: {
              filename: true,
            },
            where: {
              paymentId: payment.id,
              playlistId: playlist.id,
              type: playlist.orderType,
              subType: playlist.subType || 'none',
            },
          });

        if (paymentHasPlaylist?.filename) {
          physicalPlaylists.push({
            playlist,
            filename: paymentHasPlaylist.filename,
          });
        }
      }

      // Validate PDF page counts before sending to printer.
      // Skipped for inlay-only sends — those only ship the box insert PDFs,
      // which are validated separately by the print API.
      const validation = inlayOnly
        ? { isValid: true, errors: [] as string[] }
        : await this.validatePDFPageCounts(physicalPlaylists);

      // If there are validation errors, send Pushover notification and abort
      if (!validation.isValid) {
        const fullMessage = `PDF validation errors for payment ${paymentId}:\n\n${validation.errors.join(
          '\n'
        )}`;

        // Send Pushover notification
        this.pushover.sendMessage(
          {
            title: '🚨 PDF Validation Error - Order Not Sent',
            message: fullMessage,
            sound: 'siren',
            priority: 1, // High priority
          },
          clientIp
        );

        // Log the error and return without sending to printer
        this.logger.log(
          color.red.bold(
            `Order ${white.bold(
              paymentId
            )} not sent to printer due to PDF validation errors`
          )
        );

        return { success: false, reason: 'PDF validation errors' };
      }

      // finalCheck — gates EVERY send-to-printer code path (cron, user
      // approval flow, admin manual). On failure: printerHold flips to
      // true (excluding from cron), Pushover fires, and user-actionable
      // failures (profanity / Hitster) reset the Judged flag and email
      // the customer. Skipped on development to keep local iteration fast,
      // and when an admin explicitly sends to printer from the dashboard.
      //
      // TEMP(2026-06-24): finalCheck temporarily ENABLED in development for
      // testing. To restore the dev skip, put back:
      //   process.env['ENVIRONMENT'] === 'development' ||
      // in the condition below.
      if (/* process.env['ENVIRONMENT'] === 'development' || */ skipFinalCheck) {
        this.logger.log(
          color.yellow.bold(
            `[${white.bold('finalCheck')}] skipped for ${white.bold(
              paymentId
            )} (${
              skipFinalCheck
                ? 'admin manual send to printer'
                : 'development environment'
            })`
          )
        );
      } else {
        let finalCheckResult: FinalCheckResult;
        try {
          finalCheckResult = await this.finalCheck.runCheck({
            id: payment.id,
            paymentId: payment.paymentId,
            qrSubDir: payment.qrSubDir,
          });
        } catch (error) {
          this.logger.log(
            color.red.bold(
              `finalCheck threw for ${white.bold(paymentId)}: ${
                (error as Error).message
              }`
            )
          );
          finalCheckResult = {
            ok: false,
            reason: 'pdf-missing',
            userActionable: false,
            details: `finalCheck threw: ${(error as Error).message}`,
            paymentHasPlaylistId: 0,
            playlistDbId: 0,
            playlistId: '',
            designCount: 1,
            problems: [],
          };
        }

        if (!finalCheckResult.ok) {
          await this.handleFinalCheckFailure(payment, finalCheckResult);
          return {
            success: false,
            reason: `finalCheck:${finalCheckResult.reason}: ${finalCheckResult.details}`,
          };
        }
      }

      // Inlay-only sends (admin dashboard action) use the dedicated
      // standalone flow that orders the inlay card as product 'losbladig';
      // the regular flow stays untouched.
      const orderData = inlayOnly
        ? await this.order.orderInlayCard(payment, physicalPlaylists)
        : await this.order.createOrder(
            payment,
            physicalPlaylists,
            printNBindPlaylists[0].productType
          );

      printApiOrderId = orderData.response.id;
      printApiOrderRequest = JSON.stringify(orderData.request);
      printApiOrderResponse = JSON.stringify(orderData.response);

      await this.prisma.payment.update({
        where: {
          id: payment.id,
        },
        data: {
          sentToPrinter: true,
          sentToPrinterAt: new Date(),
          printApiOrderId,
          printApiOrderRequest,
          printApiOrderResponse,
        },
      });

      if (orderData.success) {
        // Send email notification to customer about printing started.
        // Skipped for inlay-only sends — the customer already received the
        // print-started email with the original full order; this is an
        // admin-initiated reprint of just the box insert cards.
        if (payment.user && !inlayOnly) {
          // Deduplicate playlists to send only one email per unique playlist (not per copy)
          const uniquePlaylists = new Map();
          for (const physicalPlaylist of physicalPlaylists) {
            if (!uniquePlaylists.has(physicalPlaylist.playlist.id)) {
              uniquePlaylists.set(physicalPlaylist.playlist.id, physicalPlaylist);
            }
          }

          // Send email only for unique playlists (first copy only)
          // Note: Bingo is not auto-generated - users create their own bingo from My Account
          for (const physicalPlaylist of uniquePlaylists.values()) {
            // If bingo is enabled, link to My Account where users can create their own bingo cards
            const bingoDownloadUrl = physicalPlaylist.playlist.gamesEnabled
              ? `${process.env['FRONTEND_URI']}/${payment.locale}/my-account`
              : undefined;

            await this.mail.sendToPrinterMail(
              payment as typeof payment & { user: { hash: string } },
              physicalPlaylist.playlist,
              bingoDownloadUrl
            );
          }
        }

        this.logger.log(
          color.green.bold(
            `Order sent to printer for payment: ${white.bold(paymentId)}`
          )
        );
      } else {
        // Pushover
        this.pushover.sendMessage(
          {
            title: 'Fout tijdens Print&Bind bestelling',
            message: `Er is een fout opgetreden bij het maken van een Print&Bind bestelling voor betaling: ${paymentId}`,
            sound: 'incoming',
          },
          clientIp
        );
        this.logger.log(
          color.red.bold(
            `There was an error while sending order ${white.bold(
              paymentId
            )} to the printer. Response: ${white.bold(
              JSON.stringify(orderData.response, null, 2)
            )}`
          )
        );
        return { success: false, reason: 'PrintAPI error' };
      }
      return { success: true };
    }
      return { success: false, reason: 'Not eligible for printing' };
    } finally {
      await this.cache.releaseLock(lockKey);
    }
  }

  private async finalizeGiftcardOrder(
    payment: any,
    playlist: any,
    physicalPlaylists: any[] = []
  ): Promise<void> {
    const hash = crypto
      .createHmac('sha256', process.env['PLAYLIST_SECRET']!)
      .update(playlist.playlistId)
      .digest('hex');

    const filename = sanitizeFilename(
      `${hash}_printer.pdf`.replace(/ /g, '_')
    ).toLowerCase();
    const filenameDigital = sanitizeFilename(
      `${hash}_digital.pdf`.replace(/ /g, '_')
    ).toLowerCase();

    const discount = await this.discount.createDiscountCode(
      playlist.giftcardAmount,
      playlist.giftcardFrom,
      playlist.giftcardMessage
    );

    const [generatedFilenameDigital, generatedFilename] = await Promise.all([
      this.pdf.generateGiftcardPDF(
        filenameDigital,
        playlist,
        discount,
        payment,
        'digital',
        payment.qrSubDir
      ),
      playlist.orderType != 'digital'
        ? this.pdf.generateGiftcardPDF(
            filename,
            playlist,
            discount,
            payment,
            'printer',
            payment.qrSubDir
          )
        : Promise.resolve(''),
    ]);

    await this.prisma.paymentHasPlaylist.update({
      where: {
        id: playlist.paymentHasPlaylistId,
      },
      data: {
        filename: generatedFilename,
        filenameDigital: generatedFilenameDigital,
      },
    });

    if (playlist.orderType !== 'digital') {
      physicalPlaylists.push({
        playlist,
        filename: generatedFilename,
      });
    }

    // Every voucher order gets an invoice, digital or physical
    const invoicePath = await this.order.createInvoice(payment);

    await this.mail.sendEmail(
      'voucher_' + playlist.orderType,
      payment,
      [playlist],
      generatedFilename,
      generatedFilenameDigital,
      invoicePath
    );
  }

  public async createGameset(
    paymentId: string,
    paymentHasPlaylistId: number
  ): Promise<string> {
    try {
      this.logger.log(
        blue.bold('Creating gameset ZIP for payment ') +
          white.bold(paymentId) +
          blue.bold(', playlist ') +
          white.bold(paymentHasPlaylistId.toString()) +
          blue.bold('...')
      );

      // Get the specific payment_has_playlist entry with its playlist and tracks
      const paymentHasPlaylist =
        await this.prisma.paymentHasPlaylist.findUnique({
          where: { id: paymentHasPlaylistId },
          include: {
            playlist: {
              include: {
                tracks: {
                  include: {
                    track: true,
                  },
                  orderBy: {
                    order: 'asc',
                  },
                },
              },
            },
          },
        });

      if (!paymentHasPlaylist) {
        throw new Error(
          'Payment has playlist entry not found: ' + paymentHasPlaylistId
        );
      }

      const playlist = paymentHasPlaylist.playlist;

      // Get all tracks from the playlist with their order
      const tracksWithOrder = playlist.tracks.map((pt) => ({
        track: pt.track,
        order: pt.order,
      }));

      // Create a unique filename for this gameset
      const timestamp = Date.now();
      const zipFilename = `gameset_${paymentId}_${playlist.playlistId}_${timestamp}.zip`;
      const publicDir =
        process.env.PUBLIC_DIR || path.join(process.cwd(), 'public');
      const zipPath = path.join(publicDir, 'gamesets', zipFilename);

      // Ensure the gamesets directory exists
      await fs.mkdir(path.join(publicDir, 'gamesets'), { recursive: true });

      // Create a file stream
      const output = createWriteStream(zipPath);
      const archive = new ZipArchive({
        zlib: { level: 9 }, // Maximum compression
      });

      // Pipe archive data to the file
      archive.pipe(output);

      // Create temporary directory for QR codes
      const tempDir = path.join(process.cwd(), 'temp', `gameset_${timestamp}`);
      await fs.mkdir(tempDir, { recursive: true });

      // Generate QR codes for all tracks
      const trackData = [];
      for (const item of tracksWithOrder) {
        const { track, order } = item;
        const qrLink = `https://api.musicmatchgame.com/${paymentHasPlaylistId}/${track.id}`;
        const safeArtist = sanitizeFilename(
          track.artist || 'unknown'
        ).toLowerCase();
        const safeName = sanitizeFilename(
          track.name || 'untitled'
        ).toLowerCase();

        // Prepend order number with zero padding (5 characters)
        const orderPadded = String(order).padStart(5, '0');
        const svgFilename = `${orderPadded}_track_${track.id}_${safeArtist}_${safeName}.svg`;
        const svgPath = path.join(tempDir, svgFilename);

        // Generate QR code as SVG
        await this.qr.generateQR(qrLink, svgPath, '#000000', 'svg');

        // Add to archive
        archive.file(svgPath, { name: svgFilename });

        // Add track data for JSON
        // Extract track ID from Spotify link (format: https://open.spotify.com/track/TRACKID)
        const spotifyTrackId = track.spotifyLink
          ? track.spotifyLink.split('/track/')[1]?.split('?')[0] || ''
          : '';
        trackData.push({
          i: track.id,
          l: spotifyTrackId,
        });
      }

      // Create JSON file with track information
      const jsonContent = JSON.stringify(
        {
          i: paymentHasPlaylistId,
          n: '',
          t: trackData,
        },
        null,
        2
      );
      const jsonPath = path.join(tempDir, 'tracks.json');
      await fs.writeFile(jsonPath, jsonContent);
      archive.file(jsonPath, { name: 'tracks.json' });

      // Finalize the archive
      await archive.finalize();

      // Wait for the stream to finish
      await new Promise<void>((resolve, reject) => {
        output.on('close', () => resolve());
        output.on('error', reject);
      });

      // Clean up temporary directory
      await fs.rm(tempDir, { recursive: true, force: true });

      this.logger.log(
        color.green.bold('Gameset ZIP created: ') + white.bold(zipFilename)
      );

      // Return the URL to download the ZIP
      return `/public/gamesets/${zipFilename}`;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.log(
        color.red.bold('Error creating gameset: ') + white.bold(errorMessage)
      );
      console.error(error);
      throw error;
    }
  }

  public async generateBoxInsertPdf(
    paymentHasPlaylistId: number,
    paymentId: string,
    insertCount?: number
  ): Promise<string> {
    const boxFilename = `box_${paymentId}_${paymentHasPlaylistId}.pdf`;
    const boxDir = `${process.env['PUBLIC_DIR']}/box-insert`;
    const boxOutputPath = `${boxDir}/${boxFilename}`;
    const boxUrl = `${process.env['API_URI']}/qr/pdf-box/${paymentHasPlaylistId}/${paymentId}${
      insertCount ? `?count=${insertCount}` : ''
    }`;

    await fs.mkdir(boxDir, { recursive: true });

    // The EJS template (pdf_box_insert.ejs) loops the front+back pair once
    // per physical box (boxQuantity × amount from the php record, or the
    // explicit insertCount override), so the rendered PDF already contains
    // the right number of pages.
    await this.pdf.generateFromUrl(boxUrl, boxOutputPath, {
      width: 120,
      height: 120,
    });

    // Add 3mm bleed (extends page to 126x126mm, scales content into bleed area)
    await this.pdf.addBleed(boxOutputPath, 3);

    await this.prisma.paymentHasPlaylist.update({
      where: { id: paymentHasPlaylistId },
      data: { boxFilename },
    });

    this.logger.log(
      color.green.bold(`Generated insert card PDF: `) +
        color.white.bold(boxFilename)
    );

    return boxFilename;
  }
}

export default Generator;
