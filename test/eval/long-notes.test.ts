import { describe, expect, it } from 'vitest';
import type { RuleRanks } from '../../eval/blocks.js';
import { armId, longRuleSeeds, matchedLongFloor, matchedOffset } from '../../eval/long-notes.js';
import { semanticSeeds } from '../../eval/pools.js';
import { rankBySimilarity } from '../../eval/trace.js';

const ranksOf = (scores: Record<string, number>) =>
  rankBySimilarity(new Map(Object.entries(scores)));

/** Rule ranks from note similarities and best-block similarities (max derived). */
function rules(note: Record<string, number>, block: Record<string, number>): RuleRanks {
  const max = Object.fromEntries(
    Object.entries(note).map(([p, s]) => [p, Math.max(s, block[p] ?? -Infinity)]),
  );
  return { note: ranksOf(note), block: ranksOf(block), max: ranksOf(max) };
}

describe('longRuleSeeds', () => {
  const r = rules(
    { short: 0.6, longA: 0.4, longB: 0.47, mid: 0.46, tie: 0.46 },
    { short: 0.9, longA: 0.62, longB: 0.5, mid: 0.8, tie: 0.8 },
  );

  it("is today's note-rule seed list when no note is long", () => {
    for (const pool of [1, 3, 8]) {
      expect(longRuleSeeds(r, () => false, pool, 0.45, 0.51)).toEqual(
        semanticSeeds(r.note, pool, 0.45),
      );
    }
  });

  it('scores a long note by its best block, under its own floor', () => {
    const isLong = (p: string) => p.startsWith('long');
    // longA (0.62 by block) clears 0.51; longB (0.50 by block) does not; short notes keep 0.45.
    expect(longRuleSeeds(r, isLong, 8, 0.45, 0.51)).toEqual(['longA', 'short', 'mid', 'tie']);
    // At the note floor both long notes clear it by their block.
    expect(longRuleSeeds(r, isLong, 8, 0.45, 0.45)).toEqual([
      'longA',
      'short',
      'longB',
      'mid',
      'tie',
    ]);
  });

  it("lowers a long note's block by the offset, never below its note vector", () => {
    const isLong = (p: string) => p.startsWith('long');
    // Offset 0.15: longA scores max(0.40, 0.47) = 0.47; longB keeps its note vector 0.47.
    expect(longRuleSeeds(r, isLong, 8, 0.45, 0.45, 0.15)).toEqual([
      'short',
      'longA',
      'longB',
      'mid',
      'tie',
    ]);
    // Offset 0.2: longA's block (0.42) and note (0.40) both miss the floor; longB keeps 0.47.
    expect(longRuleSeeds(r, isLong, 8, 0.45, 0.45, 0.2)).toEqual(['short', 'longB', 'mid', 'tie']);
  });

  it('never lets a short note use its block', () => {
    expect(longRuleSeeds(r, () => false, 8, 0.45, 0.45)).not.toContain('longA');
    expect(longRuleSeeds(r, (p) => p === 'longA', 1, 0.45, 0.45)).toEqual(['longA']);
  });
});

describe('matchedLongFloor', () => {
  // Today one control seeds (note 0.47); a long note's block would let a second through
  // until the long floor passes its block score 0.55.
  const controls = [
    rules({ a: 0.47, b: 0.3 }, { a: 0.48, b: 0.3 }),
    rules({ c: 0.4, d: 0.3 }, { c: 0.55, d: 0.3 }),
  ];

  it('is the lowest grid floor holding the control count at the note floor', () => {
    expect(matchedLongFloor(controls, (p) => p === 'c', 0.45, [0.45, 0.5, 0.55, 0.56])).toBe(0.56);
    expect(matchedLongFloor(controls, () => false, 0.45, [0.45, 0.5])).toBe(0.45);
  });

  it('is null when no grid floor gets there', () => {
    expect(matchedLongFloor(controls, (p) => p === 'c', 0.45, [0.45, 0.5])).toBeNull();
  });
});

describe('matchedOffset', () => {
  const controls = [
    rules({ a: 0.47, b: 0.3 }, { a: 0.48, b: 0.3 }),
    rules({ c: 0.4, d: 0.3 }, { c: 0.55, d: 0.3 }),
  ];

  it('is the lowest offset holding the control count under the one note floor', () => {
    // c's block 0.55 must drop under 0.45: an offset above 0.10.
    expect(matchedOffset(controls, (p) => p === 'c', 0.45, [0, 0.05, 0.1, 0.11])).toBe(0.11);
    expect(matchedOffset(controls, () => false, 0.45, [0, 0.05])).toBe(0);
  });
});

describe('armId', () => {
  it('names each arm', () => {
    expect(armId('quick', { kind: 'today' })).toBe('quick/today');
    expect(armId('deep', { kind: 'max', floor: 0.51 })).toBe('deep/max@0.51');
    expect(armId('deep', { kind: 'long', limit: 'cut', longFloor: 0.53, matched: true })).toBe(
      'deep/long:cut@0.53 (matched)',
    );
    expect(armId('quick', { kind: 'offset', limit: 4000, offset: 0.06, matched: true })).toBe(
      'quick/long:4000-0.06 (matched)',
    );
  });
});
