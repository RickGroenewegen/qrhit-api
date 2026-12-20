import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';

/**
 * The single-sided digital PDFs (src/views/pdf_digital.ejs, A4, and
 * pdf_digital_us.ejs, Letter) put six cards on a sheet. Every sheet must be a
 * .page block of its own: the sheet's margins are that block's padding, and a
 * block that is broken over several sheets has its top padding on the first
 * one only. With all cards in one .page the cards started at the paper's edge
 * from sheet 2 on, outside a home printer's printable area (order 100011545,
 * 2026-12-20).
 */

const VIEWS = ['pdf_digital.ejs', 'pdf_digital_us.ejs'];

async function render(view: string, count: number): Promise<string> {
  const tracks = Array.from({ length: count }, (_, i) => ({
    trackId: `t${i}`,
    artist: `Artist ${i}`,
    name: `Title ${i}`,
    year: 1990 + i,
  }));
  return ejs.renderFile(path.resolve('src/views', view), {
    tracks,
    php: { selectedFont: 'Arial, sans-serif', backgroundBackType: 'solid' },
    playlist: { name: 'Test' },
    subdir: 'test',
    eco: false,
    getYearFontSize: () => '36px',
    getGoogleFontWeights: () => '400;700',
  });
}

/** The number of cards in each .page block, in order. */
function cardsPerPage(html: string): number[] {
  const body = html.slice(html.indexOf('<body>'));
  return body
    .split('<div class="page">')
    .slice(1)
    .map((page) => (page.match(/class="card-container"/g) || []).length);
}

describe.each(VIEWS)('%s sheets', (view) => {
  it.each([
    [1, [1]],
    [6, [6]],
    [7, [6, 1]],
    [12, [6, 6]],
    [71, [6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 5]],
  ])('%i cards', async (count, expected) => {
    const html = await render(view, count);
    expect(cardsPerPage(html)).toEqual(expected);
    // Every opened block is closed again: as many </div> as <div.
    const body = html.slice(html.indexOf('<body>'));
    expect((body.match(/<div/g) || []).length).toBe((body.match(/<\/div>/g) || []).length);
  });

  it('breaks after every sheet but the last, and no longer inside a .page', async () => {
    const html = await render(view, 7);
    expect(html).toMatch(/\.page \{\s*break-after: page;/);
    expect(html).toMatch(/\.page:last-child \{\s*break-after: auto;/);
    expect(html).not.toContain('.card-container:nth-of-type(6n)');
  });
});
