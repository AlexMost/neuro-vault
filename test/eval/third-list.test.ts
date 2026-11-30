import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SmartBlock, SmartSource } from '../../src/lib/obsidian/corpus/types.js';
import { EFFORT_PROFILES } from '../../src/modules/semantic/effort-profiles.js';
import { fuseRanks } from '../../src/modules/semantic/rank-fusion.js';
import type { SearchEffort } from '../../src/modules/semantic/types.js';
import { TEST_SIMILARITY } from '../_identity.js';
import { corpusOver } from '../_memory-corpus.js';
import { ruleNoteRanks } from '../../eval/blocks.js';
import type { GoldenEntry } from '../../eval/golden.js';
import { createLexicalContext, rankQuery } from '../../eval/pipelines.js';
import { fuseCandidates, type EntryInputs, type TracePopulations } from '../../eval/pools.js';
import {
  BLOCK_FLOORS,
  BLOCK_MEMBERSHIP,
  BLOCK_POOLS,
  BLOCK_WEIGHTS,
  changeMechanism,
  displacement,
  fuseThree,
  legKey,
  parseBlockFloors,
  runThirdCell,
  thirdCellId,
  thirdChanges,
  thirdGrid,
  thirdPopulations,
  type ThirdEntry,
  type ThirdNote,
} from '../../eval/third-list.js';

const { fallback: _fallback, ...SIMILARITY } = TEST_SIMILARITY;

describe('fuseThree', () => {
  it('fuses the block list as fuseRanks weights its third source, recording each rank', () => {
    const seeds = ['a', 'b'];
    const lexical = ['c', 'a'];
    const blocks = ['d', 'b', 'c'];
    const fused = fuseThree(seeds, lexical, blocks, 100, 0.5);
    expect(fused.map((n) => [n.path, n.score])).toEqual(
      fuseRanks({
        sources: { semantic: seeds, lexical, expansion: blocks },
        totalNotes: 100,
        expansionWeight: 0.5,
      }).map((c) => [c.path, c.score]),
    );
    const b = fused.find((n) => n.path === 'b')!;
    expect([b.semantic_rank, b.lexical_rank, b.block_rank]).toEqual([2, null, 2]);
    // k = 10 at 100 notes: a block-only rank-1 note at weight 0.5 scores half a primary rank 1.
    expect(fused.find((n) => n.path === 'd')!.score).toBeCloseTo(0.5 / 11);
  });

  it('is the two-source production fusion when the block list is empty', () => {
    const fused = fuseThree(['a', 'b'], ['b', 'x'], [], 100, 1);
    expect(fused.map((n) => [n.path, n.score])).toEqual(
      fuseCandidates(['a', 'b'], ['b', 'x'], 100).map((n) => [n.path, n.score]),
    );
    expect(fused.every((n) => n.block_rank === null)).toBe(true);
  });
});

describe('thirdGrid', () => {
  it("starts each effort at today's cell, then floor × pool × weight", () => {
    const grid = thirdGrid();
    const perEffort = 1 + BLOCK_FLOORS.length * 2 * BLOCK_WEIGHTS.length * BLOCK_MEMBERSHIP.length;
    expect(grid).toHaveLength(2 * perEffort);
    for (const effort of ['quick', 'deep'] as SearchEffort[]) {
      const own = grid.filter((s) => s.effort === effort);
      expect(thirdCellId(own[0])).toBe(`${effort}/today`);
      expect(BLOCK_POOLS[effort][0]).toBe(EFFORT_PROFILES[effort].semanticPool);
      expect(new Set(own.slice(1).map(thirdCellId)).size).toBe(perEffort - 1);
    }
    expect(
      thirdCellId({ effort: 'deep', floor: null, pool: 8, weight: 0.5, membership: 'new' }),
    ).toBe('deep/block@none/pool8/w0.5/new');
  });

  it('replaces the floors with the ones it is given, keeping today first', () => {
    const grid = thirdGrid([0.54, null]);
    const own = grid.filter((s) => s.effort === 'deep');
    expect(own).toHaveLength(1 + 2 * 2 * BLOCK_WEIGHTS.length * BLOCK_MEMBERSHIP.length);
    expect(thirdCellId(own[0])).toBe('deep/today');
    expect(new Set(own.slice(1).map((s) => s.floor))).toEqual(new Set([0.54, null]));
  });
});

describe('parseBlockFloors', () => {
  it('reads numbers and none, in order', () => {
    expect(parseBlockFloors('none, 0.45,0.54')).toEqual([null, 0.45, 0.54]);
  });

  it.each(['', '0.5,', 'abc', '1.2', '-0.1', '0.5,0.5'])('rejects %j', (value) => {
    expect(() => parseBlockFloors(value)).toThrow(/--block-floors/);
  });
});

