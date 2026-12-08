import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Pure unit tests for src/designer.ts: base64 parsing/validation branches,
 * filename/extension decisions, the sharp processing pipelines for card and
 * logo uploads, and the ownership-checked design read/update flows.
 *
 * sharp, fs/promises, prisma and utils are fully mocked; assertions target
 * the payload shapes passed to those boundaries.
 */

const holder = vi.hoisted(() => ({
  chains: [] as any[],
  nextToBufferError: null as Error | null,
  // The format sharp says it wrote (the logo upload names the file after it)
  outputFormat: 'png',
  sharp: undefined as any,
  writeFile: undefined as any,
  createDir: undefined as any,
  generateRandomString: undefined as any,
  parseBoolean: undefined as any,
  prisma: {
    $queryRaw: undefined as any,
    $transaction: undefined as any,
    playlist: { findFirst: undefined as any },
    paymentHasPlaylist: { update: undefined as any },
    paymentHasPlaylistDesign: {
      findMany: undefined as any,
      deleteMany: undefined as any,
      createMany: undefined as any,
    },
  },
}));

vi.mock('sharp', () => {
  const sharpFn = (input: Buffer) => {
    const chain: any = { __input: input };
    chain.resize = vi.fn(() => chain);
    chain.composite = vi.fn(() => chain);
    chain.png = vi.fn(() => chain);
    chain.toBuffer = vi.fn(async (options?: { resolveWithObject?: boolean }) => {
      if (holder.nextToBufferError) {
        const err = holder.nextToBufferError;
        holder.nextToBufferError = null;
        throw err;
      }
      const data = Buffer.from('processed-image');
      return options?.resolveWithObject ? { data, info: { format: holder.outputFormat } } : data;
    });
    holder.chains.push(chain);
    return chain;
  };
  holder.sharp = vi.fn(sharpFn);
  return { default: holder.sharp };
});

vi.mock('fs/promises', () => {
  const writeFile = (...args: any[]) => holder.writeFile(...args);
  return { default: { writeFile }, writeFile };
});

vi.mock('../../../src/utils', () => ({
  default: class {
    createDir = (...args: any[]) => holder.createDir(...args);
    generateRandomString = (...args: any[]) =>
      holder.generateRandomString(...args);
    parseBoolean = (...args: any[]) => holder.parseBoolean(...args);
  },
}));

vi.mock('../../../src/prisma', () => ({
  default: {
    getInstance: () => ({
      $queryRaw: (...args: any[]) => holder.prisma.$queryRaw(...args),
      $transaction: (...args: any[]) => holder.prisma.$transaction(...args),
      playlist: {
        findFirst: (...args: any[]) => holder.prisma.playlist.findFirst(...args),
      },
      paymentHasPlaylist: {
        update: (...args: any[]) =>
          holder.prisma.paymentHasPlaylist.update(...args),
      },
      paymentHasPlaylistDesign: {
        findMany: (...args: any[]) =>
          holder.prisma.paymentHasPlaylistDesign.findMany(...args),
        deleteMany: (...args: any[]) =>
          holder.prisma.paymentHasPlaylistDesign.deleteMany(...args),
        createMany: (...args: any[]) =>
          holder.prisma.paymentHasPlaylistDesign.createMany(...args),
      },
    }),
  },
}));

vi.mock('../../../src/logger', () => ({
  default: class {
    init = async () => {};
    log() {}
    logDev() {}
  },
}));

// Capture constructor-time createDir calls (initBackgroundDirectory).
holder.createDir = vi.fn(async () => undefined);
holder.generateRandomString = vi.fn(() => 'RANDOMID32');
holder.parseBoolean = vi.fn(
  (v: any) => v === true || v === 'true' || v === 1
);
holder.writeFile = vi.fn(async () => undefined);
holder.prisma.$queryRaw = vi.fn();
holder.prisma.playlist.findFirst = vi.fn();
holder.prisma.paymentHasPlaylist.update = vi.fn();

import Designer from '../../../src/designer';
import { parseLineId } from '../../../src/lineOwner';

