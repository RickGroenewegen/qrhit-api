import { color } from 'console-log-colors';
import Logger from './logger';
import { Prisma } from '@prisma/client';
import PrismaInstance from './prisma';

import PushoverClient from './pushover';
import Mollie from './mollie';
import Generator from './generator';
import Data from './data';
import Cache from './cache';
import Settings from './settings';
import { findLineByHash, lineOwnerSql, OwnedLine } from './lineOwner';
import Upgrade, { LineExtraTracks } from './upgrade';

/**
 * Prisma's upsert on MySQL is a read followed by a create, not one statement.
 * Two requests on the same unique key can both miss the row, and the slower
 * create then fails with P2002. Running it again finds the row the other
 * request made and updates it.
 */
async function retryOnUniqueConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: any) {
    if (error?.code !== 'P2002') throw error;
    return await run();
  }
}

/**
 * The corrections page's answer when its order has gone to the printer
 * (`payments.sentToPrinter`) and the line is printed: its cards are being
 * made, so an approval, a correction or a design change could no longer reach
 * them. The page shows "already in production" for it.
 *
 * Until 2026-11-04 these writes were accepted: order 100009576 was approved
 * hours after it went to Print&Bind, which regenerated its PDFs and moved its
 * print deadline (`sendToPrinter` skips a sent order, so nothing printed
 * twice), and the customer feared they had ordered twice. A design change in
 * that state was saved and never printed.
 */
export const ORDER_IN_PRODUCTION = 'orderInProduction';

/** What the corrections page's writes answer */
export interface SuggestionWriteResult {
  success: boolean;
  error?: typeof ORDER_IN_PRODUCTION;
}

const IN_PRODUCTION: SuggestionWriteResult = {
  success: false,
  error: ORDER_IN_PRODUCTION,
};

class Suggestion {
  private static instance: Suggestion;
  private prisma = PrismaInstance.getInstance();
  private logger = new Logger();
  private pushover = new PushoverClient();
  private mollie = new Mollie();
  private generator = Generator.getInstance();
  private data = Data.getInstance();
  private cache = Cache.getInstance();

  private constructor() {}

  public async getUserSuggestions(
    paymentId: string,
    userHash: string,
    playlistId: string,
    digital: boolean = true
  ): Promise<any> {
    const payment = await this.prisma.payment.findFirst({
      select: {
        id: true,
        canBeSentToPrinterAt: true,
        sentToPrinter: true,
        sentToPrinterAt: true,
        countrycode: true,
        currency: true,
        locale: true,
      },
      where: {
        paymentId,
      },
    });

    const playlist = await this.prisma.playlist.findFirst({
      where: { playlistId },
      select: { id: true, serviceType: true },
    });

    // The line this hash holds: after a gift, the giver's old link finds none
    const line = await findLineByHash(paymentId, userHash, playlistId);
    const php = line
      ? await this.prisma.paymentHasPlaylist.findUnique({
          where: { id: line.id },
          select: {
            id: true,
            type: true,
            amount: true,
            numberOfTracks: true,
            boxEnabled: true,
            boxQuantity: true,
          },
        })
      : null;

    const tracks = await this.prisma.$queryRaw<any[]>`
      SELECT
        t.id,
        t.trackId,
        COALESCE(NULLIF(tei.name, ''), t.name) as name,
        COALESCE(NULLIF(tei.artist, ''), t.artist) as artist,
        COALESCE(tei.year, t.year) as year,
        tei.extraArtistAttribute,
        tei.extraNameAttribute,
        us.id as suggestionId,
        us.name as suggestedName,
        us.artist as suggestedArtist,
        us.year as suggestedYear,
        us.extraArtistAttribute as suggestedExtraArtistAttribute,
        us.extraNameAttribute as suggestedExtraNameAttribute,
        us.comment as comment,
        php.eligableForPrinter,
        php.suggestionsPending,
        php.userConfirmedPrinting,
        php.artistOnlyForMe,
        php.titleOnlyForMe,
        php.yearOnlyForMe,
        CASE
          WHEN (SELECT COUNT(*) FROM usersuggestions WHERE trackId = t.id AND userId = u.id AND playlistId = pl.id) > 0
          THEN 'true'
          ELSE 'false'
        END as hasSuggestion,
        (
          SELECT COUNT(*)
          FROM playlist_has_tracks pht2
          WHERE pht2.playlistId = pht.playlistId
          AND (
            pht2.\`order\` < pht.\`order\`
            OR (pht2.\`order\` = pht.\`order\` AND pht2.trackId < pht.trackId)
          )
        ) as cardIndex
      FROM payments p
      JOIN payment_has_playlist php ON php.paymentId = p.id
      JOIN users u ON u.id = ${lineOwnerSql('php', 'p')}
      JOIN playlists pl ON pl.id = php.playlistId
      JOIN playlist_has_tracks pht ON pht.playlistId = pl.id
      JOIN tracks t ON t.id = pht.trackId
      LEFT JOIN usersuggestions us ON us.trackId = t.id AND us.userId = u.id AND us.playlistId = pl.id
      LEFT JOIN trackextrainfo tei ON tei.trackId = t.id AND tei.playlistId = pl.id
      WHERE p.paymentId = ${paymentId}
      AND php.id = ${line?.id ?? 0}
      AND t.manuallyChecked = true
    `;

    // Extra cards on a playlist the customer cannot add songs to: the page
    // offers only what fits, or explains why there is nothing to buy
    // (src/extraTracksRoom.ts). Only asked while extra cards can be bought.
    const inProduction = php?.type === 'physical' && !!payment?.sentToPrinter;
    let extraTracks: LineExtraTracks = {
      playlistEditable: true,
      extraTracksRoom: null,
    };
    if (line && php?.type === 'physical' && !inProduction) {
      try {
        extraTracks = await Upgrade.getInstance().extraTracksForLine(
          line.id,
          line.ownerUserId ?? line.buyerId
        );
      } catch (error: any) {
        this.logger.log(
          color.yellow.bold(
            `Extra cards room for line ${line.id} not known: ${error?.message || error}`
          )
        );
      }
    }

    return {
      // cardIndex is the card's 0-based position in the whole deck, in
      // data.getTracks() order (every track, not only the checked ones), so
      // the page can show each card with its alternating design. COUNT(*)
      // arrives as a BigInt.
      suggestions: tracks.map((track) => ({
        ...track,
        cardIndex: Number(track.cardIndex),
      })),
      metadata: {
        payment: {
          canBeSentToPrinterAt: payment?.canBeSentToPrinterAt ?? null,
          sentToPrinter: payment?.sentToPrinter ?? false,
          sentToPrinterAt: payment?.sentToPrinterAt ?? null,
          countrycode: payment?.countrycode ?? null,
          currency: payment?.currency ?? null,
          locale: payment?.locale ?? null,
        },
        // This line's cards are at the printer: the page shows "already in
        // production" and offers nothing that changes them (the writes
        // answer ORDER_IN_PRODUCTION). A digital line of the same order is
        // not affected.
        inProduction,
        serviceType: playlist?.serviceType ?? 'spotify',
        paymentHasPlaylistId: php?.id ?? null,
        playlistType: php?.type ?? null,
        numberOfTracks: php?.numberOfTracks ?? null,
        amount: php?.amount ?? 1,
        boxEnabled: php?.boxEnabled ?? false,
        // Boxes per copy. Total boxes the customer receives is
        // boxQuantity * amount (each copy is packed separately).
        boxQuantity: php?.boxQuantity ?? 0,
        // false: one of our featured playlists or an AI playlist, which the
        // customer cannot add songs to. extraTracksRoom is then how many
        // extra cards it can still fill (null: only the physical cap).
        playlistEditable: extraTracks.playlistEditable,
        extraTracksRoom: extraTracks.extraTracksRoom,
      },
    };
  }

