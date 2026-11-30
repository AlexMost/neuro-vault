import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ICorpusReader } from '../src/lib/obsidian/corpus/corpus.js';
import { corpusIdentityOf } from '../src/lib/obsidian/corpus/identity.js';
import type { ILexicalReader } from '../src/lib/obsidian/lexical/index.js';
import {
  DEFAULT_MODEL_KEY,
  identityOf,
  MODEL_KEYS,
  resolveModelProfile,
  type SimilarityDefaults,
} from '../src/lib/model-profiles.js';
import {
  EFFORT_PROFILES,
  LEXICAL_PER_NOTE_CAP,
  lexicalPool,
} from '../src/modules/semantic/effort-profiles.js';
import { EmbeddingService } from '../src/modules/semantic/embedding-service.js';
import { adaptiveK, fuseRanks } from '../src/modules/semantic/rank-fusion.js';
import type { SearchEffort } from '../src/modules/semantic/types.js';
import { BackendError, loadCorpus, notesWithVectors } from './backends.js';
import { ruleNoteRanks, type NoteRule, type RuleRanks } from './blocks.js';
import { GoldenSetError, isControl, loadGoldenSet, queriesOf, type GoldenEntry } from './golden.js';
import { aggregate, scoreQuery, type Metrics } from './metrics.js';
import { createLexicalContext, rankQuery } from './pipelines.js';
import { gitSha, resultsDirOf } from './report.js';
import { runTrace, type EntryTrace, type NoteRank } from './trace.js';

const EFFORTS: readonly SearchEffort[] = ['quick', 'deep'];

/**
 * The `max` rule's matched floor from #284: the lowest floor whose semantic-leg control hit
 * rate is no higher than the note vector's at 0.45 on the golden set.
 */
export const MATCHED_MAX_FLOOR = 0.51;

/**
 * The seed rules and floors a production-style run is repeated under. A null floor is the
 * profile's own floor at the run's effort (today's), so the first arm is today's semantic leg;
 * `max` at the profile's floor shows the extra control noise a block-based score lets through.
 */
export interface SeedArm {
  rule: NoteRule;
  floor: number | null;
}

export const SEED_ARMS: readonly SeedArm[] = [
  { rule: 'note', floor: null },
  { rule: 'max', floor: MATCHED_MAX_FLOOR },
  { rule: 'max', floor: null },
];

/** Semantic pool depths per effort; the first is the effort profile's own pool (today's). */
export const POOL_GRID: Record<SearchEffort, readonly number[]> = {
  quick: [3, 5, 10],
  deep: [8, 10, 20],
};

/**
 * The semantic leg's seeds under a rule: notes at or above `floor`, best first, cut at `pool`.
 * `ranks` is in rank order (as {@link ruleNoteRanks} builds it), so this is production's seed
 * set for the note rule: a per-string read at the floor merged by best similarity and cut at the
 * pool keeps exactly the top `pool` notes by best similarity over the strings.
 */
export function semanticSeeds(
  ranks: ReadonlyMap<string, NoteRank>,
  pool: number,
  floor: number,
): string[] {
  const seeds: string[] = [];
  for (const [notePath, { similarity }] of ranks) {
    if (seeds.length >= pool || similarity < floor) break;
    seeds.push(notePath);
  }
  return seeds;
}

/** One note of a fused list: its RRF score and its 1-based rank in each leg that had it. */
export interface FusedNote {
  path: string;
  score: number;
  semantic_rank: number | null;
  lexical_rank: number | null;
}

/**
 * Production's fusion (`fuseRanks`, expansion empty as in every effort profile since #270) of a
 * seed list and a lexical list, best first, cut at `depth` — the fused list before the merged
 * cap. Its length is at most `seeds.length + lexical.length`.
 */
export function fuseCandidates(
  seeds: readonly string[],
  lexical: readonly string[],
  totalNotes: number,
  depth = Infinity,
): FusedNote[] {
  const semanticRank = new Map(seeds.map((p, i) => [p, i + 1]));
  const lexicalRank = new Map(lexical.map((p, i) => [p, i + 1]));
  return fuseRanks({
    sources: { semantic: [...seeds], lexical: [...lexical], expansion: [] },
    totalNotes,
  })
    .slice(0, depth)
    .map((c) => ({
      path: c.path,
      score: c.score,
      semantic_rank: semanticRank.get(c.path) ?? null,
      lexical_rank: lexicalRank.get(c.path) ?? null,
    }));
}

