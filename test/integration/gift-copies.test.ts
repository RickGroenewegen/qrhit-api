import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildTestApp, closeTestApp } from '../helpers/app';
import { resetDb, seedBaseline, prisma } from '../helpers/db';
import { flushTestRedis } from '../helpers/redis';
import { createTestUser, authHeader, TestUser } from '../helpers/auth';
import GiftVouchers from '../../src/gift';

// Quiz generation constructs AiTasks; nothing here may reach OpenAI.
vi.mock('../../src/aiTasks', () => ({
  AiTasks: class AiTasksMock {
    generateQuizQuestions = vi.fn();
    regenerateQuizQuestion = vi.fn();
    generateWrongOptions = vi.fn();
  },
}));

/**
 * Copy gifts (src/gift.ts): a printed line of two copies given to two people,
 * one copy each (Patrick Poelwijk, order 100009800, line 10890). Each holder
 * gets the set and their own QRGames; the buyer stays the owner.
 */

interface Line {
  payment: any;
  playlist: any;
  php: any;
  tracks: any[];
}

let seq = 0;

async function seedPrintedLine(buyer: TestUser, amount: number): Promise<Line> {
  seq++;
  const tag = `copies-${Date.now()}-${seq}`;
  const orderType = await prisma().orderType.create({
    data: {
      name: `physical-${tag}`,
      description: 'Printed cards',
      amount: 25,
      amountWithMargin: 25,
      maxCards: 500,
      digital: false,
    },
  });
  const payment = await prisma().payment.create({
    data: {
      userId: buyer.user.id,
      paymentId: `tr_${tag}`,
      status: 'paid',
      sentToPrinter: true,
      totalPrice: 60,
      fullname: 'Copy Buyer',
      email: buyer.user.email,
      productPriceWithoutTax: 50,
      shippingPriceWithoutTax: 0,
      productVATPrice: 10,
      shippingVATPrice: 0,
      totalVATPrice: 10,
    },
  });
  const playlist = await prisma().playlist.create({
    data: {
      playlistId: `pl_${tag}`,
      name: `Copies Playlist ${tag}`,
      image: 'test.png',
      numberOfTracks: 8,
    },
  });
  await prisma().track.createMany({
    data: Array.from({ length: 8 }, (_, i) => ({
      trackId: `trk_${tag}_${i}`,
      name: `Copy Song ${i}`,
      artist: `Copy Artist ${i}`,
      year: 1980 + i,
    })),
  });
  const tracks = await prisma().track.findMany({
    where: { trackId: { startsWith: `trk_${tag}_` } },
    orderBy: { id: 'asc' },
  });
  await prisma().playlistHasTrack.createMany({
    data: tracks.map((t, i) => ({ playlistId: playlist.id, trackId: t.id, order: i + 1 })),
  });
  const php = await prisma().paymentHasPlaylist.create({
    data: {
      paymentId: payment.id,
      playlistId: playlist.id,
      amount,
      numberOfTracks: 8,
      orderTypeId: orderType.id,
      type: 'physical',
      price: 50,
      priceWithoutVAT: 40,
      priceVAT: 10,
      gamesEnabled: true,
    },
  });
  return { payment, playlist, php, tracks };
}

const voucherText = (to: string) => ({ recipientName: to, fromName: 'Patrick', message: null, locale: 'nl' });

