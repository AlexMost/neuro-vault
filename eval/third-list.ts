import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_MODEL_KEY, MODEL_KEYS } from '../src/lib/model-profiles.js';
import { EFFORT_PROFILES } from '../src/modules/semantic/effort-profiles.js';
import { adaptiveK, fuseRanks } from '../src/modules/semantic/rank-fusion.js';
import type { SearchEffort } from '../src/modules/semantic/types.js';
import { BackendError } from './backends.js';
import { GoldenSetError, isControl, type GoldenEntry } from './golden.js';
import { aggregate, scoreQuery, type Metrics } from './metrics.js';
import {
  hitChanges,
  loadPoolInputs,
  productionMismatches,
  semanticSeeds,
  type EntryInputs,
  type FusedNote,
  type TracePopulations,
} from './pools.js';
import { gitSha, resultsDirOf } from './report.js';

const EFFORTS: readonly SearchEffort[] = ['quick', 'deep'];

/**
 * The block list's own floors: none (every note with a block vector ranks), today's note floor,
 * the block rule's matched floor from #284, and a stricter one just under the block rule's
 * control top-1 p90 (0.613 in #284), above the median answerable top-1 (0.587).
 */
export const BLOCK_FLOORS: readonly (number | null)[] = [null, 0.45, 0.51, 0.6];

/**
 * Parses `--block-floors`: a comma-separated list of floors in [0, 1], or `none` for no floor.
 * A vault's matched floor is its own (a third list adds block-only notes on top of today's
 * seeds, so the floor that holds control noise is not the seed rule's), so the grid's floors
 * can be replaced without editing the script.
 */
export function parseBlockFloors(value: string): (number | null)[] {
  const floors = value.split(',').map((raw) => {
    const token = raw.trim();
    if (token === 'none') return null;
    const floor = Number(token);
    if (token === '' || !Number.isFinite(floor) || floor < 0 || floor > 1) {
      throw new GoldenSetError(
        `invalid --block-floors value "${raw}": expected numbers in [0, 1] or "none"`,
      );
    }
    return floor;
  });
  if (new Set(floors).size !== floors.length) {
    throw new GoldenSetError(`--block-floors lists a floor twice: ${value}`);
  }
  return floors;
}

/** The block list's pool per effort: the semantic pool's own size, then a smaller one. */
export const BLOCK_POOLS: Record<SearchEffort, readonly number[]> = {
  quick: [3, 2],
  deep: [8, 4],
};

/**
 * The block list's weight in the fusion. 1 is the primary legs' weight. At 0.5 a block-only
 * note ranks below any note one full leg found (lists are at most 10 long, `k` is 33); at 0.2 a
 * note found by note vector and blocks, both at deep rank 8, also ranks below a lexical-only
 * note at rank 1 (1.2 / 41 < 1 / 34).
 */
export const BLOCK_WEIGHTS: readonly number[] = [1, 0.5, 0.2];

/**
 * Whether the block list keeps the notes that are already semantic seeds (`all`), or drops them
 * after its pool cut so that it only adds candidates (`new`), as the retired expansion list did.
 * `new` is the arm #294's first grid called for: there, every hit@3 loss at deep came from seeds
 * that the block list ranked a second time.
 */
export const BLOCK_MEMBERSHIP = ['all', 'new'] as const;
export type BlockMembership = (typeof BLOCK_MEMBERSHIP)[number];

/**
 * One cell: today's note-vector seeds and lexical list, plus the block ranking cut at `floor`
 * (null: no floor) and `pool`, fused at `weight`. A pool of 0 is today's cell: no third list.
 */
export interface ThirdSpec {
  effort: SearchEffort;
  floor: number | null;
  pool: number;
  weight: number;
  membership: BlockMembership;
}

export const thirdCellId = (c: ThirdSpec): string =>
  c.pool === 0
    ? `${c.effort}/today`
    : `${c.effort}/block@${c.floor ?? 'none'}/pool${c.pool}/w${c.weight}/${c.membership}`;

/** One note of a three-source fused list: its RRF score and its 1-based rank in each list. */
export interface ThirdNote extends FusedNote {
  block_rank: number | null;
}