/**
 * One call's fused candidates at an arbitrary depth, before any merged cap: the production
 * lexical leg (its reader, its per-note cap) and the semantic leg re-implemented under `rule`,
 * `floor` and `semanticPool`, fused as production fuses them. A depth past
 * `semanticPool + lexicalNoteCap` is out of reach: raise the pools to fill it. The lexical
 * note cap defaults to the effort's own (`lexicalPool` beside a semantic leg).
 */
export async function fusedCandidates(args: {
  queries: string[];
  queryVectors: number[][];
  corpus: ICorpusReader;
  lexical: ILexicalReader;
  /** The notes whose blocks count for a block-based rule (`notesWithVectors`). */
  paths: readonly string[];
  rule: NoteRule;
  floor: number;
  semanticPool: number;
  effort: SearchEffort;
  lexicalNoteCap?: number;
  depth: number;
}): Promise<{ candidates: FusedNote[]; k: number }> {
  const ranks = await ruleNoteRanks(args.queryVectors, args.corpus, args.paths);
  const lexical = await args.lexical.search({
    queries: args.queries,
    noteCap: args.lexicalNoteCap ?? lexicalPool(args.effort, false),
    perNoteCap: LEXICAL_PER_NOTE_CAP,
  });
  const seeds = semanticSeeds(ranks[args.rule], args.semanticPool, args.floor);
  return {
    candidates: fuseCandidates(
      seeds,
      lexical.notes.map((n) => n.path),
      lexical.totalNotes,
      args.depth,
    ),
    k: adaptiveK(lexical.totalNotes),
  };
}

/** What a cell needs of one golden entry: its rule ranks and each effort's lexical list. */
export interface EntryInputs {
  entry: GoldenEntry;
  ranks: RuleRanks;
  lexical: Record<SearchEffort, { paths: string[]; totalNotes: number }>;
}

export interface CellSpec {
  effort: SearchEffort;
  rule: NoteRule;
  floor: number;
  pool: number;
}

export const cellId = (c: CellSpec): string => `${c.effort}/${c.rule}@${c.floor}/pool${c.pool}`;

/** One entry's production-style list under a cell: the fused list cut at the merged cap. */
export interface CellEntry {
  id: string;
  returned: FusedNote[];
  seeds: number;
  /** The fused list's length before the merged cap. */
  fused_length: number;
  k: number;
}

export function runCell(inputs: readonly EntryInputs[], spec: CellSpec): CellEntry[] {
  const cap = EFFORT_PROFILES[spec.effort].mergedCap;
  return inputs.map(({ entry, ranks, lexical }) => {
    const seeds = semanticSeeds(ranks[spec.rule], spec.pool, spec.floor);
    const { paths, totalNotes } = lexical[spec.effort];
    const fused = fuseCandidates(seeds, paths, totalNotes);
    return {
      id: entry.id,
      returned: fused.slice(0, cap),
      seeds: seeds.length,
      fused_length: fused.length,
      k: adaptiveK(totalNotes),
    };
  });
}

export interface LegCounts {
  notes: number;
  semantic_only: number;
  lexical_only: number;
  both: number;
  /** Relevant notes among them (answerable entries only). */
  relevant: number;
  relevant_semantic_only: number;
  relevant_lexical_only: number;
  relevant_both: number;
}

function legCounts(cell: CellEntry[], golden: Map<string, GoldenEntry>): LegCounts {
  const counts: LegCounts = {
    notes: 0,
    semantic_only: 0,
    lexical_only: 0,
    both: 0,
    relevant: 0,
    relevant_semantic_only: 0,
    relevant_lexical_only: 0,
    relevant_both: 0,
  };
  for (const e of cell) {
    const relevant = new Set(golden.get(e.id)!.relevant);
    for (const n of e.returned) {
      const leg =
        n.semantic_rank !== null && n.lexical_rank !== null
          ? 'both'
          : n.semantic_rank !== null
            ? 'semantic_only'
            : 'lexical_only';
      counts.notes += 1;
      counts[leg] += 1;
      if (relevant.has(n.path)) {
        counts.relevant += 1;
        counts[`relevant_${leg}`] += 1;
      }
    }
  }
  return counts;
}

