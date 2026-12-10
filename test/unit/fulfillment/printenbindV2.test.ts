/**
 * Unit tests for src/printers/printenbindV2.ts, the REST API integration (the REAL module — the global
 * recording mock from test/setup.ts is removed via vi.unmock below).
 *
 * Collaborators are mocked at the module boundary:
 *  - ../../../src/prisma   → in-memory prisma stub (no DB)
 *  - ../../../src/cache    → get/set stub (no Redis)
 *  - ../../../src/data     → getTaxRate / resolveTaxContext / euCountryCodes
 *  - ../../../src/discount → calculateVolumeDiscount stub
 *  - ../../../src/shipping → createShipment stub
 *  - ../../../src/pdf      → countPDFPages / mergeLocalPdfs stubs
 *  - ../../../src/spotify, src/utils, src/logger, src/game, cron → inert stubs
 * Mail and Pushover stay on the global recording proxy (asserted via `outbound`).
 * Print&Bind REST calls (https://www.printenbind.nl/api/docs) go through
 * globalThis.fetch which is replaced with a per-test routing mock (the
 * setup.ts fetch guard is restored afterwards).
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';
import fs from 'fs';
import path from 'path';
import { outbound } from '../../helpers/recording-mock';
import { MAX_CARDS_PHYSICAL } from '../../../src/config/constants';

vi.unmock('../../../src/printers/printenbindV2');

// ---------------------------------------------------------------------------
// Module-boundary mocks (hoisted)
// ---------------------------------------------------------------------------
const prismaMock = vi.hoisted(() => ({
  shippingCostNew: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
  payment: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  paymentHasPlaylist: { findUnique: vi.fn(), findMany: vi.fn() },
  paymentHasPlaylistItem: { findMany: vi.fn() },
}));
vi.mock('../../../src/prisma', () => ({
  default: { getInstance: () => prismaMock },
}));

const cacheMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  rateLimit: vi.fn(),
  executeCommand: vi.fn(),
}));
vi.mock('../../../src/cache', () => ({
  default: { getInstance: () => cacheMock },
}));

const dataMock = vi.hoisted(() => ({
  getTaxRate: vi.fn(),
  resolveTaxContext: vi.fn(),
  euCountryCodes: ['NL', 'BE', 'DE', 'FR', 'ES', 'IT', 'SE'],
}));
vi.mock('../../../src/data', () => ({
  default: { getInstance: () => dataMock },
}));

const discountMock = vi.hoisted(() => ({
  calculateVolumeDiscount: vi.fn(),
}));
vi.mock('../../../src/discount', () => ({
  default: class {
    calculateVolumeDiscount = discountMock.calculateVolumeDiscount;
  },
}));

const shippingMock = vi.hoisted(() => ({
  createShipment: vi.fn(async () => undefined),
}));
vi.mock('../../../src/shipping', () => ({
  default: { getInstance: () => shippingMock },
}));

const pdfMock = vi.hoisted(() => ({
  countPDFPages: vi.fn(async () => 2),
  mergeLocalPdfs: vi.fn(async () => 4),
  generateFromUrl: vi.fn(async () => undefined),
  resizePDFPages: vi.fn(async () => undefined),
}));
vi.mock('../../../src/pdf', () => ({
  default: class {
    countPDFPages = pdfMock.countPDFPages;
    mergeLocalPdfs = pdfMock.mergeLocalPdfs;
    generateFromUrl = pdfMock.generateFromUrl;
    resizePDFPages = pdfMock.resizePDFPages;
  },
}));

vi.mock('../../../src/spotify', () => ({
  default: { getInstance: () => ({}) },
}));

vi.mock('../../../src/utils', () => ({
  default: class {
    isMainServer = async () => false;
  },
}));

// Keep test output clean — Log only console.logs.
vi.mock('../../../src/logger', () => ({
  default: class {
    init = async () => {};
    log(_m: string) {}
    logDev(_m: string) {}
  },
}));

vi.mock('../../../src/game', () => ({
  QRGAMES_UPGRADE_PRICE: 5.0,
}));

vi.mock('cron', () => ({
  CronJob: class {
    constructor(..._args: any[]) {}
    start() {}
  },
}));

import PrintEnBind from '../../../src/printers/printenbindV2';

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------
// A sandbox host: outside production the module only places orders on the
// sandbox, the live host is limited to /orders/calculate (tested below).
const PB = 'https://sandbox.printenbind.test/api/rest';
const PB_LIVE = 'https://www.printenbind.test/api/rest';
const API_KEY = 'test-pb-key';
const savedFetch = globalThis.fetch;
const fetchMock = vi.fn();

let peb: PrintEnBind;

function jsonResponse(
  body: any,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

/** Route fetch calls by (method, exact url). Unknown requests throw. */
function routeFetch(
  routes: Array<{ method: string; url: string; response: () => Response }>
) {
  fetchMock.mockImplementation(async (url: any, init: any = {}) => {
    const method = (init?.method || 'GET').toUpperCase();
    for (const r of routes) {
      if (r.url === String(url) && r.method === method) return r.response();
    }
    throw new Error(`Unexpected fetch in test: ${method} ${url}`);
  });
}

/** Return [url, init] pairs sent to fetch matching method + url substring. */
function sentRequests(method: string, urlPart: string): any[][] {
  return fetchMock.mock.calls.filter(
    ([u, i]: any[]) =>
      ((i?.method || 'GET') as string).toUpperCase() === method &&
      String(u).includes(urlPart)
  );
}

function body(call: any[]): any {
  return JSON.parse(call[1].body);
}

beforeAll(() => {
  process.env['PRINTENBIND_API_URL'] = PB;
  process.env['PRINTENBIND_API_KEY'] = API_KEY;
  peb = PrintEnBind.getInstance();
});

beforeEach(() => {
  vi.clearAllMocks();
  outbound.reset();
  cacheMock.get.mockResolvedValue(null);
  cacheMock.set.mockResolvedValue(undefined);
  dataMock.getTaxRate.mockResolvedValue(21);
  dataMock.resolveTaxContext.mockResolvedValue({
    taxRate: 21,
    reverseCharge: false,
    vatIdChecked: null,
    vatIdStatus: 'skipped',
  });
  discountMock.calculateVolumeDiscount.mockResolvedValue(0);
  prismaMock.shippingCostNew.findFirst.mockResolvedValue({ cost: 5.95 });
  // A failed quote backs off for a minute; do not let that leak between tests.
  (peb as any).shippingQuoteBlockedUntil = 0;
  fetchMock.mockImplementation(async (url: any, init: any = {}) => {
    throw new Error(
      `Unexpected fetch in test: ${init?.method || 'GET'} ${url}`
    );
  });
  globalThis.fetch = fetchMock as any;
});

afterAll(() => {
  globalThis.fetch = savedFetch;
});

// ---------------------------------------------------------------------------
// calculateCardPrice — digital per-card price with linear volume discount
// ---------------------------------------------------------------------------
describe('calculateCardPrice', () => {
  it('charges the flat base per-card price at exactly 500 cards (no discount)', async () => {
    expect(await peb.calculateCardPrice(13, 500)).toEqual({
      totalPrice: 13,
      pricePerCard: 0.026,
      discountPercentage: 0,
    });
  });

  it('floors the total at the base price for small quantities', async () => {
    // 400 × 0.026 = 10.4 → ceil 11, but never below basePrice (13)
    expect(await peb.calculateCardPrice(13, 400)).toEqual({
      totalPrice: 13,
      pricePerCard: 0.026,
      discountPercentage: 0,
    });
  });

  it('interpolates the discount linearly between 500 and 2500 cards', async () => {
    // 1500 cards → (1500-500) × (0.5/2000) = 25% off → 0.0195/card → 29.25 → ceil 30
    expect(await peb.calculateCardPrice(13, 1500)).toEqual({
      totalPrice: 30,
      pricePerCard: 0.0195,
      discountPercentage: 25,
    });
  });

  it('caps the discount at 50% from 2500 cards', async () => {
    // 2500 × 0.013 = 32.5 → ceil 33
    expect(await peb.calculateCardPrice(13, 2500)).toEqual({
      totalPrice: 33,
      pricePerCard: 0.013,
      discountPercentage: 50,
    });
    // 3000 stays at the 50% cap: 3000 × 0.013 = 39
    expect((await peb.calculateCardPrice(13, 3000)).totalPrice).toBe(39);
  });

  it('rounds the total up to a whole euro', async () => {
    // 1000 cards → 12.5% discount → 0.02275/card → 22.75 → ceil 23
    expect(await peb.calculateCardPrice(13, 1000)).toEqual({
      totalPrice: 23,
      pricePerCard: 0.0227, // 0.02275 truncates to 0.0227 via toFixed(4) float repr
      discountPercentage: 12.5,
    });
  });

  it('starts discounting only above 500 cards', async () => {
    // 501 cards costs MORE than 500 (14 vs 13) because the discount at 501
    // is negligible while ceil() rounds 13.02 up. Documents actual behavior.
    const r = await peb.calculateCardPrice(13, 501);
    expect(r.totalPrice).toBe(14);
    expect(r.discountPercentage).toBe(0.03);
  });
});

