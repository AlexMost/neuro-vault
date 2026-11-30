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
import { ruleNoteRanks, type RuleRanks } from '../../eval/blocks.js';
import type { GoldenEntry } from '../../eval/golden.js';
import { createLexicalContext, rankQuery } from '../../eval/pipelines.js';
import {
  attributeChanges,
  cellId,
  cellPopulations,
  fuseCandidates,
  fusedCandidates,
  gridCells,
  hitChanges,
  POOL_GRID,
  runCell,
  semanticSeeds,
  tracePopulations,
  type CellEntry,
  type CellSpec,
  type EntryInputs,
  type FusedNote,
} from '../../eval/pools.js';
import { rankBySimilarity, type EntryTrace } from '../../eval/trace.js';

// The production pipeline has no fallback under the default profile; keep the oracle the same.
const { fallback: _fallback, ...SIMILARITY } = TEST_SIMILARITY;

const ranksOf = (scores: Record<string, number>) =>
  rankBySimilarity(new Map(Object.entries(scores)));

describe('semanticSeeds', () => {
  const ranks = ranksOf({ a: 0.9, b: 0.7, c: 0.5, d: 0.3 });

  it('keeps notes at or above the floor, best first, cut at the pool', () => {
    expect(semanticSeeds(ranks, 10, 0.5)).toEqual(['a', 'b', 'c']);
    expect(semanticSeeds(ranks, 2, 0)).toEqual(['a', 'b']);
    expect(semanticSeeds(ranks, 10, 0.95)).toEqual([]);
  });
});

describe('fuseCandidates', () => {
  it('orders as production fuseRanks and records each leg rank', () => {
    const seeds = ['a', 'b', 'c'];
    const lexical = ['c', 'x', 'a'];
    const fused = fuseCandidates(seeds, lexical, 100);
    expect(fused.map((n) => [n.path, n.score])).toEqual(
      fuseRanks({ sources: { semantic: seeds, lexical, expansion: [] }, totalNotes: 100 }).map(
        (c) => [c.path, c.score],
      ),
    );
    const c = fused.find((n) => n.path === 'c')!;
    expect([c.semantic_rank, c.lexical_rank]).toEqual([3, 1]);
    expect(fused.find((n) => n.path === 'x')!.semantic_rank).toBeNull();
    expect(fuseCandidates(seeds, lexical, 100, 2)).toEqual(fused.slice(0, 2));
  });
});

const entry = (id: string, relevant: string[]): GoldenEntry => ({
  id,
  query: id,
  class: relevant.length === 0 ? 'control' : 'concept',
  lang: 'en',
  relevant,
});

const note = (p: string, semantic: number | null, lexical: number | null): FusedNote => ({
  path: p,
  score: 0,
  semantic_rank: semantic,
  lexical_rank: lexical,
});

const cellEntry = (id: string, returned: FusedNote[]): CellEntry => ({
  id,
  returned,
  seeds: returned.filter((n) => n.semantic_rank !== null).length,
  fused_length: returned.length,
  k: 5,
});