/**
 * Production's fusion (`fuseRanks`) of the note-vector seeds, the lexical list and the block
 * list. The block list enters through `fuseRanks`' third source, whose weight `fuseRanks`
 * already takes (`expansionWeight`; the expansion source it was built for is retired, #270):
 * score = 1 / (k + semantic rank) + 1 / (k + lexical rank) + weight / (k + block rank), summed
 * over the lists that hold the note. `k` is `adaptiveK` of the vault's note count, which a
 * third list does not change. An empty block list is the two-source production fusion.
 */
export function fuseThree(
  seeds: readonly string[],
  lexical: readonly string[],
  blocks: readonly string[],
  totalNotes: number,
  weight: number,
): ThirdNote[] {
  const rankIn = (list: readonly string[]) => new Map(list.map((p, i) => [p, i + 1]));
  const [semanticRank, lexicalRank, blockRank] = [rankIn(seeds), rankIn(lexical), rankIn(blocks)];
  return fuseRanks({
    sources: { semantic: [...seeds], lexical: [...lexical], expansion: [...blocks] },
    totalNotes,
    expansionWeight: weight,
  }).map((c) => ({
    path: c.path,
    score: c.score,
    semantic_rank: semanticRank.get(c.path) ?? null,
    lexical_rank: lexicalRank.get(c.path) ?? null,
    block_rank: blockRank.get(c.path) ?? null,
  }));
}

/** One entry's production-style list under a cell: the fused list cut at the merged cap. */
export interface ThirdEntry {
  id: string;
  returned: ThirdNote[];
  seeds: number;
  blocks: number;
  /** Block-list notes that are not semantic seeds: the candidates the third list adds. */
  blocks_new: number;
  fused_length: number;
  k: number;
}

export function runThirdCell(
  inputs: readonly EntryInputs[],
  spec: ThirdSpec,
  noteFloor: number,
): ThirdEntry[] {
  const { semanticPool, mergedCap } = EFFORT_PROFILES[spec.effort];
  return inputs.map(({ entry, ranks, lexical }) => {
    const seeds = semanticSeeds(ranks.note, semanticPool, noteFloor);
    const seedSet = new Set(seeds);
    const ranked = semanticSeeds(ranks.block, spec.pool, spec.floor ?? -Infinity);
    const blocks = spec.membership === 'new' ? ranked.filter((p) => !seedSet.has(p)) : ranked;
    const { paths, totalNotes } = lexical[spec.effort];
    const fused = fuseThree(seeds, paths, blocks, totalNotes, spec.weight);
    return {
      id: entry.id,
      returned: fused.slice(0, mergedCap),
      seeds: seeds.length,
      blocks: blocks.length,
      blocks_new: blocks.filter((p) => !seedSet.has(p)).length,
      fused_length: fused.length,
      k: adaptiveK(totalNotes),
    };
  });
}

/** Today's cell of each effort first, then floor × pool × weight × membership per effort. */
export function thirdGrid(floors: readonly (number | null)[] = BLOCK_FLOORS): ThirdSpec[] {
  return EFFORTS.flatMap((effort) => {
    if (BLOCK_POOLS[effort][0] !== EFFORT_PROFILES[effort].semanticPool) {
      throw new Error(`block pools for ${effort} must start at the semantic pool`);
    }
    const today: ThirdSpec = { effort, floor: null, pool: 0, weight: 0, membership: 'all' };
    return [
      today,
      ...BLOCK_MEMBERSHIP.flatMap((membership) =>
        floors.flatMap((floor) =>
          BLOCK_POOLS[effort].flatMap((pool) =>
            BLOCK_WEIGHTS.map((weight): ThirdSpec => ({ effort, floor, pool, weight, membership })),
          ),
        ),
      ),
    ];
  });
}

/** Which lists hold a note, as a key: `S` note vector, `L` lexical, `B` blocks (e.g. `SB`). */
export function legKey(n: ThirdNote): string {
  return (
    (n.semantic_rank !== null ? 'S' : '') +
    (n.lexical_rank !== null ? 'L' : '') +
    (n.block_rank !== null ? 'B' : '')
  );
}

/** Returned notes by leg key, and the relevant ones among them. */
export type LegTally = Record<string, { notes: number; relevant: number }>;

