import Log from '../logger';
import {
  maxCardsFor,
  BOX_PRICE,
  BOX_UNIT_COST,
  boxTierPrice,
  DIGITAL_CARDS_BASE_PRICE,
  SHIPPING_INFO_CACHE_KEY,
} from '../config/constants';
import PrismaInstance from '../prisma';
import Cache from '../cache';
import { ApiResult } from '../interfaces/ApiResult';
import { color } from 'console-log-colors';
import Mail from '../mail';
import fs from 'fs/promises';
import path from 'path';
import Data from '../data';
import PDF from '../pdf';
import PushoverClient from '../pushover';
import { SingleItemCalculation } from '../interfaces/SingleItemCalculation';
import { OrderTypePrice } from '../interfaces/OrderTypePrice';
import Discount from '../discount';
import Shipping from '../shipping';
import { postnlTrackingUrl } from '../postnl';
import { QRGAMES_UPGRADE_PRICE } from '../game';
import { createHash } from 'crypto';
import { paymentTaxRate } from './paymentTaxRate';
import { boxCount, exVatAtRate, printedOrderFigures } from './paymentFigures';
import { shippingCompany } from './shippingCompany';
import type { LooseInlayPrintRequest, LooseInlayPrintResult } from '../looseInlay';
import { PrinterWaiting } from './printerWaiting';
import {
  CARD_PRINT_COST,
  priceWithProfit,
  pricedQuantity,
  printedDeckCost,
} from './cardPricing';
import {
  PbCustomerInfo,
  QUOTE_POSTCODES,
  boxInsertArticle,
  boxPackingComment,
  boxUpgradeArticle,
  buildOrderRequest,
  gameCardsArticle,
  toPbArticle,
} from './printenbindV2Request';
import {
  SUPPLIES_FILES,
  SuppliesQuantities,
  SuppliesQuote,
  suppliesArticles,
  suppliesQuote,
} from './printenbindSupplies';

interface PriceResult {
  totalPrice: number;
  pricePerCard: number;
  discountPercentage: number;
}

/**
 * One HTTP exchange with Print&Bind. The list of calls made for an order is
 * stored on the payment (printApiOrderResponse) so the admin dashboard can
 * show exactly what was sent and what came back.
 */
interface PbApiCall {
  method: string;
  url: string;
  body?: any;
  statusCode: number;
  responseBody: any;
}

/**
 * Order statuses (Print&Bind's own Dutch enum) that mean the parcel has left
 * the building. `Verzonden` is the normal one; the other two are reached when
 * the hourly poll missed the shipped window.
 */
const PB_SHIPPED_STATUSES = ['Verzonden', 'Afgeleverd', 'Afgehaald'];

/**
 * A delivered or picked-up order only gets the tracking mail when it was
 * placed this recently. The v1 poll only knew `Verzonden`, so every order that
 * went straight to `Afgeleverd` stayed open for good; those customers received
 * their parcel long ago and must not be mailed about it now.
 */
const LATE_TRACKING_MAIL_MAX_AGE_DAYS = 30;

/** Track counts the stored shipping rates are keyed on (see getShippingCosts). */
const SHIPPING_RATE_SIZES = [80, 405, 1000];
/** How long a Print&Bind shipping quote is reused for the same cart shape. */
const SHIPPING_QUOTE_TTL = 6 * 3600;
/** After a network failure, skip quoting for this long and use stored rates. */
const SHIPPING_QUOTE_BACKOFF_MS = 60 * 1000;
const SHIPPING_QUOTE_TIMEOUT_MS = 5000;

class PrintEnBindV2 {
  private static instance: PrintEnBindV2;
  private prisma = PrismaInstance.getInstance();
  private cache = Cache.getInstance();
  private logger = new Log();
  private mail = Mail.getInstance();
  private data = Data.getInstance();
  private discount = new Discount();
  private shipping = Shipping.getInstance();
  private pushover = new PushoverClient();
  private printerWaiting = new PrinterWaiting();
  private shippingQuoteBlockedUntil = 0;

  // The hourly tracking / box-instruction crons live in the PrintEnBind
  // facade (printenbind.ts), which runs them on whichever API is active.
  private constructor() {}

  public async calculateCardPrice(
    basePrice: number,
    quantity: number
  ): Promise<PriceResult> {
    // Constants
    const BASE_PRICE_PER_CARD = basePrice / 500; // €0.026 per card
    const MIN_QUANTITY_FOR_DISCOUNT = 500;
    const MAX_DISCOUNT_QUANTITY = 2500;
    const MAX_DISCOUNT_PERCENTAGE = 0.5; // 30%

    // Calculate discount percentage
    let discountPercentage = 0;

    if (quantity > MIN_QUANTITY_FOR_DISCOUNT) {
      if (quantity >= MAX_DISCOUNT_QUANTITY) {
        discountPercentage = MAX_DISCOUNT_PERCENTAGE;
      } else {
        // Linear interpolation formula:
        // discount = (quantity - minQuantity) * (maxDiscount / (maxQuantity - minQuantity))
        discountPercentage =
          (quantity - MIN_QUANTITY_FOR_DISCOUNT) *
          (MAX_DISCOUNT_PERCENTAGE /
            (MAX_DISCOUNT_QUANTITY - MIN_QUANTITY_FOR_DISCOUNT));
      }
    }

    // Calculate final price
    const pricePerCard = BASE_PRICE_PER_CARD * (1 - discountPercentage);
    const totalPrice = quantity * pricePerCard;

    let roundedTotalPrice = Math.ceil(totalPrice);

    if (roundedTotalPrice < basePrice) {
      roundedTotalPrice = basePrice;
    }

    return {
      totalPrice: roundedTotalPrice,
      pricePerCard: Number(pricePerCard.toFixed(4)),
      discountPercentage: Number((discountPercentage * 100).toFixed(2)),
    };
  }

  public async getInvoice(invoiceId: string): Promise<string> {
    const pdfPath = `${process.env['PRIVATE_DIR']}/invoice/${invoiceId}.pdf`;

    try {
      await fs.access(pdfPath);
    } catch (error) {
      throw new Error('Invoice not found');
    }

    return pdfPath;
  }

  public static getInstance(): PrintEnBindV2 {
    if (!PrintEnBindV2.instance) {
      PrintEnBindV2.instance = new PrintEnBindV2();
    }
    return PrintEnBindV2.instance;
  }

  /**
   * The price of one deck of `numberOfTracks` cards, priced at the cap when
   * it is bigger. A gift card answers 0: its price is on the cart item.
   * There is no table behind this any more: it used to look up a tier row in
   * `order_types` first, and a deck above the last row had no price at all.
   */
  public async getOrderType(
    numberOfTracks: number,
    digital: boolean = false,
    productType: string = 'cards',
    playlistId: string,
    subType: 'sheets' | 'none' = 'none'
  ): Promise<OrderTypePrice> {
    if (productType != 'cards') {
      return { digital, amount: 0, alternatives: {} };
    }

    const singleCalculation = await this.calculateSingleItem({
      productType: 'cards',
      type: digital ? 'digital' : 'physical',
      quantity: Math.min(numberOfTracks, maxCardsFor(digital)),
      alternatives: {},
      subType,
    });

    return {
      digital,
      amount: singleCalculation.price,
      alternatives: singleCalculation.alternatives,
    };
  }

  // ---------------------------------------------------------------------------
  // Print&Bind REST client (https://www.printenbind.nl/api/docs)
  // ---------------------------------------------------------------------------

  /**
   * Base URL of the REST API without a trailing slash. Development points at
   * https://sandbox.printenbind.nl/api/rest, production at
   * https://www.printenbind.nl/api/rest.
   */
  private pbBaseUrl(): string {
    return (process.env['PRINTENBIND_API_URL'] || '').replace(/\/+$/, '');
  }

  /** True when PRINTENBIND_API_URL points at the live API rather than the sandbox. */
  private isLiveApi(): boolean {
    return !/\/\/sandbox\./i.test(this.pbBaseUrl());
  }

  /**
   * POST /orders checks the order out immediately; the REST API has no
   * separate "finish" step like v1 had. Outside production we therefore only
   * ever place orders on the sandbox. Development pointed at the live URL is
   * limited to /orders/calculate.
   */
  private mayPlaceOrders(): boolean {
    return process.env['ENVIRONMENT'] === 'production' || !this.isLiveApi();
  }