// ---------------------------------------------------------------------------
// getRawCardCostEur
// ---------------------------------------------------------------------------
describe('getRawCardCostEur', () => {
  it('returns what Print&Bind invoices per card (cardPricing.ts)', () => {
    expect(peb.getRawCardCostEur()).toBe(0.079);
  });
});

// ---------------------------------------------------------------------------
// calculateSingleItem — sticker price incl. NL VAT and margin model
// ---------------------------------------------------------------------------
describe('calculateSingleItem', () => {
  it('prices 100 physical cards: cost 10.62, +€12 min profit, +21% VAT, ceil → 28', async () => {
    const r = await peb.calculateSingleItem(
      { productType: 'cards', type: 'physical', subType: 'none', quantity: 100, alternatives: {} },
      false
    );
    // 100 × (0.079 + 0.0023) + 1.5 + 0.99 = 10.62 → margin 1.5 gives only 5.31 profit < 12
    // → 10.62 + 12 = 22.62 → × 1.21 = 27.37 → ceil 28
    expect(r).toEqual({ price: 28, alternatives: {} });
    expect(dataMock.getTaxRate).toHaveBeenCalledWith('NL');
  });

  it('applies the 50-card minimum to small physical quantities', async () => {
    // quantity 10 → billed as 50: 50 × 0.0813 + 2.49 = 6.56 → +12 → 18.56 → ×1.21 → ceil 23
    const r = await peb.calculateSingleItem(
      { productType: 'cards', type: 'physical', subType: 'none', quantity: 10, alternatives: {} },
      false
    );
    expect(r.price).toBe(23);
  });

  it('uses the 50% margin once it beats the €12 minimum profit', async () => {
    // 500 × 0.0813 + 2.49 = 43.14 → ×1.5 = 64.71 (profit 21.57 ≥ 12) → ×1.21 = 78.30 → 79
    const r = await peb.calculateSingleItem(
      { productType: 'cards', type: 'physical', subType: 'none', quantity: 500, alternatives: {} },
      false
    );
    expect(r.price).toBe(79);
  });

  it('prices A4 sheets at 12 cards per sheet', async () => {
    // ceil(100/12)=9 sheets × 0.284 + 1.8 = 4.36 → +12 → 16.36 → ×1.21 = 19.7956 → 20
    const r = await peb.calculateSingleItem(
      { productType: 'cards', type: 'physical', subType: 'sheets', quantity: 100, alternatives: {} },
      false
    );
    expect(r.price).toBe(20);
  });

  it('prices digital cards via calculateCardPrice (no margin/VAT applied)', async () => {
    const r100 = await peb.calculateSingleItem(
      { productType: 'cards', type: 'digital', subType: 'none', quantity: 100, alternatives: {} },
      false
    );
    expect(r100.price).toBe(13); // base price floor
    const r1000 = await peb.calculateSingleItem(
      { productType: 'cards', type: 'digital', subType: 'none', quantity: 1000, alternatives: {} },
      false
    );
    expect(r1000.price).toBe(23);
  });

  it('computes alternatives as deltas relative to the requested type', async () => {
    const r = await peb.calculateSingleItem({
      productType: 'cards',
      type: 'physical',
      subType: 'none',
      quantity: 100,
      alternatives: {},
    });
    expect(r.price).toBe(28);
    expect(r.alternatives).toEqual({
      type: { physical: 0, digital: -15, sheets: -8 },
    });
  });

  it('computes alternatives for a digital item', async () => {
    const r = await peb.calculateSingleItem({
      productType: 'cards',
      type: 'digital',
      subType: 'none',
      quantity: 100,
      alternatives: {},
    });
    expect(r.price).toBe(13);
    expect(r.alternatives).toEqual({
      type: { physical: 15, digital: 0, sheets: 7 },
    });
  });
});

