import { Prisma, PrismaClient } from '@prisma/client';
import PrismaInstance from './prisma';

/**
 * Who holds an order line (a "set"). Normally the order's buyer,
 * `payments.userId`; once a gift voucher for the line is redeemed, the
 * recipient, `payment_has_playlist.ownerUserId` (src/gift.ts). The order
 * itself (invoice, ledger, order mails) stays the buyer's either way.
 *
 * Every check of "may this user touch this set" goes through here, so a
 * redeemed gift moves downloads, corrections, designs, games and app designs
 * in one go. test/unit/line-owner-single-source.test.ts fails on a new check
 * that reads payments.userId directly.
 *
 * Copy holders (line_copy_holders) are people given some of the copies of a
 * line with amount >= 2. They never become its owner: the helpers above are
 * the owner's alone, and a call site lets copy holders in on purpose with
 * `holdsLineSql`, `heldLinesWhere` or `lineRole` (downloads, QRGames, My
 * account, order again). Everything else (app design, card design,
 * corrections, upgrades, mails) stays the owner's.
 */

export interface LineOwnerFields {
  ownerUserId: number | null;
  payment: { userId: number };
}

export function lineOwnerId(line: LineOwnerFields): number {
  return line.ownerUserId ?? line.payment.userId;
}

export function ownsLine(line: LineOwnerFields, userId: number): boolean {
  return lineOwnerId(line) === userId;
}

/** True when the line has changed hands (a redeemed gift). */
export function isGiftedLine(line: { ownerUserId: number | null }): boolean {
  return line.ownerUserId !== null;
}

/** Prisma filter for the lines a user holds. */
export function ownedLinesWhere(
  userId: number
): Prisma.PaymentHasPlaylistWhereInput {
  return {
    OR: [{ ownerUserId: userId }, { ownerUserId: null, payment: { userId } }],
  };
}

/**
 * The owner's user id in raw SQL, for `JOIN users u ON u.id = ${lineOwnerSql()}`.
 * The aliases are the query's own names for payment_has_playlist and payments.
 */
export function lineOwnerSql(php = 'php', pay = 'pm'): Prisma.Sql {
  if (!/^\w+$/.test(php) || !/^\w+$/.test(pay)) {
    throw new Error('lineOwnerSql: invalid alias');
  }
  return Prisma.raw(`COALESCE(${php}.ownerUserId, ${pay}.userId)`);
}

// ─── Copy holders ────────────────────────────────────────────────────────

/** How a user holds a line: its owner, or a holder of some of its copies. */
export type LineRole = 'owner' | 'copy';

function assertAliases(name: string, ...aliases: string[]): void {
  if (aliases.some((alias) => !/^\w+$/.test(alias))) {
    throw new Error(`${name}: invalid alias`);
  }
}

/**
 * The owner or a copy holder, in raw SQL: `JOIN users u ON ${holdsLineSql()}`
 * where a call site lets copy holders in. The aliases are the query's own
 * names for payment_has_playlist, payments and users.
 */
export function holdsLineSql(php = 'php', pay = 'pm', user = 'u'): Prisma.Sql {
  assertAliases('holdsLineSql', php, pay, user);
  return Prisma.raw(
    `(${user}.id = COALESCE(${php}.ownerUserId, ${pay}.userId) OR EXISTS (` +
      `SELECT 1 FROM line_copy_holders lbh WHERE lbh.paymentHasPlaylistId = ${php}.id AND lbh.userId = ${user}.id))`
  );
}

/** 'owner' or 'copy' for the user joined by `holdsLineSql`, as a column. */
export function lineRoleSql(php = 'php', pay = 'pm', user = 'u'): Prisma.Sql {
  assertAliases('lineRoleSql', php, pay, user);
  return Prisma.raw(
    `CASE WHEN ${user}.id = COALESCE(${php}.ownerUserId, ${pay}.userId) THEN 'owner' ELSE 'copy' END`
  );
}