const hitAt3 = (e: CellEntry, relevant: ReadonlySet<string>): boolean =>
  e.returned.slice(0, 3).some((n) => relevant.has(n.path));

/** #283's two populations, read from a trace of production at today's pools and floors. */
export interface TracePopulations {
  /** Relevant notes production deep misses that hold no query token: [entry id, path]. */
  no_token: [string, string][];
  /** Entries failing hit@3 in production, per effort. */
  failures: Record<SearchEffort, string[]>;
}

export function tracePopulations(trace: readonly EntryTrace[]): TracePopulations {
  const fails = (effort: SearchEffort) =>
    trace
      .filter(
        (e) =>
          !e.relevant.some((r) => {
            const rank = effort === 'quick' ? r.quick_rank : r.deep_rank;
            return rank !== null && rank <= 3;
          }),
      )
      .map((e) => e.id);
  return {
    no_token: trace.flatMap((e) =>
      e.relevant
        .filter((r) => r.deep_rank === null && r.has_query_token === false)
        .map((r): [string, string] => [e.id, r.path]),
    ),
    failures: { quick: fails('quick'), deep: fails('deep') },
  };
}

export interface CellPopulations {
  no_token: { total: number; returned: number; top3: number; seeded: number };
  /** This effort's production hit@3 failures that hit in the cell. */
  failures: { total: number; hit_at_3: number };
}

export function cellPopulations(
  cell: CellEntry[],
  pops: TracePopulations,
  effort: SearchEffort,
  golden: Map<string, GoldenEntry>,
): CellPopulations {
  const byId = new Map(cell.map((e) => [e.id, e]));
  const at = (id: string, notePath: string) =>
    byId.get(id)?.returned.findIndex((n) => n.path === notePath) ?? -1;
  const failures = pops.failures[effort];
  return {
    no_token: {
      total: pops.no_token.length,
      returned: pops.no_token.filter(([id, p]) => at(id, p) >= 0).length,
      top3: pops.no_token.filter(([id, p]) => {
        const i = at(id, p);
        return i >= 0 && i < 3;
      }).length,
      seeded: pops.no_token.filter(([id, p]) => {
        const i = at(id, p);
        return i >= 0 && byId.get(id)!.returned[i].semantic_rank !== null;
      }).length,
    },
    failures: {
      total: failures.length,
      hit_at_3: failures.filter((id) => {
        const e = byId.get(id);
        return e !== undefined && hitAt3(e, new Set(golden.get(id)!.relevant));
      }).length,
    },
  };
}

/**
 * How an entry's hit@3 changed against today's cell of the same effort, read from the relevant
 * notes in the top 3 of whichever list had the hit:
 * - `new_seed`: one entered as a semantic seed it was not today;
 * - `below_floor`: today's seed scores under the cell's floor by the cell's rule;
 * - `out_of_pool`: today's seed clears the floor but other notes push it past the cell's pool;
 * - `reordered`: they kept their legs; their own seed rank or the notes around them moved.
 */
export type ChangeMechanism = 'new_seed' | 'below_floor' | 'out_of_pool' | 'reordered';

/** Which single-factor cell already shows the same change (see {@link attributeChanges}). */
export type ChangeSource = 'pool' | 'rule' | 'either' | 'together';

export interface EntryChange {
  cell: string;
  id: string;
  class: GoldenEntry['class'];
  lang: GoldenEntry['lang'];
  change: 'gained' | 'lost';
  mechanism: ChangeMechanism;
  source: ChangeSource;
}

function mechanismOf(
  change: 'gained' | 'lost',
  cell: CellEntry,
  today: CellEntry,
  relevant: ReadonlySet<string>,
  spec: CellSpec,
  ranks: RuleRanks,
): ChangeMechanism {
  const seedIn = (e: CellEntry, notePath: string) =>
    e.returned.find((n) => n.path === notePath)?.semantic_rank != null;
  const [winner, other] = change === 'gained' ? [cell, today] : [today, cell];
  const top = winner.returned.slice(0, 3).filter((n) => relevant.has(n.path));
  const unseeded = top.filter((n) => n.semantic_rank !== null && !seedIn(other, n.path));
  if (unseeded.length === 0) return 'reordered';
  if (change === 'gained') return 'new_seed';
  const rank = ranks[spec.rule].get(unseeded[0].path);
  return rank === undefined || rank.similarity < spec.floor ? 'below_floor' : 'out_of_pool';
}