export function legTally(cell: readonly ThirdEntry[], golden: Map<string, GoldenEntry>): LegTally {
  const tally: LegTally = {};
  for (const e of cell) {
    const relevant = new Set(golden.get(e.id)!.relevant);
    for (const n of e.returned) {
      const row = (tally[legKey(n)] ??= { notes: 0, relevant: 0 });
      row.notes += 1;
      if (relevant.has(n.path)) row.relevant += 1;
    }
  }
  return tally;
}

/**
 * Relevant notes the cell drops from today's capped result, by the leg today had them from
 * (`S` semantic only, `L` lexical only, `SL` both), and the relevant notes it returns that today
 * did not, by their leg key in the cell. Answerable entries only.
 */
export interface Displacement {
  dropped: Record<string, number>;
  added: Record<string, number>;
}

export function displacement(
  cell: readonly ThirdEntry[],
  today: readonly ThirdEntry[],
  golden: Map<string, GoldenEntry>,
): Displacement {
  const todayById = new Map(today.map((e) => [e.id, e]));
  const out: Displacement = { dropped: {}, added: {} };
  for (const e of cell) {
    const g = golden.get(e.id)!;
    if (isControl(g)) continue;
    const relevant = new Set(g.relevant);
    const before = todayById.get(e.id)!.returned.filter((n) => relevant.has(n.path));
    const now = e.returned.filter((n) => relevant.has(n.path));
    const nowPaths = new Set(now.map((n) => n.path));
    const beforePaths = new Set(before.map((n) => n.path));
    for (const n of before) {
      if (!nowPaths.has(n.path)) out.dropped[legKey(n)] = (out.dropped[legKey(n)] ?? 0) + 1;
    }
    for (const n of now) {
      if (!beforePaths.has(n.path)) out.added[legKey(n)] = (out.added[legKey(n)] ?? 0) + 1;
    }
  }
  return out;
}

/**
 * Why an entry's hit@3 changed against today's cell. A gain: the relevant note now in the top 3
 * was not returned today (`block_new`), or was returned lower and its block rank lifted it
 * (`block_lift`). A loss: the notes that took today's relevant top-3 places are all block-only
 * (`block_only`), all found by another list plus blocks (`reinforced`), or some of each
 * (`mixed`). `cut` marks a loss whose relevant notes all fell out of the capped result.
 */
export interface ThirdChange {
  cell: string;
  id: string;
  class: GoldenEntry['class'];
  lang: GoldenEntry['lang'];
  change: 'gained' | 'lost';
  mechanism: 'block_new' | 'block_lift' | 'block_only' | 'reinforced' | 'mixed';
  cut: boolean;
}

export function changeMechanism(
  change: 'gained' | 'lost',
  cell: ThirdEntry,
  today: ThirdEntry,
  relevant: ReadonlySet<string>,
): Pick<ThirdChange, 'mechanism' | 'cut'> {
  if (change === 'gained') {
    const top = cell.returned.slice(0, 3).filter((n) => relevant.has(n.path));
    const before = new Set(today.returned.map((n) => n.path));
    return {
      mechanism: top.some((n) => !before.has(n.path)) ? 'block_new' : 'block_lift',
      cut: false,
    };
  }
  const todayTop = new Set(today.returned.slice(0, 3).map((n) => n.path));
  const intruders = cell.returned.slice(0, 3).filter((n) => !todayTop.has(n.path));
  const blockOnly = intruders.filter((n) => legKey(n) === 'B').length;
  const lostRelevant = today.returned.slice(0, 3).filter((n) => relevant.has(n.path));
  const kept = new Set(cell.returned.map((n) => n.path));
  return {
    mechanism:
      blockOnly === intruders.length ? 'block_only' : blockOnly === 0 ? 'reinforced' : 'mixed',
    cut: lostRelevant.every((n) => !kept.has(n.path)),
  };
}

export function thirdChanges(
  id: string,
  cell: readonly ThirdEntry[],
  today: readonly ThirdEntry[],
  golden: Map<string, GoldenEntry>,
): ThirdChange[] {
  const byId = (list: readonly ThirdEntry[]) => new Map(list.map((e) => [e.id, e]));
  const [cellById, todayById] = [byId(cell), byId(today)];
  const own = hitChanges([...cell], [...today], golden);
  return (['gained', 'lost'] as const).flatMap((change) =>
    own[change].map((entryId) => {
      const g = golden.get(entryId)!;
      return {
        cell: id,
        id: entryId,
        class: g.class,
        lang: g.lang,
        change,
        ...changeMechanism(
          change,
          cellById.get(entryId)!,
          todayById.get(entryId)!,
          new Set(g.relevant),
        ),
      };
    }),
  );
}

