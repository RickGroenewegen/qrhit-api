import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit tests for src/copy.ts (Copy.duplicatePayment).
 *
 * Mocks:
 *  - src/prisma   → in-memory payment/paymentHasPlaylist stubs
 *  - src/apptheme → no-op reload
 */

const prismaMock = vi.hoisted(() => ({
  payment: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  paymentHasPlaylist: {
    create: vi.fn(),
  },
}));

vi.mock('../../src/prisma', () => ({
  default: { getInstance: () => prismaMock },
}));

const reloadSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/apptheme', () => ({
  default: {
    getInstance: () => ({ reload: reloadSpy }),
  },
}));

let Copy: typeof import('../../src/copy').default;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const mod = await import('../../src/copy');
  Copy = mod.default;
  (Copy as any).instance = undefined;
});

function makeSvc() {
  return Copy.getInstance();
}

// Helper: minimal payment record
function makePayment(paymentId: string, orderId = '100', phpRows: any[] = []) {
  return {
    id: 99,
    paymentId,
    orderId,
    userId: 'user1',
    orderTypeId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    PaymentHasPlaylist: phpRows,
    printApiOrderId: null,
    sendToPrinter: false,
    user: null,
    OrderType: null,
    DiscountCodedUses: null,
    Review: null,
    CompanyList: null,
    // Additional fields that will be spread into the new payment
    status: 'paid',
    totalPrice: 10,
    profit: 5,
  };
}