  /**
   * Single entry point for every HTTP call to Print&Bind. Adds bearer auth,
   * parses the JSON body (resources are wrapped in `{ data }`) and appends
   * the exchange to `apiCalls` when given.
   */
  private async pbFetch(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: any,
    apiCalls?: PbApiCall[],
    timeoutMs?: number
  ): Promise<{ ok: boolean; status: number; statusText: string; data: any }> {
    const url = `${this.pbBaseUrl()}${path}`;
    const authToken = await this.getAuthToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${authToken}`,
      Accept: 'application/json',
    };
    const init: NonNullable<Parameters<typeof fetch>[1]> = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (timeoutMs) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }

    const response = await fetch(url, init);
    const text = await response.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (apiCalls) {
      apiCalls.push({
        method,
        url,
        ...(body !== undefined ? { body } : {}),
        statusCode: response.status,
        responseBody: data,
      });
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      data,
    };
  }

  /**
   * Human readable summary of a Print&Bind error response. Validation
   * errors (422) carry per-field messages, either as `{ field: [msg] }` or
   * as `[[field, msg], ...]` pairs.
   */
  private describePbError(result: {
    status: number;
    statusText: string;
    data: any;
  }): string {
    const parts: string[] = [
      `HTTP ${result.status}${result.statusText ? ` ${result.statusText}` : ''}`,
    ];
    const data = result.data;
    if (data && typeof data === 'object') {
      if (data.message) {
        parts.push(String(data.message));
      }
      const errors = data.errors;
      if (Array.isArray(errors)) {
        for (const entry of errors) {
          parts.push(Array.isArray(entry) ? entry.join(': ') : String(entry));
        }
      } else if (errors && typeof errors === 'object') {
        for (const [field, messages] of Object.entries(errors)) {
          parts.push(
            `${field}: ${
              Array.isArray(messages) ? messages.join('; ') : String(messages)
            }`
          );
        }
      }
    } else if (typeof data === 'string' && data.length > 0) {
      parts.push(data.slice(0, 200));
    }
    return parts.join(' | ');
  }

  // ---------------------------------------------------------------------------
  // Packing supplies (bands and stickers for our own use): one order that
  // has nothing to do with a customer order. See printenbindSupplies.ts.
  // ---------------------------------------------------------------------------

  /**
   * Puts the print files where Print&Bind can fetch them
   * (PUBLIC_DIR/supplies) and answers their public URLs. The files ship in
   * src/supplies; they are copied again when the shipped one is newer.
   */
  private async suppliesFileUrls(): Promise<{ band: string; sticker: string }> {
    // The build copies src/ into the build root while tsc puts this file in
    // build/src/printers, so the folder is not always next to the code:
    // APP_ROOT first (src locally, the build root in production).
    const candidates = [
      ...(process.env['APP_ROOT']
        ? [path.join(process.env['APP_ROOT'], 'supplies')]
        : []),
      path.join(__dirname, '..', 'supplies'),
      path.join(__dirname, '..', '..', 'supplies'),
    ];
    let sourceDir = candidates[0];
    for (const candidate of candidates) {
      if (await fs.stat(candidate).catch(() => null)) {
        sourceDir = candidate;
        break;
      }
    }
    const targetDir = path.join(process.env['PUBLIC_DIR'] as string, 'supplies');
    await fs.mkdir(targetDir, { recursive: true });
    for (const file of Object.values(SUPPLIES_FILES)) {
      const name = path.basename(file);
      const source = path.join(sourceDir, name);
      const target = path.join(targetDir, name);
      const sourceStat = await fs.stat(source);
      const targetStat = await fs.stat(target).catch(() => null);
      if (
        !targetStat ||
        targetStat.size !== sourceStat.size ||
        targetStat.mtimeMs < sourceStat.mtimeMs
      ) {
        await fs.copyFile(source, target);
      }
    }
    const base = `${process.env['API_URI']}/public`;
    return {
      band: `${base}/${SUPPLIES_FILES.band}`,
      sticker: `${base}/${SUPPLIES_FILES.sticker}`,
    };
  }

  /**
   * The previews the order form shows, as paths on this API (the form puts
   * its own API address in front, so they load without API_URI being
   * reachable from the browser).
   */
  public async suppliesPreviewPaths(): Promise<{ band: string; sticker: string }> {
    await this.suppliesFileUrls();
    return {
      band: `/public/${SUPPLIES_FILES.bandPreview}`,
      sticker: `/public/${SUPPLIES_FILES.stickerPreview}`,
    };
  }

  /**
   * Prices a supplies order (`place` false: POST /orders/calculate, which
   * creates nothing) or places it (POST /orders, which checks out at once).
   * Placing follows mayPlaceOrders(): development pointed at the live API
   * only calculates and answers `placed: false`.
   */
  private async suppliesRequest(
    address: PbCustomerInfo,
    quantities: SuppliesQuantities,
    place: boolean
  ): Promise<{
    success: boolean;
    placed: boolean;
    orderId?: string;
    quote?: SuppliesQuote;
    error?: string;
  }> {
    const placeOrder = place && this.mayPlaceOrders();
    const articles = suppliesArticles(
      quantities,
      placeOrder ? await this.suppliesFileUrls() : undefined
    );
    const request = buildOrderRequest(
      address,
      articles.map((entry) => entry.article),
      {
        fast: false,
        orderComment: '',
        ...(placeOrder ? { reference: 'supplies' } : {}),
      }
    );
    // Our own delivery: no need to hide Print&Bind on the package
    request['anonymous'] = false;

    const result = await this.pbFetch(
      'POST',
      placeOrder ? '/orders' : '/orders/calculate',
      request,
      undefined,
      placeOrder ? 120000 : 30000
    );
    if (!result.ok) {
      const error = this.describePbError(result);
      this.logger.log(
        color.red.bold(
          `Print&Bind supplies ${placeOrder ? 'order' : 'calculation'} failed: ${color.white.bold(error)}`
        )
      );
      return { success: false, placed: false, error };
    }

    const order = result.data?.data;
    const quote = suppliesQuote(order, articles);
    if (placeOrder) {
      this.logger.log(
        color.blue.bold(
          `Placed supplies order ${color.white.bold(
            String(order?.id)
          )} at Print&Bind: ${color.white.bold(
            String(quantities.bands)
          )} bands, ${color.white.bold(
            String(quantities.stickers)
          )} stickers for ${color.white.bold(quote.total.toFixed(2))} ex VAT`
        )
      );
    }
    return {
      success: true,
      placed: placeOrder,
      ...(placeOrder ? { orderId: String(order?.id) } : {}),
      quote,
    };
  }

  public async calculateSupplies(
    address: PbCustomerInfo,
    quantities: SuppliesQuantities
  ) {
    return this.suppliesRequest(address, quantities, false);
  }

  public async orderSupplies(
    address: PbCustomerInfo,
    quantities: SuppliesQuantities
  ) {
    return this.suppliesRequest(address, quantities, true);
  }

  /** GET /orders/{id}; returns the order resource, or null when that fails. */
  private async getOrder(
    orderId: string,
    apiCalls?: PbApiCall[]
  ): Promise<any | null> {
    try {
      const result = await this.pbFetch(
        'GET',
        `/orders/${orderId}`,
        undefined,
        apiCalls
      );
      if (!result.ok || !result.data?.data) {
        this.logger.log(
          color.red.bold(
            `Failed to fetch Print&Bind order ${color.white.bold(
              orderId
            )}: ${this.describePbError(result)}`
          )
        );
        return null;
      }
      return result.data.data;
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Error fetching Print&Bind order ${color.white.bold(
            orderId
          )}: ${error}`
        )
      );
      return null;
    }
  }

  /**
   * The REST API only returns carrier barcodes. Rebuild the tracking URLs the
   * v1 API used to hand us: shipping.ts parses `code/country/postalcode` off
   * the URL tail and the tracking mail links to it.
   */
  private buildTrackingUrl(
    code: string,
    countrycode?: string | null,
    zipcode?: string | null
  ): string {
    return postnlTrackingUrl(code, countrycode, zipcode);
  }

  /** Tracking link for an order resource, or '' while nothing has shipped. */
  private trackingLinkFromOrder(
    order: any,
    countrycode?: string | null,
    zipcode?: string | null
  ): string {
    const codes: string[] = Array.isArray(order?.tracktrace)
      ? order.tracktrace.filter(
          (code: any) => typeof code === 'string' && code.length > 0
        )
      : [];
    if (codes.length === 0) {
      return '';
    }
    if (codes.length > 1) {
      this.logger.log(
        color.yellow.bold(
          `Print&Bind order ${color.white.bold(
            String(order.id)
          )} shipped in ${color.white.bold(
            codes.length
          )} parcels; using the first tracking code (${codes.join(', ')})`
        )
      );
    }
    return this.buildTrackingUrl(codes[0], countrycode, zipcode);
  }

  // The request shapes live in printenbindV2Request.ts, shared with the
  // Print&Bind test harness (scripts/pnb-harness).

  private toPbArticle(item: any): Record<string, any> {
    return toPbArticle(item);
  }

  private buildOrderRequest(
    customerInfo: PbCustomerInfo,
    articles: Record<string, any>[],
    options: { fast: boolean; orderComment: string; reference?: string }
  ): Record<string, any> {
    return buildOrderRequest(customerInfo, articles, options);
  }

  /**
   * Turn our internal items into one Print&Bind order. Physical items become
   * the articles of a single `POST /orders`, which places the order right
   * away; digital items are priced locally and never leave the building. With
   * `dryRun` the same request goes to `POST /orders/calculate`, which prices
   * it without creating anything.
   */
  private async processOrderRequest(
    items: any[],
    customerInfo: {
      fullname?: string;
      company?: string;
      email: string;
      address?: string;
      housenumber?: string;
      zipcode?: string;
      city?: string;
      countrycode: string;
    },
    options: {
      logging?: boolean;
      fast?: boolean;
      orderComment?: string;
      reference?: string;
      dryRun?: boolean;
    } = {}
  ): Promise<ApiResult & { apiCalls: PbApiCall[] }> {
    const {
      logging = false,
      fast = false,
      orderComment = '',
      reference,
      dryRun = false,
    } = options;

    let total = 0;
    let shipping = 0;
    let price = 0;
    let payment = 0;
    // Print&Bind's own amount ex VAT for the order (print + delivery), as it
    // answered /orders or /orders/calculate.
    let supplierAmount = 0;
    let totalProductPriceWithoutVAT = 0;
    const apiCalls: PbApiCall[] = [];

    const taxRate = (await this.data.getTaxRate(customerInfo.countrycode))!;
    const taxModifier = 1 + (taxRate ?? 0) / 100;
    const round2 = (value: number) => parseFloat(value.toFixed(2));

    const totalItems = items.length;
    let totalItemsSuccess = 0;
    let orderId: string | null = null;
    let error: string | undefined;
    const articles: Record<string, any>[] = [];

    for (const item of items) {
      if (item.type == 'physical') {
        if (item.product === 'losbladig') {
          // Our own sales price for the game cards (ex VAT); only used for
          // the price breakdown in the result.
          const orderType = await this.getOrderType(
            (parseInt(String(item.copies), 10) || 0) / 2,
            false,
            'cards',
            item.playlistId
          );
          totalProductPriceWithoutVAT += round2(orderType.amount / taxModifier);
        }
        articles.push(this.toPbArticle(item));
      } else if (item.type == 'digital') {
        const orderType = await this.getOrderType(
          item.numberOfTracks,
          true,
          item.productType,
          item.playlistId
        );

        if (orderType) {
          let itemPrice = 0;

          if (item.productType === 'cards') {
            itemPrice = parseFloat(
              (orderType.amount * item.amount).toFixed(2)
            );
          } else if (item.productType === 'giftcard') {
            itemPrice = parseFloat(item.price.toFixed(2));
          }

          const productPriceWithoutVAT = round2(itemPrice / taxModifier);

          total += itemPrice;
          price += productPriceWithoutVAT;

          totalItemsSuccess++;
        }
      }
    }

    let blocked = false;

    if (articles.length > 0) {
      const placeOrder = !dryRun && this.mayPlaceOrders();
      blocked = !dryRun && !placeOrder;

      if (blocked) {
        this.logger.log(
          color.red.bold(
            `Refusing to place a Print&Bind order on the live API while ENVIRONMENT is ${color.white.bold(
              String(process.env['ENVIRONMENT'])
            )}. Point PRINTENBIND_API_URL at the sandbox. Running /orders/calculate instead so the request can still be inspected.`
          )
        );
        error =
          'Print&Bind live API cannot be used to place orders outside production';
      }

      const orderRequest = this.buildOrderRequest(customerInfo, articles, {
        fast,
        orderComment,
        reference,
      });
      const endpoint = placeOrder ? '/orders' : '/orders/calculate';

      if (logging) {
        const summary = items
          .filter((item) => item.type == 'physical')
          .map((item) => this.describeArticle(item))
          .join(', ');
        this.logger.log(
          color.blue.bold(
            `Sending ${color.white.bold(
              articles.length
            )} article(s) to Print&Bind in a single POST ${endpoint}: ${color.white.bold(
              summary
            )}`
          )
        );
      }

      const result = await this.pbFetch(
        'POST',
        endpoint,
        orderRequest,
        apiCalls
      );
      const order = result.ok ? result.data?.data : null;

      if (!order) {
        this.logger.log(
          color.red.bold(
            `Print&Bind rejected the order request (POST ${endpoint}) for ${color.white.bold(
              customerInfo.countrycode
            )}: ${this.describePbError(result)}`
          )
        );
        this.logger.log(
          color.gray('  request body: ') +
            color.white(JSON.stringify(orderRequest))
        );
        error =
          error ||
          `Print&Bind rejected the order: ${this.describePbError(result)}`;
      } else {
        orderId =
          order.id !== null && order.id !== undefined ? String(order.id) : null;

        const amount = parseFloat(order.amount) || 0;
        supplierAmount = amount;
        const articlesAmount = (
          Array.isArray(order.articles) ? order.articles : []
        ).reduce(
          (sum: number, article: any) =>
            sum + (parseFloat(article.amount) || 0),
          0
        );
        // Delivery and the per-article startup fee are no longer itemised
        // by the API; whatever sits above the article prices is what we pay
        // on top of the print work.
        const deliveryAndHandling = Math.max(
          0,
          round2(amount - articlesAmount)
        );

        total += round2(
          (totalProductPriceWithoutVAT + deliveryAndHandling) * taxModifier
        );
        shipping += round2(deliveryAndHandling * taxModifier);
        price += round2(totalProductPriceWithoutVAT * taxModifier);
        payment = round2(deliveryAndHandling * taxModifier);

        if (placeOrder && !orderId) {
          this.logger.log(
            color.red.bold(
              `Print&Bind accepted the order request but returned no order id: ${JSON.stringify(
                order
              )}`
            )
          );
          error = 'Print&Bind returned no order id';
        } else {
          totalItemsSuccess += articles.length;
          if (logging) {
            this.logger.log(
              color.blue.bold(
                `${placeOrder ? 'Placed' : 'Calculated'} Print&Bind order ${color.white.bold(
                  orderId ?? '(dry run)'
                )} with ${color.white.bold(
                  articles.length
                )} article(s): supplier amount ${color.white.bold(
                  amount.toFixed(2)
                )} ex VAT (${color.white.bold(
                  deliveryAndHandling.toFixed(2)
                )} delivery + handling)`
              )
            );
          }
        }
      }
    }

    const success =
      totalItems > 0 && totalItemsSuccess === totalItems && !blocked;

    if (!success) {
      return {
        success: false,
        data: {},
        ...(error ? { error } : {}),
        apiCalls,
      };
    }

    return {
      success: true,
      data: {
        orderId,
        total,
        shipping,
        handling: 0,
        taxRateShipping: taxRate,
        taxRate,
        price,
        payment,
        supplierAmount,
      },
      apiCalls,
    };
  }


  private async createOrderItem(
    numberOfTracks: number,
    fileUrl: string = '',
    item: any,
    playlistItem: any = null
  ): Promise<any> {
    if (item.type == 'digital') {
      return item;
    }
    return gameCardsArticle(numberOfTracks, fileUrl, item, playlistItem);
  }

  /**
   * Build a human-readable label describing a Print&Bind article so logs
   * make it obvious whether we're sending game cards or insert cards.
   */
  private describeArticle(item: any): string {
    if (item?.type === 'physical') {
      const comment = typeof item.comment === 'string' ? item.comment : '';
      // Insert card articles are 120x120 'werkblad' without a packaging
      // accessory. Game card articles are 'losbladig' and carry a
      // "Batch nummer ... #X-Y" comment.
      if (item.product === 'werkblad' && !item.accessory_group) {
        const pages = parseInt(String(item.copies), 10) || 0;
        return `insert cards (${pages} pages)`;
      }
      const batchMatch = comment.match(/#([\d-]+)/);
      const batchNumber = batchMatch ? batchMatch[1] : 'unknown';
      return `game cards (Batch #${batchNumber})`;
    }
    return `article (${item?.type ?? 'unknown'})`;
  }

  private createBoxOrderCardItem(
    fileUrl: string,
    playlist: any,
    pageCount: number
  ): any {
    return boxUpgradeArticle(fileUrl, playlist.name, pageCount);
  }

  private createBoxOrderInsertItem(
    fileUrl: string,
    pageCount: number,
    comment: string
  ): any {
    return boxInsertArticle(fileUrl, pageCount, comment);
  }

  public async createBoxUpgradeOrder(paymentHasPlaylistId: number, quantity: number = 1): Promise<any> {
    this.logger.log(color.blue.bold(`Starting box upgrade Print&Bind order for PHP ${paymentHasPlaylistId} (quantity: ${quantity})`));

    const php = await this.prisma.paymentHasPlaylist.findUnique({
      where: { id: paymentHasPlaylistId },
      include: {
        payment: true,
        playlist: true,
      },
    });

    if (!php || !php.payment) {
      throw new Error(`PaymentHasPlaylist ${paymentHasPlaylistId} not found`);
    }

    const payment = php.payment;
    this.logger.log(color.blue.bold(`Box upgrade for playlist: ${color.white.bold(php.playlist.name)}, customer: ${color.white.bold(payment.fullname)}`));

    // Build box insert card file URL
    const boxFileUrl = php.boxFilename
      ? `${process.env['API_URI']}/public/box-insert/${php.boxFilename}`
      : null;

    const items: any[] = [];

    // The box itself is now a packaging accessory on the insert-card
    // article (Print&Bind no longer accepts a standalone box article).
    // If we have no insert-card PDF, we have nothing to attach the
    // accessory to and the order can't proceed.
    if (!boxFileUrl) {
      this.logger.log(color.red.bold(`No box insert card PDF found for PHP ${paymentHasPlaylistId} — box cannot be ordered without an insert-card article to attach the packaging accessory to.`));
      throw new Error('Box insert card PDF missing — cannot create box upgrade order');
    }

    this.logger.log(color.blue.bold(`Box insert card PDF: ${color.white.bold(boxFileUrl)}`));

    // The regenerated file already contains one front+back pair per
    // purchased box (the webhook passes the purchased total to
    // generateBoxInsertPdf), so read the real page count and submit a
    // single article — same convention as the main order flow.
    const pdfManager = new PDF();
    const boxFilePath = `${process.env['PUBLIC_DIR']}/box-insert/${php.boxFilename}`;
    const pageCount = await pdfManager.countPDFPages(boxFilePath);
    items.push(this.createBoxOrderCardItem(boxFileUrl, php.playlist, pageCount));
    this.logger.log(color.blue.bold(`Order items: ${items.length} (insert card + packaging accessory), boxes: ${quantity}, pages: ${pageCount}`));

    const customerInfo = {
      fullname: payment.fullname || undefined,
      company: shippingCompany(payment),
      email: payment.email,
      address: payment.address || undefined,
      housenumber: payment.housenumber || undefined,
      zipcode: payment.zipcode || undefined,
      city: payment.city || undefined,
      countrycode: payment.countrycode || 'NL',
    };

    this.logger.log(color.blue.bold(`Shipping to: ${color.white.bold(`${customerInfo.address} ${customerInfo.housenumber}, ${customerInfo.zipcode} ${customerInfo.city}, ${customerInfo.countrycode}`)}`));

    // Same packer warning as the main order flow: the article itself only
    // carries one packaging accessory line, so the total box count is
    // communicated via the order-level comment.
    const orderComment = boxPackingComment(quantity);

    const result = await this.processOrderRequest(items, customerInfo, {
      logging: true,
      orderComment,
      reference: `${payment.paymentId}-box-${paymentHasPlaylistId}`,
    });

    if (result.success && result.data?.orderId) {
      this.logger.log(
        color.green.bold(`Successfully placed box upgrade Print&Bind order: `) +
          color.white.bold(result.data.orderId) +
          color.green.bold(` for PHP ${paymentHasPlaylistId}`)
      );
      await this.bookExtraPrintCost(payment, result.data.orderId);
    } else {
      this.logger.log(color.red.bold(`Failed to create box upgrade Print&Bind order for PHP ${paymentHasPlaylistId}: ${JSON.stringify(result)}`));
    }

    return result;
  }

  /**
   * A printer order placed for a payment after its main order (a box
   * shipped on its own) is a cost the main order's price does not carry.
   * Book its ex-VAT amount on the payment, off the profit now and, through
   * extraPrintCost, whenever setPaymentInfo recomputes the profit.
   */
  private async bookExtraPrintCost(
    payment: { id: number; paymentId: string },
    printApiOrderId: string
  ): Promise<void> {
    try {
      const order = await this.getOrder(printApiOrderId);
      const cost = parseFloat(order?.amount) || 0;
      if (cost <= 0) return;
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          extraPrintCost: { increment: cost },
          profit: { decrement: cost },
        },
      });
      this.logger.log(
        color.blue.bold('Booked print cost of a separate order on payment ') +
          color.white.bold(payment.paymentId) +
          color.blue.bold(': ') +
          color.white.bold(cost.toFixed(2))
      );
    } catch (error: any) {
      this.logger.log(
        color.red.bold(
          `Failed to book the print cost of order ${color.white.bold(
            printApiOrderId
          )} on payment ${color.white.bold(payment.paymentId)}: ${error.message}`
        )
      );
    }
  }

  /**
   * The inlay cards of one order line on their own (src/looseInlay.ts): the
   * line's insert PDF as one `werkblad` article, no packaging accessory, to
   * the order's shipping address. `dryRun` only asks /orders/calculate. A
   * placed order's price is booked as extraPrintCost; the payment's own
   * printer fields (printApiOrderId, sentToPrinter) are not touched.
   */
  public async orderLooseInlay(
    req: LooseInlayPrintRequest
  ): Promise<LooseInlayPrintResult> {
    const { payment } = req;
    const fileUrl = `${process.env['API_URI']}/public/box-insert/${req.boxFilename}`;
    const item = this.createBoxOrderInsertItem(fileUrl, req.pageCount, '');
    const result = await this.processOrderRequest(
      [item],
      {
        fullname: payment.fullname || undefined,
        company: shippingCompany(payment),
        email: payment.email,
        address: payment.address || undefined,
        housenumber: payment.housenumber || undefined,
        zipcode: payment.zipcode || undefined,
        city: payment.city || undefined,
        countrycode: payment.countrycode,
      },
      {
        logging: true,
        reference: `${payment.paymentId}-inlay-${req.lineId}`,
        dryRun: req.dryRun,
      }
    );
    const supplierAmount =
      typeof result.data?.supplierAmount === 'number'
        ? result.data.supplierAmount
        : null;
    if (!result.success) {
      return {
        success: false,
        orderId: null,
        supplierAmount: null,
        apiVersion: 'v2',
        error: result.error || 'Print&Bind refused the order',
      };
    }
    if (req.dryRun) {
      return { success: true, orderId: null, supplierAmount, apiVersion: 'v2' };
    }
    const orderId = result.data?.orderId ? String(result.data.orderId) : null;
    if (!orderId) {
      return {
        success: false,
        orderId: null,
        supplierAmount,
        apiVersion: 'v2',
        error: 'Print&Bind returned no order id',
      };
    }
    this.logger.log(
      color.green.bold('Placed loose inlay Print&Bind order ') +
        color.white.bold(orderId) +
        color.green.bold(` for line ${req.lineId} (${req.pageCount / 2} inlays)`)
    );
    await this.bookExtraPrintCost(payment, orderId);
    return { success: true, orderId, supplierAmount, apiVersion: 'v2' };
  }

  public async calculateOrder(params: any): Promise<any> {
    let countrySelected = false;
    let totalNumberOfTracks = 0;

    for (const item of params.cart.items) {
      if (item.productType === 'cards') {
        totalNumberOfTracks += parseInt(item.numberOfTracks);
      }
    }

    if (!params.countrycode) {
      params.countrycode = 'NL';
    } else {
      countrySelected = true;
    }

    // Resolve the tax rate along with the EU B2B reverse-charge flag in one
    // call. `taxRate` will be 0 when reverse charge applies; the flag is
    // returned alongside so we can surface it to the checkout UI and the
    // Mollie payment record.
    const taxContext = await this.data.resolveTaxContext({
      buyerCountry: params.countrycode,
      isBusinessOrder: !!params.isBusinessOrder,
      vatId: params.vatId || null,
    });
    const taxRate = taxContext.taxRate;

    try {
      const orderItems = [];

      for (const item of params.cart.items) {
        if (item.productType === 'cards') {
          orderItems.push(item);
        } else if (item.productType == 'giftcard') {
          const orderItem = await this.createOrderItem(0, '', item);
          orderItems.push(orderItem);
        }
      }

      let subType: 'sheets' | 'none' = 'none';

      // If the params.cart.items only contains items with subType 'sheets', set subType to 'sheets'
      if (orderItems.every((item) => item.type === 'sheets')) {
        subType = 'sheets';
      }

      // Count the number of physical items
      let physicalItems = 0;
      let totalPrice = 0;
      let totalProductPriceWithoutVAT = 0;

      for (const item of orderItems) {
        if (item.type == 'physical' || item.type == 'sheets') {
          physicalItems += parseInt(item.amount);
        }
        let itemTotalPrice = item.price * item.amount;
        totalPrice += itemTotalPrice;
        const productPriceWithoutVAT = parseFloat(
          (itemTotalPrice / (1 + (taxRate ?? 0) / 100)).toFixed(2)
        );

        totalProductPriceWithoutVAT += productPriceWithoutVAT;
      }

      // Shipping: what Print&Bind quotes for this exact cart, with the
      // stored per-country rates (plus their flat overrides) as the fallback
      // when Print&Bind cannot be reached or does not quote.
      const liveShipping =
        physicalItems > 0
          ? await this.quoteShippingCost(params.countrycode, orderItems)
          : null;
      const shippingResult =
        liveShipping !== null
          ? { cost: liveShipping }
          : await this.getShippingCosts(
              params.countrycode,
              totalNumberOfTracks,
              subType
            );

      let shipping = 0;
      let handling = 0;
      // What shipping would have cost when the multi-playlist promotion
      // waives it; the checkout shows this as the saving.
      let shippingSaved = 0;

      if (physicalItems > 0 && shippingResult) {
        shipping = shippingResult.cost || 0;
        handling = 0;

        if (liveShipping === null) {
          // Flat rates that only ever applied on top of the stored table
          if (params.countrycode === 'NL') {
            shipping = 2.99;
          } else if (['ES', 'NO', 'SE'].includes(params.countrycode)) {
            shipping = 3.90;
          }
        }

        // Calculate total number of playlists ordered
        let totalPlaylists = 0;
        for (const item of params.cart.items) {
          if (item.productType === 'cards') {
            totalPlaylists += parseInt(item.amount) || 0;
          }
        }

        // Free shipping for NL, DE, BE when ordering 2 or more playlists
        if (
          ['NL', 'DE', 'BE'].includes(params.countrycode) &&
          totalPlaylists >= 2
        ) {
          shippingSaved = shipping;
          shipping = 0;
        }
      } else if (physicalItems > 0 && !shippingResult) {
        // No shipping rate for this country. Zeroing the total used to make the
        // checkout button silently do nothing (a €0 total blocks submission but
        // leaves no invalid field to point at). Say so instead, so the frontend
        // can name the country and offer the digital version.
        this.logger.log(
          color.yellow.bold(
            `No shipping rate for country ${color.white.bold(
              params.countrycode
            )} — refusing to calculate a physical order`
          )
        );
        return {
          success: false,
          error: 'no_shipping',
          countrycode: params.countrycode,
        };
      }

      if (params.fast) {
        totalPrice = totalPrice * 1.2; // 20% extra for fast track
        totalProductPriceWithoutVAT = totalProductPriceWithoutVAT * 1.2; // 20% extra for fast track
      }

      if (countrySelected) {
        totalPrice += shipping; // + handling;
      }

      // Calculate volume discount for digital cards
      const volumeDiscount = await this.discount.calculateVolumeDiscount(params.cart);

      // Subtract volume discount from total price
      totalPrice -= volumeDiscount;

      // Games fee for card items with games enabled
      const GAMES_FEE = QRGAMES_UPGRADE_PRICE;
      let gamesFee = 0;
      for (const item of orderItems) {
        if (item.productType === 'cards' && item.gamesEnabled === true) {
          gamesFee += GAMES_FEE;
        }
      }
      totalPrice += gamesFee;

      // Box fee for physical/sheets items with box enabled. Discount tier
      // is computed per cart item from its own total box count.
      let boxFee = 0;
      let totalBoxCount = 0;
      for (const item of orderItems) {
        if ((item.type === 'physical' || item.type === 'sheets') && item.boxEnabled === true) {
          const playlistAmount = parseInt(item.amount) || 1;
          const qty = (item.boxQuantity || 0) * playlistAmount;
          totalBoxCount += qty;
          boxFee += qty * boxTierPrice(qty);
        }
      }
      totalPrice += boxFee;

      const result = {
        success: true,
        data: {
          orderId: '',
          total: totalPrice,
          shipping,
          shippingSaved,
          handling,
          taxRateShipping: taxRate,
          taxRate,
          price: totalProductPriceWithoutVAT,
          payment: shipping, // + handling,
          volumeDiscount, // Add volume discount to result
          gamesFee, // Add games fee to result
          qrgamesUnitPrice: QRGAMES_UPGRADE_PRICE, // Per-playlist QRGames price
          boxFee,
          boxUnitPrice: BOX_PRICE,
          totalBoxCount,
          reverseCharge: taxContext.reverseCharge,
          vatIdChecked: taxContext.vatIdChecked || null,
          vatIdStatus: taxContext.vatIdStatus,
        },
      };

      return result;
    } catch (error) {
      this.logger.log(color.red.bold(`Error calculating order: ${error}`));
      return {
        success: false,
        error: `Error calculating order: ${error}`,
      };
    }
  }

  private async getAuthToken(): Promise<string | null> {
    return process.env['PRINTENBIND_API_KEY'] || null;
  }

  /**
   * Raw print cost per card in EUR — just paper + ink, no handling, no
   * minimum-order amortization, no profit, no VAT: what Print&Bind invoices
   * per card (src/printers/cardPricing.ts). Used by post-purchase upgrade
   * pricing where the customer pays a simple per-card markup rather than
   * going through the full margin model.
   */
  public getRawCardCostEur(): number {
    return CARD_PRINT_COST;
  }

  public async calculateSingleItem(
    params: SingleItemCalculation,
    recurse: boolean = true
  ): Promise<{ price: number; alternatives: any }> {
    // Sticker-price helper used by the pricing page and by backend admin
    // audit reporting. There's no specific customer here, so we apply the
    // home-market (NL) rate as the displayed price. The real per-country
    // rate is applied by /order/calculate at checkout.
    const taxRate = (await this.data.getTaxRate('NL'))!;
    let price = 0;
    const useCardAmount = pricedQuantity(params.quantity);

    if (params.type == 'physical') {
      // Our cost of the deck (src/printers/cardPricing.ts), then the profit
      // on top of it and the VAT.
      const cost = printedDeckCost(
        params.quantity,
        params.subType == 'sheets'
      );
      price = priceWithProfit(cost) * (1 + taxRate / 100);
    } else {
      price = (
        await this.calculateCardPrice(DIGITAL_CARDS_BASE_PRICE, useCardAmount)
      ).totalPrice;
      price = parseFloat(price.toFixed(2));
    }

    price = Math.ceil(price);

    let alternatives = {};
    if (recurse) {
      // Calculate physical cards price (type: 'physical' without subType defaults to cards)
      const physical: number =
        (await this.calculateSingleItem({ ...params, type: 'physical', subType: 'none' }, false))
          .price - price;

      // Calculate digital price
      const digital: number =
        (await this.calculateSingleItem({ ...params, type: 'digital', subType: 'none' }, false))
          .price - price;

      // Calculate sheets price
      const sheets: number =
        (
          await this.calculateSingleItem(
            { ...params, type: 'physical', subType: 'sheets' },
            false
          )
        ).price - price;

      alternatives = {
        type: {
          physical: parseFloat(physical.toFixed(2)),
          digital: parseFloat(digital.toFixed(2)),
          sheets: parseFloat(sheets.toFixed(2)),
        },
      };
    }
    return {
      price: parseFloat(price.toFixed(2)),
      alternatives,
    };
  }

  public async createOrder(
    payment: any,
    playlists: any[],
    productType: string
  ): Promise<any> {
    const orderItems = [];

    for (const playlistItem of playlists) {
      const playlist = playlistItem.playlist;

      // Fetch all payment_has_playlist_item records for this playlist
      const items = await this.prisma.paymentHasPlaylistItem.findMany({
        where: {
          paymentHasPlaylistId: playlist.paymentHasPlaylistId,
        },
        orderBy: {
          index: 'asc',
        },
      });

      // If no items exist (backward compatibility), use the old single-item approach
      if (items.length === 0) {
        const filename = playlistItem.filename;
        const fileUrl = `${process.env['API_URI']}/public/pdf/${filename}`;

        // Add the playlist multiple times based on amount property (old behavior)
        const amount = playlist.amount || 1;
        for (let i = 0; i < amount; i++) {
          const orderItem = await this.createOrderItem(
            playlist.numberOfTracks,
            fileUrl,
            playlist,
            null
          );

          orderItems.push(orderItem);
          this.logger.log(
            color.blue.bold(
              `Prepared article for ${color.white.bold(
                'Print&Bind'
              )} order. Playlist: ${color.white(
                playlist.name
              )} (${color.white.bold(i + 1)}) Batch number: ${color.white.bold(
                playlist.paymentHasPlaylistId
              )} with ${color.white.bold(
                playlist.numberOfTracks
              )} tracks`
            )
          );
        }
      } else {
        // New behavior: create one order item per payment_has_playlist_item
        for (const item of items) {
          const fileUrl = `${process.env['API_URI']}/public/pdf/${item.filename}`;

          const orderItem = await this.createOrderItem(
            playlist.numberOfTracks,
            fileUrl,
            playlist,
            item
          );

          orderItems.push(orderItem);
          const batchNumber = `${playlist.paymentHasPlaylistId}-${item.index}`;
          this.logger.log(
            color.blue.bold(
              `Prepared article for ${color.white.bold(
                'Print&Bind'
              )} order. Playlist: ${color.white(
                playlist.name
              )} Batch number: ${color.white.bold(
                batchNumber
              )} with ${color.white.bold(
                playlist.numberOfTracks
              )} tracks`
            )
          );
        }
      }
    }

    // Collect playlists that need a box insert in this order.
    // Each playlist's boxFilename already contains its design repeated
    // `boxQuantity × amount` times (multiplication happens in
    // generateBoxInsertPdf), so the work here is just (a) read the per-file
    // page count and (b) for multi-playlist orders, merge those
    // pre-multiplied files into one.
    const insertPlaylists = playlists
      .map((p) => p.playlist)
      .filter(
        (playlist: any) =>
          playlist.boxEnabled &&
          playlist.boxQuantity > 0 &&
          playlist.boxFilename
      );

    if (insertPlaylists.length >= 1) {
      const boxInsertDir = `${process.env['PUBLIC_DIR']}/box-insert`;
      const pdfManager = new PDF();

      if (insertPlaylists.length === 1) {
        // Single playlist — the file is already the right size, just
        // create one article with copies=actualPageCount.
        const playlist = insertPlaylists[0];
        const filePath = `${boxInsertDir}/${playlist.boxFilename}`;
        const pageCount = await pdfManager.countPDFPages(filePath);
        const boxFileUrl = `${process.env['API_URI']}/public/box-insert/${playlist.boxFilename}`;

        const insertItem = this.createBoxOrderInsertItem(
          boxFileUrl,
          pageCount,
          ''
        );
        orderItems.push(insertItem);

        this.logger.log(
          color.blue.bold(
            `Prepared insert card article for ${color.white.bold(
              'Print&Bind'
            )} order. Playlist: ${color.white(
              playlist.name
            )} Boxes: ${color.white.bold(
              playlist.boxQuantity * (playlist.amount || 1)
            )} Pages: ${color.white.bold(pageCount)}`
          )
        );
      } else {
        // Multiple playlists — merge their pre-multiplied insert files into
        // a single PDF (no further repetition; each file already contains
        // its boxQuantity copies) and submit one consolidated article.
        const mergedFilename = `box_merged_${payment.paymentId}_${Date.now()}.pdf`;
        const mergedPath = `${boxInsertDir}/${mergedFilename}`;

        const mergeInputs = insertPlaylists.map((playlist: any) => ({
          localPath: `${boxInsertDir}/${playlist.boxFilename}`,
          repeat: 1,
        }));

        const playlistNames = insertPlaylists.map((p: any) => p.name);
        const totalBoxes = insertPlaylists.reduce(
          (sum: number, p: any) => sum + p.boxQuantity * (p.amount || 1),
          0
        );

        this.logger.log(
          color.blue.bold(
            `Merging ${color.white.bold(
              insertPlaylists.length
            )} insert card design(s) into a single PDF (${color.white.bold(
              totalBoxes
            )} insert cards total) for ${color.white.bold('Print&Bind')} order`
          )
        );

        const pageCount = await pdfManager.mergeLocalPdfs(
          mergeInputs,
          mergedPath,
          'insert card'
        );

        const mergedFileUrl = `${process.env['API_URI']}/public/box-insert/${mergedFilename}`;
        const mergedOrderItem = this.createBoxOrderInsertItem(
          mergedFileUrl,
          pageCount,
          ''
        );
        orderItems.push(mergedOrderItem);

        this.logger.log(
          color.blue.bold(
            `Prepared merged insert card article for ${color.white.bold(
              'Print&Bind'
            )} order. Playlists: ${color.white(
              playlistNames.join(', ')
            )} Pages: ${color.white.bold(pageCount)}`
          )
        );
        this.logger.log(
          color.blue.bold(
            `Merged insert card article JSON: ${color.white.bold(
              JSON.stringify(mergedOrderItem, null, 2)
            )}`
          )
        );
      }
    }

    if (orderItems.length === 0) {
      this.logger.log(
        color.red.bold(
          `No order items to send for payment ${color.white.bold(
            payment.paymentId
          )}`
        )
      );
      return {
        success: false,
        request: '',
        response: {
          apiCalls: [],
          error: 'No order items to send',
        },
      };
    }

    // If this order contains any boxes, warn the packer up-front about the
    // total number of boxes that need to be included in the shipment. The
    // total is summed across all playlists (boxQuantity × playlist amount).
    const totalBoxCount = playlists.reduce((sum: number, playlistItem: any) => {
      const playlist = playlistItem.playlist;
      if (playlist.boxEnabled && playlist.boxQuantity > 0) {
        return sum + playlist.boxQuantity * (playlist.amount || 1);
      }
      return sum;
    }, 0);

    const orderComment =
      totalBoxCount > 0 ? boxPackingComment(totalBoxCount) : '';

    const result = await this.processOrderRequest(
      orderItems,
      {
        fullname: payment.fullname,
        company: shippingCompany(payment),
        email: payment.email,
        address: payment.address,
        housenumber: payment.housenumber,
        zipcode: payment.zipcode,
        city: payment.city,
        countrycode: payment.countrycode,
      },
      {
        logging: true,
        fast: payment.fast || false,
        orderComment,
        reference: payment.paymentId,
      }
    );

    return this.finishPlacedOrder(result, payment, 'order');
  }

  /**
   * Standalone order flow for loose inlay cards (admin dashboard "Send to
   * printer - inlay card only"). Fully separate from createOrder: it builds
   * only the inlay card article(s) and runs the complete order from A to
   * Z — create, finish (skipped on development), tracking and payment info.
   */
  public async orderInlayCard(payment: any, playlists: any[]): Promise<any> {
    const orderItems = [];

    // Collect playlists that have an inlay (box insert) card. Each
    // playlist's boxFilename already contains its design repeated
    // `boxQuantity × amount` times (multiplication happens in
    // generateBoxInsertPdf).
    const insertPlaylists = playlists
      .map((p) => p.playlist)
      .filter(
        (playlist: any) =>
          playlist.boxEnabled &&
          playlist.boxQuantity > 0 &&
          playlist.boxFilename
      );

    if (insertPlaylists.length === 0) {
      this.logger.log(
        color.red.bold(
          `No inlay cards configured for payment ${color.white.bold(
            payment.paymentId
          )}`
        )
      );
      return {
        success: false,
        request: '',
        response: {
          apiCalls: [],
          error: 'No inlay cards configured for this order',
        },
      };
    }

    const boxInsertDir = `${process.env['PUBLIC_DIR']}/box-insert`;
    const pdfManager = new PDF();

    if (insertPlaylists.length === 1) {
      // Single playlist — the file is already the right size, just
      // create one article with copies=actualPageCount.
      const playlist = insertPlaylists[0];
      const filePath = `${boxInsertDir}/${playlist.boxFilename}`;
      const pageCount = await pdfManager.countPDFPages(filePath);
      const boxFileUrl = `${process.env['API_URI']}/public/box-insert/${playlist.boxFilename}`;

      orderItems.push(this.createBoxOrderInsertItem(boxFileUrl, pageCount, ''));

      this.logger.log(
        color.blue.bold(
          `Prepared inlay card article for ${color.white.bold(
            'Print&Bind'
          )} order. Playlist: ${color.white(
            playlist.name
          )} Cards: ${color.white.bold(
            playlist.boxQuantity * (playlist.amount || 1)
          )} Pages: ${color.white.bold(pageCount)}`
        )
      );
    } else {
      // Multiple playlists — merge their pre-multiplied insert files into
      // a single PDF and submit one consolidated article.
      const mergedFilename = `box_merged_${payment.paymentId}_${Date.now()}.pdf`;
      const mergedPath = `${boxInsertDir}/${mergedFilename}`;

      const mergeInputs = insertPlaylists.map((playlist: any) => ({
        localPath: `${boxInsertDir}/${playlist.boxFilename}`,
        repeat: 1,
      }));

      const playlistNames = insertPlaylists.map((p: any) => p.name);

      const pageCount = await pdfManager.mergeLocalPdfs(
        mergeInputs,
        mergedPath,
        'inlay card'
      );

      const mergedFileUrl = `${process.env['API_URI']}/public/box-insert/${mergedFilename}`;
      orderItems.push(
        this.createBoxOrderInsertItem(mergedFileUrl, pageCount, '')
      );

      this.logger.log(
        color.blue.bold(
          `Prepared merged inlay card article for ${color.white.bold(
            'Print&Bind'
          )} order. Playlists: ${color.white(
            playlistNames.join(', ')
          )} Pages: ${color.white.bold(pageCount)}`
        )
      );
    }

    const result = await this.processOrderRequest(
      orderItems,
      {
        fullname: payment.fullname,
        company: shippingCompany(payment),
        email: payment.email,
        address: payment.address,
        housenumber: payment.housenumber,
        zipcode: payment.zipcode,
        city: payment.city,
        countrycode: payment.countrycode,
      },
      {
        logging: true,
        fast: payment.fast || false,
        reference: `${payment.paymentId}-inlay`,
      }
    );

    return this.finishPlacedOrder(result, payment, 'inlay card order');
  }

  /**
   * Shared tail of the order flows: log the placed order, kick off the
   * payment/profit bookkeeping and shape the result the generator stores on
   * the payment (`response` ends up in printApiOrderResponse).
   */
  private finishPlacedOrder(
    result: ApiResult & { apiCalls: PbApiCall[] },
    payment: any,
    label: string
  ): { success: boolean; request: string; response: any } {
    const apiCalls = result.apiCalls || [];

    if (result.success && result.data?.orderId) {
      this.logger.log(
        color.green.bold(
          `Placed Print&Bind ${label} ${color.white.bold(
            result.data.orderId
          )} for payment ${color.white.bold(payment.paymentId)}`
        )
      );

      this.setPaymentInfo(result.data.orderId, payment);

      return {
        success: true,
        request: '',
        response: {
          apiCalls,
          id: result.data.orderId,
        },
      };
    }

    return {
      success: false,
      request: '',
      response: {
        apiCalls,
        ...(result.error ? { error: result.error } : {}),
      },
    };
  }

  private async setPaymentInfo(
    printApiOrderId: string,
    payment: any,
    newStatus: string = 'Submitted'
  ): Promise<void> {
    const taxRate = await paymentTaxRate(payment, this.data);

    // The formula is shared with the admin recompute
    // (src/paymentTurnover.ts) in ./paymentFigures.ts.
    const totalPriceWithoutTax = exVatAtRate(payment.totalPrice, taxRate);

    let printApiPrice = 0;
    let printApiPriceInclVat = 0;

    try {
      const order = await this.getOrder(printApiOrderId);

      if (!order) {
        return;
      }

      // `amount` is the full order amount ex VAT (articles, delivery and
      // handling), the same figure v1 reported as order.amount.
      printApiPrice = parseFloat(order.amount) || 0;
      const amountTax = parseFloat(order.amount_tax_standard) || 0;
      printApiPriceInclVat = parseFloat(
        (printApiPrice + amountTax).toFixed(2)
      );

      // Empty boxes are bought from a supplier outside the print-API invoice,
      // so deduct their wholesale cost (BOX_UNIT_COST × total boxes shipped)
      // from the profit to reflect true margin.
      const playlistsForBoxes = await this.prisma.paymentHasPlaylist.findMany({
        where: { paymentId: payment.id },
        select: { boxEnabled: true, boxQuantity: true, amount: true },
      });
      const totalBoxCount = boxCount(playlistsForBoxes);

      // Printer orders placed for this order after this one (a box shipped
      // on its own) are booked on the payment as they are placed
      // (extraPrintCost) and come off the profit here again.
      const { boxCost, profit: newProfit } = printedOrderFigures({
        totalPrice: payment.totalPrice,
        taxRate,
        printApiPrice,
        boxCount: totalBoxCount,
        extraPrintCost: payment.extraPrintCost,
      });

      await this.prisma.payment.update({
        where: { paymentId: payment.paymentId },
        data: {
          printApiPrice,
          printApiPriceInclVat,
          totalPriceWithoutTax,
          profit: newProfit,
          printApiStatus: newStatus,
        },
      });

      this.logger.log(
        color.blue.bold(
          `Payment info updated for order ${color.white.bold(
            printApiOrderId
          )} [TP: ${color.white.bold(
            payment.totalPrice.toFixed(2)
          )}] [TPWT: ${color.white.bold(
            totalPriceWithoutTax.toFixed(2)
          )}] [API: ${color.white.bold(
            printApiPrice.toFixed(2)
          )}] [BOX: ${color.white.bold(
            `${totalBoxCount}×${BOX_UNIT_COST.toFixed(2)}=${boxCost.toFixed(2)}`
          )}] [PR: ${color.white.bold(newProfit.toFixed(2))}]`
        )
      );
    } catch (e) {
      console.log(123, e);
      // Nothing
    }
  }

  /**
   * Ask Print&Bind what delivery costs for a cart: one `POST
   * /orders/calculate` carrying the same articles a real order would, minus
   * the files. Calculate only fetches and checks a file when one is given;
   * without it the `copies` count is priced as sent. Nothing is created.
   *
   * Returns `delivery_amount` in EUR ex VAT, or null when Print&Bind cannot
   * be reached, rejects the request or does not quote, so the caller can fall
   * back to the stored rates. Quotes are cached per country and article set;
   * after a network failure quoting is skipped for a minute so a Print&Bind
   * outage does not add a timeout to every checkout calculation.
   */
  public async quoteShippingCost(
    countryCode: string,
    cartItems: any[],
    options: { fresh?: boolean } = {}
  ): Promise<number | null> {
    const country = (countryCode || 'NL').toUpperCase();
    const articles: Record<string, any>[] = [];
    for (const item of cartItems) {
      if (item.productType !== 'cards') continue;
      if (item.type !== 'physical' && item.type !== 'sheets') continue;
      const orderItem = await this.createOrderItem(
        parseInt(String(item.numberOfTracks), 10) || 0,
        '',
        item
      );
      const {
        add_file_method: _addFileMethod,
        file_url: _fileUrl,
        file_overwrite: _fileOverwrite,
        comment: _comment,
        ...article
      } = this.toPbArticle(orderItem);
      // Real orders send one article per playlist copy; for pricing the
      // same document N times is the same weight.
      article.number = Math.max(1, parseInt(String(item.amount), 10) || 1);
      articles.push(article);
    }
    if (articles.length === 0) {
      return null;
    }

    const cacheKey = `pb_shipping_quote_${country}_${createHash('sha1')
      .update(JSON.stringify(articles))
      .digest('hex')}`;

    try {
      if (!options.fresh) {
        const cached = await this.cache.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      }

      if (Date.now() < this.shippingQuoteBlockedUntil) {
        return null;
      }

      const request = this.buildOrderRequest(
        {
          email: 'orders@qrsong.io',
          zipcode: QUOTE_POSTCODES[country],
          countrycode: country,
        },
        articles,
        { fast: false, orderComment: '' }
      );
      const result = await this.pbFetch(
        'POST',
        '/orders/calculate',
        request,
        undefined,
        SHIPPING_QUOTE_TIMEOUT_MS
      );
      const raw = result.ok ? result.data?.data?.delivery_amount : undefined;
      const cost =
        typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));

      if (!result.ok || !Number.isFinite(cost) || cost < 0) {
        this.logger.log(
          color.yellow.bold(
            `Print&Bind gave no shipping quote for ${color.white.bold(
              country
            )}: ${
              result.ok
                ? `delivery_amount missing in response`
                : this.describePbError(result)
            }; using stored rates`
          )
        );
        return null;
      }

      await this.cache.set(cacheKey, JSON.stringify(cost), SHIPPING_QUOTE_TTL);
      return cost;
    } catch (error) {
      this.shippingQuoteBlockedUntil = Date.now() + SHIPPING_QUOTE_BACKOFF_MS;
      this.logger.log(
        color.yellow.bold(
          `Print&Bind shipping quote for ${color.white.bold(
            country
          )} failed (${error}); using stored rates for the next ${
            SHIPPING_QUOTE_BACKOFF_MS / 1000
          }s`
        )
      );
      return null;
    }
  }

  /**
   * Refresh `shipping_costs_new` for the given countries from live quotes.
   * v1 did this by creating carts it never finished and reading their
   * delivery record; the REST API prices the same thing through
   * `/orders/calculate` without creating anything. One quote per stored
   * size (track count) per country, written where `getShippingCosts` reads.
   * Started in the background by the admin bulk action.
   */
  public async calculateShippingCosts(countryCodes?: string[]): Promise<void> {
    const codes = (countryCodes || []).map((code) => code.toUpperCase());
    this.logger.log(
      color.blue.bold(
        `Refreshing stored shipping costs for ${color.white.bold(
          codes.length
        )} countries from Print&Bind: ${color.white.bold(codes.join(', '))}`
      )
    );

    for (let i = 0; i < codes.length; i++) {
      const countryCode = codes[i];
      for (const size of SHIPPING_RATE_SIZES) {
        try {
          const cost = await this.quoteShippingCost(
            countryCode,
            [
              {
                productType: 'cards',
                type: 'physical',
                subType: 'none',
                numberOfTracks: size,
                amount: 1,
              },
            ],
            { fresh: true }
          );
          if (cost === null) {
            this.logger.log(
              color.red.bold(
                `[${i + 1}/${codes.length}] No shipping quote for ${color.white.bold(
                  countryCode
                )} at ${color.white.bold(size)} tracks; stored rate left as is`
              )
            );
            continue;
          }

          const rounded = parseFloat(cost.toFixed(2));
          const existing = await this.prisma.shippingCostNew.findFirst({
            where: { country: countryCode, size },
          });
          if (existing) {
            await this.prisma.shippingCostNew.update({
              where: { id: existing.id },
              data: { cost: rounded },
            });
          } else {
            await this.prisma.shippingCostNew.create({
              data: { country: countryCode, size, cost: rounded },
            });
          }
          await this.cache.del(`shipping_costs_${countryCode}_${size}`);

          this.logger.log(
            color.blue.bold(
              `[${i + 1}/${codes.length}] Stored shipping cost for ${color.white.bold(
                countryCode
              )} at ${color.white.bold(size)} tracks: ${color.white.bold(
                rounded.toFixed(2)
              )}`
            )
          );
        } catch (error) {
          this.logger.log(
            color.red.bold(
              `Error storing shipping cost for ${color.white.bold(
                countryCode
              )} at ${color.white.bold(size)} tracks: ${error}`
            )
          );
        }
      }
      // Gentle pause between countries to stay clear of the API's request ceiling.
      if (i < codes.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    // The shipping-info page caches its table for an hour; show new rates now.
    await this.cache.del(SHIPPING_INFO_CACHE_KEY);
  }

  public async getShippingCosts(
    countryCode: string,
    amountTracks: number,
    subType: 'sheets' | 'none' = 'none'
  ): Promise<{ cost: number } | null> {
    try {
      let amount = 0;
      const marginArray = [80, 405, 1000];

      // Chech to which number in marginArray the amountTracks belongs. Everything <=80 belongs to 80 etc
      for (let i = 0; i < marginArray.length; i++) {
        if (amountTracks <= marginArray[i]) {
          amount = marginArray[i];
          break;
        }
      }

      // If the amount is bigger than 1000, set it to 1000
      if (amountTracks > 1000) {
        amount = 1000;
      }

      if (subType == 'sheets') {
        amount = marginArray[0];
      }

      // Check cache first
      const cacheKey = `shipping_costs_${countryCode}_${amount}`;
      const cachedCosts = await this.cache.get(cacheKey);

      if (cachedCosts) {
        return JSON.parse(cachedCosts);
      }

      // Get from database if not in cache
      const costs = await this.prisma.shippingCostNew.findFirst({
        where: {
          country: countryCode,
          size: amount,
        },
        select: {
          cost: true,
        },
      });

      if (costs) {
        // Cache the results for 1 day
        await this.cache.set(cacheKey, JSON.stringify(costs), 86400);
        return costs;
      }

      return null;
    } catch (error) {
      this.logger.log(color.red.bold(`Error getting shipping costs: ${error}`));
      return null;
    }
  }

  /**
   * Returns the list for the admin "Shipment Check" table: every payment that
   * has a Print&Bind order ID and a printApiStatus of 'Submitted'. This is a
   * DB-only query so the table can render instantly; the delivery data for each
   * order is fetched separately (one call per order) via checkDeliveryForOrder.
   */
  public async getSubmittedOrders(): Promise<any[]> {
    const payments = await this.prisma.payment.findMany({
      where: {
        printApiStatus: 'Submitted',
        printApiOrderId: { notIn: [''] },
      },
      select: {
        paymentId: true,
        printApiOrderId: true,
        fullname: true,
        email: true,
        countrycode: true,
        printApiTrackingLink: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return payments.map((payment) => ({
      paymentId: payment.paymentId,
      printApiOrderId: payment.printApiOrderId,
      fullname: payment.fullname,
      email: payment.email,
      countrycode: payment.countrycode,
      createdAt: payment.createdAt,
    }));
  }

  /**
   * Retrieves the Print&Bind order for a single order id and reports whether
   * its delivery looks ok, missing, or errored. Used by the admin "Shipment
   * Check" table to fill in each row one by one.
   */
  public async checkDeliveryForOrder(orderId: string): Promise<any> {
    let deliveryStatus: 'ok' | 'missing' | 'error' = 'ok';
    let deliveryError: string | null = null;
    let order: any = null;
    let trackingUrl: string | null = null;

    try {
      const result = await this.pbFetch('GET', `/orders/${orderId}`);

      if (!result.ok) {
        deliveryStatus = 'error';
        deliveryError = this.describePbError(result);
      } else {
        order = result.data?.data ?? null;
        if (!order || !order.delivery_method) {
          deliveryStatus = 'missing';
          deliveryError = 'No delivery data found';
        } else {
          const payment = await this.prisma.payment.findFirst({
            where: { printApiOrderId: orderId },
            select: { countrycode: true, zipcode: true },
          });
          trackingUrl =
            this.trackingLinkFromOrder(
              order,
              payment?.countrycode,
              payment?.zipcode
            ) || null;
        }
      }
    } catch (error: any) {
      deliveryStatus = 'error';
      deliveryError = error?.message || String(error);
    }

    return {
      printApiOrderId: orderId,
      deliveryStatus,
      deliveryError,
      deliveryMethod: order?.delivery_method ?? null,
      amount: order?.amount ?? null,
      trackingUrl,
    };
  }

  public async handleTrackingMails(): Promise<void> {
    try {
      const unshippedOrders = await this.prisma.payment.findMany({
        where: {
          printApiStatus: 'Submitted',
          printApiShipped: false,
          printApiOrderId: {
            notIn: [''],
          },
        },
        select: {
          id: true,
          paymentId: true,
          printApiOrderId: true,
          fullname: true,
          email: true,
          createdAt: true,

        },
      });

      const lateMailCutoff = new Date(
        Date.now() - LATE_TRACKING_MAIL_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
      );

      if (unshippedOrders.length > 0) {
        for (const order of unshippedOrders) {
          const payment = await this.prisma.payment.findUnique({
            where: { paymentId: order.paymentId },
          });

          if (payment) {
            const pbOrder = await this.getOrder(order.printApiOrderId);

            if (!pbOrder) {
              this.logger.log(color.red.bold(`Skipping order ID ${order.printApiOrderId} (paymentId: ${order.paymentId}): failed to get order status`));
              continue;
            }

            await this.printerWaiting.observe(
              payment,
              pbOrder.status,
              pbOrder.sub_status
            );

            if (PB_SHIPPED_STATUSES.includes(pbOrder.status)) {
              this.logger.log(
                color.blue.bold(
                  `Order ${color.white.bold(
                    order.printApiOrderId
                  )} has been shipped (${color.white.bold(pbOrder.status)})`
                )
              );

              // The order resource carries the carrier barcode(s) once shipped
              const trackingLink =
                this.trackingLinkFromOrder(
                  pbOrder,
                  payment.countrycode,
                  payment.zipcode
                ) ||
                payment.printApiTrackingLink ||
                '';

              const isStale =
                pbOrder.status !== 'Verzonden' &&
                order.createdAt < lateMailCutoff;

              // Update order status and tracking link. A stale order is also
              // flagged as box-mailed, or the box-instructions cron would mail
              // it 24 hours from now.
              await this.prisma.payment.update({
                where: { id: order.id },
                data: {
                  printApiShipped: true,
                  printApiShippedAt: new Date(),
                  printApiStatus: 'Shipped',
                  printApiTrackingLink: trackingLink,
                  ...(isStale ? { boxInstructionsMailSent: true } : {}),
                },
              });

              if (isStale) {
                this.logger.log(
                  color.yellow.bold(
                    `Closed old order ${color.white.bold(
                      order.printApiOrderId
                    )} (${color.white.bold(
                      pbOrder.status
                    )}) without sending a tracking email`
                  )
                );
                continue;
              }

              if (trackingLink && trackingLink.length > 0) {
                // Invoice is now sent with confirmation email, not tracking email
                this.mail.sendTrackingEmail(payment, trackingLink, '');
                this.logger.log(
                  color.blue.bold(
                    `Sent tracking email for order ${color.white.bold(
                      order.printApiOrderId
                    )} (${color.white.bold(payment.printApiTrackingLink)})`
                  )
                );
                await this.shipping.createShipment(payment.paymentId);
              }
            }
          }
        }
      }
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error retrieving unshipped orders: ${error}`)
      );
    }
  }

  /**
   * Sends the gift box folding instructions email to orders that contain a
   * gift box, 24 hours after the tracking email went out.
   */
  public async handleBoxInstructionMails(): Promise<void> {
    try {
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

      const payments = await this.prisma.payment.findMany({
        where: {
          status: 'paid',
          printApiShipped: true,
          printApiShippedAt: {
            not: null,
            lte: twentyFourHoursAgo,
          },
          boxInstructionsMailSent: false,
          PaymentHasPlaylist: {
            some: {
              boxEnabled: true,
              boxQuantity: {
                gt: 0,
              },
            },
          },
        },
      });

      for (const payment of payments) {
        // Flag first so a crash mid-send can never cause repeated emails
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: { boxInstructionsMailSent: true },
        });

        await this.mail.sendBoxInstructionsEmail(payment);

        this.logger.log(
          color.blue.bold(
            `Sent gift box instructions email for order ${color.white.bold(
              payment.orderId
            )} to ${color.white.bold(payment.email)}`
          )
        );
      }
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error sending box instruction mails: ${error}`)
      );
    }
  }

  /**
   * Retrieves all payments with a printApiOrderId > 0 and calls setPaymentInfo for each.
   */
  public async updateAllPaymentsWithPrintApiOrderId(): Promise<void> {
    try {
      const payments = await this.prisma.payment.findMany({
        where: {
          AND: [
            {
              printApiOrderId: {
                not: '',
              },
            },
            {
              printApiOrderId: {
                not: undefined,
              },
            },
          ],
        },
        select: {
          paymentId: true,
        },
      });

      this.logger.log(
        color.blue.bold(
          `Updating payment info for ${color.white.bold(
            payments.length.toString()
          )} payments`
        )
      );

      for (const payment of payments) {
        const paymentData = await this.prisma.payment.findUnique({
          where: { paymentId: payment.paymentId },
        });
        if (
          paymentData &&
          paymentData.printApiOrderId &&
          paymentData.printApiOrderId !== ''
        ) {
          await this.setPaymentInfo(
            paymentData.printApiOrderId,
            paymentData,
            paymentData.printApiStatus
          );
        }
      }
    } catch (error) {
      this.logger.log(
        color.red.bold(`Error updating payments with printApiOrderId: ${error}`)
      );
    }
  }

  /**
   * The REST API sets production_method only when the order is created (v1
   * allowed a PUT afterwards). When express is toggled on a payment that was
   * already sent, the change has to be made by Print&Bind customer service,
   * so an admin is alerted instead.
   */
  public async updateProductionMethod(
    orderId: string,
    productionMethod: 'fast' | 'standard'
  ): Promise<{ success: boolean; error?: string }> {
    this.logger.log(
      color.yellow.bold(
        `Cannot update production method for order ${color.white.bold(
          orderId
        )} to ${color.white.bold(
          productionMethod
        )}: not supported by the Print&Bind REST API, notifying admin`
      )
    );

    await this.pushover.sendMessage(
      {
        title: 'Print&Bind production method change needed',
        message: `Print&Bind order ${orderId} was already placed; the REST API cannot change its production method to '${productionMethod}'. Ask Print&Bind customer service to change it.`,
      },
      '',
      true
    );

    return {
      success: false,
      error:
        'Changing the production method is not supported by the Print&Bind REST API',
    };
  }
}

export default PrintEnBindV2;
