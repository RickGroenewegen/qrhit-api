import { ApiResult } from './interfaces/ApiResult';
import { Client, HTTPClient } from 'mollie-api-typescript';
import { MollieLocale, MollieMethod } from './data/mollie-types';
import {
  CURRENCIES,
  LOCALES,
  MARKETS,
  PAYMENT_FALLBACK,
} from './data/shared/shared-data.generated';
import { Payment, Prisma } from '@prisma/client';
import PrismaInstance from './prisma';
import { APP_PAYMENT_RETURN_PATH } from './appPaymentReturn';
import { color, white } from 'console-log-colors';
import Logger from './logger';
import Data from './data';
import Order from './order';
import Translation from './translation';
import Utils from './utils';
import Generator from './generator';
import { CartItem } from './interfaces/CartItem';
import { OrderSearch } from './interfaces/OrderSearch';
import Discount, { DiscountApplyError } from './discount';
import {
  allocateDiscount,
  buildDiscountBase,
  exVat,
  goodsVatAfterDiscount,
  round2,
} from './services/discount-allocation';
import { payLaterDetails, PayLaterDetails } from './services/pay-later';
import { CronJob } from 'cron';
import cluster from 'cluster';
import { promises as fs } from 'fs';
import Cache from './cache';
import MetaConversions from './metaConversions';
import TikTokEvents from './tiktokEvents';
import Promotional from './promotional';
import { QRGAMES_UPGRADE_PRICE } from './game';
import {
  BOX_PRICE,
  BOX_UNIT_COST,
  APP_DESIGN_PRICE,
  PRINTER_TYPE,
} from './config/constants';
import MusicServiceRegistry from './services/MusicServiceRegistry';
import AppTheme from './apptheme';
import AppDesign, { CheckoutAppDesignRequest, validateCheckoutDesigns } from './appDesign';
import Bingo from './bingo';
import PrintEnBind from './printers/printenbind';
import { extractPrintErrorMessage } from './printers/printErrorMessage';
import Mail from './mail';
import Fx from './services/fx';
import UpgradeInvoices, {
  customerFromOrder,
  customerFromUser,
  purchaserBillingOrder,
} from './upgradeInvoice';
import { sanitizeLogoFilename, clampScale } from './qr-logo';
import {
  CARD_DESIGN_SELECT,
  designInt,
  extraDesignRows,
  sanitizeExtraDesigns,
} from './cardDesigns';
import {
  isSupportedCurrency,
  SupportedCurrency,
} from './data/currency-map';
import {
  BusinessFigures,
  SalesSegment,
  businessPeriodKey,
  emptyBusinessFigures,
  getBusinessSales,
  groupBusinessSales,
  includesBusiness,
  includesConsumer,
} from './businessSales';
import {
  APP_CHANNEL,
  AppPlatform,
  SalesChannel,
  appPlatformOf,
  channelSql,
  filterLedgerByChannel,
  ledgerChannelCondition,
  ledgerChannelSql,
  paymentChannelWhere,
} from './salesChannel';
import { parseOrderSource } from './orderSource';
import {
  STORE_GAMES_PRICE,
  STORE_PAYMENT_METHOD,
  STORE_PROCEEDS_SHARE,
  StoreProduct,
  applyStorePrice,
  parseStorePlatform,
  requiredDeckProduct,
  storeCartRefusal,
  notStoreTestSql,
} from './storeProducts';
import { getFirstSale, notOwnOrderSql, periodOf, reportPeriods } from './reportPeriods';
import StorePurchases, {
  StorePurchaseError,
  VerifiedPurchase,
  parseStoreProof,
} from './storePurchases';
import { randomUUID } from 'crypto';

// How long a canceled or expired order stays before the nightly cleanup
// deletes it, so the help mail's link can still pay it
export const ABANDONED_KEEP_DAYS = 14;

// An app store order (store_…) still open after this long was never paid:
// the buyer closed the store's sheet. Nothing reminds them of it. A purchase
// the app could not report (no network) is settled on its next start well
// within this time, so the nightly cleanup deletes the row after it.
export const STORE_OPEN_KEEP_DAYS = 30;

interface ExtraTracksInvoiceContext {
  paymentHasPlaylistId: number;
  userId: number;
  originalPaymentId: string;
  extraTracks: number;
  extraBoxes: number;
}

// The VAT a payment carries, for the tax and OSS report: what was paid minus
// its ex-VAT share. totalPriceWithoutTax is the column every path keeps
// current (checkout, upgrades booked on the order, the printer's profit
// recompute), so ex-VAT and VAT always add up to totalPrice.
// productVATPrice is the goods only, without the VAT on shipping (the OSS
// page showed €192.22 for Austria in Q3 2026 where €227.04 was charged),
// and totalVATPrice misses upgrades and the recompute.
function paymentVAT(p: {
  totalPrice: number | null;
  totalPriceWithoutTax: number | null;
}): number {
  return (p.totalPrice || 0) - (p.totalPriceWithoutTax || 0);
}

// A day or month report period with business sales and no consumer ones.
function emptyConsumerSalesRow(period: string) {
  return {
    period,
    numberOfSales: 0,
    totalPrice: 0,
    totalPriceWithoutTax: 0,
    boxAmount: 0,
    totalRefunded: 0,
    gamesAmount: 0,
    gamesTotal: 0,
    gamesExVat: 0,
    appDesignAmount: 0,
    appDesignTotal: 0,
    appDesignExVat: 0,
    totalProfit: 0,
    profitAssignedCount: 0,
  };
}

// A country report row with business sales and no consumer ones.
function emptyConsumerCountryRow(country: string) {
  return {
    country,
    numberOfSales: 0,
    totalPrice: 0,
    totalPriceWithoutTax: 0,
    totalRefunded: 0,
    taxRate: null,
    totalPlaylists: 0,
    boxAmount: 0,
    gamesAmount: 0,
    gamesTotal: 0,
    gamesExVat: 0,
    appDesignAmount: 0,
    appDesignTotal: 0,
    appDesignExVat: 0,
    totalProfit: 0,
    profitAssignedCount: 0,
  };
}

class Mollie {
  private prisma = PrismaInstance.getInstance();
  private logger = new Logger();
  private data = Data.getInstance();
  private discount = new Discount();
  private order = Order.getInstance();
  private appTheme = AppTheme.getInstance();
  private translation: Translation = new Translation();
  private utils = new Utils();
  private generator = Generator.getInstance();
  private openPaymentStatus = ['open', 'pending', 'authorized'];
  private paidPaymentStatus = ['paid'];
  private failedPaymentStatus = ['failed', 'canceled', 'expired'];
  private cache = Cache.getInstance();
  private promotional = Promotional.getInstance();
  private musicServiceRegistry = MusicServiceRegistry.getInstance();
  private bingo = Bingo.getInstance();
  private printenbind = PrintEnBind.getInstance();
  private mail = Mail.getInstance();
  private fx = Fx.getInstance();

  constructor() {
    if (cluster.isPrimary) {
      this.utils.isMainServer().then(async (isMainServer) => {
        if (isMainServer || process.env['ENVIRONMENT'] === 'development') {
          this.startCron();
        }
      });
    }
  }

  /**
   * The day and month reports. `segment` adds the company lists marked as
   * sold (businessSales.ts) as business* fields, or shows only those; the
   * product filter and the channel (website or scan app, salesChannel.ts)
   * narrow the consumer orders only. Every row carries both sets of fields,
   * zero where the segment leaves them out.
   *
   * Every day or month from the first sale's up to the current one gets a
   * row, newest first, zeros where nothing was sold (reportPeriods.ts). The
   * first sale ignores the filter, segment and channel, so they never change
   * which rows there are.
   */
  public async getSalesReport(
    groupBy: 'day' | 'month',
    filter: string = 'all',
    segment: SalesSegment = 'consumer',
    channel: SalesChannel = 'all'
  ): Promise<any[]> {
    const consumerRows: any[] = includesConsumer(segment)
      ? await this.getConsumerSalesReport(groupBy, filter, channel)
      : [];
    const businessMap = includesBusiness(segment)
      ? groupBusinessSales(await getBusinessSales(), businessPeriodKey(groupBy))
      : new Map<string, BusinessFigures>();
    const firstSale = await getFirstSale();

    const consumerMap = new Map(consumerRows.map((r) => [r.period, r]));
    const periods = reportPeriods(
      [...consumerMap.keys(), ...businessMap.keys()],
      groupBy,
      firstSale ? periodOf(firstSale, groupBy) : null,
      periodOf(new Date(), groupBy)
    ).reverse();

    return periods.map((period) => ({
      ...(consumerMap.get(period) || emptyConsumerSalesRow(period)),
      ...(businessMap.get(period) || emptyBusinessFigures()),
    }));
  }

  private async getConsumerSalesReport(
    groupBy: 'day' | 'month',
    filter: string = 'all',
    channel: SalesChannel = 'all'
  ): Promise<any[]> {
    // Rick's own orders stay out in production (the first sale leaves them
    // out too), and an app store test purchase (App Review, TestFlight, Play
    // license testers) is paid by nobody. Every query below reads payments
    // as `p`, so the channel (nothing for all) rides along here.
    const emailFilter = notOwnOrderSql('p') + notStoreTestSql('p')
      + channelSql(channel, 'p');

    const dateExpr = groupBy === 'day'
      ? "DATE_FORMAT(p.createdAt, '%Y-%m-%d')"
      : "DATE_FORMAT(p.createdAt, '%Y-%m')";

    const gamesDateExpr = groupBy === 'day'
      ? "DATE_FORMAT(gp.createdAt, '%Y-%m-%d')"
      : "DATE_FORMAT(gp.createdAt, '%Y-%m')";

    const appDesignDateExpr = groupBy === 'day'
      ? "DATE_FORMAT(adp.createdAt, '%Y-%m-%d')"
      : "DATE_FORMAT(adp.createdAt, '%Y-%m')";

    if (filter === 'all') {
      // Net out refunds proportionally. For partial refunds we scale the
      // ex-VAT portion by (totalPriceWithoutTax / totalPrice) so refund VAT
      // is allocated correctly against gross revenue.
      const results: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT
          ${dateExpr} as period,
          COUNT(*) as numberOfSales,
          COALESCE(SUM(p.totalPrice - COALESCE(p.refundAmount, 0)), 0) as totalPrice,
          COALESCE(
            SUM(
              p.totalPriceWithoutTax
              - CASE
                  WHEN p.totalPrice > 0 THEN COALESCE(p.refundAmount, 0) * (p.totalPriceWithoutTax / p.totalPrice)
                  ELSE 0
                END
            ),
            0
          ) as totalPriceWithoutTax,
          COALESCE(SUM(p.refundAmount), 0) as totalRefunded,
          COALESCE(SUM(
            CASE
              WHEN EXISTS (
                SELECT 1 FROM payment_has_playlist php
                WHERE php.paymentId = p.id AND php.type = 'physical'
              )
                THEN (CASE WHEN p.printApiPrice > 0 THEN p.profit ELSE 0 END)
              ELSE p.profit
            END
          ), 0) as totalProfit,
          COALESCE(SUM(
            CASE
              WHEN EXISTS (
                SELECT 1 FROM payment_has_playlist php
                WHERE php.paymentId = p.id AND php.type = 'physical'
              )
                THEN (CASE WHEN p.printApiPrice > 0 THEN 1 ELSE 0 END)
              ELSE 1
            END
          ), 0) as profitAssignedCount
        FROM payments p
        WHERE p.status = 'paid'
          AND p.createdAt > '2024-12-05'
          ${emailFilter}
        GROUP BY ${dateExpr}
        ORDER BY period DESC
      `);

      // Count all games (initial + upgrade), but only sum upgrade prices
      // (initial prices are already in payment totals). A games upgrade is
      // charged VAT-inclusive at the rate the row stores, so gamesExVat is
      // what it adds to profit; gamesTotal is what the customer paid.
      const gamesResults: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT
          ${gamesDateExpr} as period,
          COUNT(*) as gamesAmount,
          COALESCE(SUM(CASE WHEN gp.type = 'upgrade' THEN gp.totalPrice ELSE 0 END), 0) as gamesTotal,
          COALESCE(SUM(
            CASE WHEN gp.type = 'upgrade'
              THEN gp.totalPrice / (1 + COALESCE(gp.taxRate, 0) / 100)
              ELSE 0
            END
          ), 0) as gamesExVat
        FROM games_purchases gp
        WHERE gp.createdAt > '2024-12-05'${ledgerChannelSql(channel, 'gp')}
        GROUP BY ${gamesDateExpr}
      `);

      const gamesMap = new Map(gamesResults.map(g => [g.period, g]));

      // Count boxes ordered per period
      const boxResults: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT
          ${dateExpr} as period,
          COALESCE(SUM(php.boxQuantity), 0) as boxAmount
        FROM payment_has_playlist php
        JOIN payments p ON php.paymentId = p.id
        WHERE p.status = 'paid'
          AND p.createdAt > '2024-12-05'
          AND php.boxEnabled = 1
          ${emailFilter}
        GROUP BY ${dateExpr}
      `);

      const boxMap = new Map(boxResults.map(b => [b.period, b]));

      // App Designer bought on the account has its own Mollie payment and no
      // Payment row, so it comes from its ledger. appDesignExVat is what it
      // adds to profit (it costs nothing to deliver). Bought at checkout
      // (paymentId set) it is already in that order's totals and profit:
      // counted here, summed only there, like initial games.
      const appDesignChannel = ledgerChannelCondition(channel, 'adp');
      const appDesignResults: any[] = await this.prisma.$queryRawUnsafe(`
        SELECT
          ${appDesignDateExpr} as period,
          COUNT(*) as appDesignAmount,
          COALESCE(SUM(CASE WHEN adp.paymentId IS NULL THEN adp.totalPrice ELSE 0 END), 0) as appDesignTotal,
          COALESCE(SUM(CASE WHEN adp.paymentId IS NULL THEN adp.totalPriceWithoutTax ELSE 0 END), 0) as appDesignExVat
        FROM app_design_purchases adp${appDesignChannel ? `
        WHERE ${appDesignChannel}` : ''}
        GROUP BY ${appDesignDateExpr}
      `);

      const appDesignMap = new Map(appDesignResults.map(a => [a.period, a]));

      // A period whose only sale was App Designer has no payments row.
      const resultMap = new Map(results.map(r => [r.period, r]));
      const periods = [...new Set([...resultMap.keys(), ...appDesignMap.keys()])]
        .sort((a, b) => String(b).localeCompare(String(a)));

      return periods.map(period => {
        const r = resultMap.get(period);
        return {
          period,
          numberOfSales: Number(r?.numberOfSales) || 0,
          totalPrice: Number(r?.totalPrice) || 0,
          totalPriceWithoutTax: Number(r?.totalPriceWithoutTax) || 0,
          boxAmount: Number(boxMap.get(period)?.boxAmount) || 0,
          totalRefunded: Number(r?.totalRefunded) || 0,
          gamesAmount: Number(gamesMap.get(period)?.gamesAmount) || 0,
          gamesTotal: Number(gamesMap.get(period)?.gamesTotal) || 0,
          gamesExVat: round2(Number(gamesMap.get(period)?.gamesExVat) || 0),
          appDesignAmount: Number(appDesignMap.get(period)?.appDesignAmount) || 0,
          appDesignTotal: Number(appDesignMap.get(period)?.appDesignTotal) || 0,
          appDesignExVat: Number(appDesignMap.get(period)?.appDesignExVat) || 0,
          totalProfit: Number(r?.totalProfit) || 0,
          profitAssignedCount: Number(r?.profitAssignedCount) || 0,
        };
      });
    }

    let typeFilter = '';
    if (filter === 'digital') {
      typeFilter = "AND php.type = 'digital'";
    } else if (filter === 'sheets') {
      typeFilter = "AND php.type = 'physical' AND php.subType = 'sheets'";
    } else if (filter === 'cards') {
      typeFilter = "AND php.type = 'physical' AND (php.subType = 'none' OR php.subType IS NULL)";
    }

    // For filtered views we approximate refund share per line item as
    // (line gross / payment gross). Partial refunds on multi-line orders
    // therefore distribute across the order's line items uniformly.
    const results: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT
        ${dateExpr} as period,
        COUNT(DISTINCT p.id) as numberOfSales,
        COALESCE(
          SUM(
            php.price
            - CASE
                WHEN p.totalPrice > 0 THEN COALESCE(p.refundAmount, 0) * (php.price / p.totalPrice)
                ELSE 0
              END
          ),
          0
        ) as totalPrice,
        COALESCE(
          SUM(
            php.priceWithoutVAT
            - CASE
                WHEN p.totalPrice > 0 THEN COALESCE(p.refundAmount, 0) * (php.priceWithoutVAT / p.totalPrice)
                ELSE 0
              END
          ),
          0
        ) as totalPriceWithoutTax,
        COALESCE(
          SUM(
            CASE
              WHEN p.totalPrice > 0 THEN COALESCE(p.refundAmount, 0) * (php.price / p.totalPrice)
              ELSE 0
            END
          ),
          0
        ) as totalRefunded
      FROM payment_has_playlist php
      JOIN payments p ON php.paymentId = p.id
      WHERE p.status = 'paid'
        AND p.createdAt > '2024-12-05'
        ${emailFilter}
        ${typeFilter}
      GROUP BY ${dateExpr}
      ORDER BY period DESC
    `);