  /**
   * The paid line a correction link points at, when the hash is its holder's
   * (src/lineOwner.ts). After a gift the recipient's links work and the
   * giver's do not.
   */
  private verifyLine(
    paymentId: string,
    userHash: string,
    playlistId: string
  ): Promise<OwnedLine | null> {
    return findLineByHash(paymentId, userHash, playlistId);
  }

  /**
   * For what acts on the whole order (the print deadline, regenerating every
   * PDF): only the buyer may, never someone who was given one of its sets.
   */
  private async verifyBuyer(
    paymentId: string,
    userHash: string
  ): Promise<boolean> {
    const payment = await this.prisma.payment.findFirst({
      where: { paymentId, status: 'paid', user: { hash: userHash } },
      select: { id: true },
    });
    return !!payment;
  }

  /**
   * Rebuild a given set's digital PDF on its own and mail its holder. The
   * order-wide queueGenerate would rebuild the buyer's lines too and finalize
   * the whole order.
   */
  private async queueGiftedLineRebuild(line: OwnedLine): Promise<void> {
    await this.generator.queueDigitalRedesign(line.paymentId, line.id);
  }

  /**
   * A printed line (cards or sheets) whose order went to the printer: see
   * ORDER_IN_PRODUCTION. Digital lines never are.
   */
  private async inProduction(line: OwnedLine): Promise<boolean> {
    if (line.type !== 'physical') return false;
    const payment = await this.prisma.payment.findUnique({
      where: { id: line.paymentDbId },
      select: { sentToPrinter: true },
    });
    return !!payment?.sentToPrinter;
  }

  /**
   * For the corrections page's card design save: whether the line it would
   * write (the same lookup as Designer.updateCardDesign) is in production.
   */
  public async cardDesignInProduction(
    paymentId: string,
    userHash: string,
    playlistId: string,
    type: string,
    subType: string,
    lineId?: number
  ): Promise<boolean> {
    const line = await findLineByHash(paymentId, userHash, playlistId, {
      lineId,
      type,
      subType,
    });
    return !!line && (await this.inProduction(line));
  }

  public async saveUserSuggestion(
    paymentId: string,
    userHash: string,
    playlistId: string,
    trackId: number,
    suggestion: {
      name: string;
      artist: string;
      year: number;
      extraNameAttribute?: string;
      extraArtistAttribute?: string;
    }
  ): Promise<SuggestionWriteResult> {
    try {
      const line = await this.verifyLine(paymentId, userHash, playlistId);
      if (!line) {
        return { success: false };
      }
      if (await this.inProduction(line)) {
        return IN_PRODUCTION;
      }

      // Then verify the track belongs to this line
      const check = await this.prisma.$queryRaw<any[]>`
        SELECT pl.id AS playlistDBId
        FROM  payment_has_playlist php
        JOIN  playlists pl ON pl.id = php.playlistId
        JOIN  playlist_has_tracks pht ON pht.playlistId = pl.id
        WHERE php.id = ${line.id}
        AND   pht.trackId = ${trackId}
        LIMIT 1
      `;

      if (check.length === 0) {
        return { success: false };
      }

      const user = { id: line.owner.id };

      // The correction page saves each field of a track in its own request,
      // so two of them can arrive together. A find-then-create let both
      // create a row, and processCorrections then wrote the track's
      // trackextrainfo twice, which printed the card twice. The key holds the
      // playlist: two decks of the same songs each keep their own correction.
      const playlistDbId = check[0].playlistDBId;
      const data = {
        name: suggestion.name,
        artist: suggestion.artist,
        year: suggestion.year,
        extraNameAttribute: suggestion.extraNameAttribute,
        extraArtistAttribute: suggestion.extraArtistAttribute,
      };
      await retryOnUniqueConflict(() =>
        this.prisma.userSuggestion.upsert({
          where: {
            userId_playlistId_trackId: {
              userId: user.id,
              playlistId: playlistDbId,
              trackId,
            },
          },
          update: data,
          create: {
            ...data,
            trackId,
            userId: user.id,
            playlistId: playlistDbId,
          },
        })
      );

      return { success: true };
    } catch (error) {
      return { success: false };
    }
  }