describe('gift copies: one line of two copies to two people', () => {
  let app: FastifyInstance;
  let buyer: TestUser;
  let marc: TestUser;
  let anne: TestUser;
  let admin: TestUser;
  let line: Line;
  const vouchers: any[] = [];

  async function giveCopies(copies: number | undefined, user = buyer, target = line) {
    return app.inject({
      method: 'POST',
      url: '/api/gift/vouchers',
      headers: authHeader(user.token),
      payload: {
        paymentId: target.payment.paymentId,
        paymentHasPlaylistIds: [target.php.id],
        ...(copies === undefined ? {} : { copies }),
        ...voucherText('Marc'),
      },
    });
  }

  async function purchases(user: TestUser) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/account/customer-purchases',
      headers: authHeader(user.token),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function makeQuiz(user: TestUser, name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/quiz/generate',
      headers: authHeader(user.token),
      payload: {
        paymentId: line.payment.paymentId,
        userHash: user.user.hash,
        playlistId: line.playlist.playlistId,
        selectedTracks: line.tracks.slice(0, 5).map((t) => t.trackId),
        useAi: false,
        questionTypes: ['year'],
        name,
        timerSeconds: 20,
        listeningSeconds: 8,
        locale: 'en',
      },
    });
    expect(res.statusCode).toBe(200);
    const { generationId } = res.json();
    for (let i = 0; i < 100; i++) {
      const progress = await app.inject({
        method: 'GET',
        url: `/api/quiz/generate/progress/${generationId}`,
        headers: authHeader(user.token),
      });
      const body = progress.json();
      if (body.status === 'complete') return body.quizId as number;
      if (body.status === 'error') throw new Error(`quiz generation failed: ${JSON.stringify(body)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('quiz generation did not finish');
  }

  async function quizList(user: TestUser): Promise<{ status: number; ids: number[] }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/quiz/list/${line.php.id}`,
      headers: authHeader(user.token),
    });
    return { status: res.statusCode, ids: res.statusCode === 200 ? res.json().quizzes.map((q: any) => q.id) : [] };
  }

  beforeAll(async () => {
    app = await buildTestApp();
    await resetDb();
    await seedBaseline();
    await flushTestRedis();
    // The voucher PDF goes through the PDF Lambda; not here
    vi.spyOn(GiftVouchers.prototype, 'renderPdf').mockResolvedValue('/dev/null');

    buyer = await createTestUser({ displayName: 'Patrick' });
    marc = await createTestUser({ displayName: 'Marc' });
    anne = await createTestUser({ displayName: 'Anne' });
    admin = await createTestUser({ groups: ['admin'] });
    line = await seedPrintedLine(buyer, 2);
  });

  afterAll(async () => {
    await closeTestApp(app);
    vi.restoreAllMocks();
  });

  it('makes one copy voucher per copy, and no third', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await giveCopies(1);
      expect(res.statusCode).toBe(200);
      const { voucher } = res.json();
      expect(voucher.copies).toBe(1);
      vouchers.push(voucher);
    }
    const third = await giveCopies(1);
    expect(third.statusCode).toBe(409);
    expect(third.json().error).toBe('noCopiesLeft');

    const rows = await prisma().giftVoucherLine.findMany({ where: { paymentHasPlaylistId: line.php.id } });
    expect(rows.map((r) => [r.copies, r.openLineId])).toEqual([
      [1, null],
      [1, null],
    ]);
  });

  it('refuses a whole-line voucher once copies are on vouchers', async () => {
    const res = await giveCopies(undefined);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('copiesGiven');
  });

  it('shows the redeem page with the number of copies', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/gift/redeem/${vouchers[0].code}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().gift.sets[0].copies).toBe(1);
    // the line's app design stays the owner's: not promised on a copy voucher
    expect(res.json().gift.sets[0].appDesign).toBe(false);
  });

  it('lets two people redeem one copy each; the line stays the buyer\'s', async () => {
    for (const [user, voucher] of [
      [marc, vouchers[0]],
      [anne, vouchers[1]],
    ] as const) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/gift/redeem/${voucher.code}/claim`,
        headers: authHeader(user.token),
      });
      expect(res.statusCode).toBe(200);
    }
    const php = await prisma().paymentHasPlaylist.findUnique({
      where: { id: line.php.id },
      include: { copyHolders: { orderBy: { id: 'asc' } } },
    });
    expect(php!.ownerUserId).toBeNull();
    expect(php!.copyHolders.map((h) => [h.userId, h.copies])).toEqual([
      [marc.user.id, 1],
      [anne.user.id, 1],
    ]);
  });

  it('shows each holder the set with one copy, without the design', async () => {
    for (const user of [marc, anne]) {
      const { received } = await purchases(user);
      expect(received).toHaveLength(1);
      expect(received[0].copies).toBe(1);
      expect(received[0].fromName).toBe('Patrick');
      expect(received[0].userHash).toBe(user.user.hash);
      expect(received[0].playlist.canChangeDesign).toBe(false);
      expect(received[0].playlist.gamesEnabled).toBe(true);
    }
  });

  it('keeps the set with the buyer, both copies given', async () => {
    const { purchases: orders } = await purchases(buyer);
    const own = orders.flatMap((o: any) => o.playlists).find((p: any) => p.paymentHasPlaylistId === line.php.id);
    expect(own).toBeTruthy();
    expect(own.given).toBeNull();
    expect(own.giftCopies.total).toBe(2);
    expect(own.giftCopies.free).toBe(0);
    expect(own.giftCopies.given.map((g: any) => g.copies)).toEqual([1, 1]);
  });

  it('gives each holder their own quizzes', async () => {
    const marcQuiz = await makeQuiz(marc, 'Marc quiz');
    const anneQuiz = await makeQuiz(anne, 'Anne quiz');
    const buyerQuiz = await makeQuiz(buyer, 'Patrick quiz');

    expect((await prisma().quiz.findUnique({ where: { id: marcQuiz } }))!.userId).toBe(marc.user.id);
    expect((await prisma().quiz.findUnique({ where: { id: buyerQuiz } }))!.userId).toBeNull();

    expect((await quizList(marc)).ids).toEqual([marcQuiz]);
    expect((await quizList(anne)).ids).toEqual([anneQuiz]);
    expect((await quizList(buyer)).ids).toEqual([buyerQuiz]);

    const peek = await app.inject({
      method: 'GET',
      url: `/api/quiz/${marcQuiz}`,
      headers: authHeader(anne.token),
    });
    expect([403, 404]).toContain(peek.statusCode);
    const buyerPeek = await app.inject({
      method: 'GET',
      url: `/api/quiz/${anneQuiz}`,
      headers: authHeader(buyer.token),
    });
    expect([403, 404]).toContain(buyerPeek.statusCode);
  });

  it('keeps the app design and the card design the owner\'s', async () => {
    const appDesign = await app.inject({
      method: 'PUT',
      url: `/api/app-design/playlist/${line.php.id}`,
      headers: authHeader(marc.token),
      payload: { design: {} },
    });
    expect([403, 404]).toContain(appDesign.statusCode);

    const cardDesign = await app.inject({
      method: 'POST',
      url: `/api/account/card-design/${line.php.id}`,
      headers: authHeader(marc.token),
      payload: {},
    });
    expect(cardDesign.statusCode).toBe(404);
  });

  it('lets an admin take one holder\'s copy back, which frees it again', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/admin/playlist/${line.php.id}/gift/return`,
      headers: authHeader(admin.token),
      payload: { holderUserId: marc.user.id },
    });
    expect(res.statusCode).toBe(200);

    expect((await purchases(marc)).received).toHaveLength(0);
    expect((await purchases(anne)).received).toHaveLength(1);
    expect((await quizList(marc)).status).not.toBe(200);
    const voucher = await prisma().giftVoucher.findUnique({ where: { id: vouchers[0].id } });
    expect(voucher!.status).toBe('returned');

    const again = await giveCopies(1);
    expect(again.statusCode).toBe(200);
    expect(again.json().voucher.copies).toBe(1);
  });

  it('refuses to return the whole line while copies are held', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/admin/playlist/${line.php.id}/gift/return`,
      headers: authHeader(admin.token),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('holderRequired');
  });

  it('makes all copies of an untouched line a whole-line voucher, as before', async () => {
    const fresh = await seedPrintedLine(buyer, 2);
    const res = await giveCopies(2, buyer, fresh);
    expect(res.statusCode).toBe(200);
    expect(res.json().voucher.copies).toBeNull();
    const row = await prisma().giftVoucherLine.findFirst({ where: { paymentHasPlaylistId: fresh.php.id } });
    expect(row!.openLineId).toBe(fresh.php.id);
  });

  it('gives a single set whole, copies asked or not', async () => {
    const single = await seedPrintedLine(buyer, 1);
    const res = await giveCopies(1, buyer, single);
    // one copy of one = the whole line
    expect(res.statusCode).toBe(200);
    expect(res.json().voucher.copies).toBeNull();
  });
});
