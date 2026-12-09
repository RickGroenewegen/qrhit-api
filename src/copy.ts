import { Prisma, PrismaClient } from '@prisma/client';
import AppTheme from './apptheme';
import PrismaInstance from './prisma';

/**
 * The dashboard's Duplicate (`/admin/payment/:paymentId/duplicate`) and the qrsong toolkit's `order duplicate`:
 * a free copy of a paid order, for a reprint the customer gets from us.
 *
 * First: Demi Haagen, 100010658 (2026-12-09). Her sheets arrived without her photos (her ten designs reached us
 * without a picture). Rick: copy her order and give her the corrections link, so she adds her photos there and
 * takes all the time she needs. The copy used to take over the whole row, so it said "at the printer" and
 * "shipped" (the corrections page answered `orderInProduction`), kept her "print now" approval, mailed her a new
 * confirmation with an invoice, sent Rick a KA-CHING, and counted the price as turnover a second time.
 *
 * A copy now starts fresh: everything in FRESH_PAYMENT and FRESH_LINE replaces the original's value. It is on
 * printer hold (an admin sends it, or the customer's "Print and send" on her corrections page lifts the hold),
 * costs nothing, and its generation sends no mail (the route skips the main mail, which also skips the
 * finalize mails). The design, the playlist, the address and the customer stay the original's.
 */
export const FRESH_PAYMENT = {
  // Not at the printer
  printApiOrderId: '',
  printApiStatus: 'Created',
  printApiShipped: false,
  printApiShippedAt: null,
  printApiOrderRequest: '',
  printApiOrderResponse: '',
  printApiTrackingLink: '',
  printApiWaitingAt: null,
  printApiWaitingDetail: null,
  printApiPrice: 0,
  printApiPriceInclVat: 0,
  extraPrintCost: 0,
  ownTrackingCode: null,
  ownTrackingLink: null,
  ownTrackingCreatedAt: null,
  sentToPrinter: false,
  sentToPrinterAt: null,
  // No shipment yet (src/shipping.ts reads these from the tracking link)
  shippingCode: null,
  shippingCountry: null,
  shippingPostalCode: null,
  shippingId: null,
  shippingStatus: null,
  shippingMessage: null,
  shippingStartDateTime: null,
  shippingDeliveryDateTime: null,
  shippingIgnore: false,
  shippingLastTrackedAt: null,
  shippingLastChangeType: null,
  // Not finalized or approved yet: its generation finalizes it and starts the timer
  finalized: false,
  finalizedAt: null,
  processedFirstTime: false,
  processedFirstTimeAt: null,
  canBeSentToPrinter: false,
  canBeSentToPrinterAt: null,
  userAgreedToPrinting: false,
  userAgreedToPrintingAt: null,
  suggestionWarningSent: false,
  suggestionWarningSentAt: null,
  // On hold until an admin sends it or the customer presses "Print and send"
  printerHold: true,
  printerHoldReason: null,
  printerHoldDetails: Prisma.DbNull,
  // Free: nobody pays for the copy, so the reports book no turnover for it
  totalPrice: 0,
  totalPriceWithoutTax: 0,
  productPriceWithoutTax: 0,
  shippingPriceWithoutTax: 0,
  productVATPrice: 0,
  shippingVATPrice: 0,
  totalVATPrice: 0,
  profit: 0,
  shipping: 0,
  discount: 0,
  volumeDiscount: 0,
  discountPercent: null,
  discountPercentAmount: 0,
  discountCodes: null,
  discountWithoutTax: 0,
  discountVAT: 0,
  discountShipping: 0,
  gamesFee: 0,
  boxFee: 0,
  appDesignFee: 0,
  totalPricePresentment: 0,
  settlementAmountEur: null,
  refundAmount: null,
  refundedAt: null,
  refundReason: null,
  // An app store purchase: its transaction id is unique to the original
  storeTransactionId: null,
  helpMailStatus: null,
  helpMailAt: null,
  helpMailResumedAt: null,
} satisfies Partial<Prisma.PaymentUncheckedCreateInput>;

/** Per order line: free, not approved, nothing uploaded to the printer yet. */
export const FRESH_LINE = {
  price: 0,
  priceWithoutVAT: 0,
  priceVAT: 0,
  gamesPrice: 0,
  boxPrice: 0,
  printApiUploaded: false,
  printApiUploadResponse: null,
  printerPageCount: 0,
  pdfFingerprint: null,
  suggestionsPending: false,
  eligableForPrinter: false,
  eligableForPrinterAt: null,
  userConfirmedPrinting: false,
  firstScannedAt: null,
  lastReloadAt: null,
  promotionalCredited: false,
  promotionalCreditedAt: null,
} satisfies Partial<Prisma.PaymentHasPlaylistUncheckedCreateInput>;

/**
 * tr_x → dup_x, dup_x → dup2_x, dup2_x → dup3_x. Any other id (toolkit_x) gets dup_ in front: replacing a tr_
 * that is not there gave the copy the original's id, which the unique paymentId refused.
 */
export function duplicatePaymentId(originalPaymentId: string): string {
  const match = originalPaymentId.match(/^dup(\d*)_/);
  if (match) {
    const currentNum = match[1] ? parseInt(match[1], 10) : 1;
    return originalPaymentId.replace(/^dup\d*_/, `dup${currentNum + 1}_`);
  }
  if (originalPaymentId.startsWith('tr_')) return originalPaymentId.replace(/^tr_/, 'dup_');
  return `dup_${originalPaymentId}`;
}