  public async submitUserSuggestions(
    paymentId: string,
    userHash: string,
    playlistId: string,
    clientIp: string
  ): Promise<SuggestionWriteResult> {
    try {
      const line = await this.verifyLine(paymentId, userHash, playlistId);
      if (!line) {
        return { success: false };
      }
      // A given physical set has been printed (src/gift.ts only allows that),
      // so there is nothing left to send to the printer
      if (line.gifted && line.type === 'physical') {
        return { success: false };
      }
      // Approving a printed line would regenerate its PDFs and move the
      // deadline for nothing, and its corrections would never be printed
      if (await this.inProduction(line)) {
        return IN_PRODUCTION;
      }

      const payment = await this.prisma.payment.findFirst({
        where: {
          paymentId,
        },
      });

      const paymentHasPlaylist = await this.prisma.paymentHasPlaylist.findUnique({
        where: { id: line.id },
      });

      // Count the number of suggestions
      const suggestionCount = await this.prisma.userSuggestion.count({
        where: {
          playlistId: line.playlistDbId,
          userId: line.owner.id,
        },
      });

      // Only proceed if there are actual track suggestions
      if (suggestionCount > 0 && paymentHasPlaylist) {
        await this.prisma.paymentHasPlaylist.update({
          where: { id: paymentHasPlaylist.id },
          data: {
            suggestionsPending: true,
            userConfirmedPrinting: true,
          },
        });

        // Auto-mode: approve the corrections right away instead of parking
        // them in /corrections for an admin. The onlyForMe flags are all true
        // so an unreviewed customer edit only touches their own playlist
        // (trackextrainfo) and never the shared tracks table.
        const autoMode = await Settings.getInstance().isAutoMode();
        let autoApproved = false;

        if (autoMode) {
          try {
            autoApproved = await this.processCorrections(
              paymentId,
              userHash,
              playlistId,
              true, // artistOnlyForMe
              true, // titleOnlyForMe
              true, // yearOnlyForMe
              true, // andSend
              clientIp
            );
          } catch (error) {
            this.logger.log(
              color.red.bold(
                `Auto-mode failed to process corrections for payment ${color.white.bold(
                  paymentId
                )}: ${color.white.bold(String(error))}`
              )
            );
          }

          if (!autoApproved) {
            // Leave suggestionsPending set so the order simply falls back to
            // the normal manual review queue.
            this.logger.log(
              color.yellow.bold(
                `Auto-mode could not process corrections for payment ${color.white.bold(
                  paymentId
                )}, leaving them for manual review`
              )
            );
          }
        }

        // Corrections auto mode has processed need nothing from an admin, so
        // they are not announced. The ones it could not process are.
        if (!autoApproved) {
          this.pushover.sendMessage(
            {
              title: `QRSong! Correcties doorgegeven`,
              message: `${suggestionCount} correcties doorgegeven door: ${
                line.gifted ? line.owner.displayName : payment?.fullname
              }${autoMode ? ' (automatisch verwerken mislukt)' : ''}`,
              sound: 'incoming',
            },
            clientIp
          );
        }

        return { success: true };
      } else if (paymentHasPlaylist?.type == 'physical') {
        // User approved without text corrections, but design might have changed
        // Set eligableForPrinter to FALSE first, then regenerate PDFs
        await this.prisma.paymentHasPlaylist.update({
          where: { id: paymentHasPlaylist.id },
          data: {
            eligableForPrinter: false,
            userConfirmedPrinting: true,
          },
        });

        await this.prisma.payment.update({
          where: { paymentId },
          data: {
            userAgreedToPrinting: true,
            userAgreedToPrintingAt: new Date(),
          },
        });

        // Regenerate PDFs (to capture any design changes)
        // Old PDFs are automatically cleared by generator.generate()
        await this.generator.queueGenerate(
          paymentId,
          '',
          '',
          true, // Force finalize
          true, // Skip main mail
          false, // Only product mail
          '', // User agent
          // Callback to set eligableForPrinter and check printer readiness after generation
          {
            type: 'checkPrinter',
            paymentId,
            clientIp,
            paymentHasPlaylistId: paymentHasPlaylist.id,
          }
        );

        return { success: true };
      } else if (paymentHasPlaylist) {
        // User approved without text corrections (digital order or other)
        // Design might have changed, regenerate PDFs to capture changes
        if (!line.gifted) {
          await this.prisma.payment.update({
            where: { paymentId },
            data: {
              userAgreedToPrinting: true,
              userAgreedToPrintingAt: new Date(),
            },
          });
        }

        // Set suggestionsPending to show "processing" view until email is sent
        await this.prisma.paymentHasPlaylist.update({
          where: { id: paymentHasPlaylist.id },
          data: {
            suggestionsPending: true,
            userConfirmedPrinting: true,
          },
        });

        if (line.gifted) {
          await this.queueGiftedLineRebuild(line);
          return { success: true };
        }

        // Regenerate PDFs (to capture any design changes)
        // Old PDFs are automatically cleared by generator.generate()
        const callbackData = {
          type: 'sendDigitalEmail' as const,
          paymentId,
          playlistId,
          userHash,
        };

        await this.generator.queueGenerate(
          paymentId,
          '',
          '',
          true,  // Force finalize
          true,  // Skip main mail
          false, // Only product mail
          '',    // User agent
          callbackData
        );

        return { success: true };
      }

      return { success: false };
    } catch (error) {
      console.error('Error submitting user suggestions:', error);
      return { success: false };
    }
  }

