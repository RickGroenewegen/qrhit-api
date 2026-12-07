import { describe, it, expect } from 'vitest';
import { looseInlayRefusal, missingShipTo, type LooseInlayState } from '../../src/looseInlay';

// Jasmin Kisch, 100010726, line 11983 "QRSong! Balkan": digital, 275 cards; three gift boxes bought afterwards
// through a payment link, the three inlays printed on their own (2026-12-07). The address is made up.
const state = (extra: Partial<LooseInlayState> = {}): LooseInlayState => ({
  orderId: '100010726',
  status: 'paid',
  lineType: 'digital',
  playlistType: 'cards',
  boxFilename: 'box_tr_test_11983.pdf',
  pdfPages: 6,
  shipTo: {
    fullname: 'Erika Mustermann',
    email: 'erika@example.com',
    address: 'Musterstraße',
    housenumber: '1a',
    zipcode: '80331',
    city: 'München',
    countrycode: 'DE',
  },
  earlierOrder: null,
  again: false,
  ...extra,
});

describe('inlay-order: when the inlays of a line may be ordered on their own', () => {
  it('lets a paid digital line with an inlay PDF and a full address through', () => {
    expect(looseInlayRefusal(state())).toBeNull();
  });

  it('refuses an unpaid order and gift cards', () => {
    expect(looseInlayRefusal(state({ status: 'open' }))).toMatch(/100010726 is not paid \(open\)/);
    expect(looseInlayRefusal(state({ playlistType: 'giftcard' }))).toMatch(/gift card/);
  });

  it('refuses printed lines: their inlay goes with the print run', () => {
    expect(looseInlayRefusal(state({ lineType: 'physical' }))).toMatch(/physical: .*Send inlay only/);
    expect(looseInlayRefusal(state({ lineType: 'sheets' }))).toMatch(/sheets: /);
  });

  it('refuses a line without a usable inlay PDF', () => {
    expect(looseInlayRefusal(state({ boxFilename: null }))).toMatch(/no inlay PDF yet/);
    expect(looseInlayRefusal(state({ pdfPages: null }))).toMatch(/not on the server/);
    expect(looseInlayRefusal(state({ pdfPages: 0 }))).toMatch(/0 page\(s\)/);
    expect(looseInlayRefusal(state({ pdfPages: 5 }))).toMatch(/5 page\(s\): .*front and a back/);
  });

  it('refuses an order without a complete shipping address (a digital order has none at checkout)', () => {
    const none = { fullname: 'Erika Mustermann', email: 'erika@example.com', countrycode: 'DE', address: null, housenumber: null, zipcode: null, city: null };
    expect(looseInlayRefusal(state({ shipTo: none }))).toMatch(/empty: address, housenumber, zipcode, city/);
    expect(looseInlayRefusal(state({ shipTo: { ...state().shipTo, zipcode: '  ' } }))).toMatch(/empty: zipcode/);
  });

  it('refuses a second order for the same line unless asked', () => {
    expect(looseInlayRefusal(state({ earlierOrder: '1563999' }))).toMatch(/already ordered at Print&Bind \(1563999\)/);
    expect(looseInlayRefusal(state({ earlierOrder: '1563999', again: true }))).toBeNull();
  });
});

describe('missingShipTo', () => {
  it('lists the empty fields in a fixed order', () => {
    expect(missingShipTo({})).toEqual(['fullname', 'email', 'address', 'housenumber', 'zipcode', 'city', 'countrycode']);
    expect(missingShipTo(state().shipTo)).toEqual([]);
  });
});
