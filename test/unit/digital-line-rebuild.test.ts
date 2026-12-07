import { describe, it, expect } from 'vitest';
import { digitalRebuildRefusal, type DigitalLineState } from '../../src/digitalLineRebuild';

// Angela Heisterkamp, 100010088, line 11222 "Unsere Lieblingslieder": digital, 202 stored tracks, her own Spotify
// playlist deleted after ordering, so the order's regenerate stops at "playlistNotFound" (2026-12-07)
const line = (extra: Partial<DigitalLineState> = {}): DigitalLineState => ({
  orderId: '100010088',
  status: 'paid',
  type: 'digital',
  playlistType: 'cards',
  qrSubDir: 'a1b2c3d4e5f60718',
  storedTracks: 202,
  ...extra,
});

describe('rebuild-digital: when a digital line may be made again from what is stored', () => {
  it('lets a paid digital line with stored tracks through, whatever the music service says', () => {
    expect(digitalRebuildRefusal(line())).toBeNull();
  });

  it('refuses an unpaid order', () => {
    expect(digitalRebuildRefusal(line({ status: 'open' }))).toMatch(/100010088 is not paid \(open\)/);
  });

  it('refuses printed lines and gift cards', () => {
    expect(digitalRebuildRefusal(line({ type: 'physical' }))).toMatch(/physical: .*rebuild-printer-pdfs/);
    expect(digitalRebuildRefusal(line({ type: 'sheets' }))).toMatch(/sheets: /);
    expect(digitalRebuildRefusal(line({ playlistType: 'giftcard' }))).toMatch(/gift card/);
  });

  it('refuses an order that was never generated or a line without tracks', () => {
    expect(digitalRebuildRefusal(line({ qrSubDir: null }))).toMatch(/never generated/);
    expect(digitalRebuildRefusal(line({ qrSubDir: '' }))).toMatch(/never generated/);
    expect(digitalRebuildRefusal(line({ storedTracks: 0 }))).toMatch(/no stored tracks/);
  });
});
