import { describe, expect, it } from 'vitest';
import type { SmartSource } from '../../src/lib/obsidian/corpus/types.js';
import { corpusOver } from '../_memory-corpus.js';
import {
  containsQueryToken,
  semanticNoteRanks,
  summarizeTrace,
  type EntryTrace,
  type RelevantTrace,
} from '../../eval/trace.js';

function src(p: string, v: number[]): [string, SmartSource] {
  return [p, { path: p, embedding: Float32Array.from(v), blocks: [] }];
}

describe('semanticNoteRanks', () => {
  const corpus = corpusOver(
    new Map([
      src('a.md', [1, 0, 0]),
      src('b.md', [0, 1, 0]),
      src('c.md', [0.7, 0.7, 0]),
      src('d.md', [0, 0, 1]),
      src('e.md', [0, 0, 1]),
    ]),
  );

  it('ranks every note with a vector, best first, 1-based', async () => {
    const ranks = await semanticNoteRanks([[1, 0, 0]], corpus);
    expect(ranks.size).toBe(5);
    expect(ranks.get('a.md')).toEqual({ rank: 1, similarity: expect.closeTo(1) as number });
    expect(ranks.get('c.md')?.rank).toBe(2);
    expect(ranks.get('b.md')?.similarity).toBeCloseTo(0);
  });

  it('scores a note by its best string, as the semantic leg merges seeds', async () => {
    const ranks = await semanticNoteRanks(
      [
        [1, 0, 0],
        [0, 1, 0],
      ],
      corpus,
    );
    // a and b each top one string: tied at 1, broken by path.
    expect(ranks.get('a.md')?.rank).toBe(1);
    expect(ranks.get('b.md')?.rank).toBe(2);
    expect(ranks.get('c.md')?.rank).toBe(3);
  });

  it('breaks equal similarities by path', async () => {
    const ranks = await semanticNoteRanks([[0, 0, 1]], corpus);
    expect(ranks.get('d.md')?.rank).toBe(1);
    expect(ranks.get('e.md')?.rank).toBe(2);
  });
});

describe('containsQueryToken', () => {
  it('matches any token of any string at a word start, after normalization', () => {
    expect(containsQueryToken('Notes about Vector search', ['vector db'])).toBe(true);
    expect(containsQueryToken('Векторний пошук', ['ВЕКТОР'])).toBe(true);
    expect(containsQueryToken('café menu', ['cafe'])).toBe(true);
    expect(containsQueryToken('nothing here', ['alpha', 'beta gamma'])).toBe(false);
  });

  it('does not count a match inside a word', () => {
    expect(containsQueryToken('megavector', ['vector'])).toBe(false);
    expect(containsQueryToken('see (vector)', ['vector'])).toBe(true);
  });
});

describe('summarizeTrace', () => {
  const rel = (overrides: Partial<RelevantTrace>): RelevantTrace => ({
    path: 'x.md',
    semantic_rank: 1,
    similarity: 0.9,
    quick_rank: 1,
    deep_rank: 1,
    has_query_token: true,
    ...overrides,
  });
  const entry = (id: string, relevant: RelevantTrace[]): EntryTrace => ({
    id,
    class: 'concept',
    lang: 'en',
    relevant,
  });

  const LIMITS = { pools: { quick: 3, deep: 8 }, floors: { quick: 0.5, deep: 0.4 } };

  it('buckets relevant notes by semantic rank', () => {
    const summary = summarizeTrace(
      [
        entry('q1', [
          rel({ semantic_rank: 1 }),
          rel({ semantic_rank: 3 }),
          rel({ semantic_rank: 8 }),
          rel({ semantic_rank: 60 }),
          rel({ semantic_rank: null, similarity: null }),
        ]),
      ],
      LIMITS,
    );
    expect(summary.relevant_notes).toBe(5);
    expect(summary.semantic_rank_buckets).toEqual({
      '1': 1,
      '2-3': 1,
      '4-8': 1,
      '9-20': 0,
      '21-50': 0,
      '51+': 1,
      no_vector: 1,
    });
  });

  it('counts notes missing from deep and those with no query token', () => {
    const summary = summarizeTrace(
      [
        entry('q1', [
          rel({ deep_rank: null, has_query_token: true }),
          // inside the deep pool, under the deep floor
          rel({ deep_rank: null, has_query_token: false, semantic_rank: 5, similarity: 0.3 }),
          // inside the deep pool, above the floor (cut by the merged cap)
          rel({ deep_rank: null, has_query_token: false, semantic_rank: 6, similarity: 0.6 }),
          rel({ deep_rank: null, has_query_token: false, semantic_rank: 30 }),
          rel({ deep_rank: 2, has_query_token: false }),
        ]),
      ],
      LIMITS,
    );
    expect(summary.missing_from_deep).toEqual({
      total: 4,
      no_query_token: 3,
      no_query_token_below_deep_pool: 1,
      no_query_token_in_pool_below_deep_floor: 1,
    });
  });

  it('counts hit@3 failures per effort and those below the semantic pool', () => {
    const summary = summarizeTrace(
      [
        // passes both
        entry('q1', [rel({})]),
        // fails quick only; best relevant note is inside the quick pool, under the quick floor
        entry('q2', [rel({ quick_rank: null, deep_rank: 2, semantic_rank: 2, similarity: 0.45 })]),
        // fails both; best relevant note at semantic rank 5: below quick pool, inside deep
        entry('q3', [
          rel({ quick_rank: 4, deep_rank: 4, semantic_rank: 5 }),
          rel({ quick_rank: null, deep_rank: null, semantic_rank: null }),
        ]),
        // fails both; below both pools and both floors
        entry('q4', [
          rel({ quick_rank: null, deep_rank: null, semantic_rank: 40, similarity: 0.2 }),
        ]),
      ],
      LIMITS,
    );
    expect(summary.hit_at_3_failures).toEqual({
      quick: { pool: 3, floor: 0.5, total: 3, below_pool: 2, below_floor: 2 },
      deep: { pool: 8, floor: 0.4, total: 2, below_pool: 1, below_floor: 1 },
    });
  });
});