    // Profit summed at the payment level (once per payment) restricted to
    // payments that have at least one line item matching the filter.
    const profitResults: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT
        ${dateExpr} as period,
        COALESCE(SUM(
          CASE
            WHEN EXISTS (
              SELECT 1 FROM payment_has_playlist php
              WHERE php.paymentId = p.id AND php.type = 'physical'
            )
              THEN (CASE WHEN p.printApiPrice > 0 THEN p.profit ELSE 0 END)
            ELSE p.profit
          END
        ), 0) as totalProfit,
        COALESCE(SUM(
          CASE
            WHEN EXISTS (
              SELECT 1 FROM payment_has_playlist php
              WHERE php.paymentId = p.id AND php.type = 'physical'
            )
              THEN (CASE WHEN p.printApiPrice > 0 THEN 1 ELSE 0 END)
            ELSE 1
          END
        ), 0) as profitAssignedCount
      FROM payments p
      WHERE p.status = 'paid'
        AND p.createdAt > '2024-12-05'
        ${emailFilter}
        AND EXISTS (
          SELECT 1 FROM payment_has_playlist php
          WHERE php.paymentId = p.id
          ${typeFilter}
        )
      GROUP BY ${dateExpr}
    `);
    const profitMap = new Map(profitResults.map(p => [p.period, p]));

    return results.map(r => ({
      period: r.period,
      numberOfSales: Number(r.numberOfSales),
      totalPrice: Number(r.totalPrice) || 0,
      totalPriceWithoutTax: Number(r.totalPriceWithoutTax) || 0,
      boxAmount: 0,
      totalRefunded: Number(r.totalRefunded) || 0,
      gamesAmount: 0,
      gamesTotal: 0,
      appDesignAmount: 0,
      appDesignTotal: 0,
      appDesignExVat: 0,
      totalProfit: Number(profitMap.get(r.period)?.totalProfit) || 0,
      profitAssignedCount: Number(profitMap.get(r.period)?.profitAssignedCount) || 0,
    }));
  }

  /**
   * All-time totals for the dashboard's Finance card: the same figures the
   * day and month reports add up in the "Both" segment, so the card and the
   * reports agree. Consumer turnover is the reports' "Combined €"
   * (playlists, games upgrades and account App Designer, gross, refunds
   * netted) and consumer profit their "Profit €" (ex-VAT profit of the
   * orders whose print cost is known, plus games upgrades and App Designer
   * ex-VAT). Business is the sold company lists. `turnover` and `profit` are
   * the two together. profitAssignedCount / numberOfSales is the share of
   * consumer orders that profit covers.
   */
  public async getSalesTotals(): Promise<{
    turnover: number;
    profit: number;
    numberOfSales: number;
    profitAssignedCount: number;
    consumer: { turnover: number; profit: number };
    business: {
      turnover: number;
      profit: number;
      numberOfLists: number;
      profitKnownCount: number;
    };
  }> {
    const rows: any[] = await this.getSalesReport('month', 'all', 'both');
    const consumer = { turnover: 0, profit: 0 };
    const business = { turnover: 0, profit: 0, numberOfLists: 0, profitKnownCount: 0 };
    let numberOfSales = 0;
    let profitAssignedCount = 0;
    for (const r of rows) {
      consumer.turnover += (r.totalPrice || 0) + (r.gamesTotal || 0) + (r.appDesignTotal || 0);
      consumer.profit += (r.totalProfit || 0) + (r.gamesExVat || 0) + (r.appDesignExVat || 0);
      numberOfSales += r.numberOfSales || 0;
      profitAssignedCount += r.profitAssignedCount || 0;
      business.turnover += r.businessTotal || 0;
      business.profit += r.businessProfit || 0;
      business.numberOfLists += r.businessAmount || 0;
      business.profitKnownCount += r.businessProfitKnownCount || 0;
    }
    return {
      turnover: round2(consumer.turnover + business.turnover),
      profit: round2(consumer.profit + business.profit),
      numberOfSales,
      profitAssignedCount,
      consumer: { turnover: round2(consumer.turnover), profit: round2(consumer.profit) },
      business: {
        ...business,
        turnover: round2(business.turnover),
        profit: round2(business.profit),
      },
    };
  }

  /**
   * The country report. Business sales (sold company lists) are keyed by the
   * company's country and join a consumer row of the same country whatever
   * its case; the rest get a row of their own. Sorted by consumer plus
   * business turnover.
   */
  public async getPaymentsByMonth(
    startDate: Date,
    endDate: Date,
    segment: SalesSegment = 'consumer',
    channel: SalesChannel = 'all'
  ): Promise<any[]> {
    const rows: any[] = includesConsumer(segment)
      ? await this.getConsumerPaymentsByMonth(startDate, endDate, channel)
      : [];
    const withBusiness = rows.map((r) => ({ ...r, ...emptyBusinessFigures() }));

    if (includesBusiness(segment)) {
      const sales = await getBusinessSales({ start: startDate, end: endDate });
      const byCountry = groupBusinessSales(sales, (s) => s.country);
      for (const [country, figures] of byCountry) {
        const row = withBusiness.find(
          (r) => String(r.country).toUpperCase() === country
        );
        if (row) {
          Object.assign(row, figures);
        } else {
          withBusiness.push({ ...emptyConsumerCountryRow(country), ...figures });
        }
      }
    }

    return withBusiness.sort(
      (a, b) => b.totalPrice + b.businessTotal - (a.totalPrice + a.businessTotal)
    );
  }

  private async getConsumerPaymentsByMonth(
    startDate: Date,
    endDate: Date,
    channel: SalesChannel = 'all'
  ): Promise<any[]> {
    let ignoreEmails: string[] = [];

    if (process.env['ENVIRONMENT'] == 'production') {
      ignoreEmails = ['west14@gmail.com', 'info@rickgroenewegen.nl'];
    }

    // Paid orders only, like the other reports: an open or failed payment
    // already carries totals and a profit at creation. An app store test
    // purchase is paid by nobody. The channel adds nothing for all.
    const where = {
      ...paymentChannelWhere(channel),
      status: 'paid',
      AND: [
        {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
        {
          createdAt: {
            gt: new Date('2024-12-05'),
          },
        },
        {
          OR: [{ storeEnvironment: null }, { storeEnvironment: { not: 'sandbox' } }],
        },
      ],
      email: {
        notIn: ignoreEmails,
      },
    };

    const report = await this.prisma.payment.groupBy({
      by: ['countrycode'],
      where,
      _count: {
        _all: true,
      },
      _sum: {
        totalPrice: true,
        totalPriceWithoutTax: true,
      },
      _max: {
        taxRate: true,
      },
    });

    const refundAdjustments = await this.getRefundAdjustmentsByKey(
      where,
      (p) => p.countrycode || 'Unknown'
    );

    // Count all games (initial + upgrade), but only sum upgrade prices
    // (initial prices are already in payment totals). Upgrades are charged
    // VAT-inclusive at the rate the row stores; exVat is their profit share.
    // A channel keeps the rows of its orders (an upgrade is the website's).
    const gameRows = await filterLedgerByChannel(
      this.prisma,
      await this.prisma.gamesPurchase.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
        select: {
          countrycode: true,
          taxRate: true,
          totalPrice: true,
          type: true,
          ...(channel === 'all' ? {} : { paymentId: true }),
        },
      }),
      channel
    );
    const gamesMap = new Map<string, { amount: number; total: number; exVat: number }>();
    for (const g of gameRows) {
      const key = g.countrycode || 'Unknown';
      const cur = gamesMap.get(key) || { amount: 0, total: 0, exVat: 0 };
      cur.amount += 1;
      if (g.type === 'upgrade') {
        cur.total += g.totalPrice || 0;
        cur.exVat += round2((g.totalPrice || 0) / (1 + (g.taxRate || 0) / 100));
      }
      gamesMap.set(key, cur);
    }

    // Count boxes by country
    const boxByCountry: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT p.countrycode, COALESCE(SUM(php.boxQuantity), 0) as boxAmount
      FROM payment_has_playlist php
      JOIN payments p ON php.paymentId = p.id
      WHERE p.status = 'paid'
        AND p.createdAt >= '${startDate.toISOString()}'
        AND p.createdAt <= '${endDate.toISOString()}'
        AND php.boxEnabled = 1${notStoreTestSql('p')}${channelSql(channel, 'p')}
      GROUP BY p.countrycode
    `);
    const boxMap = new Map(boxByCountry.map(b => [b.countrycode || 'Unknown', Number(b.boxAmount) || 0]));

    // App Designer by country, from its own ledger. The ex-VAT sum is what it
    // adds to profit. Every purchase is counted; only those bought on the
    // account add money, one bought at checkout (paymentId) is already in
    // its order's totals.
    const appDesignRows = await filterLedgerByChannel(
      this.prisma,
      await this.prisma.appDesignPurchase.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
        select: {
          countrycode: true,
          paymentId: true,
          totalPrice: true,
          totalPriceWithoutTax: true,
          taxRate: true,
        },
      }),
      channel
    );
    const appDesignMap = new Map<
      string,
      { amount: number; total: number; exVat: number; taxRate: number }
    >();
    for (const row of appDesignRows) {
      const key = row.countrycode || 'Unknown';
      const agg = appDesignMap.get(key) || { amount: 0, total: 0, exVat: 0, taxRate: 0 };
      agg.amount += 1;
      if (!row.paymentId) {
        agg.total = round2(agg.total + (row.totalPrice || 0));
        agg.exVat = round2(agg.exVat + (row.totalPriceWithoutTax || 0));
      }
      agg.taxRate = Math.max(agg.taxRate, row.taxRate || 0);
      appDesignMap.set(key, agg);
    }

    // Count payments whose profit has been assigned. Digital orders get profit
    // at creation; physical orders only after submission to the print API
    // (printApiPrice > 0). Mirrors the groupBy `where` so it shares the same
    // denominator as numberOfSales.
    const monthEmailFilter = (ignoreEmails.length
      ? `AND p.email NOT IN (${ignoreEmails.map(e => `'${e}'`).join(',')})`
      : '') + notStoreTestSql('p') + channelSql(channel, 'p');
    const profitAssignedByCountry: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT
        p.countrycode,
        COALESCE(SUM(
          CASE
            WHEN EXISTS (
              SELECT 1 FROM payment_has_playlist php
              WHERE php.paymentId = p.id AND php.type = 'physical'
            )
              THEN (CASE WHEN p.printApiPrice > 0 THEN p.profit ELSE 0 END)
            ELSE p.profit
          END
        ), 0) as totalProfit,
        COALESCE(SUM(
          CASE
            WHEN EXISTS (
              SELECT 1 FROM payment_has_playlist php
              WHERE php.paymentId = p.id AND php.type = 'physical'
            )
              THEN (CASE WHEN p.printApiPrice > 0 THEN 1 ELSE 0 END)
            ELSE 1
          END
        ), 0) as profitAssignedCount
      FROM payments p
      WHERE p.status = 'paid'
        AND p.createdAt >= '${startDate.toISOString()}'
        AND p.createdAt <= '${endDate.toISOString()}'
        AND p.createdAt > '2024-12-05'
        ${monthEmailFilter}
      GROUP BY p.countrycode
    `);
    const profitAssignedMap = new Map(
      profitAssignedByCountry.map(p => [
        p.countrycode || 'Unknown',
        {
          totalProfit: Number(p.totalProfit) || 0,
          profitAssignedCount: Number(p.profitAssignedCount) || 0,
        },
      ])
    );

    const detailedReport = await Promise.all(
      report.map(async (entry) => {
        const payments = await this.prisma.payment.findMany({
          where: {
            countrycode: entry.countrycode,
            createdAt: {
              gte: startDate,
              lte: endDate,
              gt: new Date('2024-12-05'),
            },
            ...paymentChannelWhere(channel),
          },
          select: {
            id: true,
          },
        });

        let totalPlaylistsSold = 0;
        for (const payment of payments) {
          const playlistsCount = await this.prisma.paymentHasPlaylist.count({
            where: {
              paymentId: payment.id,
            },
          });
          totalPlaylistsSold += playlistsCount;
        }

        const countryKey = entry.countrycode || 'Unknown';
        const gamesData = gamesMap.get(countryKey);
        const adj = refundAdjustments.get(countryKey);

        const grossTotal = entry._sum.totalPrice || 0;
        const grossExVAT = entry._sum.totalPriceWithoutTax || 0;

        return {
          country: countryKey,
          numberOfSales: entry._count._all,
          totalPrice: grossTotal - (adj?.refundedTotal || 0),
          totalPriceWithoutTax: grossExVAT - (adj?.refundedExVAT || 0),
          totalRefunded: adj?.refundedTotal || 0,
          taxRate: entry._max.taxRate,
          totalPlaylists: totalPlaylistsSold,
          boxAmount: boxMap.get(countryKey) || 0,
          gamesAmount: gamesData?.amount || 0,
          gamesTotal: gamesData?.total || 0,
          gamesExVat: round2(gamesData?.exVat || 0),
          appDesignAmount: appDesignMap.get(countryKey)?.amount || 0,
          appDesignTotal: appDesignMap.get(countryKey)?.total || 0,
          appDesignExVat: appDesignMap.get(countryKey)?.exVat || 0,
          totalProfit: profitAssignedMap.get(countryKey)?.totalProfit || 0,
          profitAssignedCount: profitAssignedMap.get(countryKey)?.profitAssignedCount || 0,
        };
      })
    );

    // Countries whose only sales this month were App Designer or games
    // upgrades, which have no payments row.
    const reportedCountries = new Set(detailedReport.map(r => r.country));
    const extraCountries = new Set([...appDesignMap.keys(), ...gamesMap.keys()]);
    for (const countryKey of extraCountries) {
      if (reportedCountries.has(countryKey)) continue;
      const appDesign = appDesignMap.get(countryKey);
      const gamesData = gamesMap.get(countryKey);
      if (!appDesign && !(gamesData && gamesData.total > 0)) continue;
      detailedReport.push({
        country: countryKey,
        numberOfSales: 0,
        totalPrice: 0,
        totalPriceWithoutTax: 0,
        totalRefunded: 0,
        taxRate: appDesign?.taxRate ?? null,
        totalPlaylists: 0,
        boxAmount: 0,
        gamesAmount: gamesData?.amount || 0,
        gamesTotal: gamesData?.total || 0,
        gamesExVat: round2(gamesData?.exVat || 0),
        appDesignAmount: appDesign?.amount || 0,
        appDesignTotal: appDesign?.total || 0,
        appDesignExVat: appDesign?.exVat || 0,
        totalProfit: 0,
        profitAssignedCount: 0,
      });
    }

    return detailedReport.sort((a, b) => b.totalPrice - a.totalPrice);
  }

  public async getPaymentsByTaxRate(
    startDate: Date,
    endDate: Date
  ): Promise<any> {
    let ignoreEmails: string[] = [];

    if (process.env['ENVIRONMENT'] == 'production') {
      ignoreEmails = ['west14@gmail.com', 'info@rickgroenewegen.nl'];
    }

    const where = {
      status: 'paid',
      AND: [
        {
          createdAt: {
            gte: startDate,
            lte: endDate,
          },
        },
        {
          createdAt: {
            gt: new Date('2024-12-05'),
          },
        },
        // Not what an app store sold: the store is the seller and pays the
        // VAT, so those sales are not on our OSS return or the consumer
        // invoice. The stores' payouts are booked as their own revenue.
        {
          OR: [
            { paymentMethod: null },
            { paymentMethod: { notIn: Object.values(STORE_PAYMENT_METHOD) } },
          ],
        },
      ],
      email: {
        notIn: ignoreEmails,
      },
    };

    // Group payments by (zone, taxRate). Zone is derived from countrycode:
    //   NL     → Binnenland
    //   EU !NL → EU
    //   other  → Export (non-EU, charged 0% VAT)
    const rows = await this.prisma.payment.findMany({
      where,
      select: {
        paymentId: true,
        createdAt: true,
        countrycode: true,
        taxRate: true,
        totalPrice: true,
        totalPriceWithoutTax: true,
        refundAmount: true,
        reverseCharge: true,
        vatIdChecked: true,
        companyName: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    type Agg = {
      zone: string;
      countrycode: string;
      taxRate: number;
      firstPaymentId: string;
      numberOfSales: number;
      totalPrice: number;
      totalPriceWithoutTax: number;
      vat: number;
    };
    const paymentKey = (zone: string, countrycode: string, taxRate: number) =>
      `${zone}|${countrycode}|${taxRate}`;
    const agg = new Map<string, Agg>();
    for (const r of rows) {
      const zone = this.getTaxZone(r.countrycode);
      const countrycode = (r.countrycode || '').toUpperCase();
      const taxRate = r.taxRate || 0;
      const key = paymentKey(zone, countrycode, taxRate);
      const cur = agg.get(key) || {
        zone,
        countrycode,
        taxRate,
        firstPaymentId: r.paymentId,
        numberOfSales: 0,
        totalPrice: 0,
        totalPriceWithoutTax: 0,
        vat: 0,
      };
      cur.numberOfSales += 1;
      cur.totalPrice += r.totalPrice || 0;
      cur.totalPriceWithoutTax += r.totalPriceWithoutTax || 0;
      cur.vat += paymentVAT(r);
      agg.set(key, cur);
    }

    const refundAdjustments = await this.getRefundAdjustmentsByKey(where, (p) =>
      paymentKey(
        this.getTaxZone(p.countrycode),
        (p.countrycode || '').toUpperCase(),
        p.taxRate || 0
      )
    );

    // Games: count all rows (initial + upgrade) but only sum upgrade prices.
    // Initial games are free signups so they have no VAT impact, but the count
    // mirrors the monthly report so the two reports reconcile. An upgrade is
    // charged VAT-inclusive at the rate its row stores (its own Mollie
    // payment, no Payment row), so its ex-VAT and VAT shares count towards
    // the row's taxable totals like App Designer's do, and a (zone, country,
    // rate) with only games upgrades still gets a row.
    const gameRows = await this.prisma.gamesPurchase.findMany({
      where: {
        createdAt: { gte: startDate, lte: endDate },
      },
      select: {
        molliePaymentId: true,
        countrycode: true,
        taxRate: true,
        totalPrice: true,
        type: true,
      },
    });
    type GamesAgg = { amount: number; total: number; exVat: number; vat: number };
    const addGames = (map: Map<string, GamesAgg>, key: string, g: (typeof gameRows)[number]) => {
      const cur = map.get(key) || { amount: 0, total: 0, exVat: 0, vat: 0 };
      cur.amount += 1;
      if (g.type === 'upgrade') {
        const total = g.totalPrice || 0;
        const exVat = round2(total / (1 + (g.taxRate || 0) / 100));
        cur.total += total;
        cur.exVat += exVat;
        cur.vat += round2(total - exVat);
      }
      map.set(key, cur);
    };
    const gamesMap = new Map<string, GamesAgg>();
    for (const g of gameRows) {
      const zone = this.getTaxZone(g.countrycode);
      const countrycode = (g.countrycode || '').toUpperCase();
      const taxRate = g.taxRate || 0;
      const key = paymentKey(zone, countrycode, taxRate);
      addGames(gamesMap, key, g);
      if (g.type === 'upgrade' && !agg.has(key)) {
        agg.set(key, {
          zone,
          countrycode,
          taxRate,
          firstPaymentId: g.molliePaymentId || '',
          numberOfSales: 0,
          totalPrice: 0,
          totalPriceWithoutTax: 0,
          vat: 0,
        });
      }
    }

    // App Designer bought on the account: paid through its own Mollie
    // payment, with no Payment row. Its ledger stores the VAT split, and both
    // parts count towards the row's taxable totals (totalPriceWithoutTax,
    // totalVAT). totalPrice and numberOfSales stay the playlists'; appDesign*
    // is the breakdown. A (zone, country, rate) with only App Designer sales
    // still gets a row.
    //
    // Bought at checkout (paymentId set) it is already inside that order's
    // totals and VAT, so it is counted but adds no money here.
    // appDesignCheckoutExVat carries its ex-VAT share only so the MoneyBird
    // invoice can book it on the App Designer line instead of under sales.
    const appDesignRows = await this.prisma.appDesignPurchase.findMany({
      where: {
        createdAt: { gte: startDate, lte: endDate },
      },
      select: {
        molliePaymentId: true,
        paymentId: true,
        countrycode: true,
        taxRate: true,
        totalPrice: true,
        totalPriceWithoutTax: true,
        totalVAT: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    type AppDesignAgg = {
      amount: number;
      total: number;
      exVat: number;
      vat: number;
      checkoutExVat: number;
    };
    const addAppDesign = (
      map: Map<string, AppDesignAgg>,
      key: string,
      a: (typeof appDesignRows)[number]
    ) => {
      const cur = map.get(key) || { amount: 0, total: 0, exVat: 0, vat: 0, checkoutExVat: 0 };
      cur.amount += 1;
      if (!a.paymentId) {
        cur.total += a.totalPrice || 0;
        cur.exVat += a.totalPriceWithoutTax || 0;
        cur.vat += a.totalVAT || 0;
      } else {
        cur.checkoutExVat += a.totalPriceWithoutTax || 0;
      }
      map.set(key, cur);
    };
    const appDesignMap = new Map<string, AppDesignAgg>();
    for (const a of appDesignRows) {
      const zone = this.getTaxZone(a.countrycode);
      const countrycode = (a.countrycode || '').toUpperCase();
      const taxRate = a.taxRate || 0;
      const key = paymentKey(zone, countrycode, taxRate);
      addAppDesign(appDesignMap, key, a);
      if (!agg.has(key)) {
        agg.set(key, {
          zone,
          countrycode,
          taxRate,
          firstPaymentId: a.molliePaymentId,
          numberOfSales: 0,
          totalPrice: 0,
          totalPriceWithoutTax: 0,
          vat: 0,
        });
      }
    }

    const detailedReport = Array.from(agg.values()).map((entry) => {
      const key = paymentKey(entry.zone, entry.countrycode, entry.taxRate);
      const gamesData = gamesMap.get(key);
      const appDesign = appDesignMap.get(key);
      const adj = refundAdjustments.get(key);
      return {
        zone: entry.zone,
        countrycode: entry.countrycode,
        taxRate: entry.taxRate,
        firstPaymentId: entry.firstPaymentId,
        numberOfSales: entry.numberOfSales,
        totalPrice: entry.totalPrice - (adj?.refundedTotal || 0),
        totalPriceWithoutTax:
          entry.totalPriceWithoutTax -
          (adj?.refundedExVAT || 0) +
          (gamesData?.exVat || 0) +
          (appDesign?.exVat || 0),
        totalVAT:
          entry.vat -
          (adj?.refundedVAT || 0) +
          (gamesData?.vat || 0) +
          (appDesign?.vat || 0),
        totalRefunded: adj?.refundedTotal || 0,
        gamesAmount: gamesData?.amount || 0,
        gamesTotal: gamesData?.total || 0,
        gamesExVat: gamesData?.exVat || 0,
        gamesVAT: gamesData?.vat || 0,
        appDesignAmount: appDesign?.amount || 0,
        appDesignTotal: appDesign?.total || 0,
        appDesignExVat: appDesign?.exVat || 0,
        appDesignVAT: appDesign?.vat || 0,
        appDesignCheckoutExVat: appDesign?.checkoutExVat || 0,
      };
    });

    const zoneOrder = { NL: 0, EU: 1, EXPORT: 2 } as const;
    detailedReport.sort((a, b) => {
      const za = zoneOrder[a.zone as keyof typeof zoneOrder] ?? 9;
      const zb = zoneOrder[b.zone as keyof typeof zoneOrder] ?? 9;
      if (za !== zb) return za - zb;
      if (a.countrycode !== b.countrycode)
        return a.countrycode.localeCompare(b.countrycode);
      return b.taxRate - a.taxRate;
    });

    // OSS breakdown: per-country × taxRate within EU (excluding NL).
    // Required for the Unieregeling (One Stop Shop) quarterly return.
    //
    // Reverse charge (an EU business whose VAT ID VIES confirmed at
    // checkout, charged 0%) is no OSS sale: it goes on the Dutch return (3b)
    // and the ICP declaration, so it is left out here and listed apart as
    // `reverseCharge`. QRGames and App Designer bought with such an order
    // carry its 0% and stay out with it.
    const reverseChargeOrderIds = new Set(
      rows.filter((r) => r.reverseCharge).map((r) => r.paymentId)
    );
    const reverseCharge = rows
      .filter((r) => r.reverseCharge)
      .map((r) => {
        const refunded = r.refundAmount || 0;
        return {
          paymentId: r.paymentId,
          createdAt: r.createdAt,
          country: (r.countrycode || '').toUpperCase(),
          vatId: r.vatIdChecked || '',
          companyName: r.companyName || '',
          totalPrice: round2((r.totalPrice || 0) - refunded),
          totalRefunded: refunded,
        };
      });

    const ossKey = (country: string, taxRate: number) =>
      `${country}|${taxRate}`;
    const ossAgg = new Map<
      string,
      {
        country: string;
        taxRate: number;
        numberOfSales: number;
        totalPrice: number;
        totalPriceWithoutTax: number;
        vat: number;
      }
    >();
    for (const r of rows) {
      if (this.getTaxZone(r.countrycode) !== 'EU' || r.reverseCharge) continue;
      const country = (r.countrycode || '').toUpperCase();
      const taxRate = r.taxRate || 0;
      const key = ossKey(country, taxRate);
      const cur = ossAgg.get(key) || {
        country,
        taxRate,
        numberOfSales: 0,
        totalPrice: 0,
        totalPriceWithoutTax: 0,
        vat: 0,
      };
      cur.numberOfSales += 1;
      cur.totalPrice += r.totalPrice || 0;
      cur.totalPriceWithoutTax += r.totalPriceWithoutTax || 0;
      cur.vat += paymentVAT(r);
      ossAgg.set(key, cur);
    }

    const ossRefundAdjustments = await this.getRefundAdjustmentsByKey(
      { ...where, reverseCharge: false },
      (p) => {
        if (this.getTaxZone(p.countrycode) !== 'EU') return '';
        return ossKey((p.countrycode || '').toUpperCase(), p.taxRate || 0);
      }
    );

    const ossGamesMap = new Map<string, GamesAgg>();
    for (const g of gameRows) {
      if (this.getTaxZone(g.countrycode) !== 'EU') continue;
      if (g.molliePaymentId && reverseChargeOrderIds.has(g.molliePaymentId)) continue;
      const country = (g.countrycode || '').toUpperCase();
      const taxRate = g.taxRate || 0;
      const key = ossKey(country, taxRate);
      addGames(ossGamesMap, key, g);
      if (g.type === 'upgrade' && !ossAgg.has(key)) {
        ossAgg.set(key, {
          country,
          taxRate,
          numberOfSales: 0,
          totalPrice: 0,
          totalPriceWithoutTax: 0,
          vat: 0,
        });
      }
    }

    // App Designer, same treatment as in the rows above.
    const ossAppDesignMap = new Map<string, AppDesignAgg>();
    for (const a of appDesignRows) {
      if (this.getTaxZone(a.countrycode) !== 'EU') continue;
      if (a.paymentId && reverseChargeOrderIds.has(a.molliePaymentId)) continue;
      const country = (a.countrycode || '').toUpperCase();
      const taxRate = a.taxRate || 0;
      const key = ossKey(country, taxRate);
      addAppDesign(ossAppDesignMap, key, a);
      if (!ossAgg.has(key)) {
        ossAgg.set(key, {
          country,
          taxRate,
          numberOfSales: 0,
          totalPrice: 0,
          totalPriceWithoutTax: 0,
          vat: 0,
        });
      }
    }

    const ossBreakdown = Array.from(ossAgg.values()).map((entry) => {
      const key = ossKey(entry.country, entry.taxRate);
      const gamesData = ossGamesMap.get(key);
      const appDesign = ossAppDesignMap.get(key);
      const adj = ossRefundAdjustments.get(key);
      return {
        country: entry.country,
        taxRate: entry.taxRate,
        numberOfSales: entry.numberOfSales,
        totalPrice: entry.totalPrice - (adj?.refundedTotal || 0),
        totalPriceWithoutTax:
          entry.totalPriceWithoutTax -
          (adj?.refundedExVAT || 0) +
          (gamesData?.exVat || 0) +
          (appDesign?.exVat || 0),
        totalVAT:
          entry.vat -
          (adj?.refundedVAT || 0) +
          (gamesData?.vat || 0) +
          (appDesign?.vat || 0),
        totalRefunded: adj?.refundedTotal || 0,
        gamesAmount: gamesData?.amount || 0,
        gamesTotal: gamesData?.total || 0,
        gamesExVat: gamesData?.exVat || 0,
        gamesVAT: gamesData?.vat || 0,
        appDesignAmount: appDesign?.amount || 0,
        appDesignTotal: appDesign?.total || 0,
        appDesignExVat: appDesign?.exVat || 0,
        appDesignVAT: appDesign?.vat || 0,
        appDesignCheckoutExVat: appDesign?.checkoutExVat || 0,
      };
    });

    ossBreakdown.sort((a, b) => {
      if (a.country !== b.country) return a.country.localeCompare(b.country);
      return b.taxRate - a.taxRate;
    });

    return { rows: detailedReport, ossBreakdown, reverseCharge };
  }

  private getTaxZone(countryCode: string | null | undefined): string {
    if (!countryCode) return 'EXPORT';
    const cc = countryCode.toUpperCase();
    if (cc === 'NL') return 'NL';
    if (this.data.euCountryCodes.includes(cc)) return 'EU';
    return 'EXPORT';
  }

  /**
   * Fetch refunded payments matching `where` and aggregate refund shares per
   * key. Partial refunds are split proportionally across ex-VAT and VAT using
   * the original row's (totalPriceWithoutTax / totalPrice) ratio so tax
   * reports stay balanced after netting.
   */
  private async getRefundAdjustmentsByKey<K>(
    where: Prisma.PaymentWhereInput,
    keyFn: (p: {
      createdAt: Date;
      countrycode: string | null;
      taxRate: number | null;
    }) => K
  ): Promise<
    Map<
      K,
      {
        refundedTotal: number;
        refundedExVAT: number;
        refundedVAT: number;
      }
    >
  > {
    const refunded = await this.prisma.payment.findMany({
      where: {
        ...where,
        refundAmount: { gt: 0 },
      },
      select: {
        createdAt: true,
        countrycode: true,
        taxRate: true,
        totalPrice: true,
        totalPriceWithoutTax: true,
        refundAmount: true,
      },
    });

    const adjustments = new Map<
      K,
      { refundedTotal: number; refundedExVAT: number; refundedVAT: number }
    >();
    for (const p of refunded) {
      const gross = p.totalPrice || 0;
      const refund = p.refundAmount || 0;
      if (gross <= 0 || refund <= 0) continue;
      const ratio = refund / gross;
      const key = keyFn(p);
      const current = adjustments.get(key) || {
        refundedTotal: 0,
        refundedExVAT: 0,
        refundedVAT: 0,
      };
      current.refundedTotal += refund;
      current.refundedExVAT += (p.totalPriceWithoutTax || 0) * ratio;
      current.refundedVAT += paymentVAT(p) * ratio;
      adjustments.set(key, current);
    }
    return adjustments;
  }

  public startCron(): void {
    new CronJob('0 1 * * *', async () => {
      await this.cleanPayments();
    }).start();
  }

  private async cleanPayments(): Promise<void> {
    try {
      const swept = await this.discount.sweepExpiredReservations();
      if (swept > 0) {
        this.logger.log(
          color.blue.bold(
            `Released ${color.white.bold(swept)} expired discount reservation(s).`
          )
        );
      }
    } catch (error: any) {
      this.logger.log(color.red.bold('Error sweeping discount reservations!'));
    }

    try {
      // Kept for a while instead of the same night: the help mail goes out an
      // hour after a payment ended, and its "Complete my order" link pays this
      // very row again (src/abandonedPayments.ts)
      const keepSince = new Date(
        Date.now() - ABANDONED_KEEP_DAYS * 24 * 60 * 60 * 1000
      );
      const storeKeepSince = new Date(
        Date.now() - STORE_OPEN_KEEP_DAYS * 24 * 60 * 60 * 1000
      );
      const expiredPayments = await this.prisma.payment.findMany({
        where: {
          OR: [
            {
              status: {
                in: ['expired', 'canceled'],
              },
              updatedAt: { lt: keepSince },
            },
            {
              paymentId: { startsWith: 'store_' },
              status: 'open',
              createdAt: { lt: storeKeepSince },
            },
          ],
        },
        select: {
          id: true,
        },
      });

      const expiredPaymentIds = expiredPayments.map((payment) => payment.id);

      if (expiredPaymentIds.length > 0) {
        await this.prisma.payment.deleteMany({
          where: {
            id: { in: expiredPaymentIds },
          },
        });

        this.logger.log(
          color.green.bold(
            `Deleted ${color.white.bold(
              expiredPaymentIds.length
            )} expired payments.`
          )
        );
      } else {
        this.logger.log(
          color.yellow.bold('No expired payments found to delete.')
        );
      }
    } catch (error: any) {
      this.logger.log(color.red.bold('Error cleaning expired payments!'));
    }
  }

  private async refreshCartTrackCounts(
    cart: { items: CartItem[] },
    _locale: string
  ): Promise<void> {
    for (const item of cart.items) {
      if (item.productType !== 'giftcard') {
        let tracksResult: ApiResult & { data?: { totalTracks: number } };

        // Use the correct provider based on serviceType
        const serviceType = item.serviceType || 'spotify';
        const provider = this.musicServiceRegistry.getProviderByString(serviceType);

        if (provider) {
          // The opt-out MUST be passed here. Without it the refresh re-dedupes a
          // playlist the customer chose to keep duplicates on, which then
          // (a) underprices the order, because the count below drives
          // getOrderType, and (b) truncates the PDF, because pdf.ts paginates on
          // the stored numberOfTracks.
          const result = await provider.getTracks(item.playlistId, {
            allowDuplicates: item.allowDuplicates === true,
          });
          tracksResult = {
            success: result.success,
            error: result.error,
            data: result.data ? { totalTracks: result.data.total } : undefined
          };
        } else {
          this.logger.log(
            color.yellow.bold(
              `Unknown service type '${serviceType}' for playlist ${item.playlistId}`
            )
          );
          tracksResult = { success: false, error: 'Unknown service type' };
        }

        if (tracksResult.success && tracksResult.data) {
          const freshTrackCount = tracksResult.data.totalTracks;
          if (freshTrackCount !== item.numberOfTracks) {
            this.logger.log(
              color.blue.bold(
                `Updated track count for playlist ${color.white.bold(item.playlistId)}: ` +
                `${color.white.bold(item.numberOfTracks.toString())} → ${color.white.bold(freshTrackCount.toString())}`
              )
            );
            item.numberOfTracks = freshTrackCount;

            // Recalculate price based on new track count
            const orderType = await this.order.getOrderType(
              freshTrackCount,
              item.type === 'digital',
              'cards',
              item.playlistId,
              item.subType || 'none'
            );
            if (orderType && orderType.amount) {
              item.price = orderType.amount;
            }
          }
        }
      }
    }
  }

  /**
   * Per-country payment method order, most popular first, from `paymentMethods`
   * in src/data/shared/markets.json. Mollie renders methods in array order, so
   * the first item is the highlighted choice on the checkout page. Only
   * methods activated in our Mollie account belong there (see the Mollie
   * dashboard for the live list). The order is by local popularity: PayPal
   * dominates in DE, EPS is Austria's favourite, TWINT Switzerland's (CHF
   * only, so Swiss visitors are priced in francs). Pay by Bank sits last
   * where no bank button dominates.
   *
   * Methods Mollie cannot offer us are left out, since a badge for them
   * promises what checkout never shows: SEPA direct debit was rejected for
   * the account, Trustly was withdrawn by Mollie (last payment 2026-04-24)
   * and paysafecard is off in the profile. Klarna and in3 only show when the
   * payment carries order lines and a billing address (`payLaterDetails`).
   * Riverty is left out on purpose: Mollie only takes it on a held payment
   * (`captureMode: manual`), which would hold every card, Apple Pay and
   * PayPal payment made with it on offer, see CLAUDE.md "Mollie payment
   * methods".
   */
  private static readonly METHODS_BY_COUNTRY: Record<string, MollieMethod[]> =
    Object.fromEntries(
      MARKETS.filter((m) => m.paymentMethods).map((m) => [
        m.code,
        m.paymentMethods as MollieMethod[],
      ])
    );

  /**
   * Fallback when no country signal is available. Card-first because it works
   * everywhere; PayPal as the recognisable APM; Apple Pay last because it's
   * device-gated.
   */
  private static readonly METHODS_FALLBACK: MollieMethod[] = [
    ...PAYMENT_FALLBACK,
  ] as MollieMethod[];

  /**
   * Language → country fallback, from `country` (and its `aliases`) in
   * src/data/shared/locales.json. Two roles: (1) additive when the country
   * signal differs from the language country (a Swedish-speaker in Germany
   * still gets Swish/Klarna), and (2) sole signal when no country header is
   * available (CSR/dev — no SSR injection). Ambiguous Western languages map
   * to their largest market — country signal still wins when present, so
   * production behaviour with CloudFront-Viewer-Country is unchanged.
   */
  private static readonly LANGUAGE_IMPLIES_COUNTRY: Record<string, string> =
    Object.fromEntries(
      LOCALES.filter((l) => l.country).flatMap((l) =>
        [l.code, ...(l.aliases ?? [])].map((code) => [code, l.country!])
      )
    );

  /** `mollieLocale` per language and alias, from locales.json. */
  private static readonly MOLLIE_LOCALES: Record<string, MollieLocale> =
    Object.fromEntries(
      LOCALES.filter((l) => l.mollieLocale).flatMap((l) =>
        [l.code, ...(l.aliases ?? [])].map((code) => [
          code,
          l.mollieLocale as MollieLocale,
        ])
      )
    );

  /**
   * Mollie locale resolution. Some locales depend on the country (de_DE vs
   * de_AT vs de_CH, fr_FR vs fr_BE, nl_NL vs nl_BE).
   */
  private resolveMollieLocale(
    language: string,
    country: string | null
  ): MollieLocale {
    const lang = (language || '').toLowerCase();
    const cc = (country || '').toUpperCase();

    if (lang === 'de') {
      if (cc === 'AT') return 'de_AT';
      if (cc === 'CH') return 'de_CH';
      return 'de_DE';
    }
    if (lang === 'fr') {
      if (cc === 'BE') return 'fr_BE';
      return 'fr_FR';
    }
    if (lang === 'nl') {
      if (cc === 'BE') return 'nl_BE';
      return 'nl_NL';
    }

    return Mollie.MOLLIE_LOCALES[lang] || 'en_US';
  }

  /**
   * Currencies each method is accepted in by Mollie, from `methods` in
   * src/data/shared/currencies.json (https://docs.mollie.com/docs/multicurrency).
   * A method is filtered out when the presentment currency isn't among them.
   * A method no currency lists is treated as EUR-only.
   */
  private static readonly METHOD_CURRENCY_SUPPORT: Record<string, SupportedCurrency[]> =
    CURRENCIES.reduce<Record<string, SupportedCurrency[]>>((support, c) => {
      for (const m of c.methods) (support[m] ??= []).push(c.code);
      return support;
    }, {});

  public filterMethodsByCurrency(
    methods: MollieMethod[],
    currency: SupportedCurrency
  ): MollieMethod[] {
    return methods.filter((m) => {
      const supported = Mollie.METHOD_CURRENCY_SUPPORT[m] ?? ['EUR'];
      return supported.includes(currency);
    });
  }

  /**
   * Resolve the ordered list of payment methods + Mollie locale for a given
   * customer. Country is resolved with priority:
   *   billingCountry (form input) > viewerCountry (CloudFront) > ipCountry
   * The list is the country's popularity-ordered methods, followed by the
   * language-implied country's methods (so a Swedish-speaker in Germany
   * still sees Swish), followed by a generic fallback. Duplicates are
   * removed preserving first occurrence, then filtered by currency.
   */
  public resolveMollieMethods(input: {
    language: string;
    billingCountry?: string | null;
    viewerCountry?: string | null;
    ipCountry?: string | null;
    currency: SupportedCurrency;
  }): {
    locale: MollieLocale;
    methods: MollieMethod[];
    country: string | null;
    countrySource: 'billing' | 'viewer' | 'ip' | 'none';
  } {
    const norm = (c?: string | null) =>
      c && c.length === 2 ? c.toUpperCase() : null;

    let country: string | null = null;
    let countrySource: 'billing' | 'viewer' | 'ip' | 'none' = 'none';
    if (norm(input.billingCountry)) {
      country = norm(input.billingCountry);
      countrySource = 'billing';
    } else if (norm(input.viewerCountry)) {
      country = norm(input.viewerCountry);
      countrySource = 'viewer';
    } else if (norm(input.ipCountry)) {
      country = norm(input.ipCountry);
      countrySource = 'ip';
    }

    const lang = (input.language || '').toLowerCase();
    const langCountry = Mollie.LANGUAGE_IMPLIES_COUNTRY[lang] ?? null;

    const primary = country
      ? Mollie.METHODS_BY_COUNTRY[country] ?? []
      : [];
    const secondary =
      langCountry && langCountry !== country
        ? Mollie.METHODS_BY_COUNTRY[langCountry] ?? []
        : [];

    // If neither country nor language gave us anything, use the fallback.
    const ordered =
      primary.length === 0 && secondary.length === 0
        ? Mollie.METHODS_FALLBACK
        : [...primary, ...secondary, ...Mollie.METHODS_FALLBACK];

    const seen = new Set<MollieMethod>();
    const deduped: MollieMethod[] = [];
    for (const m of ordered) {
      if (!seen.has(m)) {
        seen.add(m);
        deduped.push(m);
      }
    }

    const methods = this.filterMethodsByCurrency(deduped, input.currency);

    return {
      locale: this.resolveMollieLocale(lang, country),
      methods,
      country,
      countrySource,
    };
  }

  /** Methods Mollie only shows when the payment carries lines and addresses. */
  private static readonly PAY_LATER_METHODS: MollieMethod[] = ['klarna', 'in3'];

  /**
   * The order lines and addresses that make Klarna and in3 appear at
   * Mollie's checkout (src/services/pay-later.ts), or null when neither is
   * on offer or the order cannot carry them.
   */
  private async payLaterRequest(input: {
    methods: MollieMethod[];
    locale: string;
    cart: { items: CartItem[] };
    calc: any;
    base: ReturnType<typeof buildDiscountBase>;
    allocation: ReturnType<typeof allocateDiscount>;
    currency: SupportedCurrency;
    amount: number;
    rate: number;
    order: any;
  }): Promise<PayLaterDetails | null> {
    if (!input.methods.some((m) => Mollie.PAY_LATER_METHODS.includes(m))) {
      return null;
    }

    const invoice =
      (await this.translation.getTranslationsByPrefix(input.locale, 'invoice')) ?? {};
    const payment =
      (await this.translation.getTranslationsByPrefix(input.locale, 'payment')) ?? {};
    const shipping = invoice['shipping'] || 'shipping';
    const currency = CURRENCIES.find((c) => c.code === input.currency);

    const details = payLaterDetails({
      items: input.cart.items,
      base: input.base,
      fees: {
        boxFee: input.calc.boxFee,
        gamesFee: input.calc.gamesFee,
        appDesignFee: input.calc.appDesignFee,
      },
      allocation: input.allocation,
      currency: input.currency,
      amount: input.amount,
      rate: input.rate,
      decimals: currency?.decimals ?? 2,
      snap: currency?.snap ?? 0,
      order: input.order,
      labels: {
        playlist: payment['playlist'] || 'Playlist',
        giftBox: invoice['giftBox'] || 'Gift box',
        qrGames: invoice['qrGames'] || 'QRGames',
        appDesigner: invoice['appDesigner'] || 'App Designer',
        shipping: shipping.charAt(0).toUpperCase() + shipping.slice(1),
        discount: invoice['discount'] || 'Discount',
      },
    });
    return details;
  }

  public async clearPDFs(paymentId: string) {
    const payment = await this.getPayment(paymentId);
    const playlists = payment.PaymentHasPlaylist;

    this.logger.log(
      color.blue.bold(
        `Starting PDF deletion for payment ${color.white.bold(paymentId)} (${playlists.length} playlist(s))`
      )
    );

    let deletedCount = 0;
    let failedCount = 0;

    const deletePDF = async (filename: string, type: string) => {
      if (filename && filename !== '' && filename !== 'null') {
        const pdfPath = `${process.env['PUBLIC_DIR']}/pdf/${filename}`;
        try {
          await fs.unlink(pdfPath);
          deletedCount++;
          this.logger.log(
            color.blue.bold(`Deleted ${type} PDF: ${color.white.bold(pdfPath)}`)
          );
        } catch (e) {
          failedCount++;
          this.logger.log(
            color.yellow.bold(
              `Failed to delete ${type} PDF: ${color.white.bold(pdfPath)}`
            )
          );
        }
      }
    };

    for (const playlist of playlists) {
      await deletePDF(playlist.filename, 'standard');
      await deletePDF(playlist.filenameDigital, 'digital');
    }

    this.logger.log(
      color.blue.bold(
        `PDF deletion complete for payment ${color.white.bold(paymentId)}: ${white.bold(deletedCount.toString())} deleted, ` +
        (failedCount > 0 ? color.yellow.bold(`${failedCount} failed`) : `${white.bold(failedCount.toString())} failed`)
      )
    );
  }

  public async getPaymentList(
    search: OrderSearch & { page: number; itemsPerPage: number }
  ): Promise<{
    payments: any[];
    totalItems: number;
    needsAttentionCount: number;
    printerHoldCount: number;
  }> {
    const whereClause =
      Array.isArray(search.status) && search.status.length > 0
        ? { status: { in: search.status } }
        : {};

    // Check if text search is a number (for PaymentHasPlaylist.id search)
    const textSearchIsNumber =
      search.textSearch && !isNaN(parseInt(search.textSearch.trim(), 10));

    const textSearchClause =
      search.textSearch && search.textSearch.trim() !== ''
        ? {
            OR: [
              { fullname: { contains: search.textSearch } },
              { email: { contains: search.textSearch } },
              { orderId: { contains: search.textSearch } },
              { printApiOrderId: { contains: search.textSearch } },
              { paymentId: { contains: search.textSearch } },
              { shippingCode: { contains: search.textSearch } },
              {
                PaymentHasPlaylist: {
                  some: {
                    playlist: {
                      name: { contains: search.textSearch },
                    },
                  },
                },
              },
              {
                PaymentHasPlaylist: {
                  some: {
                    playlist: {
                      playlistId: { contains: search.textSearch },
                    },
                  },
                },
              },
              ...(textSearchIsNumber
                ? [
                    {
                      PaymentHasPlaylist: {
                        some: {
                          id: parseInt(search.textSearch.trim(), 10),
                        },
                      },
                    },
                  ]
                : []),
            ],
          }
        : {};

    const finalizedClause =
      typeof search.finalized === 'boolean'
        ? { finalized: search.finalized }
        : {};

    // Printer hold filter - if true, only include payments with printerHold = true AND at least one physical playlist
    const printerHoldFilter: Prisma.PaymentWhereInput = {
      printerHold: true,
      PaymentHasPlaylist: {
        some: {
          type: 'physical',
        },
      },
    };
    const printerHoldClause =
      typeof search.printerHold === 'boolean' && search.printerHold
        ? printerHoldFilter
        : {};

    // Needs attention filter, part one - physical orders that should have gone
    // to the printer but are still on printApiStatus = 'Created': either the
    // customer approved every playlist (userConfirmedPrinting, shown as Judged) or
    // the approval timer (canBeSentToPrinterAt) ran out. Orders on printer hold
    // are parked on purpose and have their own filter. Only Print&Bind
    // playlists count: the other printers never get an order from us.
    const notSentToPrinterFilter: Prisma.PaymentWhereInput = {
      printApiStatus: 'Created',
      printerHold: false,
      PaymentHasPlaylist: {
        some: {
          type: 'physical',
          printerType: PRINTER_TYPE.PRINTNBIND,
        },
      },
      OR: [
        {
          // Every Print&Bind playlist approved: one approved playlist of
          // several is an order still waiting for the customer
          NOT: {
            PaymentHasPlaylist: {
              some: {
                type: 'physical',
                printerType: PRINTER_TYPE.PRINTNBIND,
                userConfirmedPrinting: false,
              },
            },
          },
        },
        { canBeSentToPrinterAt: { lte: new Date() } },
        // The printer refused the order: marked as sent, yet no printer order
        // id. The hourly pass never retries these.
        { sentToPrinter: true, printApiOrderId: '' },
      ],
    };

    // Part two - paid orders that were never finalized. Generation only
    // finalizes once every track is checked, so an order that stays here has
    // nothing delivered at all, digital or physical.
    const notFinalizedFilter: Prisma.PaymentWhereInput = {
      status: 'paid',
      finalized: false,
    };

    // Part three - finalized physical orders still on 'Created' with no
    // printer order id and no approval timer. finalizeOrder marks an order
    // finalized before it builds the PDFs and only sets the timer at the end,
    // so a generation that stopped halfway leaves an order the hourly pass
    // never picks up, and finalizing it again answers "already finalized".
    const notScheduledFilter: Prisma.PaymentWhereInput = {
      status: 'paid',
      finalized: true,
      printApiStatus: 'Created',
      printApiOrderId: '',
      printerHold: false,
      canBeSentToPrinterAt: null,
      PaymentHasPlaylist: {
        some: {
          type: 'physical',
        },
      },
    };

    // Part four - sent, but Print&Bind has the order on "Wachten" (waiting)
    // for a file or an answer, and produces nothing until that is resolved.
    // The hourly tracking poll sets printApiWaitingAt
    // (src/printers/printerWaiting.ts) and clears it once the order moves on.
    const waitingAtPrinterFilter: Prisma.PaymentWhereInput = {
      printApiWaitingAt: { not: null },
      printApiShipped: false,
    };

    // `notSubmitted` is the old name of this flag, still sent by dashboards
    // loaded before the rename.
    const needsAttentionFilter: Prisma.PaymentWhereInput = {
      OR: [
        notSentToPrinterFilter,
        notFinalizedFilter,
        notScheduledFilter,
        waitingAtPrinterFilter,
      ],
    };
    const needsAttentionClause =
      search.needsAttention === true || search.notSubmitted === true
        ? needsAttentionFilter
        : {};

    // Printer type filter - if provided, only include payments with at least one physical playlist with matching printerType
    const printerTypeClause =
      search.printerType && search.printerType.trim() !== ''
        ? {
            PaymentHasPlaylist: {
              some: {
                type: 'physical',
                printerType: search.printerType,
              },
            },
          }
        : {};

    // Music service filter - if provided, only include payments holding at
    // least one playlist from that service
    const serviceTypeClause =
      search.serviceType && search.serviceType.trim() !== ''
        ? {
            PaymentHasPlaylist: {
              some: {
                playlist: {
                  serviceType: search.serviceType,
                },
              },
            },
          }
        : {};

    // Every playlist-scoped filter keys on PaymentHasPlaylist, so they have to
    // be combined with AND: spreading them into one object would let the last
    // one silently drop the others
    const buildWhereFilter = (
      holdClause: Prisma.PaymentWhereInput,
      attentionClause: Prisma.PaymentWhereInput
    ): Prisma.PaymentWhereInput => {
      const playlistClauses: Prisma.PaymentWhereInput[] = [
        holdClause,
        attentionClause,
        printerTypeClause,
        serviceTypeClause,
      ].filter((clause) => Object.keys(clause).length > 0);

      return {
        ...whereClause,
        ...textSearchClause,
        ...finalizedClause,
        ...(playlistClauses.length > 0 ? { AND: playlistClauses } : {}),
      };
    };

    const whereFilter = buildWhereFilter(
      printerHoldClause,
      needsAttentionClause
    );

    // What the list would hold with the needs attention or the printer hold
    // filter switched on and every other filter left as it is; the dashboard
    // shows them next to the checkboxes. The two exclude each other (an order
    // on hold never needs attention), so each count leaves the other filter
    // out instead of dropping to zero as soon as it is ticked.
    const [totalItems, needsAttentionCount, printerHoldCount] =
      await Promise.all([
        this.prisma.payment.count({ where: whereFilter }),
        this.prisma.payment.count({
          where: buildWhereFilter({}, needsAttentionFilter),
        }),
        this.prisma.payment.count({
          where: buildWhereFilter(printerHoldFilter, {}),
        }),
      ]);

    const payments = await this.prisma.payment.findMany({
      where: whereFilter,
      skip: (search.page - 1) * search.itemsPerPage,
      take: search.itemsPerPage,
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        paymentId: true,
        status: true,
        totalPrice: true,
        totalPriceWithoutTax: true,
        printApiPrice: true,
        createdAt: true,
        updatedAt: true,
        orderId: true,
        profit: true,
        finalized: true,
        printApiStatus: true,
        printApiTrackingLink: true,
        ownTrackingCode: true,
        ownTrackingLink: true,
        ownTrackingCreatedAt: true,
        printApiOrderRequest: true,
        printApiOrderResponse: true,
        printApiOrderId: true,
        printApiWaitingAt: true,
        printApiWaitingDetail: true,
        sentToPrinterAt: true,
        sentToPrinter: true,
        canBeSentToPrinterAt: true,
        fast: true,
        printerHold: true,
        printerHoldReason: true,
        printerHoldDetails: true,
        email: true,
        fullname: true,
        locale: true,
        address: true,
        city: true,
        zipcode: true,
        housenumber: true,
        printApiShipped: true,
        countrycode: true,
        isBusinessOrder: true,
        refundAmount: true,
        refundedAt: true,
        currency: true,
        totalPricePresentment: true,
        refundReason: true,
        // Mollie's method id, stored by the webhook; appstore / googleplay
        // for the scan app's store orders; null for free_, toolkit_ and
        // reseller_ orders, which were never paid through anyone
        paymentMethod: true,
        // "sandbox" for a store test purchase (App Review, TestFlight)
        storeEnvironment: true,
        // 'app' for an order the scan app placed (salesChannel.ts), so the
        // list can mark the ones it paid through Mollie, and which app
        channel: true,
        appPlatform: true,
        // 'chatgpt' for an order that started there (orderSource.ts)
        source: true,
        // The discount codes on the order, with what each took off (incl.
        // VAT). A released use belongs to a checkout that was never paid.
        discount: true,
        discountCodes: true,
        DiscountCodedUses: {
          where: { status: { not: 'released' } },
          orderBy: { id: 'asc' },
          select: {
            amount: true,
            discountCode: { select: { code: true, description: true } },
          },
        },
        user: {
          select: {
            hash: true,
            // For the App Designer switch on the order line: the account's
            // override and whether it ever bought the upgrade
            appDesignEnabled: true,
            _count: { select: { AppDesignPurchase: true } },
          },
        },
        PaymentHasPlaylist: {
          select: {
            id: true,
            amount: true,
            filename: true,
            eco: true,
            doubleSided: true,
            printerType: true,
            theme: true,
            themeName: true,
            background: true,
            logo: true,
            subType: true,
            blocked: true,
            // Why the line is blocked (an admin's note, a store refund)
            blockedReason: true,
            allowDuplicates: true,
            userConfirmedPrinting: true,
            // The "Played" pill: stamped by review.ts at the first card scan
            firstScannedAt: true,
            // The "Gift" pill (src/gift.ts): the account holding a redeemed
            // set, and the line's open or redeemed voucher
            ownerUserId: true,
            owner: { select: { email: true } },
            giftVoucherLines: {
              where: { voucher: { status: { in: ['open', 'claimed'] } } },
              orderBy: { id: 'desc' },
              take: 1,
              select: {
                voucher: { select: { id: true, status: true, recipientName: true, claimedAt: true } },
              },
            },
            suggestionsPending: true,
            playlistId: true,
            filenameDigital: true,
            printApiUploaded: true,
            printApiUploadResponse: true,
            type: true,
            // QR Code customization
            qrBackgroundType: true,
            qrColor: true,
            qrBackgroundColor: true,
            qrLogo: true,
            qrLogoScale: true,
            selectedFont: true,
            selectedFontSize: true,
            emoji: true,
            // Front side color/gradient
            backgroundFrontType: true,
            backgroundFrontColor: true,
            useFrontGradient: true,
            gradientFrontColor: true,
            gradientFrontDegrees: true,
            gradientFrontPosition: true,
            // Back side fields
            backgroundBackType: true,
            backgroundBack: true,
            backgroundBackColor: true,
            fontColor: true,
            useGradient: true,
            gradientBackgroundColor: true,
            gradientDegrees: true,
            gradientPosition: true,
            // Opacity
            frontOpacity: true,
            backOpacity: true,
            // Designs 2..10 when the cards alternate designs
            extraDesigns: {
              select: CARD_DESIGN_SELECT,
              orderBy: { position: 'asc' },
            },
            // Box
            boxEnabled: true,
            boxQuantity: true,
            boxFilename: true,
            boxFrontBackgroundType: true,
            boxFrontBackground: true,
            boxFrontBackgroundColor: true,
            boxFrontLogo: true,
            boxFrontLogoScale: true,
            boxFrontLogoPositionX: true,
            boxFrontLogoPositionY: true,
            boxFrontEmoji: true,
            boxBackBackgroundType: true,
            boxBackBackground: true,
            boxBackBackgroundColor: true,
            boxBackFontColor: true,
            boxBackUseGradient: true,
            boxBackGradientColor: true,
            boxBackGradientDegrees: true,
            boxBackGradientPosition: true,
            boxBackOpacity: true,
            boxBackText: true,
            boxBackSelectedFont: true,
            boxBackSelectedFontSize: true,
            // Production settings: a card template, and the version of a
            // stored one the line is pinned to (src/cardTemplates.ts)
            template: true,
            templateVersion: true,
            // Bingo
            gamesEnabled: true,
            appleStoreFront: true,
            // How-to card
            addHowToCard: true,
            addHowToCardLocale: true,
            howToCardImage: true,
            howToCardRulesImage: true,
            howToCardNumberColor: true,
            playlist: {
              select: {
                name: true,
                playlistId: true,
                serviceType: true,
                featured: true,
                template: true,
                _count: {
                  select: {
                    tracks: true,
                  },
                },
                tracks: {
                  select: {
                    track: {
                      select: {
                        trackId: true,
                      },
                    },
                  },
                  orderBy: {
                    order: 'asc',
                  },
                  take: 1,
                },
              },
            },
          },
        },
      },
    });

    // Tell the dashboard why an order needs attention. The hourly printer
    // pass skips an order as long as its playlists hold unprocessed
    // corrections (a pending flag or UserSuggestion rows), and the approval
    // timer never submits those on the customer's behalf.
    // Mirrors needsAttentionFilter above; keep the two in step.
    const now = new Date();
    const isPrintNBind = (php: (typeof payments)[number]['PaymentHasPlaylist'][number]) =>
      php.type === 'physical' && php.printerType === PRINTER_TYPE.PRINTNBIND;
    const isNotSentToPrinter = (payment: (typeof payments)[number]) =>
      payment.printApiStatus === 'Created' &&
      !payment.printerHold &&
      payment.PaymentHasPlaylist.some(isPrintNBind) &&
      (payment.PaymentHasPlaylist.filter(isPrintNBind).every(
        (php) => php.userConfirmedPrinting
      ) ||
        (payment.canBeSentToPrinterAt !== null &&
          payment.canBeSentToPrinterAt <= now) ||
        (payment.sentToPrinter && !payment.printApiOrderId));
    const isNotFinalized = (payment: (typeof payments)[number]) =>
      payment.status === 'paid' && !payment.finalized;
    const isNotScheduled = (payment: (typeof payments)[number]) =>
      payment.status === 'paid' &&
      payment.finalized &&
      payment.printApiStatus === 'Created' &&
      !payment.printApiOrderId &&
      !payment.printerHold &&
      payment.canBeSentToPrinterAt === null &&
      payment.PaymentHasPlaylist.some((php) => php.type === 'physical');
    const isWaitingAtPrinter = (payment: (typeof payments)[number]) =>
      payment.printApiWaitingAt !== null && !payment.printApiShipped;

    const attentionPayments = payments.filter(
      (payment) =>
        isNotSentToPrinter(payment) ||
        isNotFinalized(payment) ||
        isNotScheduled(payment) ||
        isWaitingAtPrinter(payment)
    );

    const suggestionCounts =
      attentionPayments.length > 0
        ? await this.prisma.userSuggestion.groupBy({
            by: ['playlistId'],
            where: {
              playlistId: {
                in: attentionPayments.flatMap((payment) =>
                  payment.PaymentHasPlaylist.map((php) => php.playlistId)
                ),
              },
            },
            _count: { _all: true },
          })
        : [];
    const suggestionsByPlaylist = new Map(
      suggestionCounts.map((row) => [row.playlistId, row._count._all])
    );

    const attentionIds = new Set(attentionPayments.map((payment) => payment.id));
    const paymentsWithAttention = payments.map((payment) => {
      // App Designer is owned per account: the dashboard's switch when it is
      // set, else a purchase (AppDesign.isEntitled, without a query per row)
      const appDesignEnabled =
        payment.user?.appDesignEnabled ??
        (payment.user?._count?.AppDesignPurchase ?? 0) > 0;
      // Which app placed it, also for a store order from before the column
      const appPlatform = appPlatformOf(payment);
      if (!attentionIds.has(payment.id)) {
        return { ...payment, appDesignEnabled, appPlatform, attention: null };
      }

      const openCorrections = payment.PaymentHasPlaylist.reduce(
        (total, php) => total + (suggestionsByPlaylist.get(php.playlistId) ?? 0),
        0
      );
      const correctionsPending = payment.PaymentHasPlaylist.some(
        (php) => php.suggestionsPending
      );

      // Most specific cause first: a refused send and open corrections both
      // explain an order that never finalized, so they outrank it. An order
      // Print&Bind is waiting on was placed, so none of the others apply.
      let reason:
        | 'printer-waiting'
        | 'printer-error'
        | 'open-corrections'
        | 'not-finalized'
        | 'not-scheduled'
        | 'not-sent' = 'not-sent';
      let printerError: string | null = null;
      let printerWaiting: { since: Date; detail: string | null } | null = null;
      if (isWaitingAtPrinter(payment)) {
        reason = 'printer-waiting';
        printerWaiting = {
          since: payment.printApiWaitingAt!,
          detail: payment.printApiWaitingDetail,
        };
      } else if (payment.sentToPrinter && !payment.printApiOrderId) {
        // The send was attempted and the printer refused it; sentToPrinter
        // stays set so the hourly pass does not retry
        reason = 'printer-error';
        printerError = extractPrintErrorMessage(payment.printApiOrderResponse);
      } else if (openCorrections > 0 || correctionsPending) {
        reason = 'open-corrections';
      } else if (isNotFinalized(payment)) {
        // Generation never completed: no PDFs, nothing delivered
        reason = 'not-finalized';
      } else if (
        isNotScheduled(payment) &&
        !payment.PaymentHasPlaylist.some((php) => php.userConfirmedPrinting)
      ) {
        // Approval makes an order eligible without a timer, so only an
        // unapproved one is left with nothing that will ever send it
        reason = 'not-scheduled';
      }

      return {
        ...payment,
        appDesignEnabled,
        appPlatform,
        attention: { reason, openCorrections, printerError, printerWaiting },
      };
    });

    return {
      payments: paymentsWithAttention,
      totalItems,
      needsAttentionCount,
      printerHoldCount,
    };
  }

  public async deletePayment(
    paymentId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Check if payment exists
      const payment = await this.prisma.payment.findUnique({
        where: { paymentId },
      });

      if (!payment) {
        return { success: false, error: 'Payment not found' };
      }

      // Delete the payment (cascading deletes will handle related records)
      await this.prisma.payment.delete({
        where: { paymentId },
      });

      return { success: true };
    } catch (error) {
      console.error('Error deleting payment:', error);
      return {
        success: false,
        error: 'Failed to delete payment from database',
      };
    }
  }

  /**
   * Raw `settlementAmount` values from the Mollie API, keyed by payment id.
   *
   * The generated SDK's payment schema has no `settlementAmount` field and
   * strips unknown keys, so the value is lifted off the raw response body
   * before it is parsed. processWebhook consumes and clears each entry.
   */
  private settlementAmounts = new Map<
    string,
    { currency: string; value: string }
  >();

  /**
   * Shared HTTP client for both Mollie clients, carrying the settlement hook.
   */
  private settlementCapture = new HTTPClient().addHook(
    'response',
    async (res, req) => {
      if (!res.ok) return;
      const id = new URL(req.url).pathname.match(
        /\/payments\/(tr_[A-Za-z0-9]+)$/
      )?.[1];
      if (!id) return;
      try {
        // clone() is mandatory: the SDK parses the same Response afterwards.
        const body: any = await res.clone().json();
        if (body?.settlementAmount?.currency && body.settlementAmount.value) {
          this.settlementAmounts.set(id, body.settlementAmount);
        }
      } catch {
        // Best effort only; never let this break payment processing.
      }
    }
  );

  /**
   * EUR settlement amount captured for a payment, or null when Mollie did not
   * return one (or settled in another currency). Consumes the entry.
   */
  private takeSettlementAmountEur(paymentId: string): number | null {
    const settlement = this.settlementAmounts.get(paymentId);
    this.settlementAmounts.delete(paymentId);
    if (!settlement || settlement.currency !== 'EUR') return null;
    const value = parseFloat(settlement.value);
    return Number.isFinite(value) ? value : null;
  }

  private mollieClient = new Client({
    security: { apiKey: process.env['MOLLIE_API_KEY']! },
    httpClient: this.settlementCapture,
  });

  private mollieClientTest = new Client({
    security: { apiKey: process.env['MOLLIE_API_KEY_TEST']! },
    httpClient: this.settlementCapture,
  });

  private async getClient(ip: string) {
    if (
      process.env['ENVIRONMENT'] == 'development' ||
      this.utils.isTrustedIp(ip)
    ) {
      return { test: true, client: this.mollieClientTest };
    } else {
      return { test: false, client: this.mollieClient };
    }
  }

  public async getPaymentUri(
    params: any,
    clientIp: string,
    waitForDirectGeneration: boolean = false,
    skipGenerationMail: boolean = false,
    fallbackCountry: string = '',
    // The platform the request came from (POST /mollie/payment: the app's
    // WebView), used for an order the app places
    requestPlatform: AppPlatform | null = null
  ): Promise<ApiResult> {
    // Declared outside the try so the catch can release any discount uses that
    // were already reserved before the failure.
    let discountUseIds: number[] = [];
    try {
      if (!params?.extraOrderData) {
        return {
          success: false,
          error: 'Invalid request: extraOrderData is required',
        };
      }

      // Backstop for the rare case where the client submits an empty
      // countrycode (digital orders previously skipped the validator, and
      // a stale prefill from a prior empty order could overwrite the
      // CloudFront-detected value with ''). Without a country the Payment
      // row ends up with an empty countrycode and VAT zone resolution
      // falls back to "Unknown" in reports.
      if (!params.extraOrderData.countrycode && fallbackCountry) {
        params.extraOrderData.countrycode = fallbackCountry;
      }

      // The scan app paying through the App Store or Google Play
      // (src/storeProducts.ts): one digital deck, no codes, and no Mollie.
      // The order is written open here; POST /mollie/check with the store's
      // proof marks it paid.
      // A browser (`ng serve` of the app) has no store: in development its
      // fake purchase is an App Store order, which /mollie/check pays as a
      // test purchase (storePurchases.ts verifyWeb).
      const storePlatform =
        parseStorePlatform(params.store?.platform) ??
        (params.store?.platform === 'web' && process.env['ENVIRONMENT'] === 'development'
          ? 'ios'
          : null);
      // An app that asks for the store must never get a Mollie payment instead
      if (params.store && !storePlatform) {
        return { success: false, error: 'store_platform' };
      }
      if (storePlatform) {
        const refusal = storeCartRefusal(params.cart);
        if (refusal) return { success: false, error: refusal };
      }
      // An order the scan app placed: its store purchases and the printed
      // orders it pays through Mollie. Recorded on the row (`channel`) for
      // the reports' Website / App toggle; the website's orders leave it null.
      const placedInApp = !!params.store || params.returnTo === 'app';
      // Which app: the store it buys in, else the WebView the request came
      // from (a printed order); the Pushover and the order list show it
      const appPlatform: AppPlatform | null = placedInApp
        ? storePlatform ?? requestPlatform
        : null;
      // Where the visit started when its link said so (QRSong! in ChatGPT);
      // stored on the row, the order stays a website order (orderSource.ts)
      const orderSource = parseOrderSource(params.source);
      // Where Mollie sends the buyer back: the site, or the scan app's return
      // page, an app link (appPaymentReturn.ts)
      const returnUrl = (molliePaymentRef?: string) => {
        const query = molliePaymentRef ? `?paymentId=${molliePaymentRef}` : '';
        return params.returnTo === 'app'
          ? `${process.env['API_URI']}${APP_PAYMENT_RETURN_PATH}${query}`
          : `${process.env['FRONTEND_URI']}/${params.locale}/generate/check_payment${query}`;
      };

      let useOrderType = 'digital';
      let description = '';
      let totalCards = 0;
      let molliePaymentId = '';
      let mollieCheckoutUrl = '';
      let molliePaymentStatus = 'noMollie';
      let molliePaymentAmount = 0;
      let discountAmount = 0;
      let discountUsed = false;
      let triggerDirectGeneration: boolean = false;

      // Refresh track counts from Spotify API (uncached) before calculating price
      await this.refreshCartTrackCounts(params.cart, params.locale);

      // App Designer ticked at checkout: only sold with at least one design
      // the checkout made from a card, and free for an account that already
      // has it (the designs are still made).
      const appDesign = AppDesign.getInstance();
      const checkoutDesigns =
        params.cart?.appDesign === true
          ? validateCheckoutDesigns(params.appDesign, params.cart.items || [], (body) =>
              appDesign.normalizeInput(body)
            )
          : new Map();
      params.cart.appDesign = checkoutDesigns.size > 0;
      let appDesignOwned = false;
      if (params.cart.appDesign) {
        const owner = await this.prisma.user.findUnique({
          where: { email: String(params.extraOrderData.email || '').trim() },
          select: { id: true },
        });
        appDesignOwned = owner ? await appDesign.isEntitled(owner.id) : false;
      }

      // Re-run the calculation server-side so we never trust a client-
      // tampered `taxRate` / `total`. MUST include the business/VAT-ID
      // fields — otherwise reverse-charge is silently lost here and the
      // Payment row ends up with mismatched taxRate vs productVATPrice.
      const calculateResult = await this.order.calculateOrder({
        orderType: params.orderType,
        countrycode: params.extraOrderData.countrycode,
        cart: params.cart,
        fast: params.extraOrderData.fast || false,
        isBusinessOrder: !!params.extraOrderData.isBusinessOrder,
        vatId: params.extraOrderData.vatId || null,
        appDesignOwned,
      });

      // calculateOrder now refuses (rather than silently returning a €0 total)
      // when we have no shipping rate for the country. Bail out before any
      // discount is redeemed, and pass the reason through to the checkout.
      if (!calculateResult?.success || !calculateResult.data) {
        return {
          success: false,
          error: (calculateResult as any)?.error === 'no_shipping'
            ? 'no_shipping'
            : 'Failed to create payment',
        };
      }

      // The product the store must be paid with, and the store's price on
      // the order instead of the web price. App Designer the e-mail already
      // owns is not sold again (the designs are still made).
      let storeProduct: StoreProduct | null = null;
      if (storePlatform) {
        const item = params.cart.items[0];
        storeProduct = requiredDeckProduct(
          item.numberOfTracks,
          this.utils.parseBoolean(item.gamesEnabled),
          params.cart.appDesign && !appDesignOwned
        );
        if (!storeProduct) return { success: false, error: 'store_cart' };
        applyStorePrice(calculateResult.data, item, storeProduct);
      }

      const paymentClientResult = await this.getClient(clientIp);
      const paymentClient = paymentClientResult.client;

      // A second "Pay" click used to find the customer's own balance still
      // reserved by their earlier, still-open Mollie payment, and then either
      // refused the code or silently charged full price. Release those
      // reservations first; cancelling the stale Mollie payment is a courtesy
      // (iDEAL payments are usually not cancelable) and its failure is fine.
      const customerEmail: string = String(
        params.extraOrderData.email || ''
      ).trim();
      const cartCodes = Discount.normalizeCodes(params.cart.discounts);
      if (cartCodes.length > 0 && customerEmail) {
        const superseded = await this.discount.supersedeOpenReservations(
          customerEmail,
          cartCodes
        );
        for (const stalePaymentId of superseded.paymentIds) {
          try {
            await paymentClient.payments.cancel({ paymentId: stalePaymentId });
            this.logger.log(
              color.blue.bold('Cancelled superseded payment: ') +
                color.white.bold(stalePaymentId)
            );
          } catch (e) {
            this.logger.log(
              color.yellow.bold(
                `Could not cancel superseded payment ${color.white.bold(
                  stalePaymentId
                )}: ${e instanceof Error ? e.message : String(e)}`
              )
            );
          }
        }
      }

      // Throws DiscountApplyError when a code in the cart cannot be applied,
      // so the customer is told instead of being charged the full amount.
      const discountResult = await this.discount.calculateDiscounts(
        params.cart,
        calculateResult.data,
        customerEmail
      );

      discountAmount = discountResult.discountAmount;
      discountUseIds = discountResult.discountUseIds;
      discountUsed = discountResult.discountUsed;

      if (discountAmount > calculateResult.data.total) {
        discountAmount = calculateResult.data.total;
      }

      const discountBase = buildDiscountBase(calculateResult.data);
      const allocation = allocateDiscount(discountAmount, discountBase);

      calculateResult.data.total = round2(
        calculateResult.data.total - discountAmount
      );
      calculateResult.data.discount = discountAmount;

      const translations = await this.translation.getTranslationsByPrefix(
        params.locale,
        'payment'
      );

      // if any of params.items has a type of 'physical' then we need to set useOrderType to 'physical'
      for (let i = 0; i < params.cart.items.length; i++) {
        if (params.cart.items[i].type == 'physical') {
          useOrderType = 'physical';
          totalCards += params.cart.items[i].amount;
        }
      }

      if (params.cart.items[0].productType == 'giftcard') {
        description = `${translations!.giftcard}`;
      } else {
        description = `${translations!.playlist} : ${
          params.cart.items[0].playlistName
        }`;
      }

      if (params.cart.items.length > 1) {
        // If it only contains giftcards, we can use the giftcard translation
        if (
          params.cart.items.every((item: any) => item.productType == 'giftcard')
        ) {
          description = `${params.cart.items.length}x ${
            translations!.giftcards
          }`;
        } else if (
          // If it only contains playlists, we can use the playlist translation
          params.cart.items.every((item: any) => item.productType == 'playlist')
        ) {
          description = `${params.cart.items.length}x ${
            translations!.playlists
          }`;
        } else {
          // If it contains a mix of playlists and giftcards, we can use the items translation
          description = `${params.cart.items.length}x ${translations!.items}`;
        }
      }

      // Description is 255 characters max
      if (description.length > 255) {
        description = description.substring(0, 250);
      }

      // Resolve the presentment currency: request override → EUR fallback.
      const requestedCurrency: string = isSupportedCurrency(params.currency)
        ? params.currency
        : 'EUR';

      // Single FX call with built-in EUR fallback (shared with merchantcenter).
      const converted = await this.fx.tryConvert(
        calculateResult.data.total,
        requestedCurrency
      );
      const presentmentAmount = converted.amount;
      const presentmentRate = converted.rate;
      const presentmentCurrency: SupportedCurrency = converted.currency;

      // The uuid the app hands to the store with the purchase
      // (appAccountToken), which the check matches against this order.
      const storeToken = storeProduct ? randomUUID() : '';

      if (storeProduct) {
        molliePaymentId = `store_${storeToken}`;
        molliePaymentAmount = calculateResult.data.total;
        molliePaymentStatus = 'open';
        mollieCheckoutUrl = '';
      } else if (calculateResult.data.total === 0 && discountUsed) {
        // Handle free orders (with discount)
        molliePaymentId = `free_${this.utils.generateRandomString(10)}`;
        molliePaymentAmount = 0;
        molliePaymentStatus = 'paid';
        mollieCheckoutUrl = `${process.env['FRONTEND_URI']}/${params.locale}/generate/progress`;
        triggerDirectGeneration = true;
      } else {
        if (calculateResult.data.total <= 3) {
          throw new Error('Order calculation');
        }

        // IP-based country is the lowest-trust fallback; only used when the
        // billing form and CloudFront viewer header don't give us anything.
        let ipCountry = '';
        try {
          const location = await this.utils.lookupIp(clientIp);
          if (location && location.country_code) {
            ipCountry = location.country_code;
          }
        } catch (error) {
          console.error('Error looking up IP for payment methods:', error);
        }

        const resolved = this.resolveMollieMethods({
          language: params.locale,
          billingCountry: params.extraOrderData?.countrycode,
          viewerCountry: params.viewerCountry,
          ipCountry,
          currency: presentmentCurrency,
        });
        const paymentMethods = resolved.methods;

        // Pay later is extra: whatever goes wrong building it, the payment
        // goes out as it did before.
        let payLater: PayLaterDetails | null = null;
        try {
          payLater = await this.payLaterRequest({
            methods: paymentMethods,
            locale: params.locale,
            cart: params.cart,
            calc: calculateResult.data,
            base: discountBase,
            allocation,
            currency: presentmentCurrency,
            amount: presentmentAmount,
            rate: presentmentRate,
            order: params.extraOrderData,
          });
        } catch (e) {
          console.error('Building the pay-later lines failed, paying without them', e);
        }

        this.logger.log(
          color.blue.bold(
            `Mollie methods resolved: country=${color.white.bold(
              resolved.country || '-'
            )} (source=${color.white.bold(resolved.countrySource)}) language=${color.white.bold(
              params.locale
            )} currency=${color.white.bold(presentmentCurrency)} → ${color.white.bold(
              paymentMethods.join(',')
            )} pay-later=${color.white.bold(
              payLater ? `${payLater.lines.length} lines` : 'no'
            )}`
          )
        );

        const paymentRequest = {
          amount: {
            currency: presentmentCurrency,
            value: presentmentAmount.toFixed(2),
          },
          metadata: {
            clientIp,
            refreshPlaylists: params.refreshPlaylists.join(','),
          },
          method: paymentMethods,
          description: description,
          redirectUrl: returnUrl(),
          webhookUrl: `${process.env['API_URI']}/mollie/webhook`,
          locale: resolved.locale,
        };

        let payment;
        try {
          payment = await paymentClient.payments.create({
            paymentRequest: payLater
              ? { ...paymentRequest, ...payLater }
              : paymentRequest,
          });
        } catch (e: any) {
          // Lines Mollie refuses must never cost the sale: create the payment
          // as before, and pay-later just does not show.
          const status = Number(e?.statusCode);
          if (!payLater || !(status >= 400 && status < 500)) throw e;
          this.logger.log(
            color.yellow.bold('Mollie refused the pay-later lines: ') +
              color.white.bold(`${e?.detail ?? e?.message}${e?.field ? ` (${e.field})` : ''}`) +
              color.yellow.bold(', creating the payment without them')
          );
          // To PostHog too: a refusal on every payment would otherwise hide
          // pay later for good without anyone noticing, as it did for two years.
          console.error('Mollie refused the pay-later lines', e);
          payment = await paymentClient.payments.create({ paymentRequest });
        }

        // The payment id only exists after creation, so the redirect URL is
        // patched here. Without it the return trip carries no reference at all
        // and the frontend depends entirely on localStorage — which does not
        // survive the redirect when the browser blocks storage (Safari
        // "Block All Cookies"), stranding customers who have already paid.
        try {
          await paymentClient.payments.update({
            paymentId: payment.id,
            requestBody: {
              redirectUrl: returnUrl(payment.id),
            },
          });
        } catch (e) {
          this.logger.log(
            color.yellow.bold(
              `Could not attach paymentId to redirect URL for ${color.white.bold(
                payment.id
              )}: ${e instanceof Error ? e.message : String(e)}`
            )
          );
        }

        molliePaymentId = payment.id;
        molliePaymentAmount = Math.round(calculateResult.data.total * 100) / 100;
        molliePaymentStatus = payment.status;
        mollieCheckoutUrl = payment.links.checkout?.href!;
      }

      const userDatabaseId = await this.data.storeUser({
        userId: params.extraOrderData.email,
        email: params.extraOrderData.email,
        displayName: params.extraOrderData.fullname,
        locale: params.locale,
      });

      const playlistDatabaseIds = await this.data.storePlaylists(
        userDatabaseId,
        params.cart.items
      );

      // The checkout's app designs, now keyed by the playlist rows the order
      // lines point at. Applied once the order is paid.
      const appDesignRequest: CheckoutAppDesignRequest | null =
        checkoutDesigns.size > 0
          ? {
              designs: [...checkoutDesigns.entries()].flatMap(([spotifyId, entry]) => {
                const index = params.cart.items.findIndex(
                  (item: CartItem) => item.playlistId === spotifyId
                );
                return index >= 0 && playlistDatabaseIds[index]
                  ? [{ playlistId: playlistDatabaseIds[index], ...entry }]
                  : [];
              }),
            }
          : null;

      // Look up any AI-generated playlist prompts so we can persist them
      // on the payment_has_playlist records below.
      const cartSpotifyIds = Array.from(
        new Set(
          (params.cart.items || [])
            .map((it: any) => it?.playlistId)
            .filter((id: any) => typeof id === 'string' && id.length > 0)
        )
      ) as string[];
      const aiPromptsBySpotifyId = new Map<string, string>();
      if (cartSpotifyIds.length > 0) {
        try {
          const { aiPlaylistPromptKey } = await import('./aiPlaylist');
          for (const spId of cartSpotifyIds) {
            const cached = await this.cache.get(aiPlaylistPromptKey(spId));
            if (typeof cached === 'string' && cached.length > 0) {
              aiPromptsBySpotifyId.set(spId, cached);
            }
          }
        } catch (err) {
          this.logger.log(
            color.yellow.bold(
              `Failed to look up AI playlist prompts: ${err}`
            )
          );
        }
      }

      const productPriceWithoutTax = parseFloat(
        parseFloat(calculateResult.data.price).toFixed(2)
      );

      let shippingPriceWithoutTax = 0;
      let shippingVATPrice = 0;

      if (useOrderType == 'physical') {
        shippingPriceWithoutTax = parseFloat(
          (
            parseFloat(calculateResult.data.payment) /
            (1 + calculateResult.data.taxRateShipping / 100)
          ).toFixed(2)
        );

        shippingVATPrice = parseFloat(
          (
            parseFloat(calculateResult.data.payment) - shippingPriceWithoutTax
          ).toFixed(2)
        );
      }

      // VAT actually collected on the goods: products plus the VAT-inclusive
      // box / QRGames add-ons, net of the goods share of the discount and of
      // the volume discount (both are already inside `productsGross`).
      // Reverse charge sets taxRate to 0, so this is correctly 0 as well.
      const goodsTaxRate = calculateResult.data.taxRate ?? 0;
      const goodsGross = round2(
        discountBase.productsGross + discountBase.addonsGross
      );
      const productVATPrice = goodsVatAfterDiscount(
        goodsGross,
        allocation.discountGoods,
        goodsTaxRate
      );

      const totalVATPrice = round2(
        productVATPrice + shippingVATPrice - allocation.discountShippingVAT
      );

      const gamesUnitPrice = storeProduct ? STORE_GAMES_PRICE : QRGAMES_UPGRADE_PRICE;

      const playlists = await Promise.all(
        params.cart.items.map(async (item: CartItem, index: number) => {
          const orderType = await this.order.getOrderType(
            item.numberOfTracks,
            item.type === 'digital',
            item.productType,
            item.playlistId,
            item.subType
          );

          const printApiItemPrice = orderType.amount * item.amount;

          let itemPrice = item.price * item.amount;
          const itemPriceWithoutVAT = parseFloat(
            (itemPrice / (1 + calculateResult.data.taxRate / 100)).toFixed(2)
          );
          const itemPriceVAT = parseFloat(
            (itemPrice - itemPriceWithoutVAT).toFixed(2)
          );

          // Designs 2..10 when the cards alternate designs; the flat fields
          // below stay design 1 (see src/cardDesigns.ts).
          const extraDesigns =
            item.productType === 'cards'
              ? sanitizeExtraDesigns(item.extraDesigns)
              : [];

          return {
            playlistId: playlistDatabaseIds[index],
            amount: item.amount,
            numberOfTracks: item.numberOfTracks,
            type: item.type == 'sheets' ? 'physical' : item.type,
            subType: item.type == 'sheets' ? 'sheets' : 'none',
            // Design flags may arrive as MySQL tinyint 1/0 when the cart item
            // was rebuilt from a stored design (raw SQL readers in designer.ts
            // and data/playlists.ts). Prisma rejects Int for Boolean columns,
            // so normalise every flag here.
            doubleSided: this.utils.parseBoolean(item.doubleSided),
            eco: this.utils.parseBoolean(item.eco),
            allowDuplicates: this.utils.parseBoolean(item.allowDuplicates),
            qrColor: item.qrColor || '#000000',
            qrBackgroundColor: item.qrBackgroundColor || '#ffffff',
            qrLogo: sanitizeLogoFilename(item.qrLogo),
            qrLogoScale: clampScale(item.qrLogoScale),
            hideCircle: this.utils.parseBoolean(item.hideCircle),
            qrBackgroundType:
              item.qrBackgroundType ||
              (this.utils.parseBoolean(item.hideCircle) ? 'none' : 'square'),
            price: itemPrice,
            priceWithoutVAT: itemPriceWithoutVAT,
            priceVAT: itemPriceVAT,
            printApiPrice: printApiItemPrice,
            emoji: item.emoji || '',
            background: item.background || '',
            logo: item.logo || '',
            selectedFont: item.selectedFont || 'Arial, sans-serif',
            selectedFontSize: item.selectedFontSize || '16px',
            // Front side color/gradient
            backgroundFrontType: item.backgroundFrontType || 'image',
            backgroundFrontColor: item.backgroundFrontColor || '#ffffff',
            useFrontGradient: this.utils.parseBoolean(item.useFrontGradient),
            gradientFrontColor: item.gradientFrontColor || '#ffffff',
            // Numbers where 0 is a choice (a gradient pointing up, colours
            // meeting at the edge, a transparent picture): designInt keeps
            // 0 and gives the default only to a missing value.
            gradientFrontDegrees: designInt(item.gradientFrontDegrees, 180, 0, 360),
            gradientFrontPosition: designInt(item.gradientFrontPosition, 50, 0, 100),
            // Back side
            backgroundBackType: item.backgroundBackType || 'image',
            backgroundBack: item.backgroundBack || '',
            backgroundBackColor: item.backgroundBackColor || '#ffffff',
            fontColor: item.fontColor || '#000000',
            useGradient: this.utils.parseBoolean(item.useGradient),
            gradientBackgroundColor: item.gradientBackgroundColor || '#ffffff',
            gradientDegrees: designInt(item.gradientDegrees, 180, 0, 360),
            gradientPosition: designInt(item.gradientPosition, 50, 0, 100),
            // Opacity
            frontOpacity: designInt(item.frontOpacity, 100, 0, 100),
            backOpacity: designInt(item.backOpacity, 50, 0, 100),
            ...(extraDesigns.length
              ? { extraDesigns: { create: extraDesignRows(extraDesigns) } }
              : {}),
            // Bingo enabled flag and price
            gamesEnabled:
              item.productType === 'cards' &&
              this.utils.parseBoolean(item.gamesEnabled),
            gamesPrice:
              item.productType === 'cards' &&
              this.utils.parseBoolean(item.gamesEnabled)
                ? gamesUnitPrice
                : 0,
            // Box add-on
            boxEnabled: this.utils.parseBoolean(item.boxEnabled),
            boxQuantity: item.boxQuantity || 0,
            boxPrice: (item.boxQuantity || 0) * BOX_PRICE,
            // Box front design
            boxFrontBackgroundType: item.boxFrontBackgroundType || 'image',
            boxFrontBackground: item.boxFrontBackground || '',
            boxFrontBackgroundColor: item.boxFrontBackgroundColor || '#ffffff',
            boxFrontUseFrontGradient: this.utils.parseBoolean(
              item.boxFrontUseFrontGradient
            ),
            boxFrontGradientColor: item.boxFrontGradientColor || '#ffffff',
            boxFrontGradientDegrees: designInt(item.boxFrontGradientDegrees, 180, 0, 360),
            boxFrontGradientPosition: designInt(item.boxFrontGradientPosition, 50, 0, 100),
            boxFrontLogo: item.boxFrontLogo || '',
            boxFrontLogoScale: item.boxFrontLogoScale ?? 50,
            boxFrontLogoPositionX: designInt(item.boxFrontLogoPositionX, 50, 0, 100),
            boxFrontLogoPositionY: designInt(item.boxFrontLogoPositionY, 50, 0, 100),
            boxFrontEmoji: item.boxFrontEmoji || '',
            // Box back design
            boxBackBackgroundType: item.boxBackBackgroundType || 'solid',
            boxBackBackground: item.boxBackBackground || '',
            boxBackBackgroundColor: item.boxBackBackgroundColor || '#ffffff',
            boxBackFontColor: item.boxBackFontColor || '#000000',
            boxBackUseGradient: this.utils.parseBoolean(item.boxBackUseGradient),
            boxBackGradientColor: item.boxBackGradientColor || '#ffffff',
            boxBackGradientDegrees: designInt(item.boxBackGradientDegrees, 180, 0, 360),
            boxBackGradientPosition: designInt(item.boxBackGradientPosition, 50, 0, 100),
            boxBackOpacity: designInt(item.boxBackOpacity, 50, 0, 100),
            boxBackText: item.boxBackText || '',
            boxBackSelectedFont: item.boxBackSelectedFont || 'Arial, sans-serif',
            boxBackSelectedFontSize: item.boxBackFontSize ? `${item.boxBackFontSize}px` : (item.boxBackSelectedFontSize || '14px'),
            aiPrompt: aiPromptsBySpotifyId.get(item.playlistId) || null,
          };
        })
      );

      // Ex-VAT revenue: product + shipping price minus what the discount code
      // and the volume discount took off, also ex-VAT.
      const volumeDiscountExcl = exVat(
        discountBase.volumeDiscount,
        goodsTaxRate
      );
      // App Designer costs nothing to deliver, so all of it is profit. It is
      // added here because setPaymentInfo, which rebuilds the profit of a
      // printed order, never runs for a digital one.
      const appDesignFee = calculateResult.data.appDesignFee || 0;
      let totalProfit = round2(
        productPriceWithoutTax +
          shippingPriceWithoutTax +
          exVat(appDesignFee, goodsTaxRate) -
          allocation.discountWithoutTax -
          volumeDiscountExcl
      );

      if (params.cart.items[0].productType == 'giftcard') {
        if (useOrderType == 'physical') {
          totalProfit =
            molliePaymentAmount - (shippingPriceWithoutTax + shippingVATPrice);
        } else {
          totalProfit = params.cart.items[0].price;
        }
      }

      // The store keeps its share of the ex-VAT price; what it pays out is
      // the profit (a digital deck costs nothing to deliver).
      if (storeProduct) {
        totalProfit = round2(
          exVat(calculateResult.data.total, goodsTaxRate) * STORE_PROCEEDS_SHARE
        );
      }

      // Only the address/contact fields the checkout form owns may reach the
      // Payment row. Everything the server computes (totals, VAT, discount,
      // fees, status) is set explicitly below and must never be overwritten
      // by whatever the client echoes back in extraOrderData.
      const customerFields = Mollie.pickCustomerFields(params.extraOrderData);

      // Ex-VAT total = paid total minus the VAT actually collected. Backing
      // it out of a single rate would be wrong whenever shipping is taxed at
      // another rate than the goods, or when a discount is in play.
      const molliePaymentAmountWithoutTax = round2(
        molliePaymentAmount - totalVATPrice
      );

      const insertResult = await this.prisma.payment.create({
        data: {
          ...customerFields,
          paymentId: molliePaymentId,
          user: {
            connect: { id: userDatabaseId },
          },
          totalPrice: molliePaymentAmount,
          totalPriceWithoutTax: molliePaymentAmountWithoutTax,
          status: molliePaymentStatus,
          locale: params.locale,
          taxRate: calculateResult.data.taxRate,
          taxRateShipping: calculateResult.data.taxRateShipping,
          productPriceWithoutTax,
          shippingPriceWithoutTax,
          productVATPrice,
          shippingVATPrice,
          totalVATPrice,
          clientIp,
          profit: totalProfit,
          printApiPrice: 0,
          shipping: useOrderType == 'physical' ? discountBase.shippingGross : 0,
          volumeDiscount: discountBase.volumeDiscount,
          discount: discountAmount,
          pricingVersion: 2,
          discountPercent: discountResult.percent,
          discountPercentAmount: discountResult.percentAmount,
          discountCodes: discountResult.label
            ? discountResult.label.substring(0, 255)
            : null,
          discountWithoutTax: allocation.discountWithoutTax,
          discountVAT: allocation.discountVAT,
          discountShipping: allocation.discountShipping,
          boxFee: calculateResult.data.boxFee || 0,
          gamesFee: calculateResult.data.gamesFee || 0,
          appDesignFee,
          ...(appDesignRequest ? { appDesignRequest: appDesignRequest as any } : {}),
          currency: presentmentCurrency,
          exchangeRate: presentmentRate,
          totalPricePresentment:
            presentmentCurrency === 'EUR' ? molliePaymentAmount : presentmentAmount,
          reverseCharge: !!calculateResult.data.reverseCharge,
          vatIdChecked: calculateResult.data.vatIdChecked || null,
          boxInstructionsMailSent: false,
          ...(storePlatform && storeProduct
            ? {
                paymentMethod: STORE_PAYMENT_METHOD[storePlatform],
                storeProductId: storeProduct.id,
              }
            : {}),
          ...(placedInApp ? { channel: APP_CHANNEL } : {}),
          ...(appPlatform ? { appPlatform } : {}),
          ...(orderSource ? { source: orderSource } : {}),
          PaymentHasPlaylist: { create: playlists },
        },
      });

      const paymentId = insertResult.id;

      // AI prompts have been persisted on the PaymentHasPlaylist rows above;
      // delete the transient Redis copies so they don't linger past their use.
      if (aiPromptsBySpotifyId.size > 0) {
        try {
          const { aiPlaylistPromptKey } = await import('./aiPlaylist');
          for (const spId of aiPromptsBySpotifyId.keys()) {
            await this.cache.del(aiPlaylistPromptKey(spId));
          }
        } catch (err) {
          this.logger.log(
            color.yellow.bold(
              `Failed to clean up AI playlist prompts from cache: ${err}`
            )
          );
        }
      }

      // A basket lives only in the browser, so an AI list in it may already
      // have been removed by the nightly cleanup. Bring it back now that a
      // physical order holds it; the cleanup keeps it until it is printed.
      const physicalSpotifyIds = Array.from(
        new Set(
          (params.cart.items || [])
            .filter((it: any) => it?.type == 'physical')
            .map((it: any) => it?.playlistId)
            .filter((id: any) => typeof id === 'string' && id.length > 0)
        )
      ) as string[];
      if (physicalSpotifyIds.length > 0) {
        try {
          const { default: AIPlaylistGenerator } = await import('./aiPlaylist');
          await AIPlaylistGenerator.getInstance().restoreCleanedPlaylists(
            physicalSpotifyIds
          );
        } catch (err) {
          this.logger.log(
            color.yellow.bold(`Failed to restore cleaned AI playlists: ${err}`)
          );
        }
      }

      // Log QRGames purchase if any playlists have gamesEnabled
      const gamesPlaylists = playlists.filter((p: any) => p.gamesEnabled === true);
      if (gamesPlaylists.length > 0) {
        await this.prisma.gamesPurchase.create({
          data: {
            userId: userDatabaseId,
            totalPrice: gamesPlaylists.length * gamesUnitPrice,
            playlistCount: gamesPlaylists.length,
            pricePerPlaylist: gamesUnitPrice,
            type: 'initial',
            countrycode: params.extraOrderData.countrycode || null,
            taxRate: calculateResult.data.taxRate || null,
            molliePaymentId,
            paymentId,
          },
        });
      }

      // Reload app theme cache to include new payment_has_playlist entries
      this.appTheme.reload();

      const newOrderId = 100000000 + paymentId;

      // Update the users marketingEmails field
      await this.prisma.user.update({
        where: {
          id: userDatabaseId,
        },
        data: {
          marketingEmails: params.extraOrderData.marketingEmails,
          sync: true,
        },
      });

      // Bind the reservations to the payment. Free orders have no webhook to
      // settle them later, so they are confirmed right here.
      if (molliePaymentStatus === 'paid') {
        await this.discount.confirmDiscountUsesByIds(discountUseIds, paymentId);
      } else {
        await this.discount.attachPaymentToDiscountUses(
          discountUseIds,
          paymentId
        );
      }
      await this.prisma.payment.update({
        where: {
          id: paymentId,
        },
        data: {
          orderId: newOrderId.toString(),
        },
      });

      // The Meta pixel's purchase is sent again from the webhook
      // (src/metaConversions.ts), with what the checkout sent along when the
      // buyer accepted advertising cookies. An order that needs no payment
      // gets no webhook, and no event.
      if (molliePaymentStatus !== 'paid') {
        await MetaConversions.getInstance().remember(paymentId, params.meta);
        // the same for TikTok (src/tiktokEvents.ts)
        await TikTokEvents.getInstance().remember(paymentId, params.tiktok);
      }

      // An order that needs no payment gets no webhook: switch its App
      // Designer on here, before generation sends the order mail.
      if (appDesignRequest && molliePaymentStatus === 'paid') {
        try {
          await appDesign.activateCheckoutPurchase(paymentId);
        } catch (error) {
          console.error('Checkout App Designer activation failed', error);
        }
      }

      if (triggerDirectGeneration) {
        if (waitForDirectGeneration) {
          await this.generator.queueGenerate(
            molliePaymentId,
            clientIp,
            params.refreshPlaylists.join(','),
            false,
            skipGenerationMail,
            false
          );
        } else {
          this.generator.queueGenerate(
            molliePaymentId,
            clientIp,
            params.refreshPlaylists.join(','),
            false,
            false,
            false
          );
        }
      }

      return {
        success: true,
        data: {
          paymentId: molliePaymentId,
          paymentUri: mollieCheckoutUrl,
          userId: userDatabaseId,
          generationQueued: triggerDirectGeneration, // Flag to indicate generation was already queued
          ...(storeProduct
            ? { storeProductId: storeProduct.id, appAccountToken: storeToken }
            : {}),
        },
      };
    } catch (e) {
      this.logger.log(
        color.red.bold('Payment creation failed: ') +
          color.white(e instanceof Error ? e.message : String(e))
      );

      // Log full stack trace for debugging
      if (e instanceof Error && e.stack) {
        console.error(e.stack);
      }

      // Discounts are redeemed before the Mollie payment is created, so a
      // failure here (provider down, minimum-amount guard, bad amount) would
      // otherwise burn the customer's voucher for a payment that never
      // existed. The webhook cannot clean these up: they have no paymentId.
      if (discountUseIds.length > 0) {
        const released = await this.discount.removeDiscountUsesByIds(
          discountUseIds
        );
        this.logger.log(
          color.yellow.bold(
            `Released ${color.white.bold(
              String(discountUseIds.length)
            )} discount use(s) after failed payment creation: ${color.white.bold(
              released.message
            )}`
          )
        );
      }

      // A code in the cart could not be applied: name it so the checkout can
      // drop it and explain, rather than charging the full price in silence.
      if (e instanceof DiscountApplyError) {
        return {
          success: false,
          error: 'discount_failed',
          discount: { code: e.code, message: e.messageKey },
        };
      }

      // Map the few failures the checkout has specific copy for onto stable
      // codes; everything else stays generic so we don't leak internals.
      const message = e instanceof Error ? e.message : '';
      let error = 'Failed to create payment';
      if (message.includes('Order calculation')) {
        error = 'amount_too_low';
      } else if (message.includes('no_shipping')) {
        error = 'no_shipping';
      }

      return {
        success: false,
        error,
      };
    }
  }

  /**
   * The checkout form fields that are Payment columns. Anything else the
   * client sends (echoed totals, VAT, discount, fees, status) is dropped.
   */
  public static pickCustomerFields(
    extra: any
  ): { fullname: string; email: string } & Record<string, any> {
    const allowed = [
      'isBusinessOrder',
      'companyName',
      'vatId',
      'address',
      'housenumber',
      'city',
      'zipcode',
      'countrycode',
      'marketingEmails',
      'differentInvoiceAddress',
      'invoiceAddress',
      'invoiceHousenumber',
      'invoiceCity',
      'invoiceZipcode',
      'invoiceCountrycode',
      'fast',
    ];
    const out: { fullname: string; email: string } & Record<string, any> = {
      fullname: String(extra?.fullname ?? ''),
      email: String(extra?.email ?? ''),
    };
    for (const key of allowed) {
      if (extra && extra[key] !== undefined) {
        out[key] = extra[key];
      }
    }
    return out;
  }

  public async canDownloadPDF(
    playlistId: string,
    paymentId: string
  ): Promise<boolean> {
    const payment = await this.prisma.payment.findUnique({
      where: {
        paymentId: paymentId,
      },
      select: {
        PaymentHasPlaylist: {
          select: {
            playlist: {
              select: {
                playlistId: true,
              },
            },
          },
        },
      },
    });

    if (payment) {
      return payment.PaymentHasPlaylist.some(
        (relation) => relation.playlist.playlistId === playlistId
      );
    } else {
      return false;
    }
  }

  public async processWebhook(params: any): Promise<ApiResult> {
    if (params.id) {
      this.logger.log(
        color.blue.bold('Processing webhook with ID: ') +
          color.white.bold(params.id)
      );

      // Check if this is a valid Mollie payment ID format (starts with "tr_")
      if (!params.id.startsWith('tr_')) {
        this.logger.log(
          color.red.bold('Invalid payment ID format in webhook: ') +
            color.white.bold(params.id)
        );
        return {
          success: false,
          error: 'Invalid payment ID format',
        };
      }

      let payment;

      // Try the live client first, with a fallback to test
      try {
        payment = await this.mollieClient.payments.get({
          paymentId: params.id,
        });
      } catch (e) {
        payment = await this.mollieClientTest.payments.get({
          paymentId: params.id,
        });
      }

      // Check if this is a bingo upgrade payment (special handling - not a regular order)
      const metadata = payment.metadata as any;
      if (metadata?.type === 'bingo_upgrade' && payment.status === 'paid') {
        // Handle both old single ID format and new multiple IDs format
        const paymentHasPlaylistIds = metadata.paymentHasPlaylistIds || metadata.paymentHasPlaylistId;
        const userId = parseInt(metadata.userId);
        const pricePerPlaylist = metadata.pricePerPlaylist ? parseFloat(metadata.pricePerPlaylist) : undefined;

        if (paymentHasPlaylistIds && userId) {
          const result = await this.bingo.processBingoUpgradePayment(
            paymentHasPlaylistIds,
            userId,
            pricePerPlaylist,
            payment.id
          );
          // Also on a replay: issuing is idempotent.
          if (result.success) {
            await this.issueGamesInvoice(payment);
          }
          return result.success
            ? { success: true }
            : { success: false, error: result.error || 'Failed to process bingo upgrade' };
        }
      }

      // App Designer bought for an account: record the purchase (it is both
      // the entitlement and the ledger row the reports read) and refresh the
      // theme map, so every playlist of the account gets its design on the
      // next scan.
      if (metadata?.type === 'app_design_upgrade' && payment.status === 'paid') {
        const userId = parseInt(metadata.userId);
        if (userId) {
          const result = await AppDesign.getInstance().processUpgradePayment({
            userId,
            molliePaymentId: payment.id,
            price: metadata.price ? parseFloat(metadata.price) : APP_DESIGN_PRICE,
            taxRate: parseFloat(metadata.taxRate) || 0,
            countrycode: metadata.countrycode || 'NL',
            currency: payment.amount?.currency || 'EUR',
            amountCharged: parseFloat(payment.amount?.value) || 0,
          });
          if (result.created) {
            try {
              await this.mail.sendAppDesignEnabledEmail(result.purchaseId as number);
            } catch (mailError: any) {
              this.logger.log(
                color.yellow.bold(
                  `App Designer confirmation mail failed: ${color.white.bold(mailError.message)}`
                )
              );
            }
          }
          // Also on a replay: issuing is idempotent and only resends a mail
          // that did not go out.
          if (result.success && result.purchaseId) {
            await this.issueAppDesignInvoice(result.purchaseId, payment);
          }
          return result.success
            ? { success: true }
            : { success: false, error: result.error || 'Failed to process App Designer purchase' };
        }
      }

      // Check if this is a box upgrade payment
      if (metadata?.type === 'box_upgrade' && payment.status === 'paid') {
        const paymentHasPlaylistId = parseInt(metadata.paymentHasPlaylistId);
        const userId = parseInt(metadata.userId);
        const originalPaymentId = metadata.originalPaymentId as string;
        const quantity = parseInt(metadata.quantity) || 1;

        if (paymentHasPlaylistId && userId && originalPaymentId) {
          // Idempotency guard: skip if box is already enabled
          const php = await this.prisma.paymentHasPlaylist.findUnique({
            where: { id: paymentHasPlaylistId },
            include: {
              payment: { select: { sentToPrinter: true, taxRate: true, countrycode: true } },
            },
          });
          if (php?.boxEnabled === true) {
            this.logger.log(
              color.yellow.bold(`Box upgrade already processed for PHP ${paymentHasPlaylistId}, skipping`)
            );
            // Idempotent: only mails an invoice that did not go out yet.
            await this.issueBoxInvoice(payment, metadata, {
              paymentHasPlaylistId,
              userId,
              originalPaymentId,
              quantity,
            });
            return { success: true };
          }

          try {
            // Set boxEnabled and boxPrice on PaymentHasPlaylist
            const unitPrice = metadata.boxPrice
              ? parseFloat(metadata.boxPrice)
              : BOX_PRICE;
            const boxLineTotal = parseFloat((unitPrice * quantity).toFixed(2));
            await this.prisma.paymentHasPlaylist.update({
              where: { id: paymentHasPlaylistId },
              data: {
                boxEnabled: true,
                boxPrice: boxLineTotal,
              },
            });

            // Roll the upgrade into the order's books: what was charged, the
            // boxes plus any shipping carried in the metadata. The box price
            // is VAT-inclusive (boxTierPrice), so no VAT is added on top;
            // that used to book more than the customer paid. The order
            // invoice subtracts this again (issueBoxInvoice). The boxes'
            // wholesale cost comes off the profit; a box shipped on its own
            // books its printer order below (createBoxUpgradeOrder).
            const upgradeShipping = metadata.shippingCost
              ? parseFloat(metadata.shippingCost)
              : 0;
            const upgradeChargedEur = parseFloat(
              (boxLineTotal + upgradeShipping).toFixed(2)
            );
            const boxTaxRate =
              php?.payment?.taxRate ??
              ((await this.data.getTaxRate(php?.payment?.countrycode || 'NL')) || 0);
            await this.bookUpgradeOnPayment(
              originalPaymentId,
              upgradeChargedEur,
              boxTaxRate,
              round2(BOX_UNIT_COST * quantity)
            );

            // Generate box insert card PDF. Pass the purchased box total
            // explicitly: the my-account upgrade stores the user-chosen
            // TOTAL in boxQuantity while the usersuggestions upgrade stores
            // a per-copy value, so deriving boxQuantity × amount here would
            // be wrong for the former.
            try {
              await this.generator.generateBoxInsertPdf(paymentHasPlaylistId, originalPaymentId, quantity);
            } catch (pdfError) {
              this.logger.log(
                color.yellow.bold(`Failed to generate box PDF for PHP ${paymentHasPlaylistId}: ${pdfError}`)
              );
            }

            // Create a separate Print&Bind box-only order — but only when
            // the main order has already been sent to the printer. Before
            // that point (usersuggestions upgrades) the box rides along
            // with the main order: boxEnabled/boxFilename are now set, so
            // sendToPrinter attaches the packaging accessory and the insert
            // card article itself. Creating a separate order here too would
            // ship the boxes twice.
            if (php?.payment?.sentToPrinter) {
              try {
                await this.printenbind.createBoxUpgradeOrder(paymentHasPlaylistId, quantity);
              } catch (printError) {
                this.logger.log(
                  color.yellow.bold(`Failed to create box Print&Bind order for PHP ${paymentHasPlaylistId}: ${printError}`)
                );
              }
            } else {
              this.logger.log(
                color.blue.bold(
                  `Main order not sent to printer yet — box for PHP ${color.white.bold(
                    paymentHasPlaylistId.toString()
                  )} will ride along with the main Print&Bind order`
                )
              );
            }

            // Clear user cache
            const phpRecord = await this.prisma.paymentHasPlaylist.findUnique({
              where: { id: paymentHasPlaylistId },
              include: { payment: { include: { user: { select: { hash: true } } } } },
            });
            if (phpRecord?.payment?.user?.hash) {
              await this.cache.del(`playlists:user:${phpRecord.payment.user.hash}`);
            }

            this.logger.log(
              color.blue.bold('Processed box upgrade payment for PHP: ') +
                color.white.bold(paymentHasPlaylistId.toString())
            );

            await this.issueBoxInvoice(payment, metadata, {
              paymentHasPlaylistId,
              userId,
              originalPaymentId,
              quantity,
            });

            return { success: true };
          } catch (error: any) {
            this.logger.log(
              color.red.bold(`Error processing box upgrade: ${error.message}`)
            );
            return { success: false, error: 'Failed to process box upgrade' };
          }
        }
      }

      // Check if this is a tracks upgrade payment
      if (metadata?.type === 'tracks_upgrade' && payment.status === 'paid') {
        const paymentHasPlaylistId = parseInt(metadata.paymentHasPlaylistId);
        const userId = parseInt(metadata.userId);
        const originalPaymentId = metadata.originalPaymentId as string;
        const extraTracks = parseInt(metadata.extraTracks);
        const previousNumberOfTracks = parseInt(metadata.previousNumberOfTracks) || 0;
        const extraBoxes = parseInt(metadata.extraBoxes) || 0;
        const newBoxQuantity = parseInt(metadata.newBoxQuantity) || 0;
        const boxUnitPriceEur = metadata.boxUnitPriceEur
          ? parseFloat(metadata.boxUnitPriceEur)
          : 0;

        if (paymentHasPlaylistId && userId && originalPaymentId && extraTracks) {
          // Idempotency guard via Redis: a webhook for the same Mollie payment
          // ID must only be applied once, even if Mollie retries.
          const idemKey = `tracks_upgrade_processed:${payment.id}`;
          const alreadyProcessed = await this.cache.get(idemKey);
          if (alreadyProcessed) {
            this.logger.log(
              color.yellow.bold(`Tracks upgrade ${payment.id} already processed, skipping`)
            );
            // Idempotent: only mails an invoice that did not go out yet.
            await this.issueExtraTracksInvoice(payment, metadata, {
              paymentHasPlaylistId,
              userId,
              originalPaymentId,
              extraTracks,
              extraBoxes,
            });
            return { success: true };
          }

          try {
            const php = await this.prisma.paymentHasPlaylist.findUnique({
              where: { id: paymentHasPlaylistId },
              include: { payment: { select: { taxRate: true, countrycode: true } } },
            });
            if (!php) {
              return { success: false, error: 'PaymentHasPlaylist not found' };
            }

            const newCount = (php.numberOfTracks || previousNumberOfTracks) + extraTracks;

            const result = await this.data.updatePlaylistDetails(
              paymentHasPlaylistId,
              newCount,
              undefined
            );
            if (!result.success) {
              this.logger.log(
                color.red.bold(`Failed to update track count for tracks upgrade: ${result.error}`)
              );
              return { success: false, error: result.error || 'Failed to update track count' };
            }

            // If the new track total spilled into another physical box, bump
            // boxQuantity to the new total and roll the extra-box cost into
            // boxPrice. Only orders that already had boxEnabled get this —
            // the calculator only emits extraBoxes > 0 for those.
            if (extraBoxes > 0 && newBoxQuantity > 0 && boxUnitPriceEur > 0) {
              const extraBoxesCost = parseFloat(
                (boxUnitPriceEur * extraBoxes).toFixed(2)
              );
              await this.prisma.paymentHasPlaylist.update({
                where: { id: paymentHasPlaylistId },
                data: {
                  boxQuantity: newBoxQuantity,
                  boxPrice: { increment: extraBoxesCost },
                },
              });
              this.logger.log(
                color.blue.bold('Tracks upgrade added boxes: ') +
                  color.white.bold(`+${extraBoxes} → ${newBoxQuantity}`) +
                  color.blue.bold(' for PHP: ') +
                  color.white.bold(paymentHasPlaylistId.toString())
              );
            }

            // Roll the charged amount into the order's books so they reflect
            // the customer's full lifetime spend on this order. The EUR price
            // it was sold at, like the order itself; the extra-cards invoice
            // has the same total and the order invoice subtracts it. Older
            // payments carry no totalEur: the EUR charge, or Mollie's
            // settlement for another currency. The rate is the one the
            // upgrade was sold at (the invoice uses the same), else the
            // order's. Extra boxes cost their wholesale price; the cards'
            // print cost lands when the order goes to the printer.
            const metadataTotalEur = parseFloat(metadata.totalEur);
            const chargedAmountEur =
              metadataTotalEur > 0
                ? metadataTotalEur
                : payment.amount && payment.amount.currency === 'EUR'
                  ? parseFloat(payment.amount.value)
                  : this.takeSettlementAmountEur(payment.id);
            if (chargedAmountEur !== null) {
              const tracksTaxRate =
                metadata.taxRate !== undefined
                  ? parseFloat(metadata.taxRate) || 0
                  : (php.payment?.taxRate ??
                    ((await this.data.getTaxRate(php.payment?.countrycode || 'NL')) || 0));
              await this.bookUpgradeOnPayment(
                originalPaymentId,
                chargedAmountEur,
                tracksTaxRate,
                round2(BOX_UNIT_COST * extraBoxes)
              );
            }

            // Mark as processed for 60 days; webhook replays after that are
            // vanishingly unlikely.
            await this.cache.set(idemKey, '1', 60 * 60 * 24 * 60);

            // Clear user cache so the new track count surfaces on dashboards.
            const phpRecord = await this.prisma.paymentHasPlaylist.findUnique({
              where: { id: paymentHasPlaylistId },
              include: { payment: { include: { user: { select: { hash: true } } } } },
            });
            if (phpRecord?.payment?.user?.hash) {
              await this.cache.del(`playlists:user:${phpRecord.payment.user.hash}`);
            }

            this.logger.log(
              color.blue.bold('Processed tracks upgrade payment: ') +
                color.white.bold(`+${extraTracks} → ${newCount}`) +
                color.blue.bold(' for PHP: ') +
                color.white.bold(paymentHasPlaylistId.toString())
            );

            await this.issueExtraTracksInvoice(payment, metadata, {
              paymentHasPlaylistId,
              userId,
              originalPaymentId,
              extraTracks,
              extraBoxes,
            });

            return { success: true };
          } catch (error: any) {
            this.logger.log(
              color.red.bold(`Error processing tracks upgrade: ${error.message}`)
            );
            return { success: false, error: 'Failed to process tracks upgrade' };
          }
        }
      }

      const dbPayment = await this.prisma.payment.findUnique({
        select: {
          id: true,
          paymentId: true,
          status: true,
          user: {
            select: {
              hash: true,
            },
          },
        },
        where: {
          paymentId: payment.id,
        },
      });

      if (!dbPayment) {
        this.logger.log(
          color.yellow.bold('Webhook received for unknown payment: ') +
            color.white.bold(payment.id)
        );
        return { success: true };
      }

      // Atomic state-transition claim: only the webhook that flips the status
      // proceeds with side effects. Concurrent or replayed webhooks see count=0
      // and return without re-firing downstream work. A paid row never moves
      // back: a webhook still holding an earlier status (a retry handled next
      // to the paid one, Klarna's `authorized`) must not undo the paid claim,
      // because the order job checks the stored status.
      let statusChanged = false;
      const settlementAmountEur = this.takeSettlementAmountEur(payment.id);
      try {
        const claim = await this.prisma.payment.updateMany({
          where: {
            paymentId: payment.id,
            status: {
              notIn: payment.status === 'paid' ? ['paid'] : [payment.status, 'paid'],
            },
          },
          data: {
            status: payment.status,
            paymentMethod: payment.method,
            ...(settlementAmountEur !== null ? { settlementAmountEur } : {}),
          },
        });
        statusChanged = claim.count > 0;
      } catch (e) {
        this.logger.log(
          color.red.bold('Failed to update payment in database: ') +
            color.white.bold(payment.id)
        );
        return {
          success: false,
          error: 'Failed to update payment',
        };
      }

      this.logger.log(
        color.blue.bold('Processed webhook for payment: ') +
          color.bold.white(payment.id) +
          color.blue.bold(' with status: ') +
          color.bold.white(payment.status) +
          (statusChanged ? '' : color.yellow.bold(' (replay — side effects skipped)'))
      );

      // Discount reservations follow the payment status on EVERY webhook,
      // replay or not. Both calls are idempotent, and a replayed failure
      // webhook used to leave the balance locked forever because the release
      // sat behind the status-flip claim.
      if (this.failedPaymentStatus.includes(payment.status)) {
        await this.discount.releaseDiscountUsesByPaymentId(dbPayment.id);
      } else if (payment.status == 'paid') {
        const confirmed = await this.discount.confirmDiscountUsesByPaymentId(
          dbPayment.id
        );
        for (const shortfall of confirmed.shortfalls) {
          this.logger.log(
            color.red.bold('Discount shortfall: ') +
              color.white.bold(shortfall.code) +
              color.red.bold(' is over its budget by ') +
              color.white.bold(`€${shortfall.over.toFixed(2)}`) +
              color.red.bold(' after payment ') +
              color.white.bold(payment.id)
          );
        }
      }

      if (statusChanged || process.env['ENVIRONMENT'] == 'development') {
        if (payment.status == 'paid') {
          const metadata = payment.metadata as {
            clientIp: string;
            refreshPlaylists: string;
          };
          await this.onOrderPaid({
            id: dbPayment.id,
            paymentId: params.id,
            userHash: dbPayment.user?.hash ?? null,
            clientIp: metadata.clientIp,
            refreshPlaylists: metadata.refreshPlaylists,
          });
        }
      }
    }
    return {
      success: true,
    };
  }

  /**
   * What follows once an order is paid, whoever took the money: the Mollie
   * webhook, or POST /mollie/check with an app store's proof. Runs once per
   * order; the caller's atomic status claim makes sure of that.
   */
  private async onOrderPaid(order: {
    id: number;
    paymentId: string;
    userHash: string | null;
    clientIp: string;
    refreshPlaylists: string;
    // A store test purchase (App Review, TestFlight): no Meta purchase and
    // no promoter credit.
    sandbox?: boolean;
  }): Promise<void> {
    // Clear the playlist cache for this user since they may have purchased new playlists
    if (order.userHash) {
      await this.cache.del(`playlists:user:${order.userHash}`);
      this.logger.log(
        color.blue.bold('Cleared playlist cache for user: ') +
          color.white.bold(order.userHash)
      );
    }

    // Credit promotional discount for each playlist in this payment (one-time
    // only). A store test purchase earns the promoter nothing and mails them
    // nothing: nobody paid.
    const paymentPlaylists = order.sandbox
      ? []
      : await this.prisma.paymentHasPlaylist.findMany({
          where: { paymentId: order.id },
          select: { playlistId: true },
        });

    for (const pp of paymentPlaylists) {
      try {
        await this.promotional.creditPromotionalDiscount(pp.playlistId, order.id);
      } catch (e) {
        this.logger.log(
          color.yellow.bold(`Failed to credit promotional discount for playlist ${pp.playlistId}: ${e}`)
        );
      }
    }

    // App Designer bought at checkout. Before generation, so the order
    // mail already says the design is on; never in its way.
    try {
      await AppDesign.getInstance().activateCheckoutPurchase(order.id);
    } catch (e) {
      console.error('Checkout App Designer activation failed', e);
    }

    this.generator.queueGenerate(
      order.paymentId,
      order.clientIp,
      order.refreshPlaylists,
      false,
      false,
      false
    );

    // Not awaited and never throws: Meta must not slow down the webhook.
    if (!order.sandbox) void MetaConversions.getInstance().sendPurchase(order.id);
    if (!order.sandbox) void TikTokEvents.getInstance().sendPurchase(order.id);
  }

  /**
   * Where the help mail's "Complete my order" link (src/abandonedPayments.ts,
   * GET /order/resume/:orderId) sends the customer. An order whose payment
   * was canceled, failed or expired gets a new Mollie payment on the same
   * row: the order number, the cards, the design and the amount stay as they
   * were, the row takes the new payment's id and starts over as open, and the
   * webhook settles it like any payment. A second click while that payment
   * is open (or a mail scanner's) lands on the same checkout. Klarna and in3
   * are not offered on it: they need order lines, which only the checkout
   * builds (services/pay-later.ts).
   */
  public async resumeAbandonedPayment(orderId: string, fallbackLocale: string): Promise<string> {
    const frontend = process.env['FRONTEND_URI'];
    const contactPage = (locale: string) => `${frontend}/${locale}/contact`;
    const row = await this.prisma.payment.findFirst({
      where: { orderId },
      select: {
        id: true,
        paymentId: true,
        status: true,
        locale: true,
        clientIp: true,
        countrycode: true,
        currency: true,
        totalPrice: true,
        totalPricePresentment: true,
        PaymentHasPlaylist: {
          select: { type: true, playlist: { select: { playlistId: true } } },
        },
      },
    });
    if (!row || !row.paymentId.startsWith('tr_')) return contactPage(fallbackLocale);
    const locale = row.locale || fallbackLocale;
    const checkPage = (paymentId: string) =>
      `${frontend}/${locale}/generate/check_payment?paymentId=${paymentId}`;
    if (this.paidPaymentStatus.includes(row.status)) return checkPage(row.paymentId);

    const lock = `payment-resume:${row.id}`;
    let locked = false;
    for (let attempt = 0; attempt < 10 && !locked; attempt++) {
      locked = await this.cache.acquireLock(lock, 30).catch(() => false);
      if (!locked) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!locked) return checkPage(row.paymentId);

    try {
      const { client } = await this.getClient(row.clientIp || '');
      const current = await client.payments.get({ paymentId: row.paymentId }).catch(() => null);
      // Re-read: another click may have resumed it while this one waited
      const fresh = await this.prisma.payment.findUnique({
        where: { id: row.id },
        select: { paymentId: true, status: true },
      });
      if (!fresh) return contactPage(locale);
      if (this.paidPaymentStatus.includes(fresh.status)) return checkPage(fresh.paymentId);
      if (fresh.paymentId !== row.paymentId) {
        const resumed = await client.payments.get({ paymentId: fresh.paymentId }).catch(() => null);
        return resumed?.links?.checkout?.href || checkPage(fresh.paymentId);
      }
      // A new payment only replaces one Mollie has closed for good. A paid,
      // pending or authorized one whose webhook is still on the way would
      // lose its row to the new id, and the order with it. Mollie not
      // answering is no answer either.
      if (!current) return contactPage(locale);
      if (!this.failedPaymentStatus.includes(current.status)) {
        const openCheckout = current.links?.checkout?.href;
        if (this.openPaymentStatus.includes(current.status) && openCheckout) return openCheckout;
        return checkPage(row.paymentId);
      }

      const currency: SupportedCurrency = isSupportedCurrency(row.currency) ? row.currency : 'EUR';
      const amount = currency === 'EUR' ? row.totalPrice : row.totalPricePresentment;
      if (!amount || amount <= 0) return contactPage(locale);

      // A discount it had counts again; a balance spent elsewhere meanwhile
      // cannot pay this order twice
      if (!(await this.discount.reserveReleasedUsesAgain(row.id))) {
        this.logger.log(
          color.yellow.bold(
            `Order ${white.bold(orderId)} not resumed: a discount on it is no longer available`
          )
        );
        return contactPage(locale);
      }

      const resolved = this.resolveMollieMethods({
        language: locale,
        billingCountry: row.countrycode,
        currency,
      });
      const oldMetadata =
        current?.metadata && typeof current.metadata === 'object' ? (current.metadata as Record<string, unknown>) : {};
      const payment = await client.payments.create({
        paymentRequest: {
          amount: { currency, value: amount.toFixed(2) },
          description: current?.description || `${process.env['PRODUCT_NAME']} ${orderId}`,
          metadata: { ...oldMetadata, clientIp: row.clientIp || '', resumedFrom: row.paymentId },
          method: resolved.methods,
          redirectUrl: `${frontend}/${locale}/generate/check_payment`,
          webhookUrl: `${process.env['API_URI']}/mollie/webhook`,
          locale: resolved.locale,
        },
      });
      // As in getPaymentUri: the return trip carries the id
      try {
        await client.payments.update({
          paymentId: payment.id,
          requestBody: { redirectUrl: checkPage(payment.id) },
        });
      } catch (e) {
        this.logger.log(
          color.yellow.bold(
            `Could not attach paymentId to redirect URL for ${white.bold(payment.id)}: ${
              e instanceof Error ? e.message : String(e)
            }`
          )
        );
      }

      const now = new Date();
      await this.prisma.$transaction([
        // createdAt moves along: the day reports and the invoice count the
        // order from the payment that pays it
        this.prisma.payment.update({
          where: { id: row.id },
          data: {
            paymentId: payment.id,
            status: 'open',
            paymentMethod: null,
            createdAt: now,
            helpMailResumedAt: now,
          },
        }),
        // The customer report joins QRGames on the payment's Mollie id
        this.prisma.gamesPurchase.updateMany({
          where: { molliePaymentId: row.paymentId, type: 'initial' },
          data: { molliePaymentId: payment.id },
        }),
      ]);

      // An AI-made list in it may have been cleaned up since (aiPlaylist.ts)
      const physicalPlaylists = [
        ...new Set(
          row.PaymentHasPlaylist.filter((line) => line.type === 'physical').map((line) => line.playlist.playlistId)
        ),
      ];
      if (physicalPlaylists.length > 0) {
        try {
          const { default: AIPlaylistGenerator } = await import('./aiPlaylist');
          await AIPlaylistGenerator.getInstance().restoreCleanedPlaylists(physicalPlaylists);
        } catch (err) {
          this.logger.log(color.yellow.bold(`Failed to restore cleaned AI playlists: ${err}`));
        }
      }

      this.logger.log(
        color.green.bold(
          `Order ${white.bold(orderId)} resumed from the help mail: ${white.bold(row.paymentId)} → ${white.bold(payment.id)}`
        )
      );
      return payment.links.checkout?.href || checkPage(payment.id);
    } catch (error) {
      this.logger.log(
        color.red.bold(`Could not resume order ${white.bold(orderId)}: `) +
          color.white.bold(error instanceof Error ? error.message : String(error))
      );
      return contactPage(locale);
    } finally {
      await this.cache.releaseLock(lock).catch(() => {});
    }
  }

  public async checkPaymentStatus(
    paymentId: string,
    storeProof?: unknown
  ): Promise<ApiResult> {
    // The scan app after the store's payment sheet: settle the order with
    // the store's proof first, then answer as for any other order.
    if (storeProof !== undefined && typeof paymentId === 'string' && paymentId.startsWith('store_')) {
      const settled = await this.settleStorePurchase(paymentId, storeProof);
      if (!settled.success) return settled;
    }

    // Get the payment from the database
    const payment = await this.prisma.payment.findUnique({
      where: {
        paymentId: paymentId,
      },
      select: {
        status: true,
        user: {
          select: {
            userId: true, // Selectively retrieve only the userId from the user record
            hash: true,
          },
        },
      },
    });

    if (payment && this.paidPaymentStatus.includes(payment.status)) {
      return {
        success: true,
        data: {
          status: 'paid',
          payment,
        },
      };
    } else if (payment && this.openPaymentStatus.includes(payment.status)) {
      return {
        success: false,
        data: {
          status: 'open',
        },
      };
    } else if (payment && this.failedPaymentStatus.includes(payment.status)) {
      return {
        success: false,
        data: {
          status: 'failed',
        },
      };
    } else {
      // No row for this id. Returning a status-less error made the frontend
      // swallow every poll (`if (!status) return`) and eventually claim the
      // payment had failed. Be explicit so it can say "we cannot confirm this"
      // instead.
      return {
        success: false,
        data: {
          status: 'unknown',
        },
        error: 'Error checking payment status',
      };
    }
  }

  /**
   * Marks an app store order (store_…) paid on the store's proof. The proof
   * must be a purchase of the product the order was written for, made with
   * the order's own token, and not used for another order. Repeating it is
   * fine: the app sends it again after a lost answer or on its next start,
   * and gets "paid" without anything happening twice.
   */
  private async settleStorePurchase(
    paymentId: string,
    rawProof: unknown
  ): Promise<ApiResult> {
    const proof = parseStoreProof(rawProof);
    if (!proof) return { success: false, error: 'store_proof' };

    const order = await this.prisma.payment.findUnique({
      where: { paymentId },
      select: {
        id: true,
        status: true,
        clientIp: true,
        totalPrice: true,
        storeProductId: true,
        storeTransactionId: true,
        user: { select: { hash: true } },
      },
    });
    if (!order?.storeProductId) return { success: false, error: 'store_unknown_order' };

    let purchase: VerifiedPurchase;
    try {
      purchase = await StorePurchases.getInstance().verify(proof);
    } catch (e) {
      const code = e instanceof StorePurchaseError ? e.code : 'store_unavailable';
      this.logger.log(
        color.yellow.bold('Store purchase refused for ') +
          color.white.bold(paymentId) +
          color.yellow.bold(`: ${e instanceof Error ? e.message : String(e)}`)
      );
      return { success: false, error: code };
    }

    if (purchase.productId !== order.storeProductId) {
      return { success: false, error: 'store_product_mismatch' };
    }
    // Case-blind: StoreKit hands the token back in capitals (UUID.uuidString),
    // our order ids are lower case, and a JWS may carry either
    if (
      purchase.appAccountToken?.toLowerCase() !==
      paymentId.slice('store_'.length).toLowerCase()
    ) {
      return { success: false, error: 'store_token_mismatch' };
    }
    if (order.status === 'paid') {
      if (order.storeTransactionId !== purchase.transactionId) {
        return { success: false, error: 'store_already_paid' };
      }
      await StorePurchases.getInstance().finish(purchase);
      return { success: true };
    }

    // What the buyer paid in their own currency, when the store says so;
    // the EUR columns keep the NL storefront price.
    const presentment =
      purchase.price !== null && purchase.currency
        ? {
            currency: purchase.currency,
            totalPricePresentment: purchase.price,
            exchangeRate:
              order.totalPrice > 0
                ? Math.round((purchase.price / order.totalPrice) * 1e6) / 1e6
                : 1,
          }
        : {};

    let claimed = false;
    try {
      const claim = await this.prisma.payment.updateMany({
        where: { paymentId, status: { not: 'paid' } },
        data: {
          status: 'paid',
          storeTransactionId: purchase.transactionId,
          storeEnvironment: purchase.sandbox ? 'sandbox' : 'production',
          // The app sends no country for a digital order, and the store's
          // country is the buyer's anyway (it charges that country's VAT):
          // the reports and the Pushover read it from here.
          ...(purchase.country ? { countrycode: purchase.country } : {}),
          ...presentment,
        },
      });
      claimed = claim.count > 0;
    } catch (e) {
      // storeTransactionId is unique: this purchase already paid another order.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return { success: false, error: 'store_transaction_used' };
      }
      throw e;
    }

    if (claimed) {
      this.logger.log(
        color.blue.bold('Store order paid: ') +
          color.white.bold(paymentId) +
          color.blue.bold(` (${purchase.platform} ${purchase.productId}, ${purchase.transactionId}`) +
          color.blue.bold(purchase.sandbox ? ', sandbox)' : ')')
      );
      await this.onOrderPaid({
        id: order.id,
        paymentId,
        userHash: order.user?.hash ?? null,
        clientIp: order.clientIp || '',
        refreshPlaylists: '',
        sandbox: purchase.sandbox,
      });
    }
    await StorePurchases.getInstance().finish(purchase);
    return { success: true };
  }

  public async getPayment(paymentId: string): Promise<any> {
    return (await this.prisma.payment.findUnique({
      where: {
        paymentId: paymentId,
      },
      select: {
        id: true,
        userId: true,
        paymentId: true,
        status: true,
        createdAt: true,
        taxRate: true,
        profit: true,
        finalized: true,
        taxRateShipping: true,
        updatedAt: true,
        orderId: true,
        totalPrice: true,
        paymentMethod: true,
        storeEnvironment: true,
        channel: true,
        appPlatform: true,
        source: true,
        printApiOrderId: true,
        locale: true,
        productPriceWithoutTax: true,
        shippingPriceWithoutTax: true,
        productVATPrice: true,
        shippingVATPrice: true,
        totalVATPrice: true,
        differentInvoiceAddress: true,
        invoiceAddress: true,
        invoiceHousenumber: true,
        invoiceCity: true,
        invoiceZipcode: true,
        invoiceCountrycode: true,
        shipping: true,
        fullname: true,
        email: true,
        address: true,
        housenumber: true,
        city: true,
        zipcode: true,
        qrSubDir: true,
        countrycode: true,
        isBusinessOrder: true,
        companyName: true,
        vatId: true,
        discount: true,
        volumeDiscount: true,
        pricingVersion: true,
        discountPercent: true,
        discountPercentAmount: true,
        discountCodes: true,
        discountWithoutTax: true,
        discountVAT: true,
        discountShipping: true,
        currency: true,
        exchangeRate: true,
        totalPricePresentment: true,
        reverseCharge: true,
        vatIdChecked: true,
        boxFee: true,
        gamesFee: true,
        appDesignFee: true,
        DiscountCodedUses: {
          select: {
            amount: true,
            discountCode: {
              select: {
                code: true,
                description: true,
              },
            },
          },
        },
        user: {
          select: {
            email: true,
            hash: true,
          },
        },
        PaymentHasPlaylist: {
          select: {
            filename: true,
            filenameDigital: true,
            playlist: {
              select: {
                playlistId: true, // Only selecting the playlistId from the related Playlist
              },
            },
          },
        },
      },
    })) as Payment | null; // Add 'as Payment | null' to explicitly cast the returned object.
  }

  public async createPaymentLink(
    amount: number,
    description?: string
  ): Promise<ApiResult> {
    try {
      // Format amount to 2 decimal places
      const formattedAmount = amount.toFixed(2);

      // Use the live Mollie client for payment links
      const paymentLink = await this.mollieClient.paymentLinks.create({
        requestBody: {
          amount: {
            currency: 'EUR',
            value: formattedAmount,
          },
          description:
            description || `QRSong! Custom Payment - EUR ${formattedAmount}`,
        },
      });

      const paymentUrl = paymentLink.links.paymentLink.href;

      this.logger.log(
        color.green.bold('Created payment link: ') +
          color.white.bold(paymentUrl || 'No URL')
      );

      return {
        success: true,
        data: {
          paymentLinkId: paymentLink.id,
          paymentLink: paymentUrl,
          amount: formattedAmount,
          description: paymentLink.description,
        },
      };
    } catch (e) {
      this.logger.log(
        color.red.bold('Failed to create payment link: ') +
          color.white(e instanceof Error ? e.message : String(e))
      );

      return {
        success: false,
        error: e instanceof Error ? e.message : 'Failed to create payment link',
      };
    }
  }

  /**
   * Runs the invoice step of a paid upgrade (src/upgradeInvoice.ts). Never
   * throws: an invoice problem must not fail a webhook whose purchase was
   * recorded fine, or Mollie would retry it.
   */
  private async invoiceSafely(
    label: string,
    payment: any,
    issue: () => Promise<void>
  ): Promise<void> {
    try {
      await issue();
    } catch (error: any) {
      this.logger.log(
        color.red.bold(
          `${label} invoice for ${white.bold(payment.id)} failed: ${white.bold(error.message)}`
        )
      );
    }
  }

  /**
   * Invoice for a paid App Designer purchase, in the U range. The purchase
   * has no order, so the billing details come from the account's latest
   * paid card order, the same order whose country set the VAT.
   */
  private async issueAppDesignInvoice(purchaseId: number, payment: any): Promise<void> {
    await this.invoiceSafely('App Designer', payment, () =>
      this.issueAppDesignInvoiceUnsafe(purchaseId, payment)
    );
  }

  private async issueAppDesignInvoiceUnsafe(purchaseId: number, payment: any): Promise<void> {
    const purchase = await this.prisma.appDesignPurchase.findUnique({
      where: { id: purchaseId },
      include: { user: { select: { id: true, email: true, locale: true, displayName: true } } },
    });
    if (!purchase) return;
    const order = await this.prisma.payment.findFirst({
      where: {
        userId: purchase.userId,
        status: 'paid',
        PaymentHasPlaylist: { some: { playlist: { type: { not: 'giftcard' } } } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const email = order?.email || purchase.user?.email;
    if (!email) return;
    const locale = payment.metadata?.locale || order?.locale || purchase.user?.locale || 'en';
    await UpgradeInvoices.getInstance().issue({
      type: 'app_design',
      molliePayment: payment,
      userId: purchase.userId,
      paymentId: null,
      email,
      locale,
      // An account with only received gifts has no order: its own name
      customer: {
        ...customerFromOrder(order),
        fullname: order?.fullname || purchase.user?.displayName || '',
        countrycode: order?.invoiceCountrycode || order?.countrycode || purchase.countrycode,
      },
      taxRate: purchase.taxRate,
      items: [
        {
          description: this.translation.translate('invoice.appDesigner', locale),
          quantity: 1,
          totalIncl: purchase.totalPrice,
        },
      ],
    });
  }

  /**
   * Invoice for extra cards bought on an order, in the U range. The lines
   * are rebuilt from the price breakdown the payment was created with; the
   * cards line takes whatever the rounding leaves, so the lines always add
   * up to what was charged.
   */
  private async issueExtraTracksInvoice(
    payment: any,
    metadata: any,
    context: ExtraTracksInvoiceContext
  ): Promise<void> {
    await this.invoiceSafely('Extra cards', payment, () =>
      this.issueExtraTracksInvoiceUnsafe(payment, metadata, context)
    );
  }

  private async issueExtraTracksInvoiceUnsafe(
    payment: any,
    metadata: any,
    context: ExtraTracksInvoiceContext
  ): Promise<void> {
    const order = await this.prisma.payment.findUnique({
      where: { paymentId: context.originalPaymentId },
    });
    if (!order?.email) return;
    const php = await this.prisma.paymentHasPlaylist.findUnique({
      where: { id: context.paymentHasPlaylistId },
      select: { playlist: { select: { name: true } } },
    });
    const locale = order.locale || 'en';
    const taxRate = metadata.taxRate !== undefined
      ? parseFloat(metadata.taxRate) || 0
      : (await this.data.getTaxRate(order.countrycode || 'NL')) || 0;
    const cardsLabel = this.translation.translate('invoice.extraCards', locale, {
      playlist: php?.playlist?.name || '',
    });

    let items;
    const totalEur = parseFloat(metadata.totalEur);
    if (totalEur > 0) {
      const factor = 1 + taxRate / 100;
      const boxesIncl = parseFloat(metadata.boxesCostEur) || 0;
      const handlingIncl = round2((parseFloat(metadata.handlingFeeEur) || 0) * factor);
      const cardsIncl = round2(totalEur - boxesIncl - handlingIncl);
      items = [
        { description: cardsLabel, quantity: context.extraTracks, totalIncl: cardsIncl },
        {
          description: this.translation.translate('invoice.handlingFee', locale),
          quantity: 1,
          totalIncl: handlingIncl,
        },
        {
          description: this.translation.translate('invoice.giftBox', locale),
          quantity: context.extraBoxes,
          totalIncl: boxesIncl,
        },
      ];
    } else {
      // Payments created before the breakdown travelled in the metadata:
      // one line for what was charged, in EUR.
      const chargedEur =
        payment.amount?.currency === 'EUR' ? parseFloat(payment.amount.value) || 0 : 0;
      if (!chargedEur) return;
      items = [{ description: cardsLabel, quantity: context.extraTracks, totalIncl: chargedEur }];
    }

    await UpgradeInvoices.getInstance().issue({
      type: 'extra_tracks',
      molliePayment: payment,
      userId: context.userId,
      paymentId: order.id,
      email: order.email,
      locale,
      customer: customerFromOrder(order),
      taxRate,
      items,
    });
  }

  /**
   * Invoice for gift boxes added to an order, in the U range: the boxes and
   * any shipping, both VAT-inclusive as charged, at the order country's
   * rate. Rebuilt from the payment's metadata, so a replay gives the same
   * lines.
   */
  /**
   * Book an upgrade paid after the order on that order's payment row: the
   * gross amount into totalPrice, its ex-VAT and VAT shares into
   * totalPriceWithoutTax and productVATPrice, and the ex-VAT share minus
   * `cost` into profit. So the tax report, the dashboard and the day and
   * month reports see the upgrade at once, without a "Calculate profit"
   * pass; when that pass runs later it recomputes the same figures from
   * totalPrice, the printer's price and the box count.
   */
  private async bookUpgradeOnPayment(
    originalPaymentId: string,
    grossEur: number,
    taxRate: number,
    cost: number
  ): Promise<void> {
    const exVat = round2(grossEur / (1 + (taxRate || 0) / 100));
    await this.prisma.payment.update({
      where: { paymentId: originalPaymentId },
      data: {
        totalPrice: { increment: grossEur },
        totalPriceWithoutTax: { increment: exVat },
        productVATPrice: { increment: round2(grossEur - exVat) },
        profit: { increment: round2(exVat - cost) },
      },
    });
  }

  private async issueBoxInvoice(
    payment: any,
    metadata: any,
    context: { paymentHasPlaylistId: number; userId: number; originalPaymentId: string; quantity: number }
  ): Promise<void> {
    await this.invoiceSafely('Gift box', payment, async () => {
      const order = await this.prisma.payment.findUnique({
        where: { paymentId: context.originalPaymentId },
      });
      if (!order?.email) return;
      const locale = order.locale || 'en';
      const unitPrice = metadata.boxPrice ? parseFloat(metadata.boxPrice) : BOX_PRICE;
      const shipping = metadata.shippingCost ? parseFloat(metadata.shippingCost) : 0;
      await UpgradeInvoices.getInstance().issue({
        type: 'box',
        molliePayment: payment,
        userId: context.userId,
        paymentId: order.id,
        email: order.email,
        locale,
        customer: customerFromOrder(order),
        taxRate: (await this.data.getTaxRate(order.countrycode || 'NL')) || 0,
        items: [
          {
            description: this.translation.translate('invoice.giftBox', locale),
            quantity: context.quantity,
            totalIncl: round2(unitPrice * context.quantity),
          },
          {
            description: this.translation.translate('invoice.shippingAndHandling', locale),
            quantity: 1,
            totalIncl: shipping,
          },
        ],
      });
    });
  }

  /**
   * Invoice for a QRGames upgrade, in the U range, from the purchase row
   * the upgrade wrote (amount, playlist count and the rate it booked). It
   * is bought on the account and may cover playlists from several orders,
   * so it is linked to no order; the billing details come from the
   * purchaser's order (purchaserBillingOrder: the first playlist's when they
   * bought it), whose country also set the rate. A recipient of a gift
   * without an order of their own is invoiced from their account.
   */
  private async issueGamesInvoice(payment: any): Promise<void> {
    await this.invoiceSafely('QRGames', payment, async () => {
      const purchase = await this.prisma.gamesPurchase.findFirst({
        where: { molliePaymentId: payment.id, type: 'upgrade' },
      });
      if (!purchase) return;
      const metadata = payment.metadata as any;
      const firstPhpId = parseInt(
        String(metadata?.paymentHasPlaylistIds || metadata?.paymentHasPlaylistId || '').split(',')[0]
      );
      const php = firstPhpId
        ? await this.prisma.paymentHasPlaylist.findUnique({
            where: { id: firstPhpId },
            select: { paymentId: true },
          })
        : null;
      const order = await purchaserBillingOrder(purchase.userId, php?.paymentId);
      const purchaser = order
        ? null
        : await this.prisma.user.findUnique({
            where: { id: purchase.userId },
            select: { email: true, locale: true, displayName: true, country: true },
          });
      const email = order?.email || purchaser?.email;
      if (!email) return;
      const locale = order?.locale || purchaser?.locale || 'en';
      const countrycode = order?.countrycode || purchaser?.country || 'NL';
      await UpgradeInvoices.getInstance().issue({
        type: 'games',
        molliePayment: payment,
        userId: purchase.userId,
        paymentId: null,
        email,
        locale,
        customer: order ? customerFromOrder(order) : customerFromUser(purchaser!),
        taxRate: purchase.taxRate ?? ((await this.data.getTaxRate(countrycode)) || 0),
        items: [
          {
            description: this.translation.translate('invoice.qrGames', locale),
            quantity: purchase.playlistCount,
            totalIncl: purchase.totalPrice,
          },
        ],
      });
    });
  }

  /**
   * Shared helper for routes that create a one-off Mollie payment (e.g. the
   * bingo/QRGames upgrade flow). Handles FX conversion, method filtering per
   * currency, and Mollie locale resolution so callers don't reimplement the
   * multi-currency plumbing. Amount is always passed in EUR — conversion to
   * the presentment currency happens inside.
   */
  public async createUpgradePayment(params: {
    amountEur: number;
    requestedCurrency?: string;
    description: string;
    locale: string;
    redirectUrl: string;
    metadata: Record<string, string>;
    clientIp: string;
    billingCountry?: string | null;
    viewerCountry?: string | null;
  }): Promise<{
    id: string;
    checkoutUrl: string | null;
    currency: SupportedCurrency;
    amount: number;
  }> {
    const requestedCurrency = isSupportedCurrency(params.requestedCurrency)
      ? params.requestedCurrency
      : 'EUR';
    const converted = await this.fx.tryConvert(
      params.amountEur,
      requestedCurrency
    );

    const paymentClientResult = await this.getClient(params.clientIp);
    const paymentClient = paymentClientResult.client;

    let ipCountry = '';
    try {
      const location = await this.utils.lookupIp(params.clientIp);
      if (location && location.country_code) {
        ipCountry = location.country_code;
      }
    } catch (error) {
      console.error('Error looking up IP for upgrade payment methods:', error);
    }

    const resolved = this.resolveMollieMethods({
      language: params.locale,
      billingCountry: params.billingCountry,
      viewerCountry: params.viewerCountry,
      ipCountry,
      currency: converted.currency,
    });

    this.logger.log(
      color.blue.bold(
        `Mollie upgrade methods resolved: country=${color.white.bold(
          resolved.country || '-'
        )} (source=${color.white.bold(resolved.countrySource)}) language=${color.white.bold(
          params.locale
        )} currency=${color.white.bold(converted.currency)} → ${color.white.bold(
          resolved.methods.join(',')
        )}`
      )
    );

    const payment = await paymentClient.payments.create({
      paymentRequest: {
        amount: {
          currency: converted.currency,
          value: converted.amount.toFixed(2),
        },
        method: resolved.methods,
        metadata: params.metadata,
        description: params.description,
        redirectUrl: params.redirectUrl,
        webhookUrl: `${process.env['API_URI']}/mollie/webhook`,
        locale: resolved.locale,
      },
    });

    return {
      id: payment.id,
      checkoutUrl: payment.links.checkout?.href ?? null,
      currency: converted.currency,
      amount: converted.amount,
    };
  }

  public async createRefund(
    molliePaymentId: string,
    amount: number
  ): Promise<ApiResult> {
    // The store sold it and pays it back: Apple through reportaproblem.apple.com,
    // Google from the order in the Play Console.
    if (molliePaymentId.startsWith('store_')) {
      return {
        success: false,
        error: 'An app store order is refunded by Apple or Google, not through Mollie',
      };
    }
    try {
      const dbPayment = await this.prisma.payment.findUnique({
        where: { paymentId: molliePaymentId },
        select: {
          currency: true,
          exchangeRate: true,
          totalPrice: true,
          totalPricePresentment: true,
        },
      });

      const currency: SupportedCurrency =
        dbPayment && isSupportedCurrency(dbPayment.currency)
          ? (dbPayment.currency as SupportedCurrency)
          : 'EUR';

      let refundValue = amount;
      if (currency !== 'EUR' && dbPayment) {
        // Caller passes the refund amount in EUR. Convert to presentment currency
        // proportionally to how much of the order is being refunded.
        const eurTotal = dbPayment.totalPrice || 0;
        const presentmentTotal = dbPayment.totalPricePresentment || 0;
        if (eurTotal > 0 && presentmentTotal > 0) {
          refundValue = (amount / eurTotal) * presentmentTotal;
        } else if (dbPayment.exchangeRate) {
          refundValue = amount * dbPayment.exchangeRate;
        }
      }

      // PayPal pays forints back in whole units only (Mollie rounds a HUF
      // PayPal payment to 0 decimals), so a partial HUF refund is rounded
      // down, never above what was paid. The epsilon keeps a full refund that
      // computes to 12999.9999… at 13000.
      if (currency === 'HUF') {
        refundValue = Math.floor(refundValue + 1e-6);
      }

      const formattedAmount = refundValue.toFixed(2);

      const refund = await this.mollieClient.refunds.create({
        paymentId: molliePaymentId,
        refundRequest: {
          amount: {
            currency,
            value: formattedAmount,
          },
          // Both are required by the generated SDK. The description shows up
          // on the refund in the Mollie dashboard.
          description: `QRSong! refund ${molliePaymentId}`,
          metadata: null,
        },
      });

      this.logger.log(
        color.green.bold('Created refund: ') +
          color.white.bold(refund.id) +
          color.gray(' for ') +
          color.white.bold(`${currency} ${formattedAmount}`)
      );

      return {
        success: true,
        data: {
          refundId: refund.id,
          amount: formattedAmount,
          currency,
          status: refund.status,
        },
      };
    } catch (e) {
      this.logger.log(
        color.red.bold('Failed to create refund: ') +
          color.white(e instanceof Error ? e.message : String(e))
      );

      return {
        success: false,
        error: e instanceof Error ? e.message : 'Failed to create refund',
      };
    }
  }
}

export default Mollie;