/** Entry ids whose hit@3 differs from `base`, split by direction. */
export function hitChanges(
  cell: CellEntry[],
  base: CellEntry[],
  golden: Map<string, GoldenEntry>,
): { gained: string[]; lost: string[] } {
  const baseById = new Map(base.map((e) => [e.id, e]));
  const gained: string[] = [];
  const lost: string[] = [];
  for (const e of cell) {
    const g = golden.get(e.id)!;
    if (isControl(g)) continue;
    const relevant = new Set(g.relevant);
    const now = hitAt3(e, relevant);
    const before = hitAt3(baseById.get(e.id)!, relevant);
    if (now && !before) gained.push(e.id);
    if (!now && before) lost.push(e.id);
  }
  return { gained, lost };
}

/**
 * Every hit@3 change of every cell against today's cell of its effort, each labelled by the
 * single-factor cells that already show it: `pool` when today's rule at the cell's pool does,
 * `rule` when the cell's rule and floor at today's pool do, `either` when both do, `together`
 * when only the combination does. A cell with today's rule changes the pool alone (`pool`); a
 * cell at today's pool changes the rule alone (`rule`).
 */
export function attributeChanges(
  cells: Map<string, { spec: CellSpec; entries: CellEntry[] }>,
  inputs: readonly EntryInputs[],
  todayFloor: Record<SearchEffort, number>,
): EntryChange[] {
  const golden = new Map(inputs.map((i) => [i.entry.id, i.entry]));
  const ranksOf = new Map(inputs.map((i) => [i.entry.id, i.ranks]));
  const find = (spec: CellSpec) => cells.get(cellId(spec))?.entries;
  const changes: EntryChange[] = [];
  for (const [id, { spec, entries }] of cells) {
    const todaySpec: CellSpec = {
      effort: spec.effort,
      rule: 'note',
      floor: todayFloor[spec.effort],
      pool: POOL_GRID[spec.effort][0],
    };
    const today = find(todaySpec)!;
    const poolOnly = find({ ...todaySpec, pool: spec.pool });
    const ruleOnly = find({ ...spec, pool: todaySpec.pool });
    const poolChanges = poolOnly ? hitChanges(poolOnly, today, golden) : null;
    const ruleChanges = ruleOnly ? hitChanges(ruleOnly, today, golden) : null;
    const todayById = new Map(today.map((e) => [e.id, e]));
    const own = hitChanges(entries, today, golden);
    for (const change of ['gained', 'lost'] as const) {
      for (const entryId of own[change]) {
        const g = golden.get(entryId)!;
        const byPool = poolChanges?.[change].includes(entryId) ?? false;
        const byRule = ruleChanges?.[change].includes(entryId) ?? false;
        changes.push({
          cell: id,
          id: entryId,
          class: g.class,
          lang: g.lang,
          change,
          mechanism: mechanismOf(
            change,
            entries.find((e) => e.id === entryId)!,
            todayById.get(entryId)!,
            new Set(g.relevant),
            spec,
            ranksOf.get(entryId)!,
          ),
          source: byPool && byRule ? 'either' : byPool ? 'pool' : byRule ? 'rule' : 'together',
        });
      }
    }
  }
  return changes;
}

export interface CellSummary {
  cell: string;
  effort: SearchEffort;
  rule: NoteRule;
  floor: number;
  pool: number;
  merged_cap: number;
  metrics: Metrics;
  /** The distinct values `adaptiveK` took over the run's calls. */
  adaptive_k: number[];
  seeds: {
    answerable_mean: number;
    control_mean: number;
    /** Share of calls whose seed list reached the pool: the pool, not the floor, bound. */
    pool_bound_share: number;
  };
  /** Mean fused-list length before the merged cap, and the share of calls the cap cut. */
  fused_length_mean: number;
  merged_cap_bound_share: number;
  returned: { answerable: LegCounts; controls: LegCounts };
  populations: CellPopulations;
  /** hit@3 changes against today's cell of the same effort. */
  vs_today: { gained: number; lost: number };
}