// ──────────────────────────────────────────────
// duplicatePayment – not found
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – payment not found', () => {
  it('returns error when payment does not exist', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(null);
    const svc = makeSvc();
    const res = await svc.duplicatePayment('tr_nonexistent');
    expect(res).toEqual({ success: false, error: 'Payment not found' });
    expect(prismaMock.payment.create).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – paymentId generation
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – paymentId generation', () => {
  beforeEach(() => {
    prismaMock.payment.findFirst.mockResolvedValue({ orderId: '200' });
    prismaMock.payment.create.mockResolvedValue({ id: 100 });
    prismaMock.paymentHasPlaylist.create.mockResolvedValue({});
  });

  it('converts tr_ prefix to dup_', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_abc123'));
    const svc = makeSvc();
    const res = await svc.duplicatePayment('tr_abc123');
    expect(res.success).toBe(true);
    expect(res.newPaymentId).toBe('dup_abc123');
  });

  it('increments dup_ prefix to dup2_', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('dup_abc123'));
    const svc = makeSvc();
    const res = await svc.duplicatePayment('dup_abc123');
    expect(res.success).toBe(true);
    expect(res.newPaymentId).toBe('dup2_abc123');
  });

  it('increments dup2_ prefix to dup3_', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('dup2_abc123'));
    const svc = makeSvc();
    const res = await svc.duplicatePayment('dup2_abc123');
    expect(res.success).toBe(true);
    expect(res.newPaymentId).toBe('dup3_abc123');
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – orderId generation
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – orderId generation', () => {
  beforeEach(() => {
    prismaMock.payment.create.mockResolvedValue({ id: 100 });
    prismaMock.paymentHasPlaylist.create.mockResolvedValue({});
  });

  it('increments the highest orderId by 1', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_x', '100'));
    prismaMock.payment.findFirst.mockResolvedValueOnce({ orderId: '500' });
    const svc = makeSvc();
    await svc.duplicatePayment('tr_x');
    expect(prismaMock.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orderId: '501' }) })
    );
  });

  it('uses orderId "1" when no existing payments', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_x', '1'));
    prismaMock.payment.findFirst.mockResolvedValueOnce(null);
    const svc = makeSvc();
    await svc.duplicatePayment('tr_x');
    expect(prismaMock.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orderId: '1' }) })
    );
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – PaymentHasPlaylist duplication
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – PaymentHasPlaylist', () => {
  it('creates a PHP record for each PHP row in the original payment', async () => {
    const phpRows = [
      { id: 10, paymentId: 'old_id', playlistId: 'pl1', qty: 1 },
      { id: 11, paymentId: 'old_id', playlistId: 'pl2', qty: 2 },
    ];
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_y', '300', phpRows));
    prismaMock.payment.findFirst.mockResolvedValueOnce({ orderId: '300' });
    prismaMock.payment.create.mockResolvedValueOnce({ id: 101 });
    prismaMock.paymentHasPlaylist.create.mockResolvedValue({});

    const svc = makeSvc();
    const res = await svc.duplicatePayment('tr_y');
    expect(res.success).toBe(true);
    expect(prismaMock.paymentHasPlaylist.create).toHaveBeenCalledTimes(2);
    // Each create should use the new payment id (101), not the old one
    const calls = prismaMock.paymentHasPlaylist.create.mock.calls;
    expect(calls[0][0].data.paymentId).toBe(101);
    expect(calls[1][0].data.paymentId).toBe(101);
    // Old PHP id and paymentId should be stripped
    expect(calls[0][0].data).not.toHaveProperty('id');
  });

  it('copies the alternating designs of a line along with it', async () => {
    const phpRows = [
      {
        id: 10,
        paymentId: 'old_id',
        playlistId: 'pl1',
        extraDesigns: [
          {
            id: 70,
            paymentHasPlaylistId: 10,
            position: 2,
            background: 'two.png',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      },
      { id: 11, paymentId: 'old_id', playlistId: 'pl2', extraDesigns: [] },
    ];
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_d', '300', phpRows));
    prismaMock.payment.findFirst.mockResolvedValueOnce({ orderId: '300' });
    prismaMock.payment.create.mockResolvedValueOnce({ id: 104 });
    prismaMock.paymentHasPlaylist.create.mockResolvedValue({});

    await makeSvc().duplicatePayment('tr_d');

    expect(prismaMock.payment.findUnique.mock.calls[0][0].include).toEqual({
      PaymentHasPlaylist: { include: { extraDesigns: true } },
    });
    const [first, second] = prismaMock.paymentHasPlaylist.create.mock.calls.map(
      (call: any[]) => call[0].data
    );
    // The rows are recreated under the new line, without their old ids.
    expect(first.extraDesigns).toEqual({
      create: [{ position: 2, background: 'two.png' }],
    });
    // A single-design line creates no design rows.
    expect(second).not.toHaveProperty('extraDesigns');
  });

  it('skips PHP creation when no PHP rows', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_z', '100'));
    prismaMock.payment.findFirst.mockResolvedValueOnce({ orderId: '100' });
    prismaMock.payment.create.mockResolvedValueOnce({ id: 102 });
    const svc = makeSvc();
    await svc.duplicatePayment('tr_z');
    expect(prismaMock.paymentHasPlaylist.create).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – a fresh, free copy on printer hold (Demi Haagen, 100010658, 2026-12-09)
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – the copy starts fresh', () => {
  // The original as it was: printed, shipped, approved, paid
  function shippedOrder(lines: any[] = []) {
    return {
      ...makePayment('tr_vs43zzH8LixhZE6LD2WaJ', '100010658', lines),
      fullname: 'Demi Haagen',
      email: 'demi@example.com',
      address: 'Splitsen ',
      housenumber: '14',
      locale: 'nl',
      totalPrice: 23.99,
      totalPriceWithoutTax: 19.83,
      totalVATPrice: 4.16,
      profit: 11.57,
      printApiOrderId: '1562610',
      printApiStatus: 'Shipped',
      printApiShipped: true,
      printApiPrice: 8.26,
      printApiTrackingLink: 'https://jouw.postnl.nl/track-and-trace/3STERY019163067/NL/3421 JV',
      shippingCode: '3STERY019163067',
      shippingStatus: 'delivered',
      sentToPrinter: true,
      sentToPrinterAt: new Date('2026-12-05T12:11:24Z'),
      finalized: true,
      canBeSentToPrinter: true,
      canBeSentToPrinterAt: new Date('2026-12-07T00:08:00Z'),
      userAgreedToPrinting: true,
      printerHold: false,
      storeTransactionId: 'GPA.1234',
    };
  }

  beforeEach(() => {
    prismaMock.payment.findFirst.mockResolvedValue({ orderId: '100010900' });
    prismaMock.payment.create.mockResolvedValue({ id: 10901 });
    prismaMock.paymentHasPlaylist.create.mockResolvedValue({});
  });

  it('is not at the printer, not approved, free and on printer hold', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(shippedOrder());
    const res = await makeSvc().duplicatePayment('tr_vs43zzH8LixhZE6LD2WaJ');

    expect(res).toEqual({ success: true, newPaymentId: 'dup_vs43zzH8LixhZE6LD2WaJ', newOrderId: '100010901' });
    const data = prismaMock.payment.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      paymentId: 'dup_vs43zzH8LixhZE6LD2WaJ',
      orderId: '100010901',
      status: 'paid',
      // the corrections page opens: not at the printer, not shipped
      sentToPrinter: false,
      sentToPrinterAt: null,
      printApiOrderId: '',
      printApiStatus: 'Created',
      printApiShipped: false,
      printApiTrackingLink: '',
      printApiPrice: 0,
      shippingCode: null,
      shippingStatus: null,
      // her "print now" was for the original
      userAgreedToPrinting: false,
      finalized: false,
      canBeSentToPrinter: false,
      canBeSentToPrinterAt: null,
      printerHold: true,
      printerHoldReason: null,
      // nobody pays for it
      totalPrice: 0,
      totalPriceWithoutTax: 0,
      totalVATPrice: 0,
      profit: 0,
      storeTransactionId: null,
    });
    // The customer, the address and the language stay hers
    expect(data).toMatchObject({
      userId: 'user1',
      fullname: 'Demi Haagen',
      email: 'demi@example.com',
      address: 'Splitsen ',
      housenumber: '14',
      locale: 'nl',
    });
  });

  it('keeps every line design, without its price or approval', async () => {
    const lines = [
      {
        id: 11908,
        paymentId: 10658,
        playlistId: 8081,
        type: 'physical',
        subType: 'sheets',
        numberOfTracks: 140,
        background: 'eigen-foto.png',
        frontOpacity: 100,
        price: 21,
        priceWithoutVAT: 17.36,
        priceVAT: 3.64,
        userConfirmedPrinting: true,
        eligableForPrinter: true,
        eligableForPrinterAt: new Date('2026-12-05T12:11:24Z'),
        pdfFingerprint: '099cd883',
        extraDesigns: [],
      },
    ];
    prismaMock.payment.findUnique.mockResolvedValueOnce(shippedOrder(lines));
    await makeSvc().duplicatePayment('tr_vs43zzH8LixhZE6LD2WaJ');

    const line = prismaMock.paymentHasPlaylist.create.mock.calls[0][0].data;
    expect(line).toMatchObject({
      paymentId: 10901,
      playlistId: 8081,
      type: 'physical',
      subType: 'sheets',
      numberOfTracks: 140,
      background: 'eigen-foto.png',
      frontOpacity: 100,
      price: 0,
      priceWithoutVAT: 0,
      priceVAT: 0,
      userConfirmedPrinting: false,
      eligableForPrinter: false,
      eligableForPrinterAt: null,
      pdfFingerprint: null,
    });
  });

  it('refuses an order that was never paid', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce({ ...makePayment('tr_open', '100010700'), status: 'open' });
    const res = await makeSvc().duplicatePayment('tr_open');
    expect(res).toEqual({
      success: false,
      refused: true,
      error: 'order 100010700 is not paid (open): nothing to copy',
    });
    expect(prismaMock.payment.create).not.toHaveBeenCalled();
  });
});