const PUBLIC_DIR = process.env['PUBLIC_DIR'];
const designer = Designer.getInstance();

// A 1-byte payload; the exact bytes only matter for buffer assertions.
const RAW_B64 = Buffer.from('hello-image').toString('base64');
const PNG_DATA_URI = `data:image/png;base64,${RAW_B64}`;
const JPEG_DATA_URI = `data:image/jpeg;base64,${RAW_B64}`;

beforeEach(() => {
  holder.chains.length = 0;
  holder.nextToBufferError = null;
  holder.sharp.mockClear();
  holder.outputFormat = 'png';
  holder.writeFile.mockClear();
  holder.generateRandomString.mockClear();
  holder.parseBoolean.mockClear();
  holder.prisma.$queryRaw = vi.fn();
  holder.prisma.$transaction = vi.fn(async (operations: any[]) => operations);
  holder.prisma.playlist.findFirst = vi.fn();
  holder.prisma.paymentHasPlaylist.update = vi.fn();
  holder.prisma.paymentHasPlaylistDesign.findMany = vi.fn(async () => []);
  holder.prisma.paymentHasPlaylistDesign.deleteMany = vi.fn(() => 'deleteMany');
  holder.prisma.paymentHasPlaylistDesign.createMany = vi.fn(() => 'createMany');
});

describe('construction', () => {
  it('creates the background and logo directories on first instantiation', () => {
    const dirs = holder.createDir.mock.calls.map((c: any[]) => c[0]);
    expect(dirs).toContain(`${PUBLIC_DIR}/background`);
    expect(dirs).toContain(`${PUBLIC_DIR}/logo`);
  });
});

describe('uploadBackgroundImage', () => {
  it('rejects an empty image', async () => {
    expect(await designer.uploadBackgroundImage('')).toEqual({
      success: false,
      error: 'No image provided',
    });
    expect(holder.sharp).not.toHaveBeenCalled();
  });

  it('rejects a data URI that is not an image', async () => {
    expect(
      await designer.uploadBackgroundImage('data:application/pdf;base64,AAAA')
    ).toEqual({ success: false, error: 'Invalid image data format' });
  });

  it('processes a PNG data URI: 1000x1000 cover resize, transparent dest-over layer, compressed PNG', async () => {
    const result = await designer.uploadBackgroundImage(PNG_DATA_URI);

    expect(result).toEqual({ success: true, filename: 'randomid32.png' });

    // sharp received the decoded base64 payload.
    const chain = holder.chains[0];
    expect(chain.__input.equals(Buffer.from(RAW_B64, 'base64'))).toBe(true);
    expect(chain.resize).toHaveBeenCalledWith(1000, 1000, { fit: 'cover' });
    expect(chain.composite).toHaveBeenCalledWith([
      {
        input: {
          create: {
            width: 1000,
            height: 1000,
            channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          },
        },
        blend: 'dest-over',
      },
    ]);
    expect(chain.png).toHaveBeenCalledWith({
      compressionLevel: 9,
      quality: 90,
    });

    // Processed buffer written into PUBLIC_DIR/background.
    expect(holder.writeFile).toHaveBeenCalledWith(
      `${PUBLIC_DIR}/background/randomid32.png`,
      Buffer.from('processed-image')
    );
  });

  it('always stores backgrounds as .png even for jpeg input', async () => {
    const result = await designer.uploadBackgroundImage(JPEG_DATA_URI);
    expect(result.filename).toBe('randomid32.png');
  });

  it('treats input without a data URI prefix as raw base64', async () => {
    const result = await designer.uploadBackgroundImage(RAW_B64);
    expect(result.success).toBe(true);
    expect(
      holder.chains[0].__input.equals(Buffer.from(RAW_B64, 'base64'))
    ).toBe(true);
  });

  it('returns a write error when image processing fails', async () => {
    holder.nextToBufferError = new Error('corrupt image');
    const result = await designer.uploadBackgroundImage(PNG_DATA_URI);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Error writing file:');
    expect(result.error).toContain('corrupt image');
    expect(holder.writeFile).not.toHaveBeenCalled();
  });
});