/** #283's two populations inside a cell; `via_blocks` counts those the block list holds. */
export interface ThirdPopulations {
  no_token: { total: number; returned: number; top3: number; via_blocks: number };
  failures: { total: number; hit_at_3: number };
}

export function thirdPopulations(
  cell: readonly ThirdEntry[],
  pops: TracePopulations,
  effort: SearchEffort,
  golden: Map<string, GoldenEntry>,
): ThirdPopulations {
  const byId = new Map(cell.map((e) => [e.id, e]));
  const find = (id: string, notePath: string) => {
    const returned = byId.get(id)?.returned ?? [];
    const i = returned.findIndex((n) => n.path === notePath);
    return i < 0 ? null : { index: i, note: returned[i] };
  };
  const found = pops.no_token.map(([id, p]) => find(id, p)).filter((f) => f !== null);
  const failures = pops.failures[effort];
  return {
    no_token: {
      total: pops.no_token.length,
      returned: found.length,
      top3: found.filter((f) => f.index < 3).length,
      via_blocks: found.filter((f) => f.note.block_rank !== null).length,
    },
    failures: {
      total: failures.length,
      hit_at_3: failures.filter((id) => {
        const relevant = new Set(golden.get(id)!.relevant);
        return (byId.get(id)?.returned ?? []).slice(0, 3).some((n) => relevant.has(n.path));
      }).length,
    },
  };
}

export interface ThirdSummary {
  cell: string;
  spec: ThirdSpec;
  metrics: Metrics;
  adaptive_k: number[];
  /** Mean block-list length, and of it the notes that are not seeds, per call. */
  blocks: { answerable_mean: number; control_mean: number; new_answerable_mean: number };
  fused_length_mean: number;
  returned: { answerable: LegTally; controls: LegTally };
  displacement: Displacement;
  populations: ThirdPopulations;
  vs_today: { gained: number; lost: number };
}

export function summarizeThird(
  spec: ThirdSpec,
  cell: readonly ThirdEntry[],
  today: readonly ThirdEntry[],
  golden: Map<string, GoldenEntry>,
  pops: TracePopulations,
): ThirdSummary {
  const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  const answerable = cell.filter((e) => !isControl(golden.get(e.id)!));
  const controls = cell.filter((e) => isControl(golden.get(e.id)!));
  const changes = hitChanges([...cell], [...today], golden);
  return {
    cell: thirdCellId(spec),
    spec,
    metrics: aggregate(
      cell.map((e) =>
        scoreQuery(
          golden.get(e.id)!,
          e.returned.map((n) => ({ path: n.path, score: n.score })),
          null,
        ),
      ),
    ),
    adaptive_k: [...new Set(cell.map((e) => e.k))].sort((a, b) => a - b),
    blocks: {
      answerable_mean: mean(answerable.map((e) => e.blocks)),
      control_mean: mean(controls.map((e) => e.blocks)),
      new_answerable_mean: mean(answerable.map((e) => e.blocks_new)),
    },
    fused_length_mean: mean(cell.map((e) => e.fused_length)),
    returned: { answerable: legTally(answerable, golden), controls: legTally(controls, golden) },
    displacement: displacement(cell, today, golden),
    populations: thirdPopulations(cell, pops, spec.effort, golden),
    vs_today: { gained: changes.gained.length, lost: changes.lost.length },
  };
}

export interface ThirdListSummary {
  entries: number;
  answerable: number;
  controls: number;
  /** Today's cell against the production pipeline, per effort: 0 when it reproduces it. */
  production_mismatches: Record<SearchEffort, number>;
  cells: ThirdSummary[];
}