describe('duplicatePaymentId', () => {
  it('puts dup_ in front of an id without tr_, instead of copying it unchanged', async () => {
    const { duplicatePaymentId } = await import('../../src/copy');
    expect(duplicatePaymentId('tr_abc')).toBe('dup_abc');
    expect(duplicatePaymentId('toolkit_F6Zy')).toBe('dup_toolkit_F6Zy');
    expect(duplicatePaymentId('dup_toolkit_F6Zy')).toBe('dup2_toolkit_F6Zy');
    expect(duplicatePaymentId('dup9_abc')).toBe('dup10_abc');
  });
});

describe('Copy.planDuplicate', () => {
  it('says what the copy would be, writing nothing', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce({
      orderId: '100010658',
      paymentId: 'tr_vs43zzH8LixhZE6LD2WaJ',
      status: 'paid',
      PaymentHasPlaylist: [
        {
          id: 11908,
          type: 'physical',
          subType: 'sheets',
          playlist: { name: 'E QRSong!' },
          _count: { extraDesigns: 9 },
        },
      ],
    });
    const plan = await makeSvc().planDuplicate('tr_vs43zzH8LixhZE6LD2WaJ');
    expect(plan).toEqual({
      orderId: '100010658',
      paymentId: 'tr_vs43zzH8LixhZE6LD2WaJ',
      status: 'paid',
      newPaymentId: 'dup_vs43zzH8LixhZE6LD2WaJ',
      refusal: null,
      lines: [{ id: 11908, playlist: 'E QRSong!', type: 'physical', subType: 'sheets', designs: 10 }],
      copy: { free: true, onHold: true, mails: false },
    });
    expect(prismaMock.payment.create).not.toHaveBeenCalled();
  });

  it('is null for an unknown order', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(null);
    expect(await makeSvc().planDuplicate('tr_nope')).toBeNull();
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – AppTheme reload
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – AppTheme reload', () => {
  it('calls appTheme.reload() after successful duplication', async () => {
    prismaMock.payment.findUnique.mockResolvedValueOnce(makePayment('tr_r', '200'));
    prismaMock.payment.findFirst.mockResolvedValueOnce({ orderId: '200' });
    prismaMock.payment.create.mockResolvedValueOnce({ id: 103 });
    const svc = makeSvc();
    await svc.duplicatePayment('tr_r');
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
});

// ──────────────────────────────────────────────
// duplicatePayment – error handling
// ──────────────────────────────────────────────

describe('Copy.duplicatePayment – error handling', () => {
  it('returns error object on DB exception', async () => {
    prismaMock.payment.findUnique.mockRejectedValueOnce(new Error('DB crash'));
    const svc = makeSvc();
    const res = await svc.duplicatePayment('tr_err');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Failed to duplicate payment');
    expect(res.error).toContain('DB crash');
  });
});

// ──────────────────────────────────────────────
// Singleton
// ──────────────────────────────────────────────

describe('Copy singleton', () => {
  it('returns the same instance', () => {
    const svc = makeSvc();
    expect(Copy.getInstance()).toBe(svc);
  });
});