/** Why this order cannot be copied, or null. */
export function duplicateRefusal(payment: { orderId: string; status: string }): string | null {
  if (payment.status !== 'paid') return `order ${payment.orderId} is not paid (${payment.status}): nothing to copy`;
  return null;
}

export interface DuplicatePlan {
  orderId: string;
  paymentId: string;
  status: string;
  newPaymentId: string;
  refusal: string | null;
  lines: Array<{ id: number; playlist: string; type: string; subType: string | null; designs: number }>;
  copy: { free: true; onHold: true; mails: false };
}

export default class Copy {
  private static instance: Copy;
  private prisma: PrismaClient;
  private appTheme = AppTheme.getInstance();

  private constructor() {
    this.prisma = PrismaInstance.getInstance();
  }

  public static getInstance(): Copy {
    if (!Copy.instance) {
      Copy.instance = new Copy();
    }
    return Copy.instance;
  }

  /** What duplicatePayment would make of this order (the route's GET; writes nothing). Null when not found. */
  public async planDuplicate(paymentId: string): Promise<DuplicatePlan | null> {
    const payment = await this.prisma.payment.findUnique({
      where: { paymentId },
      select: {
        orderId: true,
        paymentId: true,
        status: true,
        PaymentHasPlaylist: {
          select: {
            id: true,
            type: true,
            subType: true,
            playlist: { select: { name: true } },
            _count: { select: { extraDesigns: true } },
          },
        },
      },
    });
    if (!payment) return null;
    return {
      orderId: payment.orderId,
      paymentId: payment.paymentId,
      status: payment.status,
      newPaymentId: duplicatePaymentId(payment.paymentId),
      refusal: duplicateRefusal(payment),
      lines: payment.PaymentHasPlaylist.map((line) => ({
        id: line.id,
        playlist: line.playlist?.name ?? '',
        type: line.type,
        subType: line.subType,
        designs: 1 + line._count.extraDesigns,
      })),
      copy: { free: true, onHold: true, mails: false },
    };
  }

  /**
   * Duplicates a payment with its order lines and their alternating designs, as a fresh, free order on printer
   * hold (FRESH_PAYMENT, FRESH_LINE). The caller queues its generation without mail.
   * @param originalPaymentId - The paymentId of the payment to duplicate
   */
  public async duplicatePayment(originalPaymentId: string): Promise<{
    success: boolean;
    newPaymentId?: string;
    newOrderId?: string;
    error?: string;
    refused?: boolean;
  }> {
    try {
      // Fetch the original payment with all related data
      const originalPayment = await this.prisma.payment.findUnique({
        where: { paymentId: originalPaymentId },
        include: {
          PaymentHasPlaylist: { include: { extraDesigns: true } },
        },
      });

      if (!originalPayment) {
        return { success: false, error: 'Payment not found' };
      }

      const refusal = duplicateRefusal(originalPayment);
      if (refusal) return { success: false, error: refusal, refused: true };

      const newPaymentId = duplicatePaymentId(originalPaymentId);

      // Get the highest orderId and increment by 1
      const highestOrder = await this.prisma.payment.findFirst({
        orderBy: {
          id: 'desc',
        },
        select: {
          orderId: true,
        },
      });

      const newOrderId = highestOrder?.orderId
        ? `${parseInt(highestOrder.orderId) + 1}`
        : '1';

      // Copy the payment's own fields (not its relations), then start the state over
      const {
        id,
        userId,
        orderTypeId,
        createdAt,
        updatedAt,
        PaymentHasPlaylist,
        user,
        OrderType,
        DiscountCodedUses,
        Review,
        CompanyList,
        ...paymentData
      } = originalPayment as any;

      const newPayment = await this.prisma.payment.create({
        data: {
          ...paymentData,
          ...FRESH_PAYMENT,
          userId: originalPayment.userId,
          paymentId: newPaymentId,
          orderId: newOrderId,
        },
      });

      // Duplicate PaymentHasPlaylist records
      for (const php of originalPayment.PaymentHasPlaylist) {
        // Copy all fields except id and paymentId
        const {
          id: phpId,
          paymentId: oldPaymentId,
          extraDesigns = [],
          ...phpData
        } = php as any;

        // Alternating designs 2..10 are rows of their own; copy them along
        // so the duplicate prints the same deck.
        const designRows = (extraDesigns as any[]).map(
          ({ id, paymentHasPlaylistId, createdAt, updatedAt, ...design }) => design
        );

        await this.prisma.paymentHasPlaylist.create({
          data: {
            ...phpData,
            ...FRESH_LINE,
            paymentId: newPayment.id,
            ...(designRows.length
              ? { extraDesigns: { create: designRows } }
              : {}),
          },
        });
      }

      // Reload app theme cache to include new payment_has_playlist entries
      this.appTheme.reload();

      console.log(
        `Successfully duplicated payment ${originalPaymentId} to ${newPaymentId} (order ${newOrderId}, free, on printer hold)`
      );

      return { success: true, newPaymentId, newOrderId };
    } catch (error) {
      console.error('Error duplicating payment:', error);
      return {
        success: false,
        error: 'Failed to duplicate payment: ' + (error as Error).message,
      };
    }
  }
}