export function summarizeCell(
  spec: CellSpec,
  cell: CellEntry[],
  today: CellEntry[],
  golden: Map<string, GoldenEntry>,
  pops: TracePopulations,
): CellSummary {
  const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  const answerable = cell.filter((e) => !isControl(golden.get(e.id)!));
  const controls = cell.filter((e) => isControl(golden.get(e.id)!));
  const cap = EFFORT_PROFILES[spec.effort].mergedCap;
  const changes = hitChanges(cell, today, golden);
  return {
    cell: cellId(spec),
    ...spec,
    merged_cap: cap,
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
    seeds: {
      answerable_mean: mean(answerable.map((e) => e.seeds)),
      control_mean: mean(controls.map((e) => e.seeds)),
      pool_bound_share: mean(cell.map((e) => (e.seeds >= spec.pool ? 1 : 0))),
    },
    fused_length_mean: mean(cell.map((e) => e.fused_length)),
    merged_cap_bound_share: mean(cell.map((e) => (e.fused_length > cap ? 1 : 0))),
    returned: { answerable: legCounts(answerable, golden), controls: legCounts(controls, golden) },
    populations: cellPopulations(cell, pops, spec.effort, golden),
    vs_today: { gained: changes.gained.length, lost: changes.lost.length },
  };
}

/** Every cell of the grid: each effort × seed arm × pool depth, today's cell first. */
export function gridCells(similarity: SimilarityDefaults): CellSpec[] {
  return EFFORTS.flatMap((effort) => {
    if (POOL_GRID[effort][0] !== EFFORT_PROFILES[effort].semanticPool) {
      throw new Error(`pool grid for ${effort} must start at the profile's pool`);
    }
    return SEED_ARMS.flatMap((arm) =>
      POOL_GRID[effort].map((pool) => ({
        effort,
        rule: arm.rule,
        floor: arm.floor ?? similarity[effort],
        pool,
      })),
    );
  });
}

export interface PoolSummary {
  entries: number;
  answerable: number;
  controls: number;
  cells: CellSummary[];
  /**
   * Calls whose today cell differs from the production pipeline's list (`rankQuery`,
   * production run) in paths or order, per effort: 0 when the re-implementation reproduces it.
   */
  production_mismatches: Record<SearchEffort, number>;
  /** hit@3 changes by cell, mechanism and source. */
  changes: Record<string, Record<string, number>>;
}

/** Everything a production-style grid reads, gathered once per run. */
export interface PoolInputs {
  golden: GoldenEntry[];
  similarity: SimilarityDefaults;
  inputs: EntryInputs[];
  /** The production pipeline's list (`rankQuery`, production run) per effort and entry id. */
  production: Record<SearchEffort, Map<string, string[]>>;
  /** #283's two populations, from a trace run on the same vault. */
  pops: TracePopulations;
}

/**
 * Loads the golden set, the corpus and the lexical context, and reads every entry's rule ranks,
 * each effort's lexical list and the production pipeline's list. A profile with a fallback
 * floor is refused: the re-implemented semantic leg has no fallback retry.
 */
export async function loadPoolInputs(args: {
  vault: string;
  modelKey: string;
  script: string;
}): Promise<PoolInputs> {
  const vaultRoot = path.resolve(args.vault);
  const golden = await loadGoldenSet(vaultRoot);
  const profile = resolveModelProfile(args.modelKey);
  if (profile.similarity.fallback !== undefined) {
    // The re-implemented semantic leg has no fallback retry; refuse rather than mis-measure.
    throw new GoldenSetError(`${args.script}: model "${args.modelKey}" has a fallback floor`);
  }
  const corpus = await loadCorpus(vaultRoot, corpusIdentityOf(identityOf(profile)));
  const service = new EmbeddingService({ profile });
  const vectors = new Map<string, number[]>();
  const embed = async (text: string) => {
    const cached = vectors.get(text);
    if (cached) return cached;
    const vector = await service.embedQuery(text);
    vectors.set(text, vector);
    return vector;
  };
  const paths = await notesWithVectors(corpus);
  const context = await createLexicalContext(vaultRoot);

  const inputs: EntryInputs[] = [];
  const production: Record<SearchEffort, Map<string, string[]>> = {
    quick: new Map(),
    deep: new Map(),
  };
  for (const entry of golden) {
    const queries = queriesOf(entry);
    const queryVectors = await Promise.all(queries.map(embed));
    const ranks = await ruleNoteRanks(queryVectors, corpus, paths);
    const lexical = {} as EntryInputs['lexical'];
    for (const effort of EFFORTS) {
      const result = await context.lexical.search({
        queries,
        noteCap: lexicalPool(effort, false),
        perNoteCap: LEXICAL_PER_NOTE_CAP,
      });
      lexical[effort] = { paths: result.notes.map((n) => n.path), totalNotes: result.totalNotes };
      const ranked = await rankQuery({
        pipeline: 'fused',
        shape: { run: 'production', effort },
        queries,
        vectors,
        corpus,
        context,
        similarity: profile.similarity,
      });
      production[effort].set(
        entry.id,
        ranked.map((r) => r.path),
      );
    }
    inputs.push({ entry, ranks, lexical });
  }
  const trace = await runTrace({ vault: vaultRoot, modelKey: args.modelKey, embed });
  return {
    golden,
    similarity: profile.similarity,
    inputs,
    production,
    pops: tracePopulations(trace.entries),
  };
}