describe('uploadBackgroundBackImage', () => {
  it('processes the back image through the same 1000x1000 PNG pipeline', async () => {
    const result = await designer.uploadBackgroundBackImage(PNG_DATA_URI);

    expect(result).toEqual({ success: true, filename: 'randomid32.png' });
    const chain = holder.chains[0];
    expect(chain.resize).toHaveBeenCalledWith(1000, 1000, { fit: 'cover' });
    expect(chain.png).toHaveBeenCalledWith({
      compressionLevel: 9,
      quality: 90,
    });
    expect(holder.writeFile).toHaveBeenCalledWith(
      `${PUBLIC_DIR}/background/randomid32.png`,
      Buffer.from('processed-image')
    );
  });

  it('validates input like the front upload', async () => {
    expect(await designer.uploadBackgroundBackImage('')).toEqual({
      success: false,
      error: 'No image provided',
    });
    expect(
      await designer.uploadBackgroundBackImage('data:text/plain;base64,AAAA')
    ).toEqual({ success: false, error: 'Invalid image data format' });
  });
});

describe('uploadLogoImage', () => {
  it('names the file after the format sharp wrote and fits inside 800x800', async () => {
    holder.outputFormat = 'jpeg';
    const result = await designer.uploadLogoImage(JPEG_DATA_URI);

    expect(result).toEqual({
      success: true,
      filename: 'randomid32.jpeg',
      filePath: '/public/logo/randomid32.jpeg',
    });
    const chain = holder.chains[0];
    expect(chain.resize).toHaveBeenCalledWith(800, 800, {
      fit: 'inside',
      withoutEnlargement: true,
    });
    // Logos are not recomposited or forced to PNG.
    expect(chain.composite).not.toHaveBeenCalled();
    expect(chain.png).not.toHaveBeenCalled();
    expect(holder.writeFile).toHaveBeenCalledWith(
      `${PUBLIC_DIR}/logo/randomid32.jpeg`,
      Buffer.from('processed-image')
    );
  });

  it('never takes the extension from what the upload calls itself', async () => {
    const result = await designer.uploadLogoImage('data:image/html;base64,AAAA');
    expect(result.filename).toBe('randomid32.png');
    expect(holder.writeFile).toHaveBeenCalledWith(
      `${PUBLIC_DIR}/logo/randomid32.png`,
      Buffer.from('processed-image')
    );
  });

  it('refuses a format a logo is not stored as', async () => {
    holder.outputFormat = 'heif';
    expect(await designer.uploadLogoImage(JPEG_DATA_URI)).toEqual({
      success: false,
      error: 'Invalid image data format',
    });
    expect(holder.writeFile).not.toHaveBeenCalled();
  });

  it('defaults to png for raw base64 input', async () => {
    const result = await designer.uploadLogoImage(RAW_B64);
    expect(result.filename).toBe('randomid32.png');
    expect(result.filePath).toBe('/public/logo/randomid32.png');
  });

  it('rejects empty input and surfaces processing errors', async () => {
    expect(await designer.uploadLogoImage('')).toEqual({
      success: false,
      error: 'No image provided',
    });

    holder.nextToBufferError = new Error('too large');
    const result = await designer.uploadLogoImage(PNG_DATA_URI);
    expect(result.success).toBe(false);
    expect(result.error).toContain('too large');
  });
});

/** The plain values of the n-th raw query, without its SQL fragments. */
function queryValues(n: number): unknown[] {
  return holder.prisma.$queryRaw.mock.calls[n].slice(1).filter((v: unknown) => typeof v === 'string');
}

/** The `AND php.…` filters (Prisma.Sql fragments) the n-th raw query was given, as SQL text and values. */
function sqlFilters(n: number): { sql: string; values: unknown[] }[] {
  return holder.prisma.$queryRaw.mock.calls[n]
    .slice(1)
    .filter((v: any) => v && typeof v.sql === 'string' && /^AND php\./.test(v.sql))
    .map((v: any) => ({ sql: v.sql, values: v.values }));
}