  /**
   * Apply design-only changes without entering admin review queue.
   * Regenerates PDFs and sends email (digital) or queues for printer (physical).
   */
  public async applyDesignChanges(
    paymentId: string,
    userHash: string,
    playlistId: string,
    clientIp: string
  ): Promise<SuggestionWriteResult> {
    try {
      const line = await this.verifyLine(paymentId, userHash, playlistId);
      if (!line) {
        return { success: false };
      }

      const paymentHasPlaylist = await this.prisma.paymentHasPlaylist.findUnique({
        where: { id: line.id },
      });

      if (!paymentHasPlaylist) {
        return { success: false };
      }

      if (line.gifted) {
        // A given physical set has been printed; a digital one is rebuilt
        // on its own
        if (paymentHasPlaylist.type === 'physical') {
          return { success: false };
        }
        await this.queueGiftedLineRebuild(line);
        return { success: true };
      }

      // The cards are being printed: a new design would never reach them
      if (await this.inProduction(line)) {
        return IN_PRODUCTION;
      }

      if (paymentHasPlaylist.type === 'physical') {
        // Physical order: regenerate PDFs and send to printer
        await this.prisma.paymentHasPlaylist.update({
          where: { id: paymentHasPlaylist.id },
          data: {
            eligableForPrinter: false,
            userConfirmedPrinting: true,
          },
        });

        await this.prisma.payment.update({
          where: { paymentId },
          data: {
            userAgreedToPrinting: true,
            userAgreedToPrintingAt: new Date(),
          },
        });

        await this.generator.queueGenerate(
          paymentId,
          '',
          '',
          true,
          true,
          false,
          '',
          {
            type: 'checkPrinter',
            paymentId,
            clientIp,
            paymentHasPlaylistId: paymentHasPlaylist.id,
          }
        );
      } else {
        // Digital order: regenerate PDFs and send email — no pending review state
        await this.generator.queueGenerate(
          paymentId,
          '',
          '',
          true,
          true,
          false,
          '',
          {
            type: 'sendDigitalEmail' as const,
            paymentId,
            playlistId,
            userHash,
          }
        );
      }

      return { success: true };
    } catch (error) {
      console.error('Error applying design changes:', error);
      return { success: false };
    }
  }

  public async deleteUserSuggestion(
    paymentId: string,
    userHash: string,
    playlistId: string,
    trackId: number
  ): Promise<boolean> {
    try {
      const line = await this.verifyLine(paymentId, userHash, playlistId);
      if (!line) {
        return false;
      }

      // Verify the track belongs to this line
      const hasAccess = await this.prisma.$queryRaw<any[]>`
        SELECT 1
        FROM payment_has_playlist php
        JOIN playlist_has_tracks pht ON pht.playlistId = php.playlistId
        WHERE php.id = ${line.id}
        AND pht.trackId = ${trackId}
        LIMIT 1
      `;

      if (hasAccess.length === 0) {
        return false;
      }

      const user = { id: line.owner.id };

      // Delete this user's suggestion on this playlist; the same song on
      // another deck keeps its own
      await this.prisma.userSuggestion.deleteMany({
        where: {
          trackId: trackId,
          userId: user.id,
          playlistId: line.playlistDbId,
        },
      });

      return true;
    } catch (error) {
      console.error('Error deleting user suggestion:', error);
      return false;
    }
  }

  public async getCorrections(): Promise<any[]> {
    // The holder of each line, so the admin's links act as the person who
    // sent the corrections (the recipient of a given set)
    const corrections = await this.prisma.$queryRaw<any[]>`
      SELECT
        u.id as userId,
        u.email,
        CASE WHEN php.ownerUserId IS NULL THEN p.fullname ELSE u.displayName END as fullname,
        pl.name as playlistName,
        p.paymentId,
        u.hash as userHash,
        pl.playlistId,
        CAST(COUNT(DISTINCT us.id) AS SIGNED) as suggestionCount
      FROM payments p
      JOIN payment_has_playlist php ON php.paymentId = p.id
      JOIN users u ON u.id = ${lineOwnerSql('php', 'p')}
      JOIN playlists pl ON pl.id = php.playlistId
      LEFT JOIN usersuggestions us ON us.playlistId = pl.id AND us.userId = u.id
      WHERE php.suggestionsPending = 1
      GROUP BY u.id, u.email, p.fullname, u.displayName, php.ownerUserId, pl.name, p.paymentId, u.hash, pl.playlistId
    `;

    return corrections;
  }