/** Calls whose list differs from the production pipeline's in paths or order. */
export function productionMismatches(
  entries: readonly { id: string; returned: readonly { path: string }[] }[],
  production: ReadonlyMap<string, string[]>,
): number {
  return entries.filter(
    (e) => JSON.stringify(e.returned.map((n) => n.path)) !== JSON.stringify(production.get(e.id)),
  ).length;
}

export async function runPools(args: { vault: string; modelKey: string }): Promise<{
  summary: PoolSummary;
  changes: EntryChange[];
  cells: Record<string, CellEntry[]>;
  codeSha: string | null;
  vaultSha: string | null;
}> {
  const vaultRoot = path.resolve(args.vault);
  const { golden, similarity, inputs, production, pops } = await loadPoolInputs({
    ...args,
    script: 'eval:pools',
  });
  const goldenById = new Map(golden.map((e) => [e.id, e]));
  const specs = gridCells(similarity);
  const cells = new Map(
    specs.map((spec) => [cellId(spec), { spec, entries: runCell(inputs, spec) }]),
  );
  const todayOf = (effort: SearchEffort) =>
    cells.get(cellId(specs.find((s) => s.effort === effort)!))!;

  const production_mismatches = Object.fromEntries(
    EFFORTS.map((effort) => [
      effort,
      productionMismatches(todayOf(effort).entries, production[effort]),
    ]),
  ) as Record<SearchEffort, number>;

  const changes = attributeChanges(cells, inputs, {
    quick: similarity.quick,
    deep: similarity.deep,
  });
  const changeCounts: Record<string, Record<string, number>> = {};
  for (const c of changes) {
    const row = (changeCounts[c.cell] ??= {});
    for (const key of [c.change, `${c.change}/${c.mechanism}`, `${c.change}/${c.source}`]) {
      row[key] = (row[key] ?? 0) + 1;
    }
  }
  const answerable = golden.filter((e) => !isControl(e)).length;
  const summary: PoolSummary = {
    entries: golden.length,
    answerable,
    controls: golden.length - answerable,
    cells: [...cells.values()].map(({ spec, entries }) =>
      summarizeCell(spec, entries, todayOf(spec.effort).entries, goldenById, pops),
    ),
    production_mismatches,
    changes: changeCounts,
  };
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return {
    summary,
    changes,
    cells: Object.fromEntries([...cells].map(([id, { entries }]) => [id, entries])),
    codeSha: await gitSha(moduleDir),
    vaultSha: await gitSha(vaultRoot),
  };
}

const USAGE = 'usage: npm run eval:pools -- --vault <path> [--model <key>]';

function parseArgs(argv: string[]): { vault: string; modelKey: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!['--vault', '--model'].includes(flag) || value === undefined || value.startsWith('--')) {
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
  return { vault, modelKey };
}

const fmt = (x: number | null) => (x === null ? '—' : x.toFixed(3));

async function main(): Promise<void> {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { summary, changes, cells, codeSha, vaultSha } = await runPools(args);
    const dir = resultsDirOf(path.resolve(args.vault));
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = path.join(dir, `${stamp}-${args.modelKey}-pools.json`);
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