const entry = (id: string, relevant: string[]): GoldenEntry => ({
  id,
  query: id,
  class: relevant.length === 0 ? 'control' : 'concept',
  lang: 'en',
  relevant,
});

const n = (p: string, s: number | null, l: number | null, b: number | null): ThirdNote => ({
  path: p,
  score: 0,
  semantic_rank: s,
  lexical_rank: l,
  block_rank: b,
});

const cellEntry = (id: string, returned: ThirdNote[]): ThirdEntry => ({
  id,
  returned,
  seeds: 0,
  blocks: 0,
  blocks_new: 0,
  fused_length: returned.length,
  k: 33,
});

describe('legKey', () => {
  it('names the lists that hold a note', () => {
    expect(legKey(n('a', 1, null, 2))).toBe('SB');
    expect(legKey(n('a', null, null, 1))).toBe('B');
    expect(legKey(n('a', 1, 1, 1))).toBe('SLB');
  });
});

describe('changeMechanism and thirdChanges', () => {
  const relevant = new Set(['r']);

  it('labels a gain by whether the relevant note was returned today', () => {
    const today = cellEntry('q', [n('x', 1, null, null), n('y', 2, null, null)]);
    const lifted = cellEntry('q', [n('r', 4, null, 1)]);
    const todayWithR = cellEntry('q', [
      ...today.returned,
      n('z', 3, null, null),
      n('r', 4, null, null),
    ]);
    expect(changeMechanism('gained', lifted, today, relevant).mechanism).toBe('block_new');
    expect(changeMechanism('gained', lifted, todayWithR, relevant).mechanism).toBe('block_lift');
  });

  it('labels a loss by the notes that took the top-3 places, and marks a cut', () => {
    const today = cellEntry('q', [
      n('r', null, 1, null),
      n('x', 1, null, null),
      n('y', 2, null, null),
    ]);
    const byBlockOnly = cellEntry('q', [
      n('x', 1, null, 1),
      n('y', 2, null, 2),
      n('b', null, null, 3),
      n('r', null, 1, null),
    ]);
    expect(changeMechanism('lost', byBlockOnly, today, relevant)).toEqual({
      mechanism: 'block_only',
      cut: false,
    });
    const byReinforced = cellEntry('q', [
      n('x', 1, null, 1),
      n('y', 2, null, 2),
      n('z', 3, null, 3),
    ]);
    expect(changeMechanism('lost', byReinforced, today, relevant)).toEqual({
      mechanism: 'reinforced',
      cut: true,
    });
  });

  it('lists every hit@3 change against today, skipping controls', () => {
    const golden = new Map([
      ['q1', entry('q1', ['r'])],
      ['q2', entry('q2', ['r'])],
      ['c', entry('c', [])],
    ]);
    const today = [
      cellEntry('q1', [n('r', 1, null, null)]),
      cellEntry('q2', [n('x', 1, null, null)]),
      cellEntry('c', []),
    ];
    const cell = [
      cellEntry('q1', [
        n('a', 1, 1, 1),
        n('b', null, 1, 1),
        n('d', null, null, 1),
        n('r', 1, null, null),
      ]),
      cellEntry('q2', [n('r', null, null, 1), n('x', 1, null, null)]),
      cellEntry('c', [n('b', null, null, 1)]),
    ];
    const changes = thirdChanges('cell', cell, today, golden);
    expect(changes.map((c) => [c.id, c.change, c.mechanism])).toEqual([
      ['q2', 'gained', 'block_new'],
      ['q1', 'lost', 'mixed'],
    ]);
  });
});

describe('displacement and thirdPopulations', () => {
  const golden = new Map([
    ['q1', entry('q1', ['r1', 'r2'])],
    ['q2', entry('q2', ['r3'])],
  ]);
  const today = [
    cellEntry('q1', [n('r1', null, 1, null), n('r2', 1, null, null)]),
    cellEntry('q2', [n('x', 1, 1, null)]),
  ];
  const cell = [
    cellEntry('q1', [n('b', null, null, 1), n('r2', 1, null, 2)]),
    cellEntry('q2', [n('r3', null, null, 1), n('x', 1, 1, null)]),
  ];

  it('counts relevant notes dropped by their leg today and added by their leg now', () => {
    expect(displacement(cell, today, golden)).toEqual({
      dropped: { L: 1 },
      added: { B: 1 },
    });
  });

  it("re-counts #283's populations, noting those the block list holds", () => {
    const pops: TracePopulations = {
      no_token: [
        ['q2', 'r3'],
        ['q1', 'r1'],
      ],
      failures: { quick: ['q2'], deep: [] },
    };
    expect(thirdPopulations(cell, pops, 'quick', golden)).toEqual({
      no_token: { total: 2, returned: 1, top3: 1, via_blocks: 1 },
      failures: { total: 1, hit_at_3: 1 },
    });
  });
});