describe('hitChanges and attributeChanges', () => {
  const golden = [entry('q1', ['r1']), entry('q2', ['r2']), entry('c1', [])];
  const goldenById = new Map(golden.map((e) => [e.id, e]));
  const today = [
    cellEntry('q1', [
      note('x', 1, null),
      note('y', 2, null),
      note('z', null, 1),
      note('r1', null, 2),
    ]),
    cellEntry('q2', [note('r2', 1, null)]),
    cellEntry('c1', []),
  ];

  it('counts entries whose hit@3 differs, skipping controls', () => {
    const cell = [
      cellEntry('q1', [note('r1', 1, 2), note('x', 2, null)]),
      cellEntry('q2', []),
      cellEntry('c1', [note('n', 1, null)]),
    ];
    expect(hitChanges(cell, today, goldenById)).toEqual({ gained: ['q1'], lost: ['q2'] });
  });

  it('labels each change by mechanism and by the single-factor cells that show it', () => {
    const quick = (rule: 'note' | 'max', floor: number, pool: number): CellSpec => ({
      effort: 'quick',
      rule,
      floor,
      pool,
    });
    const [p0, p1] = POOL_GRID.quick;
    const todaySpec = quick('note', 0.5, p0);
    const poolSpec = quick('note', 0.5, p1);
    const ruleSpec = quick('max', 0.6, p0);
    const bothSpec = quick('max', 0.6, p1);
    // q1: the relevant note becomes a seed under the deeper pool (and under both changes).
    const gainedQ1 = cellEntry('q1', [note('r1', 3, 2), note('x', 1, null), note('y', 2, null)]);
    const cells = new Map(
      [
        [todaySpec, today],
        [poolSpec, [gainedQ1, today[1], today[2]]],
        [ruleSpec, [today[0], cellEntry('q2', [note('o', 1, null)]), today[2]]],
        [bothSpec, [gainedQ1, cellEntry('q2', [note('o', 1, null)]), today[2]]],
      ].map(([spec, entries]) => [
        cellId(spec as CellSpec),
        { spec: spec as CellSpec, entries: entries as CellEntry[] },
      ]),
    );
    const ranks = (scores: Record<string, number>): RuleRanks => ({
      note: ranksOf(scores),
      block: ranksOf(scores),
      max: ranksOf(scores),
    });
    const inputs: EntryInputs[] = golden.map((e) => ({
      entry: e,
      // q2's relevant note scores under the max rule's floor of 0.6
      ranks: ranks(e.id === 'q2' ? { r2: 0.55, o: 0.7 } : {}),
      lexical: {} as EntryInputs['lexical'],
    }));
    const changes = attributeChanges(cells, inputs, { quick: 0.5, deep: 0.5 });
    const row = (cell: CellSpec, id: string) =>
      changes.find((c) => c.cell === cellId(cell) && c.id === id);
    expect(row(poolSpec, 'q1')).toMatchObject({
      change: 'gained',
      mechanism: 'new_seed',
      source: 'pool',
    });
    expect(row(ruleSpec, 'q2')).toMatchObject({
      change: 'lost',
      mechanism: 'below_floor',
      source: 'rule',
    });
    expect(row(bothSpec, 'q1')).toMatchObject({ source: 'pool' });
    expect(row(bothSpec, 'q2')).toMatchObject({ source: 'rule' });
    expect(changes).toHaveLength(4);
  });
});

describe('tracePopulations and cellPopulations', () => {
  const trace: EntryTrace[] = [
    {
      id: 'q1',
      class: 'concept',
      lang: 'en',
      relevant: [
        {
          path: 'r1',
          semantic_rank: 9,
          similarity: 0.4,
          quick_rank: null,
          deep_rank: null,
          has_query_token: false,
        },
        {
          path: 'r2',
          semantic_rank: 1,
          similarity: 0.6,
          quick_rank: 2,
          deep_rank: 2,
          has_query_token: true,
        },
      ],
    },
    {
      id: 'q2',
      class: 'concept',
      lang: 'en',
      relevant: [
        {
          path: 'r3',
          semantic_rank: 4,
          similarity: 0.5,
          quick_rank: null,
          deep_rank: 5,
          has_query_token: false,
        },
      ],
    },
  ];

  it("re-counts #283's no-token misses and hit@3 failures inside a cell", () => {
    const pops = tracePopulations(trace);
    expect(pops.no_token).toEqual([['q1', 'r1']]);
    expect(pops.failures).toEqual({ quick: ['q2'], deep: ['q2'] });
    const golden = new Map([
      ['q1', entry('q1', ['r1', 'r2'])],
      ['q2', entry('q2', ['r3'])],
    ]);
    const cell = [
      cellEntry('q1', [note('r2', null, 1), note('r1', 4, null)]),
      cellEntry('q2', [note('r3', 1, 3)]),
    ];
    expect(cellPopulations(cell, pops, 'quick', golden)).toEqual({
      no_token: { total: 1, returned: 1, top3: 1, seeded: 1 },
      failures: { total: 1, hit_at_3: 1 },
    });
  });
});

describe('gridCells', () => {
  it("starts each effort at today's rule, floor and pool", () => {
    const cells = gridCells(SIMILARITY);
    for (const effort of ['quick', 'deep'] as SearchEffort[]) {
      expect(cells.find((c) => c.effort === effort)).toEqual({
        effort,
        rule: 'note',
        floor: SIMILARITY[effort],
        pool: EFFORT_PROFILES[effort].semanticPool,
      });
    }
    expect(cells).toHaveLength(18);
  });
});