  public async processCorrections(
    paymentId: string,
    userHash: string,
    playlistId: string,
    artistOnlyForMe: boolean,
    titleOnlyForMe: boolean,
    yearOnlyForMe: boolean,
    andSend: boolean,
    clientIp: string
  ): Promise<boolean> {
    try {
      // First verify ownership: the line this hash holds
      const line = await this.verifyLine(paymentId, userHash, playlistId);

      if (!line) {
        this.logger.log(
          color.red.bold('PaymentHasPlaylist not found for correction')
        );
        return false;
      }

      const paymentHasPlaylistId = line.id;
      const playlistType = line.type;
      const paymentDbId = line.paymentDbId;
      const hasPhysicalPlaylists = playlistType === 'physical';

      // Get all suggestions for this payment/playlist combination
      const suggestions = await this.prisma.$queryRaw<any[]>`
        SELECT
          t.id as trackId,
          COALESCE(NULLIF(tei.name, ''), t.name) as originalName,
          COALESCE(NULLIF(tei.artist, ''), t.artist) as originalArtist,
          COALESCE(tei.year, t.year) as originalYear,
          us.name as suggestedName,
          us.artist as suggestedArtist,
          us.year as suggestedYear,
          us.extraNameAttribute as suggestedExtraNameAttribute,
          us.extraArtistAttribute as suggestedExtraArtistAttribute,
          tei.extraNameAttribute as originalExtraNameAttribute,
          tei.extraArtistAttribute as originalExtraArtistAttribute
        FROM payment_has_playlist php
        JOIN playlists pl ON pl.id = php.playlistId
        JOIN playlist_has_tracks pht ON pht.playlistId = pl.id
        JOIN tracks t ON t.id = pht.trackId
        JOIN usersuggestions us ON us.trackId = t.id AND us.userId = ${line.owner.id} AND us.playlistId = pl.id
        LEFT JOIN trackextrainfo tei ON tei.trackId = t.id AND tei.playlistId = pl.id
        WHERE php.id = ${line.id}
      `;

      const updateQueries: (() => Promise<unknown>)[] = [];

      for (const suggestion of suggestions) {
        const changes = [];
        let hasChanges = false;

        // Check for differences
        if (suggestion.originalName !== suggestion.suggestedName) {
          changes.push(
            `Name changed from '${color.white.bold(
              suggestion.originalName
            )}' to '${color.white.bold(suggestion.suggestedName)}'` +
              (titleOnlyForMe ? ' (only for this playlist)' : '')
          );
          hasChanges = true;
        }
        if (suggestion.originalArtist !== suggestion.suggestedArtist) {
          changes.push(
            `Artist changed from '${color.white.bold(
              suggestion.originalArtist
            )}' to '${color.white.bold(suggestion.suggestedArtist)}'` +
              (artistOnlyForMe ? ' (only for this playlist)' : '')
          );
          hasChanges = true;
        }
        if (suggestion.originalYear !== suggestion.suggestedYear) {
          changes.push(
            `Year changed from ${color.white.bold(
              suggestion.originalYear
            )} to ${color.white.bold(suggestion.suggestedYear)}` +
              (yearOnlyForMe ? ' (only for this playlist)' : '')
          );
          hasChanges = true;
        }
        if (suggestion.suggestedExtraNameAttribute !== null && suggestion.suggestedExtraNameAttribute !== suggestion.originalExtraNameAttribute) {
          if (suggestion.suggestedExtraNameAttribute) {
            changes.push(
              `Extra name attribute ${suggestion.originalExtraNameAttribute ? 'changed' : 'added'}: '${color.white.bold(
                suggestion.suggestedExtraNameAttribute
              )}'`
            );
          } else {
            changes.push(`Extra name attribute cleared (was: '${color.white.bold(suggestion.originalExtraNameAttribute)}')`);
          }
          hasChanges = true;
        }
        if (suggestion.suggestedExtraArtistAttribute !== null && suggestion.suggestedExtraArtistAttribute !== suggestion.originalExtraArtistAttribute) {
          if (suggestion.suggestedExtraArtistAttribute) {
            changes.push(
              `Extra artist attribute ${suggestion.originalExtraArtistAttribute ? 'changed' : 'added'}: '${color.white.bold(
                suggestion.suggestedExtraArtistAttribute
              )}'`
            );
          } else {
            changes.push(`Extra artist attribute cleared (was: '${color.white.bold(suggestion.originalExtraArtistAttribute)}')`);
          }
          hasChanges = true;
        }

        if (hasChanges) {
          // Log the changes
          this.logger.log(
            color.blue.bold(
              `Track ${color.white.bold(suggestion.trackId)} changes:`
            )
          );
          changes.forEach((change) => {
            this.logger.log(color.blue.bold(`  ${change}`));
          });

          const trackModifications: Prisma.TrackUpdateInput = {};
          const extraInfoModifications: Prisma.TrackExtraInfoUpdateInput = {};
          let requiresExtraInfoUpdate = false;

          // Determine modifications for Track
          if (
            suggestion.originalName !== suggestion.suggestedName &&
            !titleOnlyForMe
          ) {
            trackModifications.name = suggestion.suggestedName;
          }
          if (
            suggestion.originalArtist !== suggestion.suggestedArtist &&
            !artistOnlyForMe
          ) {
            trackModifications.artist = suggestion.suggestedArtist;
          }
          if (
            suggestion.originalYear !== suggestion.suggestedYear &&
            !yearOnlyForMe
          ) {
            trackModifications.year = suggestion.suggestedYear;
          }

          // Determine modifications for TrackExtraInfo
          if (
            suggestion.originalName !== suggestion.suggestedName &&
            titleOnlyForMe
          ) {
            extraInfoModifications.name = suggestion.suggestedName;
            requiresExtraInfoUpdate = true;
          }
          if (
            suggestion.originalArtist !== suggestion.suggestedArtist &&
            artistOnlyForMe
          ) {
            extraInfoModifications.artist = suggestion.suggestedArtist;
            requiresExtraInfoUpdate = true;
          }
          if (
            suggestion.originalYear !== suggestion.suggestedYear &&
            yearOnlyForMe
          ) {
            extraInfoModifications.year = suggestion.suggestedYear;
            requiresExtraInfoUpdate = true;
          }
          if (suggestion.suggestedExtraNameAttribute !== null && suggestion.suggestedExtraNameAttribute !== suggestion.originalExtraNameAttribute) {
            extraInfoModifications.extraNameAttribute =
              suggestion.suggestedExtraNameAttribute || null;
            requiresExtraInfoUpdate = true;
          }
          if (suggestion.suggestedExtraArtistAttribute !== null && suggestion.suggestedExtraArtistAttribute !== suggestion.originalExtraArtistAttribute) {
            extraInfoModifications.extraArtistAttribute =
              suggestion.suggestedExtraArtistAttribute || null;
            requiresExtraInfoUpdate = true;
          }

          // If any change occurred, mark track as manually corrected
          trackModifications.manuallyCorrected = true;

          // Add Track update to queries
          updateQueries.push(() =>
            this.prisma.track.update({
              where: { id: suggestion.trackId },
              data: trackModifications,
            })
          );

          // Add TrackExtraInfo update/create to queries if needed
          if (requiresExtraInfoUpdate) {
            const playlist = await this.prisma.playlist.findFirst({
              where: { playlistId: playlistId },
              select: { id: true },
            });

            if (playlist) {
              // An upsert on (playlistId, trackId), not a lookup made now and
              // a create queued for later: with the track listed twice, both
              // lookups ran before either create and the row was made twice.
              const createData: Prisma.TrackExtraInfoCreateInput = {
                track: { connect: { id: suggestion.trackId } },
                playlist: { connect: { id: playlist.id } },
                // Conditionally spread properties, casting to simple types expected by CreateInput
                ...(extraInfoModifications.name !== undefined && {
                  name: extraInfoModifications.name as string | null,
                }),
                ...(extraInfoModifications.artist !== undefined && {
                  artist: extraInfoModifications.artist as string | null,
                }),
                ...(extraInfoModifications.year !== undefined && {
                  year: extraInfoModifications.year as number | null,
                }),
                ...(extraInfoModifications.extraNameAttribute !==
                  undefined && {
                  extraNameAttribute:
                    extraInfoModifications.extraNameAttribute as
                      | string
                      | null,
                }),
                ...(extraInfoModifications.extraArtistAttribute !==
                  undefined && {
                  extraArtistAttribute:
                    extraInfoModifications.extraArtistAttribute as
                      | string
                      | null,
                }),
              };
              updateQueries.push(() =>
                retryOnUniqueConflict(() =>
                  this.prisma.trackExtraInfo.upsert({
                    where: {
                      playlistId_trackId: {
                        playlistId: playlist.id,
                        trackId: suggestion.trackId,
                      },
                    },
                    update: extraInfoModifications,
                    create: createData,
                  })
                )
              );
            }
          }
        }
      }

      // Execute all text correction updates if there are any
      if (updateQueries.length > 0) {
        // Run updates in series to avoid exhausting the connection pool
        for (const run of updateQueries) {
          await run();
        }

        this.logger.log(
          color.green.bold(
            `Successfully processed ${color.white.bold(
              updateQueries.length
            )} text corrections`
          )
        );
      } else {
        this.logger.log(color.yellow.bold('No text corrections detected'));
      }

      // Always clear suggestionsPending flag and persist onlyForMe checkbox states
      await this.prisma.$executeRaw`
        UPDATE payment_has_playlist
        SET suggestionsPending = false,
            artistOnlyForMe = ${artistOnlyForMe},
            titleOnlyForMe = ${titleOnlyForMe},
            yearOnlyForMe = ${yearOnlyForMe}
        WHERE id = ${paymentHasPlaylistId}
      `;

      // For digital playlists, reset judged status so user can start new suggestions immediately
      if (!hasPhysicalPlaylists) {
        await this.prisma.$executeRaw`
          UPDATE payment_has_playlist
          SET userConfirmedPrinting = false
          WHERE id = ${paymentHasPlaylistId}
        `;
        if (!line.gifted) {
          await this.prisma.payment.update({
            where: { id: paymentDbId },
            data: { userAgreedToPrinting: false },
          });
        }
      }

      // Delete this line's suggestions, and only those: a second deck of the
      // same songs keeps its own until that deck is sent
      await this.prisma.$executeRaw`
        DELETE FROM usersuggestions
        WHERE userId = ${line.owner.id}
        AND playlistId = ${line.playlistDbId}
      `;

      // Clear playlist cache to ensure changes are reflected
      await this.data.clearPlaylistCache(playlistId);

      // A given set: its digital PDF is rebuilt on its own and mailed to its
      // holder; a given physical set has been printed already
      if (andSend && line.gifted) {
        if (!hasPhysicalPlaylists) {
          await this.queueGiftedLineRebuild(line);
        }
        return true;
      }

      // ALWAYS regenerate PDFs when andSend=true (even if only design changes, no text corrections)
      if (andSend) {
        this.logger.log(
          color.blue.bold(
            'Regenerating PDFs (may include design changes from correction form)'
          )
        );

        // Set eligableForPrinter to FALSE first to prevent premature sending to printer
        // It will be set to true AFTER the PDFs are regenerated
        if (hasPhysicalPlaylists) {
          await this.prisma.paymentHasPlaylist.update({
            where: {
              id: paymentHasPlaylistId,
            },
            data: {
              eligableForPrinter: false,
            },
          });

          // Clear any printer hold placed by finalCheck (e.g. a Hitster /
          // inappropriate-content flag). The user has resubmitted a corrected
          // design, so the order should re-enter the pipeline. finalCheck runs
          // again in sendToPrinter, so a still-infringing resubmit is simply
          // re-held and re-emailed.
          await this.prisma.payment.update({
            where: { id: paymentDbId },
            data: {
              printerHold: false,
              printerHoldReason: null,
              printerHoldDetails: Prisma.DbNull,
            },
          });
        }

        // Regenerate PDFs (old PDFs are automatically cleared by generator.generate())
        // Determine callback based on playlist type
        let callbackData;
        if (hasPhysicalPlaylists) {
          // Physical playlists: check printer readiness
          callbackData = {
            type: 'checkPrinter' as const,
            paymentId,
            clientIp,
            paymentHasPlaylistId,
          };
        } else {
          // Digital lists: send email after PDF generation
          callbackData = {
            type: 'sendDigitalEmail' as const,
            paymentId,
            playlistId,
            userHash,
          };
        }

        await this.generator.queueGenerate(
          paymentId,
          '',
          '',
          true, // Force finalize
          true, // Skip main mail
          false, // Only product mail
          '', // User agent
          callbackData
        );
      } else {
        // If not sending, just check if ready for printer (for physical orders)
        if (hasPhysicalPlaylists) {
          this.checkIfReadyForPrinter(paymentId, clientIp);
        }
      }

      return true;
    } catch (error) {
      console.error('Error processing corrections:', error);
      return false;
    }
  }