// Ten notes fanned away from the first query vector, two of them holding the query term. n9's
// one block points straight at the first string, so only the block list ranks it first.
const FAN = 10;
const fanPath = (i: number) => `Notes/n${i}.md`;
const block = (key: string, v: number[]): SmartBlock => ({
  key,
  heading: key.slice(1),
  lines: [1, 2],
  embedding: Float32Array.from(v),
});

function fanSources(): Map<string, SmartSource> {
  return new Map(
    Array.from({ length: FAN }, (_, i): [string, SmartSource] => {
      const t = i / FAN;
      const p = fanPath(i);
      const blocks = i === 9 ? [block('#B', [1, 0, 0])] : [block('#A', [0.3, 0, Math.sqrt(0.91)])];
      return [p, { path: p, embedding: Float32Array.from([Math.cos(t), Math.sin(t), 0]), blocks }];
    }),
  );
}

describe('the three-source fused list', () => {
  let vaultRoot: string;
  afterEach(async () => rm(vaultRoot, { recursive: true, force: true }));

  async function makeVault(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'eval-third-'));
    await mkdir(path.join(root, 'Notes'), { recursive: true });
    for (let i = 0; i < FAN; i++) {
      const body = i === 3 || i === 8 ? 'prose mentioning quirkyterm' : 'filler prose';
      await writeFile(path.join(root, fanPath(i)), `# n${i}\n\n${body}\n`);
    }
    return root;
  }

  const queries = ['quirkyterm', 'sideways'];
  const vectors = new Map([
    ['quirkyterm', [1, 0, 0]],
    ['sideways', [0, 1, 0]],
  ]);

  it("reproduces the production pipeline in today's cell and adds block notes beside it", async () => {
    vaultRoot = await makeVault();
    const context = await createLexicalContext(vaultRoot);
    const corpus = corpusOver(fanSources());
    const ranks = await ruleNoteRanks([...vectors.values()], corpus, [...fanSources().keys()]);
    const lexical = {} as EntryInputs['lexical'];
    for (const effort of ['quick', 'deep'] as SearchEffort[]) {
      const result = await context.lexical.search({
        queries,
        noteCap: EFFORT_PROFILES[effort].lexicalNoteCap,
        perNoteCap: 3,
      });
      lexical[effort] = { paths: result.notes.map((r) => r.path), totalNotes: result.totalNotes };
    }
    const inputs: EntryInputs[] = [{ entry: entry('q1', [fanPath(3)]), ranks, lexical }];
    for (const effort of ['quick', 'deep'] as SearchEffort[]) {
      const production = await rankQuery({
        pipeline: 'fused',
        shape: { run: 'production', effort },
        queries,
        vectors,
        corpus,
        context,
        similarity: SIMILARITY,
      });
      const [today] = runThirdCell(
        inputs,
        { effort, floor: null, pool: 0, weight: 0, membership: 'all' },
        SIMILARITY[effort],
      );
      expect(today.returned.map((r) => [r.path, r.score])).toEqual(
        production.map((r) => [r.path, r.score]),
      );
      expect(today.blocks).toBe(0);
      const [withBlocks] = runThirdCell(
        inputs,
        { effort, floor: 0.9, pool: BLOCK_POOLS[effort][0], weight: 1, membership: 'all' },
        SIMILARITY[effort],
      );
      // Only n9's block clears 0.9. It is a seed at deep (by the second string), not at quick,
      // where the third list adds it as a new note.
      expect(withBlocks.blocks).toBe(1);
      expect(withBlocks.blocks_new).toBe(effort === 'quick' ? 1 : 0);
      expect(withBlocks.returned.find((r) => r.path === fanPath(9))?.block_rank).toBe(1);
      // Dropping the seeds from the block list leaves only the notes it adds.
      const [onlyNew] = runThirdCell(
        inputs,
        { effort, floor: 0, pool: FAN, weight: 1, membership: 'new' },
        SIMILARITY[effort],
      );
      const [all] = runThirdCell(
        inputs,
        { effort, floor: 0, pool: FAN, weight: 1, membership: 'all' },
        SIMILARITY[effort],
      );
      expect(onlyNew.blocks).toBe(all.blocks_new);
      expect(onlyNew.blocks).toBeLessThan(all.blocks);
      expect(onlyNew.returned.every((r) => r.semantic_rank === null || r.block_rank === null)).toBe(
        true,
      );
    }
  });
});