/** Prisma filter for the lines a user owns or holds copies of. */
export function heldLinesWhere(userId: number): Prisma.PaymentHasPlaylistWhereInput {
  return {
    OR: [
      { ownerUserId: userId },
      { ownerUserId: null, payment: { userId } },
      { copyHolders: { some: { userId } } },
    ],
  };
}

/** The role, from the line and the user ids holding its copies. */
export function roleOf(
  line: LineOwnerFields,
  userId: number,
  copyHolderIds: readonly number[]
): LineRole | null {
  if (ownsLine(line, userId)) return 'owner';
  return copyHolderIds.includes(userId) ? 'copy' : null;
}

/** How `userId` holds line `paymentHasPlaylistId`, or null. */
export async function lineRole(
  paymentHasPlaylistId: number,
  userId: number,
  db: PrismaClient | Prisma.TransactionClient = PrismaInstance.getInstance()
): Promise<LineRole | null> {
  const line = await db.paymentHasPlaylist.findUnique({
    where: { id: paymentHasPlaylistId },
    select: {
      ownerUserId: true,
      payment: { select: { userId: true } },
      copyHolders: { where: { userId }, select: { userId: true } },
    },
  });
  if (!line) return null;
  return roleOf(line, userId, line.copyHolders.map((holder) => holder.userId));
}

/**
 * Quizzes and bingo files of a line: the owner's carry no user id (so they
 * move with a whole-line gift, as before copy gifts), a copy holder's carry
 * theirs. Each sees only their own.
 */
export function gameRowsWhere(role: LineRole, userId: number): { userId: number | null } {
  return { userId: role === 'owner' ? null : userId };
}

/** The `userId` a new quiz or bingo file of this holder is stored with. */
export function gameRowUserId(role: LineRole, userId: number): number | null {
  return role === 'owner' ? null : userId;
}

/** May a holder (role on the row's line) use this quiz or bingo file? */
export function mayUseGameRow(
  row: { userId: number | null },
  role: LineRole | null,
  userId: number
): boolean {
  if (role === 'owner') return row.userId === null;
  if (role === 'copy') return row.userId === userId;
  return false;
}

export interface OwnedLine {
  /** payment_has_playlist.id */
  id: number;
  paymentDbId: number;
  /** The Mollie id (payments.paymentId) */
  paymentId: string;
  playlistDbId: number;
  playlistId: string;
  type: string;
  subType: string | null;
  ownerUserId: number | null;
  /** The buyer: payments.userId */
  buyerId: number;
  owner: {
    id: number;
    hash: string;
    email: string;
    displayName: string;
    locale: string | null;
  };
  /** The line has changed hands (a redeemed gift) */
  gifted: boolean;
}

function toOwnedLine(row: any): OwnedLine {
  return {
    id: Number(row.id),
    paymentDbId: Number(row.paymentDbId),
    paymentId: row.paymentId,
    playlistDbId: Number(row.playlistDbId),
    playlistId: row.playlistId,
    type: row.type,
    subType: row.subType ?? null,
    ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
    buyerId: Number(row.buyerId),
    owner: {
      id: Number(row.ownerId),
      hash: row.ownerHash,
      email: row.ownerEmail,
      displayName: row.ownerName,
      locale: row.ownerLocale ?? null,
    },
    gifted: row.ownerUserId !== null,
  };
}

const OWNED_LINE_COLUMNS = Prisma.sql`
  php.id, php.type, php.subType, php.ownerUserId,
  pm.id AS paymentDbId, pm.paymentId, pm.userId AS buyerId,
  pl.id AS playlistDbId, pl.playlistId,
  u.id AS ownerId, u.hash AS ownerHash, u.email AS ownerEmail,
  u.displayName AS ownerName, u.locale AS ownerLocale`;

/** Which of an order's lines on one playlist: by id, or by type and subType. */
export interface LinePick {
  lineId?: number;
  type?: string;
  subType?: string;
}