// ---------------------------------------------------------------------------
// getShippingCosts — track-count tier mapping + cache
// ---------------------------------------------------------------------------
describe('getShippingCosts', () => {
  it('maps track counts to size tiers 80 / 405 / 1000', async () => {
    await peb.getShippingCosts('NL', 50);
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { country: 'NL', size: 80 } })
    );
    await peb.getShippingCosts('NL', 100);
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { country: 'NL', size: 405 } })
    );
    await peb.getShippingCosts('NL', 406);
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { country: 'NL', size: 1000 } })
    );
    await peb.getShippingCosts('NL', 1500);
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { country: 'NL', size: 1000 } })
    );
  });

  it('always uses the smallest tier (80) for sheets', async () => {
    await peb.getShippingCosts('DE', 900, 'sheets');
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { country: 'DE', size: 80 } })
    );
  });

  it('returns the DB cost and caches it for 1 day', async () => {
    const r = await peb.getShippingCosts('NL', 100);
    expect(r).toEqual({ cost: 5.95 });
    expect(cacheMock.set).toHaveBeenCalledWith(
      'shipping_costs_NL_405',
      JSON.stringify({ cost: 5.95 }),
      86400
    );
  });

  it('serves from cache without touching the database', async () => {
    cacheMock.get.mockResolvedValue(JSON.stringify({ cost: 4.5 }));
    const r = await peb.getShippingCosts('BE', 100);
    expect(r).toEqual({ cost: 4.5 });
    expect(prismaMock.shippingCostNew.findFirst).not.toHaveBeenCalled();
  });

  it('returns null when no shipping cost record exists', async () => {
    prismaMock.shippingCostNew.findFirst.mockResolvedValue(null);
    expect(await peb.getShippingCosts('XX', 100)).toBeNull();
    expect(cacheMock.set).not.toHaveBeenCalled();
  });

  it('returns null on database errors', async () => {
    prismaMock.shippingCostNew.findFirst.mockRejectedValue(new Error('boom'));
    expect(await peb.getShippingCosts('NL', 100)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getOrderType
// ---------------------------------------------------------------------------
describe('getOrderType', () => {
  it('computes the price of a physical deck', async () => {
    const r = await peb.getOrderType(100, false, 'cards', 'pl1');
    // calculateSingleItem(physical, 100) = 28
    expect(r).toEqual({
      digital: false,
      amount: 28,
      alternatives: { type: { physical: 0, digital: -15, sheets: -8 } },
    });
  });

  it('prices every physical deck up to the cap and a bigger one at the cap', async () => {
    // 1,375 cards had no price while order_types stopped at 1,000 cards.
    expect((await peb.getOrderType(1375, false, 'cards', 'pl1')).amount).toBeGreaterThan(0);
    const atCap = await peb.getOrderType(MAX_CARDS_PHYSICAL, false, 'cards', 'pl1');
    const above = await peb.getOrderType(MAX_CARDS_PHYSICAL + 500, false, 'cards', 'pl1');
    expect(above.amount).toBe(atCap.amount);
  });

  it('prices the digital product', async () => {
    const r = await peb.getOrderType(100, true, 'cards', 'pl1');
    expect(r.digital).toBe(true);
    expect(r.amount).toBe(13);
  });

  it('clamps digital track counts to MAX_CARDS (3000) for the price calculation', async () => {
    const r = await peb.getOrderType(5000, true, 'cards', 'pl1');
    // calculateCardPrice(13, 3000) at the 50% cap → 39
    expect(r.amount).toBe(39);
  });

  it('answers 0 for a gift card, whose price is on the cart item', async () => {
    const r = await peb.getOrderType(1, true, 'giftcard', 'pl1');
    expect(r).toEqual({ digital: true, amount: 0, alternatives: {} });
  });
});

// ---------------------------------------------------------------------------
// calculateOrder — checkout totals
//
// The default fetch mock rejects every request, so Print&Bind is
// "unreachable" here and shipping comes from the stored rates plus their
// flat overrides. The live-quote path is covered in the next block.
// ---------------------------------------------------------------------------
describe('calculateOrder', () => {
  function cardsItem(overrides: Record<string, any> = {}): any {
    return {
      productType: 'cards',
      type: 'physical',
      numberOfTracks: 100,
      amount: 1,
      price: 49,
      ...overrides,
    };
  }

  it('computes the full breakdown for one physical NL order', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem()] },
    });
    expect(r.success).toBe(true);
    expect(r.data).toEqual({
      orderId: '',
      total: 49 + 2.99, // 51.99: product + flat NL shipping
      shipping: 2.99,
      shippingSaved: 0,
      handling: 0,
      taxRateShipping: 21,
      taxRate: 21,
      price: 40.5, // 49 / 1.21 rounded to 2 decimals
      payment: 2.99,
      volumeDiscount: 0,
      gamesFee: 0,
      qrgamesUnitPrice: 5,
      boxFee: 0,
      boxUnitPrice: 6.99,
      totalBoxCount: 0,
      reverseCharge: false,
      vatIdChecked: null,
      vatIdStatus: 'skipped',
    });
    expect(dataMock.resolveTaxContext).toHaveBeenCalledWith({
      buyerCountry: 'NL',
      isBusinessOrder: false,
      vatId: null,
    });
  });

  it('defaults to NL but excludes shipping from the total until a country is selected', async () => {
    const r = await peb.calculateOrder({ cart: { items: [cardsItem()] } });
    expect(r.data.total).toBe(49); // shipping computed but not added
    expect(r.data.shipping).toBe(2.99);
    expect(r.data.payment).toBe(2.99);
  });

  it('gives free shipping to NL/DE/BE from 2 playlists and reports the waived flat rate', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem({ amount: 2 })] },
    });
    expect(r.data.shipping).toBe(0);
    expect(r.data.shippingSaved).toBe(2.99);
    expect(r.data.total).toBe(98);
  });

  it('reports no saving when shipping is charged', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'DE',
      cart: { items: [cardsItem()] },
    });
    expect(r.data.shipping).toBe(5.95);
    expect(r.data.shippingSaved).toBe(0);
  });

  it('uses the database shipping cost for other countries (DE, 1 playlist)', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'DE',
      cart: { items: [cardsItem()] },
    });
    expect(r.data.shipping).toBe(5.95);
    expect(r.data.total).toBe(49 + 5.95);
  });

  it('overrides shipping to €3.90 for ES/NO/SE', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'ES',
      cart: { items: [cardsItem()] },
    });
    expect(r.data.shipping).toBe(3.9);
    expect(r.data.total).toBeCloseTo(49 + 3.9, 10);
  });

  it('adds 20% for fast track before shipping is added', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      fast: true,
      cart: { items: [cardsItem()] },
    });
    expect(r.data.total).toBe(49 * 1.2 + 2.99); // 61.79
    expect(r.data.price).toBe(40.5 * 1.2); // 48.6 ex-VAT product price
  });

  it('subtracts the volume discount from the total', async () => {
    discountMock.calculateVolumeDiscount.mockResolvedValue(10);
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem()] },
    });
    expect(r.data.volumeDiscount).toBe(10);
    expect(r.data.total).toBe(49 + 2.99 - 10);
  });

  it('charges the QRGames fee once per cart item, ignoring item amount', async () => {
    // SUSPECTED BUG: a cards item with amount=2 (two copies) and games
    // enabled is charged the €5 games fee only once — the loop adds
    // GAMES_FEE per item, not per item.amount. Documented actual behavior.
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem({ amount: 2, gamesEnabled: true })] },
    });
    expect(r.data.gamesFee).toBe(5);
    expect(r.data.total).toBe(98 + 5); // free shipping (2 playlists)
  });

  it('prices boxes with the per-item quantity tier (3 boxes → €5.00 each)', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem({ boxEnabled: true, boxQuantity: 3 })] },
    });
    expect(r.data.totalBoxCount).toBe(3);
    expect(r.data.boxFee).toBe(15); // 3 × 5.00
    expect(r.data.boxUnitPrice).toBe(6.99);
    expect(r.data.total).toBeCloseTo(49 + 2.99 + 15, 10);
  });

  it('computes the box tier per cart item from boxQuantity × playlist amount', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: {
        items: [
          cardsItem({ boxEnabled: true, boxQuantity: 1 }), // 1 box → 6.99
          cardsItem({ price: 30, boxEnabled: true, boxQuantity: 5 }), // 5 boxes → 5×4.00
        ],
      },
    });
    expect(r.data.totalBoxCount).toBe(6);
    expect(r.data.boxFee).toBeCloseTo(26.99, 10);
    // 2 playlists → free NL shipping; 49 + 30 + 26.99
    expect(r.data.shipping).toBe(0);
    expect(r.data.total).toBeCloseTo(105.99, 10);
  });

  it('refuses the order when physical items have no shipping data for the country', async () => {
    // Returning a €0 total made the checkout button silently do nothing: a
    // zero total blocks submission but leaves no invalid field to point at.
    prismaMock.shippingCostNew.findFirst.mockResolvedValue(null);
    const r = await peb.calculateOrder({
      countrycode: 'US',
      cart: { items: [cardsItem()] },
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe('no_shipping');
    expect(r.countrycode).toBe('US');
  });

  it('skips shipping entirely for digital-only carts (giftcard)', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: {
        items: [
          { productType: 'giftcard', type: 'digital', amount: 1, price: 25 },
        ],
      },
    });
    expect(r.data.shipping).toBe(0);
    expect(r.data.total).toBe(25);
    expect(r.data.price).toBe(20.66); // 25 / 1.21
  });

  it('requests sheet-tier shipping when every item is a sheets item', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: {
        items: [cardsItem({ type: 'sheets', numberOfTracks: 500, price: 20 })],
      },
    });
    // 500 tracks would normally hit tier 1000; sheets forces tier 80
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { country: 'NL', size: 80 } })
    );
    expect(r.data.shipping).toBe(2.99);
    expect(r.data.total).toBeCloseTo(22.99, 10);
    expect(r.data.price).toBe(16.53);
  });

  it('returns success:false when a collaborator throws', async () => {
    discountMock.calculateVolumeDiscount.mockRejectedValue(new Error('redis down'));
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem()] },
    });
    expect(r.success).toBe(false);
    expect(r.error).toContain('Error calculating order');
  });
});