  public async extendPrinterDeadline(
    paymentId: string,
    userHash: string,
    playlistId: string
  ): Promise<SuggestionWriteResult> {
    try {
      // The print deadline is the whole order's: the buyer's to move
      if (!(await this.verifyBuyer(paymentId, userHash))) {
        return { success: false };
      }

      const payment = await this.prisma.payment.findFirst({
        where: { paymentId },
        select: {
          id: true,
          canBeSentToPrinterAt: true,
          sentToPrinter: true,
        },
      });

      if (!payment) {
        return { success: false };
      }

      // The order is at the printer: there is no deadline left to move
      if (payment.sentToPrinter) {
        return IN_PRODUCTION;
      }

      // Add 24 hours to canBeSentToPrinterAt
      const newPrinterDate = payment.canBeSentToPrinterAt
        ? new Date(payment.canBeSentToPrinterAt.getTime() + 24 * 60 * 60 * 1000)
        : new Date(Date.now() + 24 * 60 * 60 * 1000);

      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { canBeSentToPrinterAt: newPrinterDate },
      });

      return { success: true };
    } catch (error) {
      console.error('Error extending printer deadline:', error);
      return { success: false };
    }
  }

  private async checkIfReadyForPrinter(paymentId: string, clientIp: string) {
    // First get the internal payment ID
    const payment = await this.prisma.payment.findUnique({
      where: { paymentId },
      select: { id: true },
    });

    if (!payment) return;

    const internalPaymentId = payment.id;

    // See if all physical playlists are ready for printing
    const allPhysicalPlaylistsReady = await this.prisma.$queryRaw<any[]>`
            SELECT COUNT(*) as count,
                   (SELECT COUNT(*)
                    FROM payment_has_playlist
                    WHERE paymentId = ${internalPaymentId}
                    AND type = 'physical') as total
            FROM payment_has_playlist
            WHERE paymentId = ${internalPaymentId}
            AND type = 'physical'
            AND eligableForPrinter = true
          `;

    this.logger.log(
      color.blue.bold(
        `Physical playlists for payment ${color.white.bold(
          paymentId
        )} ready for printing: ${color.white.bold(
          allPhysicalPlaylistsReady[0].count
        )} / ${color.white.bold(allPhysicalPlaylistsReady[0].total)}`
      )
    );

    if (
      allPhysicalPlaylistsReady[0].total > 0 &&
      allPhysicalPlaylistsReady[0].count === allPhysicalPlaylistsReady[0].total
    ) {
      // Update payment status
      await this.prisma.payment.update({
        where: {
          paymentId,
        },
        data: {
          canBeSentToPrinter: true,
        },
      });

      this.logger.log(
        color.blue.bold('All physical playlists are ready for printing')
      );
      try {
        await this.generator.sendToPrinter(paymentId, clientIp);
      } catch (error) {
        this.logger.log(
          color.red.bold(
            `Error sending to printer from user approval: ${error}`
          )
        );
      }
    }
  }

  /**
   * Fetches the playlist's current tracks from its music service and checks
   * that they fit in the cards paid for. The tracks go through the same
   * duplicate filter as the order (the line's own allowDuplicates), and the
   * count is taken after it: the service's own track count includes the
   * duplicates the order left out, so a playlist ordered as 95 cards after
   * 5 duplicates were dropped counted as 100 and could never be reloaded.
   */
  private async validateTrackCountForReload(
    paymentId: string,
    userHash: string,
    playlistId: string
  ): Promise<{
    valid: boolean;
    paidTracks?: number;
    currentTracks?: number;
    serviceType?: string;
    locale?: string;
    tracks?: any[];
    error?: string;
  }> {
    try {
      // Get the number of tracks the user paid for, the service type, the payment locale
      // and whether the customer kept different versions of the same song
      const line = await this.verifyLine(paymentId, userHash, playlistId);
      const paymentInfo = await this.prisma.$queryRaw<any[]>`
        SELECT php.numberOfTracks as paidTracks, pl.id as playlistDbId, pl.serviceType, p.locale,
          php.allowDuplicates
        FROM payments p
        JOIN payment_has_playlist php ON php.paymentId = p.id
        JOIN playlists pl ON pl.id = php.playlistId
        WHERE php.id = ${line?.id ?? 0}
        LIMIT 1
      `;

      if (paymentInfo.length === 0) {
        return {
          valid: false,
          error: 'Payment or playlist not found',
        };
      }

      const paidTracks = paymentInfo[0].paidTracks;
      const serviceType = paymentInfo[0].serviceType || 'spotify';
      const locale = paymentInfo[0].locale || 'en';
      const allowDuplicates = !!paymentInfo[0].allowDuplicates;

      // Fresh tracks from the music service (no cache); Apple Music in the
      // storefront of the order's language
      const upgrade = Upgrade.getInstance();
      const fetched = await upgrade.fetchPlaylistTracks({
        playlistId,
        serviceType,
        locale,
        allowDuplicates,
      });
      if (!fetched.success || !fetched.tracks) {
        return { valid: false, error: fetched.error };
      }

      const tracks = fetched.tracks;
      const currentTracks = tracks.length;
      // The extra cards offered next (Upgrade.extraTracksForLine) go by
      // this same count
      await upgrade.rememberSourceTrackCount(
        playlistId,
        allowDuplicates,
        currentTracks
      );

      // Validate: service tracks must be <= paid tracks
      if (currentTracks > paidTracks) {
        this.logger.log(
          color.red.bold(
            `Reload blocked: ${serviceType} has ${currentTracks} tracks but user only paid for ${paidTracks}`
          )
        );
        return {
          valid: false,
          paidTracks,
          currentTracks,
          serviceType,
          error: 'track_limit_exceeded',
        };
      }

      return {
        valid: true,
        paidTracks,
        currentTracks,
        serviceType,
        locale,
        tracks,
      };
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error validating track count: ${error}`)
      );
      return {
        valid: false,
        error: 'Validation error',
      };
    }
  }

  /**
   * Reloads a playlist from its music service if the track count is within the paid limit.
   * This allows users to refresh their playlist data if tracks were removed or metadata changed.
   * Rate limited to once every 1 minute (bypassed in development).
   */
  public async reloadPlaylist(
    paymentId: string,
    userHash: string,
    playlistId: string
  ): Promise<{
    success: boolean;
    message?: string;
    paidTracks?: number;
    currentTracks?: number;
    error?: string;
    retryAfter?: number;
    lastReloadAt?: string;
  }> {
    try {
      // Verify ownership of the line
      const line = await this.verifyLine(paymentId, userHash, playlistId);

      if (!line) {
        return {
          success: false,
          error: 'Unauthorized',
        };
      }

      // Songs fetched again now would never reach the printed cards
      if (await this.inProduction(line)) {
        return { success: false, error: ORDER_IN_PRODUCTION };
      }

      // Get PaymentHasPlaylist to check rate limit (unless in development)
      const isDevelopment = process.env.ENVIRONMENT === 'development';

      if (!isDevelopment) {
        const payment = await this.prisma.payment.findFirst({
          where: { paymentId },
          select: { id: true },
        });

        if (!payment) {
          return {
            success: false,
            error: 'Payment not found',
          };
        }

        const playlist = await this.prisma.playlist.findFirst({
          where: { playlistId },
          select: { id: true },
        });

        if (!playlist) {
          return {
            success: false,
            error: 'Playlist not found',
          };
        }

        const paymentHasPlaylist = await this.prisma.paymentHasPlaylist.findFirst({
          where: {
            paymentId: payment.id,
            playlistId: playlist.id,
          },
          select: {
            lastReloadAt: true,
          },
        });

        if (paymentHasPlaylist?.lastReloadAt) {
          const now = new Date();
          const lastReload = new Date(paymentHasPlaylist.lastReloadAt);
          const elapsedMinutes = (now.getTime() - lastReload.getTime()) / (1000 * 60);
          const rateLimitMinutes = 1;

          if (elapsedMinutes < rateLimitMinutes) {
            const remainingMinutes = rateLimitMinutes - elapsedMinutes;
            const remainingSeconds = Math.ceil(remainingMinutes * 60);

            this.logger.log(
              color.yellow.bold(
                `Rate limit: Reload blocked for ${paymentId}. Last reload: ${elapsedMinutes.toFixed(1)} minutes ago`
              )
            );

            return {
              success: false,
              error: 'rate_limit_exceeded',
              retryAfter: remainingSeconds,
              lastReloadAt: lastReload.toISOString(),
            };
          }
        }
      } else {
        this.logger.log(
          color.cyan.bold(
            `Development mode: Rate limiting bypassed for ${paymentId}`
          )
        );
      }

      // Validate track count
      const validation = await this.validateTrackCountForReload(
        paymentId,
        userHash,
        playlistId
      );

      if (!validation.valid || !validation.tracks) {
        return {
          success: false,
          error: validation.error,
          paidTracks: validation.paidTracks,
          currentTracks: validation.currentTracks,
        };
      }

      const serviceType = validation.serviceType || 'spotify';
      const tracks = validation.tracks;

      this.logger.log(
        color.blue.bold(
          `Reloading playlist ${playlistId} (${serviceType}) for payment ${paymentId}`
        )
      );

      // Get playlist database ID
      const playlist = await this.prisma.playlist.findFirst({
        where: { playlistId },
        select: { id: true, numberOfTracks: true },
      });

      if (!playlist) {
        return {
          success: false,
          error: 'Playlist not found in database',
        };
      }

      // Store updated tracks in database with order from playlist
      const trackOrder = new Map<string, number>();
      tracks.forEach((track: any, index: number) => {
        trackOrder.set(track.id, index + 1);
      });
      await this.data.storeTracks(
        playlist.id,
        playlistId,
        tracks,
        trackOrder,
        serviceType,
        validation.locale || 'en'
      );

      // Update playlist numberOfTracks to the filtered count, as the order stored it
      await this.prisma.playlist.update({
        where: { id: playlist.id },
        data: { numberOfTracks: validation.currentTracks },
      });

      // Clear old cache entries
      const oldCacheKey = `tracks2_${playlistId}_${playlist.numberOfTracks}`;
      const newCacheKey = `tracks2_${playlistId}_${validation.currentTracks}`;
      await this.cache.del(oldCacheKey);
      await this.cache.del(newCacheKey);

      // Update lastReloadAt timestamp
      const payment = await this.prisma.payment.findFirst({
        where: { paymentId },
        select: { id: true },
      });

      if (payment) {
        const playlistDbId = playlist.id;
        await this.prisma.paymentHasPlaylist.updateMany({
          where: {
            paymentId: payment.id,
            playlistId: playlistDbId,
          },
          data: {
            lastReloadAt: new Date(),
          },
        });
      }

      // Songs added since the order have no QR code yet. Made in the
      // background so the customer does not wait for them; every PDF render
      // checks again before it uses them.
      this.generator.ensureLineQrCodes(paymentId, line.id).catch((error) => {
        this.logger.log(
          color.red.bold(
            `Making the QR codes of line ${color.white.bold(
              String(line.id)
            )} after a reload failed: ${color.white.bold(String(error))}`
          )
        );
      });

      this.logger.log(
        color.green.bold(
          `Successfully reloaded playlist ${color.white.bold(playlistId)} with ${color.white.bold(validation.currentTracks)} tracks`
        )
      );

      return {
        success: true,
        message:
          validation.currentTracks !== playlist.numberOfTracks
            ? 'Playlist reloaded successfully with updated track count'
            : 'Playlist reloaded successfully',
        paidTracks: validation.paidTracks,
        currentTracks: validation.currentTracks,
      };
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error reloading playlist: ${error}`)
      );
      return {
        success: false,
        error: 'Failed to reload playlist',
      };
    }
  }

  /**
   * Regenerates PDFs and sends the download mail for a digital order.
   */
  public async regenerateAndMail(
    paymentId: string,
    userHash: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Rebuilds every line of the order: the buyer's to ask for
      if (!(await this.verifyBuyer(paymentId, userHash))) {
        return { success: false, error: 'Unauthorized' };
      }

      this.logger.log(
        color.blue.bold(
          `Regenerating PDFs and sending mail for payment ${paymentId}`
        )
      );

      // Fire and forget - regenerate PDFs and send digital mail
      this.generator.finalizeOrder(paymentId, this.mollie, true).catch((err) => {
        this.logger.log(
          color.red.bold(`Error regenerating PDFs: ${err}`)
        );
      });

      return { success: true };
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error in regenerateAndMail: ${error}`)
      );
      return { success: false, error: 'Failed to regenerate PDFs' };
    }
  }

  public static getInstance(): Suggestion {
    if (!Suggestion.instance) {
      Suggestion.instance = new Suggestion();
    }
    return Suggestion.instance;
  }
}

export default Suggestion;