// Ten notes fanned away from the first query vector, two of them holding the query term; the
// second string points the other way, so the seed merge across strings is exercised.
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
      // n9's one block points straight at the first string: it wins only under `max`.
      const blocks = i === 9 ? [block('#B', [1, 0, 0])] : [];
      return [p, { path: p, embedding: Float32Array.from([Math.cos(t), Math.sin(t), 0]), blocks }];
    }),
  );
}

describe('the re-implemented fused list', () => {
  let vaultRoot: string;
  afterEach(async () => rm(vaultRoot, { recursive: true, force: true }));

  async function makeVault(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'eval-pools-'));
    await mkdir(path.join(root, 'Notes'), { recursive: true });
    for (let i = 0; i < FAN; i++) {
      const body = i === 3 || i === 8 ? 'prose mentioning quirkyterm' : 'filler prose';
      await writeFile(path.join(root, fanPath(i)), `# n${i}\n\n${body}\n`);
    }
    await writeFile(path.join(root, 'Notes/lexical only.md'), '# lo\n\nquirkyterm again\n');
    return root;
  }

  const queries = ['quirkyterm', 'sideways'];
  const vectors = new Map([
    ['quirkyterm', [1, 0, 0]],
    ['sideways', [0, 1, 0]],
  ]);

  it("reproduces the production pipeline at today's rule, floor and pool", async () => {
    vaultRoot = await makeVault();
    const context = await createLexicalContext(vaultRoot);
    const corpus = corpusOver(fanSources());
    const paths = [...fanSources().keys()];
    const ranks = await ruleNoteRanks([...vectors.values()], corpus, paths);
    const lexical = {} as EntryInputs['lexical'];
    for (const effort of ['quick', 'deep'] as SearchEffort[]) {
      const result = await context.lexical.search({
        queries,
        noteCap: EFFORT_PROFILES[effort].lexicalNoteCap,
        perNoteCap: 3,
      });
      lexical[effort] = { paths: result.notes.map((n) => n.path), totalNotes: result.totalNotes };
    }
    const inputs: EntryInputs[] = [{ entry: entry('q1', [fanPath(3)]), ranks, lexical }];
    for (const spec of gridCells(SIMILARITY)) {
      if (spec.rule !== 'note' || spec.pool !== POOL_GRID[spec.effort][0]) continue;
      const production = await rankQuery({
        pipeline: 'fused',
        shape: { run: 'production', effort: spec.effort },
        queries,
        vectors,
        corpus,
        context,
        similarity: SIMILARITY,
      });
      const [mine] = runCell(inputs, spec);
      expect(mine.returned.map((n) => [n.path, n.score])).toEqual(
        production.map((r) => [r.path, r.score]),
      );
      // Non-vacuity: both legs reach the list.
      expect(mine.returned.some((n) => n.semantic_rank !== null)).toBe(true);
      expect(mine.returned.some((n) => n.semantic_rank === null)).toBe(true);
    }
  });

  it('serves the fused candidates at any depth before the merged cap', async () => {
    vaultRoot = await makeVault();
    const context = await createLexicalContext(vaultRoot);
    const corpus = corpusOver(fanSources());
    const args = {
      queries,
      queryVectors: [...vectors.values()],
      corpus,
      lexical: context.lexical,
      paths: [...fanSources().keys()],
      floor: 0,
      effort: 'quick' as const,
    };
    const deep = await fusedCandidates({ ...args, rule: 'note', semanticPool: 10, depth: 40 });
    // Past the quick merged cap of 5: every seed plus every lexical note.
    expect(deep.candidates.length).toBeGreaterThan(EFFORT_PROFILES.quick.mergedCap);
    expect(deep.candidates.length).toBe(11);
    const short = await fusedCandidates({ ...args, rule: 'note', semanticPool: 10, depth: 4 });
    expect(short.candidates).toEqual(deep.candidates.slice(0, 4));
    expect(short.k).toBe(5);
    // Under `max`, n9's block lifts it into a pool of two; its note vector does not.
    const seedsOf = async (rule: 'note' | 'max') =>
      (await fusedCandidates({ ...args, rule, semanticPool: 2, depth: 10 })).candidates
        .filter((n) => n.semantic_rank !== null)
        .map((n) => n.path);
    expect(await seedsOf('note')).not.toContain(fanPath(9));
    expect(await seedsOf('max')).toContain(fanPath(9));
  });
});