// ---------------------------------------------------------------------------
// quoteShippingCost + calculateOrder with a live Print&Bind quote
// ---------------------------------------------------------------------------
describe('quoteShippingCost', () => {
  function cardsItem(overrides: Record<string, any> = {}): any {
    return {
      productType: 'cards',
      type: 'physical',
      subType: 'none',
      numberOfTracks: 100,
      amount: 1,
      price: 49,
      ...overrides,
    };
  }

  function quoteRoute(deliveryAmount: any, status = 200) {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders/calculate`,
        response: () =>
          jsonResponse(
            status === 200
              ? { data: { id: null, amount: 9.72, delivery_amount: deliveryAmount } }
              : { message: 'Invalid zip code', errors: { postalcode: ['Invalid zip code'] } },
            { status }
          ),
      },
    ]);
  }

  it('posts the cart as file-less articles to /orders/calculate and returns delivery_amount', async () => {
    quoteRoute(3.45);
    const cost = await peb.quoteShippingCost('NL', [cardsItem()]);
    expect(cost).toBe(3.45);

    const [call] = sentRequests('POST', '/orders/calculate');
    const req = body(call);
    expect(req.country).toBe('NL');
    expect(req.delivery_method).toBe('post');
    expect(req.articles).toHaveLength(1);
    const article = req.articles[0];
    expect(article).toMatchObject({
      product: 'losbladig',
      number: 1,
      copies: 200, // 100 tracks × 2 pages
      size: 'custom',
      size_custom_width: 60,
      accessory_item: 'none',
      add_inserts: false,
    });
    expect(article).not.toHaveProperty('add_file_method');
    expect(article).not.toHaveProperty('file_url');
    expect(article).not.toHaveProperty('file_overwrite');
    expect(article).not.toHaveProperty('comment');
    // 5s ceiling so a slow Print&Bind cannot stall the checkout
    expect(call[1].signal).toBeInstanceOf(AbortSignal);
  });

  it('sends a well-formed postcode for the countries that validate it', async () => {
    quoteRoute(7.85);
    await peb.quoteShippingCost('DE', [cardsItem()]);
    const req = body(sentRequests('POST', '/orders/calculate')[0]);
    expect(req.country).toBe('DE');
    expect(req.postalcode).toBe('10115');
    expect(req.delivery_method).toBe('international');
  });

  it('keeps the placeholder address for countries that accept any postcode', async () => {
    quoteRoute(18.31);
    await peb.quoteShippingCost('US', [cardsItem()]);
    const req = body(sentRequests('POST', '/orders/calculate')[0]);
    expect(req.postalcode).toBe('1234AB');
  });

  it('folds playlist amount into number and carries the gift box accessory', async () => {
    quoteRoute(5.95);
    await peb.quoteShippingCost('NL', [
      cardsItem({ amount: 3, boxEnabled: true, boxQuantity: 1 }),
    ]);
    const article = body(sentRequests('POST', '/orders/calculate')[0]).articles[0];
    expect(article.number).toBe(3);
    expect(article.accessory_group).toBe('packaging');
    expect(article.accessory_item).toBe('box_qrsong');
  });

  it('quotes sheets as A4 articles', async () => {
    quoteRoute(3.45);
    await peb.quoteShippingCost('NL', [
      cardsItem({ type: 'sheets', subType: 'sheets', numberOfTracks: 100 }),
    ]);
    const article = body(sentRequests('POST', '/orders/calculate')[0]).articles[0];
    expect(article.size).toBe('a4');
    expect(article.copies).toBe(18); // ceil(100/12) sheets × 2 sides
  });

  it('returns null without calling Print&Bind when nothing physical is in the cart', async () => {
    const cost = await peb.quoteShippingCost('NL', [
      { productType: 'giftcard', type: 'digital', amount: 1, price: 25 },
      cardsItem({ type: 'digital' }),
    ]);
    expect(cost).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves a cached quote without calling Print&Bind', async () => {
    cacheMock.get.mockResolvedValue('4.2');
    const cost = await peb.quoteShippingCost('NL', [cardsItem()]);
    expect(cost).toBe(4.2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(String(cacheMock.get.mock.calls[0][0])).toMatch(/^pb_shipping_quote_NL_[0-9a-f]{40}$/);
  });

  it('caches a fresh quote for six hours, and `fresh` bypasses the cache', async () => {
    cacheMock.get.mockResolvedValue('4.2');
    quoteRoute(3.45);
    const cost = await peb.quoteShippingCost('NL', [cardsItem()], { fresh: true });
    expect(cost).toBe(3.45);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cacheMock.set).toHaveBeenCalledWith(
      expect.stringMatching(/^pb_shipping_quote_NL_/),
      '3.45',
      6 * 3600
    );
  });

  it('returns null on a validation error (422)', async () => {
    quoteRoute(null, 422);
    expect(await peb.quoteShippingCost('DE', [cardsItem()])).toBeNull();
    expect(cacheMock.set).not.toHaveBeenCalled();
  });

  it('returns null when the response carries no delivery_amount', async () => {
    quoteRoute(undefined);
    expect(await peb.quoteShippingCost('NL', [cardsItem()])).toBeNull();
  });

  it('backs off for a minute after a network failure', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await peb.quoteShippingCost('NL', [cardsItem()])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    quoteRoute(3.45);
    expect(await peb.quoteShippingCost('NL', [cardsItem()])).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1); // not retried while blocked
  });
});

describe('calculateOrder with a live Print&Bind quote', () => {
  function cardsItem(overrides: Record<string, any> = {}): any {
    return {
      productType: 'cards',
      type: 'physical',
      subType: 'none',
      numberOfTracks: 100,
      amount: 1,
      price: 49,
      ...overrides,
    };
  }

  function quoteRoute(deliveryAmount: number) {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders/calculate`,
        response: () =>
          jsonResponse({ data: { id: null, amount: 9.72, delivery_amount: deliveryAmount } }),
      },
    ]);
  }

  it('charges the quoted delivery_amount instead of the flat NL rate', async () => {
    quoteRoute(3.45);
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem()] },
    });
    expect(r.success).toBe(true);
    expect(r.data.shipping).toBe(3.45);
    expect(r.data.payment).toBe(3.45);
    expect(r.data.total).toBeCloseTo(49 + 3.45, 10);
    expect(prismaMock.shippingCostNew.findFirst).not.toHaveBeenCalled();
  });

  it('charges the quote for a country with no stored rate at all', async () => {
    prismaMock.shippingCostNew.findFirst.mockResolvedValue(null);
    quoteRoute(18.31);
    const r = await peb.calculateOrder({
      countrycode: 'US',
      cart: { items: [cardsItem()] },
    });
    expect(r.success).toBe(true);
    expect(r.data.shipping).toBe(18.31);
  });

  it('ignores the ES/NO/SE flat rate when Print&Bind quotes', async () => {
    quoteRoute(8.61);
    const r = await peb.calculateOrder({
      countrycode: 'ES',
      cart: { items: [cardsItem()] },
    });
    expect(r.data.shipping).toBe(8.61);
  });

  it('still ships free to NL/DE/BE from 2 playlists and reports the waived quote', async () => {
    quoteRoute(5.95);
    const r = await peb.calculateOrder({
      countrycode: 'DE',
      cart: { items: [cardsItem({ amount: 2 })] },
    });
    expect(r.data.shipping).toBe(0);
    expect(r.data.shippingSaved).toBe(5.95);
    expect(r.data.total).toBe(98);
  });

  it('does not quote digital-only carts', async () => {
    const r = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem({ type: 'digital' })] },
    });
    expect(r.data.shipping).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to the stored rate and flat overrides when the quote fails', async () => {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders/calculate`,
        response: () => jsonResponse({ message: 'Server error' }, { status: 500 }),
      },
    ]);
    const nl = await peb.calculateOrder({
      countrycode: 'NL',
      cart: { items: [cardsItem()] },
    });
    expect(nl.data.shipping).toBe(2.99);

    const de = await peb.calculateOrder({
      countrycode: 'DE',
      cart: { items: [cardsItem()] },
    });
    expect(de.data.shipping).toBe(5.95); // stored rate
    expect(prismaMock.shippingCostNew.findFirst).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// calculateShippingCosts — admin bulk refresh of shipping_costs_new