/**
 * The `AND …` filters on `php` (payment_has_playlist) for a LinePick, by id,
 * type and subType; each is empty when not given. An order can hold one
 * playlist more than once: digital and physical, or cards and sheets
 * (100010789, 2026-12-07: "Jarig" as cards and as sheets, each with ten
 * alternating designs).
 */
export function linePickFilters(pick: LinePick): [Prisma.Sql, Prisma.Sql, Prisma.Sql] {
  return [
    pick.lineId !== undefined ? Prisma.sql`AND php.id = ${pick.lineId}` : Prisma.empty,
    pick.type ? Prisma.sql`AND php.type = ${pick.type}` : Prisma.empty,
    pick.subType ? Prisma.sql`AND php.subType = ${pick.subType}` : Prisma.empty,
  ];
}

/**
 * A line id from a query string or request body: a positive whole number,
 * undefined when none is given. Anything else throws: a line id that cannot be
 * read must not fall back to "the first line of the playlist".
 */
export function parseLineId(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`invalid lineId "${value}"`);
  return n;
}

/**
 * The paid line a mailed link points at: the order's Mollie id, the
 * playlist's streaming id and the hash of whoever holds the line now. A
 * giver's links stop working once the gift is redeemed, and the recipient's
 * work. `type` and `subType` narrow it when an order holds the playlist twice
 * (digital and physical, cards and sheets); `lineId` picks exactly one line
 * (the dashboard and the qrsong toolkit know it). Otherwise the lowest id.
 */
export async function findLineByHash(
  paymentId: string,
  userHash: string,
  playlistId: string,
  options: LinePick & {
    db?: PrismaClient | Prisma.TransactionClient;
  } = {}
): Promise<OwnedLine | null> {
  const db = options.db ?? PrismaInstance.getInstance();
  const [byId, byType, bySubType] = linePickFilters(options);
  const rows: any[] = await db.$queryRaw`
    SELECT ${OWNED_LINE_COLUMNS}
    FROM payments pm
    INNER JOIN payment_has_playlist php ON php.paymentId = pm.id
    INNER JOIN playlists pl ON pl.id = php.playlistId
    INNER JOIN users u ON u.id = ${lineOwnerSql()}
    WHERE pm.paymentId = ${paymentId}
      AND pl.playlistId = ${playlistId}
      AND u.hash = ${userHash}
      AND pm.status = 'paid'
      ${byId}
      ${byType}
      ${bySubType}
    ORDER BY php.id
    LIMIT 1`;
  return rows.length ? toOwnedLine(rows[0]) : null;
}

/** The line, when `userId` holds it (any payment status). */
export async function findOwnedLine(
  userId: number,
  paymentHasPlaylistId: number,
  db: PrismaClient | Prisma.TransactionClient = PrismaInstance.getInstance()
): Promise<OwnedLine | null> {
  const rows: any[] = await db.$queryRaw`
    SELECT ${OWNED_LINE_COLUMNS}
    FROM payment_has_playlist php
    INNER JOIN payments pm ON pm.id = php.paymentId
    INNER JOIN playlists pl ON pl.id = php.playlistId
    INNER JOIN users u ON u.id = ${lineOwnerSql()}
    WHERE php.id = ${paymentHasPlaylistId}
      AND u.id = ${userId}
    LIMIT 1`;
  return rows.length ? toOwnedLine(rows[0]) : null;
}

/** The line and its holder, whoever that is. */
export async function findLineWithOwner(
  paymentHasPlaylistId: number,
  db: PrismaClient | Prisma.TransactionClient = PrismaInstance.getInstance()
): Promise<OwnedLine | null> {
  const rows: any[] = await db.$queryRaw`
    SELECT ${OWNED_LINE_COLUMNS}
    FROM payment_has_playlist php
    INNER JOIN payments pm ON pm.id = php.paymentId
    INNER JOIN playlists pl ON pl.id = php.playlistId
    INNER JOIN users u ON u.id = ${lineOwnerSql()}
    WHERE php.id = ${paymentHasPlaylistId}
    LIMIT 1`;
  return rows.length ? toOwnedLine(rows[0]) : null;
}