/** A line as findLineByHash (lineOwner.ts) selects it. */
function ownedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 12,
    type: 'physical',
    subType: 'none',
    ownerUserId: null,
    paymentDbId: 7,
    paymentId: 'pay1',
    buyerId: 3,
    playlistDbId: 31,
    playlistId: 'pl1',
    ownerId: 3,
    ownerHash: 'hash1',
    ownerEmail: 'buyer@example.com',
    ownerName: 'Buyer',
    ownerLocale: 'nl',
    ...overrides,
  };
}

describe('getCardDesign', () => {
  const design = {
    background: 'bg.png',
    doubleSided: 1,
    eco: 0,
    type: 'physical',
    subType: 'none',
    playlistName: 'My List',
    numberOfTracks: 42,
    playlistId: 'pl1',
  };
  // The query also selects the line id, to look up the alternating designs;
  // it goes out as `lineId`, so a caller can tell which line it got.
  const designRow = { paymentHasPlaylistId: 7, ...design };

  it('returns the design row enriched with the first track id', async () => {
    holder.prisma.$queryRaw
      .mockResolvedValueOnce([designRow])
      .mockResolvedValueOnce([{ trackId: 'track-123' }]);

    const result = await designer.getCardDesign('pay1', 'hash1', 'pl1');

    expect(result).toEqual({
      success: true,
      data: { ...design, lineId: 7, extraDesigns: [], firstTrackId: 'track-123' },
    });
    // The design is scoped by paymentId + the hash of whoever holds the line
    // now (lineOwner.ts) + playlistId; the first track by the line it found.
    expect(holder.prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(queryValues(0)).toEqual(['pay1', 'hash1', 'pl1']);
    expect(String(holder.prisma.$queryRaw.mock.calls[0][1].sql)).toBe(
      'COALESCE(php.ownerUserId, p.userId)'
    );
    expect(holder.prisma.$queryRaw.mock.calls[1].slice(1)).toEqual([7]);
  });

  // 100010789 (2026-12-07): "Jarig" as cards (line 12050) and as sheets
  // (12049). Without a pick the query took any line of the playlist.
  it('takes the line with the lowest id when nothing narrows it', async () => {
    holder.prisma.$queryRaw
      .mockResolvedValueOnce([designRow])
      .mockResolvedValueOnce([{ trackId: 'track-123' }]);

    await designer.getCardDesign('pay1', 'hash1', 'pl1');

    expect(holder.prisma.$queryRaw.mock.calls[0][0].join('?')).toMatch(/ORDER BY php\.id\s+LIMIT 1/);
    expect(sqlFilters(0)).toEqual([]);
  });

  it('narrows to one line by lineId, type and subType', async () => {
    holder.prisma.$queryRaw
      .mockResolvedValueOnce([{ ...designRow, paymentHasPlaylistId: 12049, subType: 'sheets' }])
      .mockResolvedValueOnce([{ trackId: 'track-123' }]);

    const result = await designer.getCardDesign('pay1', 'hash1', 'pl1', {
      lineId: 12049,
      type: 'physical',
      subType: 'sheets',
    });

    expect(sqlFilters(0)).toEqual([
      { sql: 'AND php.id = ?', values: [12049] },
      { sql: 'AND php.type = ?', values: ['physical'] },
      { sql: 'AND php.subType = ?', values: ['sheets'] },
    ]);
    expect(result.data.lineId).toBe(12049);
    expect(holder.prisma.$queryRaw.mock.calls[1].slice(1)).toEqual([12049]);
  });

  it('returns the alternating designs 2..N of the line in position order', async () => {
    holder.prisma.$queryRaw
      .mockResolvedValueOnce([designRow])
      .mockResolvedValueOnce([{ trackId: 'track-123' }]);
    holder.prisma.paymentHasPlaylistDesign.findMany.mockResolvedValueOnce([
      { id: 90, paymentHasPlaylistId: 7, position: 2, background: 'two.png', qrColor: '#ff0000' },
      { id: 91, paymentHasPlaylistId: 7, position: 3, background: 'three.png', qrColor: '#00ff00' },
    ]);

    const result = await designer.getCardDesign('pay1', 'hash1', 'pl1');

    expect(holder.prisma.paymentHasPlaylistDesign.findMany).toHaveBeenCalledWith({
      where: { paymentHasPlaylistId: 7 },
      orderBy: { position: 'asc' },
    });
    const extras = result.data.extraDesigns;
    expect(extras.map((d: any) => d.background)).toEqual(['two.png', 'three.png']);
    expect(extras.map((d: any) => d.qrColor)).toEqual(['#ff0000', '#00ff00']);
    // Only design columns go out: no row ids, no positions.
    expect(extras[0]).not.toHaveProperty('id');
    expect(extras[0]).not.toHaveProperty('position');
    expect(extras[0]).not.toHaveProperty('paymentHasPlaylistId');
  });

  it('returns a null firstTrackId when the playlist has no tracks', async () => {
    holder.prisma.$queryRaw
      .mockResolvedValueOnce([designRow])
      .mockResolvedValueOnce([]);

    const result = await designer.getCardDesign('pay1', 'hash1', 'pl1');
    expect(result.success).toBe(true);
    expect(result.data.firstTrackId).toBeNull();
  });

  it('fails without a second query when no design matches the ownership check', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([]);
    const result = await designer.getCardDesign('pay1', 'wrong-hash', 'pl1');
    expect(result).toEqual({ success: false, error: 'Card design not found' });
    expect(holder.prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('converts query errors into a failure result', async () => {
    holder.prisma.$queryRaw.mockRejectedValueOnce(new Error('db gone'));
    const result = await designer.getCardDesign('pay1', 'hash1', 'pl1');
    expect(result.success).toBe(false);
    expect(result.error).toContain('db gone');
  });
});

describe('updateCardDesign', () => {
  const design = {
    background: 'bg.png',
    qrColor: '#000000',
    doubleSided: true,
    eco: false,
    useFrontGradient: true,
    useGradient: undefined,
    frontOpacity: 80,
  } as any;

  it('refuses when no paid line of the playlist is held by the user hash', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([]);

    const ok = await designer.updateCardDesign(
      'pay1',
      'hash1',
      'pl1',
      'physical',
      'none',
      design
    );

    expect(ok).toBe(false);
    // findLineByHash: payment, playlist and the holder's hash, narrowed to
    // the line's type and subType
    expect(queryValues(0)).toEqual(['pay1', 'pl1', 'hash1']);
    const filters = holder.prisma.$queryRaw.mock.calls[0]
      .slice(1)
      .filter((v: any) => v && Array.isArray(v.values) && v.values.length);
    expect(filters.map((f: any) => f.values)).toEqual([['physical'], ['none']]);
    expect(holder.prisma.paymentHasPlaylist.update).not.toHaveBeenCalled();
  });

  it('updates the line it found by id with the mapped design payload', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow()]);
    holder.prisma.paymentHasPlaylist.update.mockResolvedValueOnce({});

    const ok = await designer.updateCardDesign(
      'pay1',
      'hash1',
      'pl1',
      'digital',
      'sheets',
      design
    );

    expect(ok).toBe(true);
    expect(holder.prisma.paymentHasPlaylist.update).toHaveBeenCalledTimes(1);
    const arg = holder.prisma.paymentHasPlaylist.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 12 });
    expect(arg.data).toMatchObject({
      background: 'bg.png',
      qrColor: '#000000',
      doubleSided: true,
      eco: false,
      frontOpacity: 80,
      // Gradient flags are normalized through utils.parseBoolean.
      useFrontGradient: true,
      useGradient: false,
    });
    expect(holder.parseBoolean).toHaveBeenCalledWith(true);
    expect(holder.parseBoolean).toHaveBeenCalledWith(undefined);
  });

  it('saves exactly the line it is given by id', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow({ id: 12049, subType: 'sheets' })]);
    holder.prisma.paymentHasPlaylist.update.mockResolvedValueOnce({ id: 12049 });

    const ok = await designer.updateCardDesign('pay1', 'hash1', 'pl1', 'physical', 'sheets', design, 12049);

    expect(ok).toBe(true);
    expect(sqlFilters(0)).toEqual([
      { sql: 'AND php.id = ?', values: [12049] },
      { sql: 'AND php.type = ?', values: ['physical'] },
      { sql: 'AND php.subType = ?', values: ['sheets'] },
    ]);
    expect(holder.prisma.paymentHasPlaylist.update.mock.calls[0][0].where).toEqual({ id: 12049 });
  });

  it('leaves the alternating designs alone when the body has none', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow()]);
    holder.prisma.paymentHasPlaylist.update.mockResolvedValueOnce({ id: 12 });

    const ok = await designer.updateCardDesign('pay1', 'hash1', 'pl1', 'physical', 'none', design);

    expect(ok).toBe(true);
    expect(holder.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('replaces the alternating designs, sanitised and numbered from 2', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow()]);
    holder.prisma.paymentHasPlaylist.update.mockResolvedValueOnce({ id: 12 });

    const ok = await designer.updateCardDesign('pay1', 'hash1', 'pl1', 'physical', 'none', {
      ...design,
      extraDesigns: [
        { background: 'two.png', qrColor: '#ff0000', backgroundImage: 'https://x/two.png' },
        { background: '../../etc/passwd', fontColor: 'red;}' },
      ],
    });

    expect(ok).toBe(true);
    expect(holder.prisma.paymentHasPlaylist.update.mock.calls[0][0].select).toEqual({ id: true });
    expect(holder.prisma.paymentHasPlaylistDesign.deleteMany).toHaveBeenCalledWith({
      where: { paymentHasPlaylistId: 12 },
    });
    const rows = holder.prisma.paymentHasPlaylistDesign.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      paymentHasPlaylistId: 12,
      position: 2,
      background: 'two.png',
      qrColor: '#ff0000',
    });
    expect(rows[0]).not.toHaveProperty('backgroundImage');
    // Unsafe values fall back to the column defaults.
    expect(rows[1]).toMatchObject({
      position: 3,
      background: null,
      fontColor: '#000000',
    });
    expect(holder.prisma.$transaction).toHaveBeenCalledWith(['deleteMany', 'createMany']);
  });

  it('goes back to one design on an empty list', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow()]);
    holder.prisma.paymentHasPlaylist.update.mockResolvedValueOnce({ id: 12 });

    await designer.updateCardDesign('pay1', 'hash1', 'pl1', 'physical', 'none', {
      ...design,
      extraDesigns: [],
    });

    expect(holder.prisma.$transaction).toHaveBeenCalledWith(['deleteMany']);
    expect(holder.prisma.paymentHasPlaylistDesign.createMany).not.toHaveBeenCalled();
  });

  it('returns false when the update throws', async () => {
    holder.prisma.$queryRaw.mockResolvedValueOnce([ownedRow()]);
    holder.prisma.paymentHasPlaylist.update.mockRejectedValueOnce(
      new Error('row missing')
    );

    const ok = await designer.updateCardDesign(
      'pay1',
      'hash1',
      'pl1',
      'physical',
      'none',
      design
    );
    expect(ok).toBe(false);
  });
});

describe('parseLineId', () => {
  it('reads a line id from a query string or a body', () => {
    expect(parseLineId('12049')).toBe(12049);
    expect(parseLineId(12049)).toBe(12049);
  });

  it('gives nothing when no line id is sent', () => {
    expect(parseLineId(undefined)).toBeUndefined();
    expect(parseLineId(null)).toBeUndefined();
    expect(parseLineId('')).toBeUndefined();
  });

  // A line id that cannot be read must not fall back to the playlist's first line
  it('refuses anything that is not a positive whole number', () => {
    for (const bad of ['0', '-3', '12.5', 'abc', '12049 OR 1=1', 0, -1, 1.5, '1e3']) {
      expect(() => parseLineId(bad)).toThrow(/invalid lineId/);
    }
  });
});