// ---------------------------------------------------------------------------
describe('calculateShippingCosts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('quotes every stored size per country and upserts the table', async () => {
    const quotes: Record<string, number> = { '160': 3.45, '810': 5.95, '2000': 7.9 };
    fetchMock.mockImplementation(async (url: any, init: any = {}) => {
      expect(String(url)).toBe(`${PB}/orders/calculate`);
      const copies = String(JSON.parse(init.body).articles[0].copies);
      return jsonResponse({ data: { delivery_amount: quotes[copies] } });
    });
    prismaMock.shippingCostNew.findFirst.mockImplementation(async ({ where }: any) =>
      where.size === 80 ? { id: 7, country: 'NL', size: 80, cost: 9 } : null
    );

    await peb.calculateShippingCosts(['nl']);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Fresh quotes: the cache is bypassed on the way in...
    expect(cacheMock.get).not.toHaveBeenCalled();
    expect(prismaMock.shippingCostNew.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { cost: 3.45 },
    });
    expect(prismaMock.shippingCostNew.create).toHaveBeenCalledWith({
      data: { country: 'NL', size: 405, cost: 5.95 },
    });
    expect(prismaMock.shippingCostNew.create).toHaveBeenCalledWith({
      data: { country: 'NL', size: 1000, cost: 7.9 },
    });
    // ...and the readers' caches are dropped on the way out.
    expect(cacheMock.del).toHaveBeenCalledWith('shipping_costs_NL_80');
    expect(cacheMock.del).toHaveBeenCalledWith('shipping_costs_NL_405');
    expect(cacheMock.del).toHaveBeenCalledWith('shipping_costs_NL_1000');
    expect(cacheMock.del).toHaveBeenCalledWith('shipping_info_by_country_v4');
  });

  it('leaves the stored rate alone when a size gets no quote', async () => {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders/calculate`,
        response: () => jsonResponse({ message: 'nope' }, { status: 422 }),
      },
    ]);
    await peb.calculateShippingCosts(['DE']);
    expect(prismaMock.shippingCostNew.update).not.toHaveBeenCalled();
    expect(prismaMock.shippingCostNew.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// createOrderItem — Print&Bind article payload for game cards
// ---------------------------------------------------------------------------
describe('createOrderItem', () => {
  const baseItem = () => ({
    type: 'physical',
    amount: 2,
    paymentHasPlaylistId: 55,
  });

  it('builds the full losbladig 60×60 article payload', async () => {
    const item = await (peb as any).createOrderItem(
      100,
      'https://api.qrsong.io/public/pdf/file.pdf',
      baseItem(),
      null
    );
    expect(item).toEqual({
      type: 'physical',
      amount: 2, // playlistItem null → keeps original amount
      product: 'losbladig',
      number: 1,
      copies: 200, // 100 tracks × 2 sides
      color: 'all',
      size: 'custom',
      printside: 'double',
      finishing: 'loose',
      finishing2: 'none',
      finishing_extra: 'none',
      accessory_item: 'none',
      papertype: 'card',
      size_custom_width: 60,
      size_custom_height: 60,
      // What Print&Bind applied to our v1 orders: borderless custom size,
      // standard (free) file check.
      borderless: true,
      check_doc: false,
      add_file_method: 'url',
      file_overwrite: true,
      file_url: 'https://api.qrsong.io/public/pdf/file.pdf',
      comment:
        'Batch nummer op de kaartjes (rechts onderin op kant met titel/artiest/jaar) moet #55 zijn',
    });
  });

  it('adds 2 pages for the how-to card and caps copies at the physical card limit', async () => {
    const withHowTo = await (peb as any).createOrderItem(
      100,
      'u',
      { ...baseItem(), addHowToCard: true },
      null
    );
    expect(withHowTo.copies).toBe(202);

    // A track count inside the cap is passed straight through: 2 pages per
    // card. This is the case that regressed when the cap was raised — the
    // ceiling used to be a hardcoded 2000 (the old 1000-card limit expressed
    // in pages), which silently halved any order above 1000 cards.
    const inRange = await (peb as any).createOrderItem(1500, 'u', baseItem(), null);
    expect(inRange.copies).toBe(3000);

    // Only a genuinely over-cap count is clamped, and the ceiling tracks
    // MAX_CARDS_PHYSICAL rather than a literal.
    const capped = await (peb as any).createOrderItem(
      MAX_CARDS_PHYSICAL + 500,
      'u',
      baseItem(),
      null
    );
    expect(capped.copies).toBe(MAX_CARDS_PHYSICAL * 2 + 2);
  });

  it('uses amount 1 and an indexed batch number per playlist item', async () => {
    const item = await (peb as any).createOrderItem(100, 'u', baseItem(), {
      index: 3,
    });
    expect(item.amount).toBe(1);
    expect(item.comment).toContain('#55-3');
  });

  it('switches to A4 sheets: 12 cards per sheet, double-sided', async () => {
    const item = await (peb as any).createOrderItem(
      100,
      'u',
      { ...baseItem(), subType: 'sheets' },
      null
    );
    expect(item.copies).toBe(18); // ceil(100/12)=9 sheets × 2 sides
    expect(item.size).toBe('a4');
    expect(item.size_custom_width).toBeUndefined();
    expect(item.size_custom_height).toBeUndefined();
    // A4 sheets were never borderless at Print&Bind
    expect(item.borderless).toBe(false);
    expect(item.comment).toContain('door de klant zelf uitgeknipt');
  });

  it('attaches the box packaging accessory when boxEnabled', async () => {
    const item = await (peb as any).createOrderItem(
      100,
      'u',
      { ...baseItem(), boxEnabled: true },
      null
    );
    expect(item.accessory_group).toBe('packaging');
    expect(item.accessory_item).toBe('box_qrsong');
  });

  it('returns digital items unchanged', async () => {
    const digital = { type: 'digital', amount: 1, productType: 'cards' };
    expect(await (peb as any).createOrderItem(100, '', digital, null)).toBe(
      digital
    );
  });
});

// ---------------------------------------------------------------------------
// describeArticle / box article builders
// ---------------------------------------------------------------------------
describe('describeArticle', () => {
  it('labels game card articles with their batch number', () => {
    expect(
      (peb as any).describeArticle({
        type: 'physical',
        product: 'losbladig',
        comment: 'Batch nummer ... moet #55-2 zijn',
      })
    ).toBe('game cards (Batch #55-2)');
  });

  it('labels werkblad articles without packaging as insert cards', () => {
    expect(
      (peb as any).describeArticle({
        type: 'physical',
        product: 'werkblad',
        copies: '8',
      })
    ).toBe('insert cards (8 pages)');
  });

  it('falls back to the raw type for non-physical articles', () => {
    expect((peb as any).describeArticle({ type: 'digital' })).toBe(
      'article (digital)'
    );
  });
});

describe('box order article builders', () => {
  it('createBoxOrderCardItem builds a 120×120 werkblad article with packaging accessory', () => {
    const item = (peb as any).createBoxOrderCardItem(
      'https://x/box.pdf',
      { name: 'Hits' },
      6
    );
    expect(item).toEqual({
      type: 'physical',
      amount: 1,
      product: 'werkblad',
      number: 1,
      copies: 6,
      color: 'all',
      size: 'custom',
      printside: 'double',
      finishing: 'loose',
      finishing2: 'none',
      finishing_extra: 'none',
      papertype: 'card',
      size_custom_width: 120,
      size_custom_height: 120,
      borderless: true,
      check_doc: false,
      add_file_method: 'url',
      file_overwrite: true,
      file_url: 'https://x/box.pdf',
      accessory_group: 'packaging',
      accessory_item: 'box_qrsong',
      comment: 'Box insert for playlist Hits',
    });
  });

  it('createBoxOrderInsertItem builds the same article without the accessory', () => {
    const item = (peb as any).createBoxOrderInsertItem('https://x/i.pdf', 4, 'c');
    expect(item.accessory_group).toBeUndefined();
    expect(item.accessory_item).toBe('none');
    expect(item.copies).toBe(4);
    expect(item.size_custom_width).toBe(120);
    expect(item.borderless).toBe(true);
    expect(item.comment).toBe('c');
  });
});

// ---------------------------------------------------------------------------
// REST helpers: article mapping + tracking URLs
// ---------------------------------------------------------------------------
describe('toPbArticle', () => {
  it('strips internal fields, drops v1 article-level delivery/payment and types the values', () => {
    const article = (peb as any).toPbArticle({
      type: 'physical',
      amount: 2,
      product: 'losbladig',
      number: '1',
      copies: '200',
      size: 'custom',
      check_doc: 'standard',
      delivery_method: 'post',
      delivery_option: 'standard',
      payment_method: 'bundled',
      file_url: 'https://x/f.pdf',
    });
    expect(article).toEqual({
      product: 'losbladig',
      number: 1,
      copies: 200,
      size: 'custom',
      check_doc: false,
      borderless: true, // custom size defaults to borderless
      add_inserts: false,
      file_url: 'https://x/f.pdf',
    });
  });

  it('keeps an explicit borderless flag and only requests the paid check for check_doc true', () => {
    expect(
      (peb as any).toPbArticle({ size: 'a4', borderless: false, check_doc: true })
    ).toMatchObject({ borderless: false, check_doc: true });
    expect((peb as any).toPbArticle({ size: 'a4' }).borderless).toBe(false);
  });
});

describe('buildTrackingUrl', () => {
  it('rebuilds the PostNL URL for NL with the postal code spaced like Print&Bind did', () => {
    expect((peb as any).buildTrackingUrl('3STERY010751747', 'NL', '5651ez')).toBe(
      'https://jouw.postnl.nl/track-and-trace/3STERY010751747/NL/5651 EZ'
    );
    expect((peb as any).buildTrackingUrl('3S1', 'nl', '1234 AB')).toBe(
      'https://jouw.postnl.nl/track-and-trace/3S1/NL/1234 AB'
    );
  });

  it('uses the international tracking URL for other countries', () => {
    expect((peb as any).buildTrackingUrl('3STERY0193109', 'DE', '26441')).toBe(
      'https://www.internationalparceltracking.com/Main.aspx#/track/3STERY0193109/DE/26441'
    );
  });

  it('defaults to NL when the payment has no country', () => {
    expect((peb as any).buildTrackingUrl('3S1', null, null)).toBe(
      'https://jouw.postnl.nl/track-and-trace/3S1/NL/'
    );
  });
});

// ---------------------------------------------------------------------------
// processOrderRequest — Print&Bind order creation request shapes + price math
// ---------------------------------------------------------------------------
describe('processOrderRequest', () => {
  const customerNL = {
    fullname: 'Jane Buyer',
    email: 'jane@example.com',
    address: 'Mainstreet',
    housenumber: '12',
    zipcode: '1234AB',
    city: 'Amsterdam',
    countrycode: 'NL',
  };

  /** Internal article as produced by createOrderItem. */
  function physicalItem(): any {
    return {
      type: 'physical',
      amount: 1,
      product: 'losbladig',
      number: 1,
      copies: 200,
      color: 'all',
      size: 'custom',
      printside: 'double',
      finishing: 'loose',
      finishing2: 'none',
      finishing_extra: 'none',
      accessory_item: 'none',
      papertype: 'card',
      size_custom_width: 60,
      size_custom_height: 60,
      borderless: true,
      check_doc: false,
      add_file_method: 'url',
      file_overwrite: true,
      file_url: 'https://api.qrsong.io/public/pdf/file.pdf',
      comment: 'Batch nummer ... moet #55 zijn',
    };
  }

  /** The REST article payload expected for physicalItem(). */
  function expectedArticle(): any {
    const { type: _t, amount: _a, ...rest } = physicalItem();
    return { ...rest, add_inserts: false };
  }

  /** OrderResource as Print&Bind returns it from POST /orders. */
  function orderResource(overrides: any = {}): any {
    return {
      id: 7989,
      reference: 'pay_1-abc',
      status: 'In opdracht',
      sub_status: [],
      production_method: 'standard',
      payment_method: 'bundled',
      // articles 12.05 + delivery/handling 7.95
      amount: 20,
      amount_tax_reduced: 0,
      amount_tax_standard: 4.2,
      delivery_at: null,
      delivery_method: 'mailbox',
      delivery_option: null,
      anonymous: true,
      tracktrace: [],
      articles: [
        {
          id: 1,
          product: 'losbladig',
          amount: 12.05,
          number: 1,
          copies: 200,
          status: 'Created',
        },
      ],
      ...overrides,
    };
  }

  function orderRoutes(order: any = orderResource()) {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders`,
        response: () => jsonResponse({ data: order }),
      },
      {
        method: 'POST',
        url: `${PB}/orders/calculate`,
        response: () =>
          jsonResponse({ data: { ...order, id: null, status: 'Aangemaakt' } }),
      },
    ]);
  }

  /** Calls to exactly POST {PB}/orders (not /orders/calculate). */
  function placeOrderCalls(): any[][] {
    return sentRequests('POST', '/orders').filter(
      ([u]) => String(u) === `${PB}/orders`
    );
  }

  it('places the order with a single POST /orders carrying address, delivery and articles (NL)', async () => {
    orderRoutes();
    const result = await (peb as any).processOrderRequest(
      [physicalItem()],
      customerNL,
      { logging: true, reference: 'pay_1' }
    );

    const [orderCall] = placeOrderCalls();
    expect(orderCall[1].headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    expect(body(orderCall)).toEqual({
      contact: 'Jane Buyer',
      street: 'Mainstreet',
      number: '12',
      postalcode: '1234AB',
      city: 'Amsterdam',
      country: 'NL',
      email: 'jane@example.com',
      delivery_method: 'post', // NL ships via post
      production_method: 'standard',
      anonymous: true,
      reference: expect.stringMatching(/^pay_1-[0-9a-z]+$/),
      articles: [expectedArticle()],
    });

    // --- price math (taxModifier 1.21) ---
    // product ex VAT: 28 / 1.21 = 23.14 · delivery+handling: 20 − 12.05 = 7.95
    // total = (23.14 + 7.95) × 1.21 = 37.62 · shipping = 7.95 × 1.21 = 9.62
    // price = 23.14 × 1.21 = 28.00 · payment = 9.62
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      orderId: '7989',
      total: 37.62,
      shipping: 9.62,
      handling: 0,
      taxRateShipping: 21,
      taxRate: 21,
      price: 28,
      payment: 9.62,
      // Print&Bind's own order amount ex VAT, as it answered
      supplierAmount: 20,
    });
    expect(result.apiCalls).toHaveLength(1);
    expect(result.apiCalls[0]).toMatchObject({
      method: 'POST',
      url: `${PB}/orders`,
      statusCode: 200,
    });
    expect(result.apiCalls[0].body.articles).toHaveLength(1);
    // Results are never cached: every call places an order
    expect(
      cacheMock.set.mock.calls.filter(([k]: any[]) =>
        String(k).startsWith('order_request_')
      )
    ).toHaveLength(0);
  });

  it('sends a business order\'s company in its own field, contact unchanged', async () => {
    orderRoutes();
    await (peb as any).processOrderRequest(
      [physicalItem()],
      {
        ...customerNL,
        company: 'Muster Maschinenbau und Anlagentechnik GmbH',
        countrycode: 'DE',
      },
      {}
    );

    const [orderCall] = placeOrderCalls();
    expect(body(orderCall)).toMatchObject({
      contact: 'Jane Buyer',
      company: 'Muster Maschinenbau und Anlagentech', // the schema's 35
      country: 'DE',
    });
  });

  it('uses international delivery and fast production for non-EU express orders', async () => {
    dataMock.getTaxRate.mockImplementation(async (c: string) =>
      c === 'NL' ? 21 : 0
    );
    orderRoutes();
    const result = await (peb as any).processOrderRequest(
      [physicalItem()],
      { ...customerNL, countrycode: 'US' },
      { fast: true }
    );

    const [orderCall] = placeOrderCalls();
    expect(body(orderCall)).toMatchObject({
      country: 'US',
      delivery_method: 'international',
      production_method: 'fast',
    });
    expect(body(orderCall).reference).toBeUndefined();

    // taxRate 0 → product 28.00, delivery+handling 7.95
    expect(result.data).toEqual({
      orderId: '7989',
      total: 35.95,
      shipping: 7.95,
      handling: 0,
      taxRateShipping: 0,
      taxRate: 0,
      price: 28,
      payment: 7.95,
      supplierAmount: 20,
    });
  });

  it('puts the packing comment on the order and keeps the batch comment on the article', async () => {
    orderRoutes();
    await (peb as any).processOrderRequest([physicalItem()], customerNL, {
      orderComment:
        'LET OP: Deze order moet verpakt worden met in totaal 2 QRSong! dozen',
    });
    const [orderCall] = placeOrderCalls();
    expect(body(orderCall).comment).toBe(
      'LET OP: Deze order moet verpakt worden met in totaal 2 QRSong! dozen'
    );
    expect(body(orderCall).articles[0].comment).toBe(
      'Batch nummer ... moet #55 zijn'
    );
  });

  it('maps v1-style article fields to the REST payload', async () => {
    orderRoutes();
    const legacy: any = {
      ...physicalItem(),
      number: '1',
      copies: '200',
      check_doc: 'standard',
      delivery_method: 'post',
      delivery_option: 'standard',
      payment_method: 'bundled',
    };
    delete legacy.borderless;
    const sheets = { ...physicalItem(), size: 'a4', borderless: false };

    await (peb as any).processOrderRequest([legacy, sheets], customerNL, {});

    const [orderCall] = placeOrderCalls();
    const [first, second] = body(orderCall).articles;
    expect(first).toEqual(expectedArticle());
    expect(second).toMatchObject({ size: 'a4', borderless: false });
  });

  it('totals digital items from the calculated price without any HTTP calls', async () => {
    const result = await (peb as any).processOrderRequest(
      [
        {
          type: 'digital',
          productType: 'cards',
          numberOfTracks: 100,
          amount: 2,
          playlistId: 'pl1',
        },
      ],
      customerNL,
      {}
    );
    expect(fetchMock).not.toHaveBeenCalled();
    // itemPrice = 13 (100 digital cards) × 2 = 26 · ex VAT = 26 / 1.21 = 21.49
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      orderId: null,
      total: 26,
      shipping: 0,
      handling: 0,
      taxRateShipping: 21,
      taxRate: 21,
      price: 21.49,
      payment: 0,
      // nothing goes to Print&Bind
      supplierAmount: 0,
    });
  });

  it('uses the item price directly for digital giftcards', async () => {
    const result = await (peb as any).processOrderRequest(
      [
        {
          type: 'digital',
          productType: 'giftcard',
          numberOfTracks: 0,
          amount: 1,
          price: 25,
          playlistId: null,
        },
      ],
      customerNL,
      {}
    );
    expect(result.data.total).toBe(25);
    expect(result.data.price).toBe(20.66);
  });

  it('reports the validation errors when Print&Bind rejects the order (422)', async () => {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders`,
        response: () =>
          jsonResponse(
            {
              message: 'copies (and 1 more error)',
              errors: [
                ['copies', "112 pagina's te weinig opgegeven"],
                ['accessory_item', 'this field is required'],
              ],
            },
            { status: 422 }
          ),
      },
    ]);
    const result = await (peb as any).processOrderRequest(
      [physicalItem()],
      customerNL,
      {}
    );
    expect(result.success).toBe(false);
    expect(result.data).toEqual({});
    expect(result.error).toContain('HTTP 422');
    expect(result.error).toContain("copies: 112 pagina's te weinig opgegeven");
    expect(result.error).toContain('accessory_item: this field is required');
    expect(result.apiCalls).toHaveLength(1);
    expect(result.apiCalls[0].statusCode).toBe(422);
  });

  it('fails when Print&Bind answers without an order id', async () => {
    orderRoutes(orderResource({ id: null }));
    const result = await (peb as any).processOrderRequest(
      [physicalItem()],
      customerNL,
      {}
    );
    expect(result.success).toBe(false);
    expect(result.error).toBe('Print&Bind returned no order id');
  });

  it('prices a dry run through /orders/calculate without placing anything', async () => {
    orderRoutes();
    const result = await (peb as any).processOrderRequest(
      [physicalItem()],
      customerNL,
      { dryRun: true }
    );
    expect(sentRequests('POST', '/orders/calculate')).toHaveLength(1);
    expect(placeOrderCalls()).toHaveLength(0);
    expect(result.success).toBe(true);
    expect(result.data.orderId).toBeNull();
    expect(result.data.shipping).toBe(9.62);
  });

  it('refuses to place orders on the live API outside production and only calculates', async () => {
    process.env['PRINTENBIND_API_URL'] = PB_LIVE;
    try {
      routeFetch([
        {
          method: 'POST',
          url: `${PB_LIVE}/orders/calculate`,
          response: () =>
            jsonResponse({ data: { ...orderResource(), id: null } }),
        },
      ]);
      const result = await (peb as any).processOrderRequest(
        [physicalItem()],
        customerNL,
        {}
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('outside production');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0][0])).toBe(
        `${PB_LIVE}/orders/calculate`
      );
    } finally {
      process.env['PRINTENBIND_API_URL'] = PB;
    }
  });
});

// ---------------------------------------------------------------------------
// updateProductionMethod
// ---------------------------------------------------------------------------
describe('updateProductionMethod', () => {
  it('cannot change a placed order: alerts an admin via Pushover and reports failure', async () => {
    const result = await peb.updateProductionMethod('42', 'fast');
    expect(result.success).toBe(false);
    expect(result.error).toContain('not supported');
    expect(fetchMock).not.toHaveBeenCalled();

    const pushes = outbound.calls('PushoverClient', 'sendMessage');
    expect(pushes).toHaveLength(1);
    expect(pushes[0].args[0].message).toContain('order 42');
    expect(pushes[0].args[0].message).toContain("'fast'");
    // forced, so the alert also fires outside production
    expect(pushes[0].args[2]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// checkDeliveryForOrder
// ---------------------------------------------------------------------------
describe('checkDeliveryForOrder', () => {
  const shippedOrder = {
    id: 42,
    status: 'Verzonden',
    delivery_method: 'mailbox',
    amount: 8.9,
    tracktrace: ['3STERY010751747'],
  };

  it('maps the order into the shipment-check row with a rebuilt tracking URL', async () => {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/42`,
        response: () => jsonResponse({ data: shippedOrder }),
      },
    ]);
    prismaMock.payment.findFirst.mockResolvedValue({
      countrycode: 'NL',
      zipcode: '5651EZ',
    });
    expect(await peb.checkDeliveryForOrder('42')).toEqual({
      printApiOrderId: '42',
      deliveryStatus: 'ok',
      deliveryError: null,
      deliveryMethod: 'mailbox',
      amount: 8.9,
      trackingUrl:
        'https://jouw.postnl.nl/track-and-trace/3STERY010751747/NL/5651 EZ',
    });
    const [call] = sentRequests('GET', '/orders/42');
    expect(call[1].headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('builds the international tracking URL for destinations outside NL', async () => {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/42`,
        response: () =>
          jsonResponse({
            data: {
              ...shippedOrder,
              delivery_method: 'international',
              tracktrace: ['3STERY0193109'],
            },
          }),
      },
    ]);
    prismaMock.payment.findFirst.mockResolvedValue({
      countrycode: 'DE',
      zipcode: '26441',
    });
    const r = await peb.checkDeliveryForOrder('42');
    expect(r.trackingUrl).toBe(
      'https://www.internationalparceltracking.com/Main.aspx#/track/3STERY0193109/DE/26441'
    );
  });

  it('has no tracking URL yet while the order has not shipped', async () => {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/42`,
        response: () =>
          jsonResponse({
            data: { ...shippedOrder, status: 'In productie', tracktrace: [] },
          }),
      },
    ]);
    prismaMock.payment.findFirst.mockResolvedValue({
      countrycode: 'NL',
      zipcode: '1234AB',
    });
    const r = await peb.checkDeliveryForOrder('42');
    expect(r.deliveryStatus).toBe('ok');
    expect(r.trackingUrl).toBeNull();
  });

  it('reports missing when the order carries no delivery data', async () => {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/42`,
        response: () =>
          jsonResponse({
            data: {
              id: 42,
              status: 'Aangemaakt',
              delivery_method: null,
              tracktrace: [],
            },
          }),
      },
    ]);
    const r = await peb.checkDeliveryForOrder('42');
    expect(r.deliveryStatus).toBe('missing');
    expect(r.deliveryError).toBe('No delivery data found');
  });

  it('reports error with the HTTP status on a non-OK response', async () => {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/42`,
        response: () =>
          new Response('x', { status: 500, statusText: 'Internal Server Error' }),
      },
    ]);
    const r = await peb.checkDeliveryForOrder('42');
    expect(r.deliveryStatus).toBe('error');
    expect(r.deliveryError).toContain('HTTP 500 Internal Server Error');
  });

  it('reports error with the exception message when fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('DNS fail'));
    const r = await peb.checkDeliveryForOrder('42');
    expect(r.deliveryStatus).toBe('error');
    expect(r.deliveryError).toBe('DNS fail');
  });
});

