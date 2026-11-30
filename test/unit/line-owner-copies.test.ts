import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  gameRowUserId,
  gameRowsWhere,
  heldLinesWhere,
  holdsLineSql,
  lineRoleSql,
  mayUseGameRow,
  roleOf,
} from '../../src/lineOwner';

/**
 * Copy holders (src/gift.ts copy vouchers): people given some copies of a
 * line next to its owner. They never become its owner, and each has their
 * own quizzes and bingo files on the line.
 */
describe('line roles with copy holders', () => {
  const buyerLine = { ownerUserId: null, payment: { userId: 1 } };
  const givenLine = { ownerUserId: 7, payment: { userId: 1 } };

  it('is the owner for the buyer, or the recipient of the whole line', () => {
    expect(roleOf(buyerLine, 1, [])).toBe('owner');
    expect(roleOf(givenLine, 7, [])).toBe('owner');
    expect(roleOf(givenLine, 1, [])).toBeNull();
  });

  it('is a copy holder for those holding copies, never the owner', () => {
    expect(roleOf(buyerLine, 5, [5, 6])).toBe('copy');
    expect(roleOf(buyerLine, 1, [5])).toBe('owner');
    expect(roleOf(buyerLine, 9, [5, 6])).toBeNull();
  });

  it('keeps quizzes and bingo files apart: the owner\'s carry no user id', () => {
    expect(gameRowsWhere('owner', 1)).toEqual({ userId: null });
    expect(gameRowsWhere('copy', 5)).toEqual({ userId: 5 });
    expect(gameRowUserId('owner', 1)).toBeNull();
    expect(gameRowUserId('copy', 5)).toBe(5);
  });

  it('lets each holder use only their own quizzes and bingo files', () => {
    expect(mayUseGameRow({ userId: null }, 'owner', 1)).toBe(true);
    expect(mayUseGameRow({ userId: 5 }, 'owner', 1)).toBe(false);
    expect(mayUseGameRow({ userId: 5 }, 'copy', 5)).toBe(true);
    expect(mayUseGameRow({ userId: 6 }, 'copy', 5)).toBe(false);
    expect(mayUseGameRow({ userId: null }, 'copy', 5)).toBe(false);
    expect(mayUseGameRow({ userId: null }, null, 5)).toBe(false);
  });

  it('finds the lines a user owns or holds copies of', () => {
    expect(heldLinesWhere(5)).toEqual({
      OR: [
        { ownerUserId: 5 },
        { ownerUserId: null, payment: { userId: 5 } },
        { copyHolders: { some: { userId: 5 } } },
      ],
    });
  });

  it('builds the raw SQL from its aliases only', () => {
    const sql = (value: Prisma.Sql) => value.sql;
    expect(sql(holdsLineSql('php', 'p'))).toContain('u.id = COALESCE(php.ownerUserId, p.userId)');
    expect(sql(holdsLineSql('php', 'p'))).toContain('FROM line_copy_holders');
    expect(sql(lineRoleSql('php', 'p'))).toContain("THEN 'owner' ELSE 'copy' END");
    expect(() => holdsLineSql('php; DROP', 'p')).toThrow('invalid alias');
    expect(() => lineRoleSql('php', 'p', 'u)')).toThrow('invalid alias');
  });
});