export async function runThirdList(args: {
  vault: string;
  modelKey: string;
  blockFloors?: readonly (number | null)[];
}): Promise<{
  summary: ThirdListSummary;
  changes: ThirdChange[];
  cells: Record<string, ThirdEntry[]>;
  codeSha: string | null;
  vaultSha: string | null;
}> {
  const vaultRoot = path.resolve(args.vault);
  const { golden, similarity, inputs, production, pops } = await loadPoolInputs({
    vault: args.vault,
    modelKey: args.modelKey,
    script: 'eval:third-list',
  });
  const goldenById = new Map(golden.map((e) => [e.id, e]));
  const specs = thirdGrid(args.blockFloors);
  const cells = new Map(
    specs.map((spec) => [
      thirdCellId(spec),
      { spec, entries: runThirdCell(inputs, spec, similarity[spec.effort]) },
    ]),
  );
  const todayOf = (effort: SearchEffort) =>
    cells.get(thirdCellId({ effort, floor: null, pool: 0, weight: 0, membership: 'all' }))!.entries;
  const production_mismatches = Object.fromEntries(
    EFFORTS.map((effort) => [effort, productionMismatches(todayOf(effort), production[effort])]),
  ) as Record<SearchEffort, number>;
  const answerable = golden.filter((e) => !isControl(e)).length;
  return {
    summary: {
      entries: golden.length,
      answerable,
      controls: golden.length - answerable,
      production_mismatches,
      cells: [...cells.values()].map(({ spec, entries }) =>
        summarizeThird(spec, entries, todayOf(spec.effort), goldenById, pops),
      ),
    },
    changes: [...cells].flatMap(([id, { spec, entries }]) =>
      thirdChanges(id, entries, todayOf(spec.effort), goldenById),
    ),
    cells: Object.fromEntries([...cells].map(([id, { entries }]) => [id, entries])),
    codeSha: await gitSha(path.dirname(fileURLToPath(import.meta.url))),
    vaultSha: await gitSha(vaultRoot),
  };
}

const USAGE =
  'usage: npm run eval:third-list -- --vault <path> [--model <key>] [--block-floors <list>]';

function parseArgs(argv: string[]): {
  vault: string;
  modelKey: string;
  blockFloors: (number | null)[];
} {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (
      !['--vault', '--model', '--block-floors'].includes(flag) ||
      value === undefined ||
      value.startsWith('--')
    ) {
      throw new GoldenSetError(USAGE);
    }
    values.set(flag, value);
  }
  const vault = values.get('--vault');
  if (vault === undefined) throw new GoldenSetError(USAGE);
  const modelKey = values.get('--model') ?? DEFAULT_MODEL_KEY;
  if (!MODEL_KEYS.includes(modelKey)) {
    throw new GoldenSetError(`unknown model "${modelKey}" — supported: ${MODEL_KEYS.join(', ')}`);
  }
  const floorsArg = values.get('--block-floors');
  const blockFloors = floorsArg === undefined ? [...BLOCK_FLOORS] : parseBlockFloors(floorsArg);
  return { vault, modelKey, blockFloors };
}

const fmt = (x: number | null) => (x === null ? '—' : x.toFixed(3));

async function main(): Promise<void> {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { summary, changes, cells, codeSha, vaultSha } = await runThirdList(args);
    const dir = resultsDirOf(path.resolve(args.vault));
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = path.join(dir, `${stamp}-${args.modelKey}-third-list.json`);
    const report = {
      code_sha: codeSha,
      vault_sha: vaultSha,
      model_key: args.modelKey,
      summary,
      changes,
      cells,
    };
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`production mismatches: ${JSON.stringify(summary.production_mismatches)}`);
    console.log('cell | MRR | hit@3 | R@10 | ctl hit | ctl mean | k | +hit@3 | -hit@3');
    for (const c of summary.cells) {
      const o = c.metrics.overall;
      console.log(
        [
          c.cell,
          fmt(o.mrr),
          fmt(o.hit_at_3),
          fmt(o.recall_at_10),
          fmt(o.control_hit_rate),
          fmt(o.control_mean_results),
          c.adaptive_k.join(','),
          c.vs_today.gained,
          c.vs_today.lost,
        ].join(' | '),
      );
    }
    console.log(`report: ${file}`);
  } catch (error) {
    const known = error instanceof GoldenSetError || error instanceof BackendError;
    console.error(
      known
        ? error.message
        : error instanceof Error
          ? (error.stack ?? error.message)
          : String(error),
    );
    process.exitCode = 1;
  }
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  void main();
}