// ---------------------------------------------------------------------------
// getInvoice
// ---------------------------------------------------------------------------
describe('getInvoice', () => {
  it('returns the invoice path when the PDF exists', async () => {
    const dir = path.join(process.env['PRIVATE_DIR']!, 'invoice');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'pb-test-invoice.pdf');
    fs.writeFileSync(file, '%PDF-1.4');
    expect(await peb.getInvoice('pb-test-invoice')).toBe(file);
  });

  it('throws "Invoice not found" when the PDF is missing', async () => {
    await expect(peb.getInvoice('pb-test-nope')).rejects.toThrow(
      'Invoice not found'
    );
  });
});

// ---------------------------------------------------------------------------
// getSubmittedOrders
// ---------------------------------------------------------------------------
describe('getSubmittedOrders', () => {
  it('lists submitted payments and strips the tracking link from the row', async () => {
    const created = new Date('2026-06-01T10:00:00Z');
    prismaMock.payment.findMany.mockResolvedValue([
      {
        paymentId: 'pay_1',
        printApiOrderId: '7989',
        fullname: 'Jane',
        email: 'j@x.nl',
        countrycode: 'NL',
        printApiTrackingLink: 'https://track.example/1',
        createdAt: created,
      },
    ]);
    const rows = await peb.getSubmittedOrders();
    expect(prismaMock.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { printApiStatus: 'Submitted', printApiOrderId: { notIn: [''] } },
        orderBy: { createdAt: 'desc' },
      })
    );
    expect(rows).toEqual([
      {
        paymentId: 'pay_1',
        printApiOrderId: '7989',
        fullname: 'Jane',
        email: 'j@x.nl',
        countrycode: 'NL',
        createdAt: created,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// handleTrackingMails
// ---------------------------------------------------------------------------
describe('handleTrackingMails', () => {
  const orderRow = {
    id: 1,
    paymentId: 'pay_1',
    printApiOrderId: '7989',
    fullname: 'Jane',
    email: 'j@x.nl',
    createdAt: new Date(),
  };
  const payment = {
    id: 1,
    paymentId: 'pay_1',
    printApiTrackingLink: 'old-link',
    countrycode: 'NL',
    zipcode: '1234 AB',
  };

  function orderWithStatus(
    status: string,
    tracktrace: string[] = ['3STERY0000001']
  ) {
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/7989`,
        response: () =>
          jsonResponse({ data: { id: 7989, status, tracktrace } }),
      },
    ]);
  }

  it('marks shipped orders, stores the rebuilt tracking link, mails it, and creates a shipment', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    prismaMock.payment.update.mockResolvedValue({});
    orderWithStatus('Verzonden');

    await peb.handleTrackingMails();

    const trackingLink =
      'https://jouw.postnl.nl/track-and-trace/3STERY0000001/NL/1234 AB';
    expect(prismaMock.payment.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        printApiShipped: true,
        printApiShippedAt: expect.any(Date),
        printApiStatus: 'Shipped',
        printApiTrackingLink: trackingLink,
      },
    });
    const mails = outbound.calls('Mail', 'sendTrackingEmail');
    expect(mails).toHaveLength(1);
    expect(mails[0].args).toEqual([payment, trackingLink, '']);
    expect(shippingMock.createShipment).toHaveBeenCalledWith('pay_1');
  });

  it('treats delivered orders as shipped when the shipped window was missed', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    prismaMock.payment.update.mockResolvedValue({});
    orderWithStatus('Afgeleverd');

    await peb.handleTrackingMails();

    expect(prismaMock.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ printApiStatus: 'Shipped' }),
      })
    );
    expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(1);
  });

  it.each(['Afgeleverd', 'Afgehaald'])(
    'closes old %s orders without mailing the customer, queueing the box mail or creating a shipment',
    async (status) => {
      const oldOrderRow = {
        ...orderRow,
        createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      };
      prismaMock.payment.findMany.mockResolvedValue([oldOrderRow]);
      prismaMock.payment.findUnique.mockResolvedValue(payment);
      prismaMock.payment.update.mockResolvedValue({});
      orderWithStatus(status);

      await peb.handleTrackingMails();

      expect(prismaMock.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            printApiShipped: true,
            printApiStatus: 'Shipped',
            boxInstructionsMailSent: true,
          }),
        })
      );
      expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(0);
      expect(shippingMock.createShipment).not.toHaveBeenCalled();
    }
  );

  it('still mails old orders that Print&Bind reports as Verzonden', async () => {
    prismaMock.payment.findMany.mockResolvedValue([
      { ...orderRow, createdAt: new Date('2025-06-01') },
    ]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    prismaMock.payment.update.mockResolvedValue({});
    orderWithStatus('Verzonden');

    await peb.handleTrackingMails();

    expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(1);
  });

  it('falls back to the stored tracking link when no tracking code is available yet', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    prismaMock.payment.update.mockResolvedValue({});
    orderWithStatus('Verzonden', []);

    await peb.handleTrackingMails();

    expect(prismaMock.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ printApiTrackingLink: 'old-link' }),
      })
    );
    expect(outbound.calls('Mail', 'sendTrackingEmail')[0].args[1]).toBe(
      'old-link'
    );
  });

  it('leaves orders untouched while Print&Bind has not shipped them', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    orderWithStatus('In productie', []);

    await peb.handleTrackingMails();

    expect(prismaMock.payment.update).not.toHaveBeenCalled();
    expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(0);
  });

  it('records an order Print&Bind has on Wachten once, with its sub status, and alerts', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue({
      ...payment,
      orderId: '100009123',
      printApiOrderId: '7989',
      sentToPrinterAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      printApiWaitingAt: null,
      printApiWaitingDetail: null,
    });
    prismaMock.payment.updateMany.mockResolvedValue({ count: 1 });
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/7989`,
        response: () =>
          jsonResponse({
            data: {
              id: 7989,
              status: 'Wachten',
              sub_status: ['Verwerkingscontrole', 'Bestanden'],
              tracktrace: [],
            },
          }),
      },
    ]);

    await peb.handleTrackingMails();

    expect(prismaMock.payment.updateMany).toHaveBeenCalledWith({
      where: { id: 1, printApiWaitingAt: null },
      data: {
        printApiWaitingAt: expect.any(Date),
        printApiWaitingDetail: 'Verwerkingscontrole, Bestanden',
      },
    });
    const pushes = outbound.calls('PushoverClient', 'sendMessage');
    expect(pushes).toHaveLength(1);
    expect(pushes[0].args[0].message).toContain('100009123');
    expect(prismaMock.payment.update).not.toHaveBeenCalled();
    expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(0);
  });

  it('skips orders whose status lookup fails', async () => {
    prismaMock.payment.findMany.mockResolvedValue([orderRow]);
    prismaMock.payment.findUnique.mockResolvedValue(payment);
    routeFetch([
      {
        method: 'GET',
        url: `${PB}/orders/7989`,
        response: () => jsonResponse({ message: 'Server Error' }, { status: 500 }),
      },
    ]);

    await peb.handleTrackingMails();

    expect(prismaMock.payment.update).not.toHaveBeenCalled();
    expect(outbound.calls('Mail', 'sendTrackingEmail')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// handleBoxInstructionMails
// ---------------------------------------------------------------------------
describe('handleBoxInstructionMails', () => {
  it('flags the payment before sending the gift box instructions email', async () => {
    const payment = { id: 5, orderId: 'QR1', email: 'j@x.nl' };
    prismaMock.payment.findMany.mockResolvedValue([payment]);
    prismaMock.payment.update.mockResolvedValue({});

    await peb.handleBoxInstructionMails();

    expect(prismaMock.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'paid',
          printApiShipped: true,
          boxInstructionsMailSent: false,
          PaymentHasPlaylist: {
            some: { boxEnabled: true, boxQuantity: { gt: 0 } },
          },
        }),
      })
    );
    expect(prismaMock.payment.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { boxInstructionsMailSent: true },
    });
    const mails = outbound.calls('Mail', 'sendBoxInstructionsEmail');
    expect(mails).toHaveLength(1);
    expect(mails[0].args).toEqual([payment]);
  });

  it('sends nothing when no eligible payments exist', async () => {
    prismaMock.payment.findMany.mockResolvedValue([]);
    await peb.handleBoxInstructionMails();
    expect(prismaMock.payment.update).not.toHaveBeenCalled();
    expect(outbound.calls('Mail', 'sendBoxInstructionsEmail')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// createOrder — end-to-end article building (backward-compatible path)
// ---------------------------------------------------------------------------
describe('createOrder', () => {
  const payment = {
    id: 9,
    paymentId: 'pay_9',
    fullname: 'Jane Buyer',
    email: 'jane@example.com',
    address: 'Mainstreet',
    housenumber: '12',
    zipcode: '1234AB',
    city: 'Amsterdam',
    countrycode: 'NL',
    fast: false,
    totalPrice: 60,
  };

  function playlistsFor(playlist: any = {}) {
    return [
      {
        filename: 'qr_test.pdf',
        playlist: {
          paymentHasPlaylistId: 55,
          numberOfTracks: 100,
          amount: 1,
          name: 'Hits',
          boxEnabled: false,
          boxQuantity: 0,
          boxFilename: null,
          ...playlist,
        },
      },
    ];
  }

  const placedOrder = {
    id: 7989,
    status: 'In opdracht',
    amount: 20,
    amount_tax_standard: 4.2,
    tracktrace: [],
    articles: [{ product: 'losbladig', amount: 12.05 }],
  };

  function placedRoutes() {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders`,
        response: () => jsonResponse({ data: placedOrder }),
      },
      {
        method: 'GET',
        url: `${PB}/orders/7989`,
        response: () => jsonResponse({ data: placedOrder }),
      },
    ]);
  }

  beforeEach(() => {
    prismaMock.paymentHasPlaylistItem.findMany.mockResolvedValue([]);
    prismaMock.paymentHasPlaylist.findMany.mockResolvedValue([]);
    prismaMock.payment.update.mockResolvedValue({});
  });

  it('builds the game card article from the playlist and places the order', async () => {
    placedRoutes();

    const result = await peb.createOrder(payment, playlistsFor(), 'cards');

    const [orderCall] = sentRequests('POST', '/orders');
    const orderBody = body(orderCall);
    expect(orderBody).toMatchObject({
      contact: 'Jane Buyer',
      street: 'Mainstreet',
      number: '12',
      postalcode: '1234AB',
      city: 'Amsterdam',
      country: 'NL',
      email: 'jane@example.com',
      delivery_method: 'post',
      production_method: 'standard',
      anonymous: true,
    });
    expect(orderBody.reference).toMatch(/^pay_9-[0-9a-z]+$/);
    expect(orderBody.comment).toBeUndefined();
    expect(orderBody.articles).toEqual([
      {
        product: 'losbladig',
        number: 1,
        copies: 200,
        color: 'all',
        size: 'custom',
        printside: 'double',
        finishing: 'loose',
        finishing2: 'none',
        finishing_extra: 'none',
        accessory_item: 'none',
        papertype: 'card',
        size_custom_width: 60,
        size_custom_height: 60,
        borderless: true,
        check_doc: false,
        add_file_method: 'url',
        file_overwrite: true,
        file_url: `${process.env['API_URI']}/public/pdf/qr_test.pdf`,
        comment:
          'Batch nummer op de kaartjes (rechts onderin op kant met titel/artiest/jaar) moet #55 zijn',
        add_inserts: false,
      },
    ]);

    expect(result.success).toBe(true);
    expect(result.response.id).toBe('7989');
    expect(result.response.apiCalls).toHaveLength(1);

    // setPaymentInfo is fire-and-forget — let it settle, then verify the
    // profit bookkeeping: 60/1.21=49.59 ex VAT − 20.00 print cost − 0 boxes.
    await new Promise((resolve) => setImmediate(resolve));
    expect(prismaMock.payment.update).toHaveBeenCalledWith({
      where: { paymentId: 'pay_9' },
      data: {
        printApiPrice: 20,
        printApiPriceInclVat: 24.2,
        totalPriceWithoutTax: 49.59,
        profit: 29.59,
        printApiStatus: 'Submitted',
      },
    });
  });

  it('books a reverse-charge order ex VAT at the 0% it was charged, not the country rate', async () => {
    placedRoutes();
    dataMock.getTaxRate.mockImplementation(async (c: string) =>
      c === 'DE' ? 19 : 21
    );

    await peb.createOrder(
      { ...payment, countrycode: 'DE', taxRate: 0, totalPrice: 42.02 },
      playlistsFor(),
      'cards'
    );

    // 42.02 is all turnover: backing 19% out of it booked 35.31 (order
    // 100009253). Profit = 42.02 − 20.00 print cost.
    await new Promise((resolve) => setImmediate(resolve));
    expect(prismaMock.payment.update).toHaveBeenCalledWith({
      where: { paymentId: 'pay_9' },
      data: {
        printApiPrice: 20,
        printApiPriceInclVat: 24.2,
        totalPriceWithoutTax: 42.02,
        profit: 22.02,
        printApiStatus: 'Submitted',
      },
    });
  });

  it('sends express orders as fast production and adds the box article plus packing comment', async () => {
    placedRoutes();

    const result = await peb.createOrder(
      { ...payment, fast: true },
      playlistsFor({ boxEnabled: true, boxQuantity: 2, boxFilename: 'box.pdf' }),
      'cards'
    );

    const orderBody = body(sentRequests('POST', '/orders')[0]);
    expect(orderBody.production_method).toBe('fast');
    expect(orderBody.comment).toBe(
      'LET OP: Deze order moet verpakt worden met in totaal 2 QRSong! dozen'
    );
    expect(orderBody.articles).toHaveLength(2);
    expect(orderBody.articles[0]).toMatchObject({
      product: 'losbladig',
      accessory_group: 'packaging',
      accessory_item: 'box_qrsong',
    });
    // countPDFPages mock → 2 pages of 120×120 insert cards, no accessory
    expect(orderBody.articles[1]).toMatchObject({
      product: 'werkblad',
      copies: 2,
      size_custom_width: 120,
      borderless: true,
      accessory_item: 'none',
    });
    expect(result.success).toBe(true);
  });

  it('reports failure and stores no payment info when Print&Bind rejects the order', async () => {
    routeFetch([
      {
        method: 'POST',
        url: `${PB}/orders`,
        response: () =>
          jsonResponse(
            { message: 'contact (and 1 more error)', errors: { contact: ['required'] } },
            { status: 422 }
          ),
      },
    ]);

    const result = await peb.createOrder(payment, playlistsFor(), 'cards');

    expect(result.success).toBe(false);
    expect(result.response.error).toContain('HTTP 422');
    expect(result.response.error).toContain('contact: required');
    expect(result.response.apiCalls).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(prismaMock.payment.update).not.toHaveBeenCalled();
  });
});
