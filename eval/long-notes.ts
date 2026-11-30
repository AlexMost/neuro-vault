import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { corpusIdentityOf } from '../src/lib/obsidian/corpus/identity.js';
import {
  DEFAULT_MODEL_KEY,
  identityOf,
  MODEL_KEYS,
  resolveModelProfile,
} from '../src/lib/model-profiles.js';
import { EFFORT_PROFILES } from '../src/modules/semantic/effort-profiles.js';
import { createLocalModelLoader } from '../src/modules/semantic/local-model-loader.js';
import { adaptiveK } from '../src/modules/semantic/rank-fusion.js';
import type { SearchEffort } from '../src/modules/semantic/types.js';
import { BackendError, loadCorpus, notesWithVectors } from './backends.js';
import { noteCoverage, tokenWindowKeptChars, type RuleRanks } from './blocks.js';
import { GoldenSetError, isControl } from './golden.js';
import {
  fuseCandidates,
  hitChanges,
  loadPoolInputs,
  MATCHED_MAX_FLOOR,
  productionMismatches,
  semanticSeeds,
  summarizeCell,
  type CellEntry,
  type CellSummary,
  type EntryInputs,
} from './pools.js';
import { gitSha, resultsDirOf } from './report.js';

const EFFORTS: readonly SearchEffort[] = ['quick', 'deep'];

/**
 * Which notes count as long: `cut` when the note-level vector's window cuts the note (its
 * vector sees only the opening), or a character count the note's text exceeds.
 */
export type LongLimit = 'cut' | number;
export const LONG_LIMITS: readonly LongLimit[] = ['cut', 2000, 4000, 8000];

/** The floors a long note's block-based score is swept over to find its matched floor. */
export const LONG_FLOOR_GRID = Array.from(
  { length: 26 },
  (_, i) => Math.round((0.45 + i * 0.01) * 100) / 100,
);

/** The offsets a long note's best block is lowered by, swept to find the matched offset. */
export const OFFSET_GRID = Array.from({ length: 16 }, (_, i) => Math.round(i) / 100);

/**
 * The semantic leg's seeds under the long-note rule. A short note scores its note vector and
 * needs `noteFloor`, as today; a long note scores the better of its note vector and its best
 * block lowered by `offset`, and needs `longFloor`. Notes are ranked by that score, ties by
 * path, and cut at `pool`. With no long note this is today's seed list.
 */
export function longRuleSeeds(
  ranks: RuleRanks,
  isLong: (notePath: string) => boolean,
  pool: number,
  noteFloor: number,
  longFloor: number,
  offset = 0,
): string[] {
  const eligible: [string, number][] = [];
  for (const [notePath, { similarity }] of ranks.note) {
    const long = isLong(notePath);
    const block = ranks.block.get(notePath)?.similarity;
    const score = long && block !== undefined ? Math.max(similarity, block - offset) : similarity;
    if (score >= (long ? longFloor : noteFloor)) eligible.push([notePath, score]);
  }
  eligible.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return eligible.slice(0, pool).map(([notePath]) => notePath);
}

/**
 * The lowest floor of `grid` at which the long-note rule's semantic leg lets through no more
 * controls than today's note rule at `noteFloor`: the share of controls with any seed. Null
 * when no floor of the grid gets there.
 */
export function matchedLongFloor(
  controls: readonly RuleRanks[],
  isLong: (notePath: string) => boolean,
  noteFloor: number,
  grid: readonly number[] = LONG_FLOOR_GRID,
): number | null {
  const passing = (floor: number) =>
    controls.filter((r) => longRuleSeeds(r, isLong, 1, noteFloor, floor).length > 0).length;
  const target = controls.filter((r) => semanticSeeds(r.note, 1, noteFloor).length > 0).length;
  return grid.find((floor) => passing(floor) <= target) ?? null;
}

/**
 * The lowest offset of `grid` at which the long-note rule, under the one note floor, lets
 * through no more controls than today: a long note keeps every seed it has today (its score is
 * never below its note vector), and a block must beat the floor by the offset to add one.
 */
export function matchedOffset(
  controls: readonly RuleRanks[],
  isLong: (notePath: string) => boolean,
  noteFloor: number,
  grid: readonly number[] = OFFSET_GRID,
): number | null {
  const passing = (offset: number) =>
    controls.filter((r) => longRuleSeeds(r, isLong, 1, noteFloor, noteFloor, offset).length > 0)
      .length;
  const target = controls.filter((r) => semanticSeeds(r.note, 1, noteFloor).length > 0).length;
  return grid.find((offset) => passing(offset) <= target) ?? null;
}

/** One arm of the grid: how seeds are chosen, at the effort profile's own pool. */
export type LongArm =
  | { kind: 'today' }
  | { kind: 'max'; floor: number }
  | { kind: 'long'; limit: LongLimit; longFloor: number; matched: boolean }
  | { kind: 'offset'; limit: LongLimit; offset: number; matched: boolean };

export const armId = (effort: SearchEffort, arm: LongArm): string =>
  arm.kind === 'today'
    ? `${effort}/today`
    : arm.kind === 'max'
      ? `${effort}/max@${arm.floor}`
      : arm.kind === 'long'
        ? `${effort}/long:${arm.limit}@${arm.longFloor}${arm.matched ? ' (matched)' : ''}`
        : `${effort}/long:${arm.limit}-${arm.offset}${arm.matched ? ' (matched)' : ''}`;

function runSeeds(
  inputs: readonly EntryInputs[],
  effort: SearchEffort,
  seedsOf: (input: EntryInputs) => string[],
): CellEntry[] {
  const cap = EFFORT_PROFILES[effort].mergedCap;
  return inputs.map((input) => {
    const seeds = seedsOf(input);
    const { paths, totalNotes } = input.lexical[effort];
    const fused = fuseCandidates(seeds, paths, totalNotes);
    return {
      id: input.entry.id,
      returned: fused.slice(0, cap),
      seeds: seeds.length,
      fused_length: fused.length,
      k: adaptiveK(totalNotes),
    };
  });
}

/** The notes the long-note rule treats as long, per limit, among the notes with a vector. */
async function longNoteSets(
  vaultRoot: string,
  modelKey: string,
  paths: readonly string[],
): Promise<Map<LongLimit, Set<string>>> {
  const profile = resolveModelProfile(modelKey);
  const loaded = await createLocalModelLoader()(profile);
  const window = tokenWindowKeptChars(
    loaded.tokenizer as unknown as Parameters<typeof tokenWindowKeptChars>[0],
    loaded.template,
    profile.maxTokens,
    profile.documentPrefix,
  );
  const sets = new Map<LongLimit, Set<string>>(LONG_LIMITS.map((limit) => [limit, new Set()]));
  for (const notePath of paths) {
    let content: string;
    try {
      content = await readFile(path.join(vaultRoot, notePath), 'utf8');
    } catch {
      continue;
    }
    for (const limit of LONG_LIMITS) {
      const long =
        limit === 'cut'
          ? noteCoverage(notePath, content, window.kept).note_cut
          : content.length > limit;
      if (long) sets.get(limit)!.add(notePath);
    }
  }
  return sets;
}

export interface LongSummary {
  entries: number;
  answerable: number;
  controls: number;
  notes_with_vector: number;
  /** Per limit: long notes, and relevant notes among them over relevant notes with a vector. */
  long_notes: Record<string, { notes: number; relevant: number; relevant_total: number }>;
  /** Per limit: the matched floor of a long note's block-based score (null: none in the grid). */
  matched_long_floor: Record<string, number | null>;
  /** Per limit: the matched offset of a long note's best block under the one note floor. */
  matched_offset: Record<string, number | null>;
  production_mismatches: Record<SearchEffort, number>;
  cells: (CellSummary & { arm: LongArm; gained: string[]; lost: string[] })[];
}

export async function runLongNotes(args: { vault: string; modelKey: string }): Promise<{
  summary: LongSummary;
  cells: Record<string, CellEntry[]>;
  codeSha: string | null;
  vaultSha: string | null;
}> {
  const vaultRoot = path.resolve(args.vault);
  const { golden, similarity, inputs, production, pops } = await loadPoolInputs({
    vault: args.vault,
    modelKey: args.modelKey,
    script: 'eval:long-notes',
  });
  const profile = resolveModelProfile(args.modelKey);
  const corpus = await loadCorpus(vaultRoot, corpusIdentityOf(identityOf(profile)));
  const paths = await notesWithVectors(corpus);
  const sets = await longNoteSets(vaultRoot, args.modelKey, paths);
  const goldenById = new Map(golden.map((e) => [e.id, e]));
  const controls = inputs.filter((i) => isControl(i.entry)).map((i) => i.ranks);
  const withVector = new Set(paths);
  const relevantPaths = golden
    .filter((e) => !isControl(e))
    .flatMap((e) => e.relevant)
    .filter((p) => withVector.has(p));

  const matched = new Map(
    LONG_LIMITS.map((limit) => {
      const set = sets.get(limit)!;
      return [limit, matchedLongFloor(controls, (p) => set.has(p), similarity.deep)] as const;
    }),
  );
  const offsets = new Map(
    LONG_LIMITS.map((limit) => {
      const set = sets.get(limit)!;
      return [limit, matchedOffset(controls, (p) => set.has(p), similarity.deep)] as const;
    }),
  );
  const arms: LongArm[] = [
    { kind: 'today' },
    { kind: 'max', floor: MATCHED_MAX_FLOOR },
    ...LONG_LIMITS.flatMap((limit): LongArm[] => {
      const floor = matched.get(limit)!;
      const atNoteFloor: LongArm = {
        kind: 'long',
        limit,
        longFloor: similarity.deep,
        matched: floor === similarity.deep,
      };
      if (floor === null || floor === similarity.deep) return [atNoteFloor];
      return [atNoteFloor, { kind: 'long', limit, longFloor: floor, matched: true }];
    }),
    ...LONG_LIMITS.flatMap((limit): LongArm[] => {
      const offset = offsets.get(limit)!;
      return offset === null || offset === 0
        ? []
        : [{ kind: 'offset', limit, offset, matched: true }];
    }),
  ];

  const cells = new Map<string, { effort: SearchEffort; arm: LongArm; entries: CellEntry[] }>();
  for (const effort of EFFORTS) {
    const pool = EFFORT_PROFILES[effort].semanticPool;
    const noteFloor = similarity[effort];
    for (const arm of arms) {
      const seedsOf = (input: EntryInputs): string[] => {
        if (arm.kind === 'today') return semanticSeeds(input.ranks.note, pool, noteFloor);
        if (arm.kind === 'max') return semanticSeeds(input.ranks.max, pool, arm.floor);
        const set = sets.get(arm.limit)!;
        if (arm.kind === 'offset') {
          return longRuleSeeds(
            input.ranks,
            (p) => set.has(p),
            pool,
            noteFloor,
            noteFloor,
            arm.offset,
          );
        }
        return longRuleSeeds(input.ranks, (p) => set.has(p), pool, noteFloor, arm.longFloor);
      };
      cells.set(armId(effort, arm), { effort, arm, entries: runSeeds(inputs, effort, seedsOf) });
    }
  }
  const todayOf = (effort: SearchEffort) => cells.get(armId(effort, { kind: 'today' }))!.entries;
  const production_mismatches = Object.fromEntries(
    EFFORTS.map((effort) => [effort, productionMismatches(todayOf(effort), production[effort])]),
  ) as Record<SearchEffort, number>;

  const answerable = golden.filter((e) => !isControl(e)).length;
  const summary: LongSummary = {
    entries: golden.length,
    answerable,
    controls: golden.length - answerable,
    notes_with_vector: paths.length,
    long_notes: Object.fromEntries(
      LONG_LIMITS.map((limit) => {
        const set = sets.get(limit)!;
        return [
          String(limit),
          {
            notes: set.size,
            relevant: relevantPaths.filter((p) => set.has(p)).length,
            relevant_total: relevantPaths.length,
          },
        ];
      }),
    ),
    matched_long_floor: Object.fromEntries(
      LONG_LIMITS.map((limit) => [String(limit), matched.get(limit)!]),
    ),
    matched_offset: Object.fromEntries(
      LONG_LIMITS.map((limit) => [String(limit), offsets.get(limit)!]),
    ),
    production_mismatches,
    cells: [...cells].map(([id, { effort, arm, entries }]) => {
      const floor =
        arm.kind === 'today' || arm.kind === 'offset'
          ? similarity[effort]
          : arm.kind === 'max'
            ? arm.floor
            : arm.longFloor;
      const base = summarizeCell(
        { effort, rule: arm.kind === 'max' ? 'max' : 'note', floor, pool: 0 },
        entries,
        todayOf(effort),
        goldenById,
        pops,
      );
      const { gained, lost } = hitChanges(entries, todayOf(effort), goldenById);
      return {
        ...base,
        cell: id,
        pool: EFFORT_PROFILES[effort].semanticPool,
        seeds: {
          ...base.seeds,
          pool_bound_share:
            entries.filter((e) => e.seeds >= EFFORT_PROFILES[effort].semanticPool).length /
            Math.max(1, entries.length),
        },
        arm,
        gained,
        lost,
      };
    }),
  };
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return {
    summary,
    cells: Object.fromEntries([...cells].map(([id, { entries }]) => [id, entries])),
    codeSha: await gitSha(moduleDir),
    vaultSha: await gitSha(vaultRoot),
  };
}

const USAGE = 'usage: npm run eval:long-notes -- --vault <path> [--model <key>]';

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
    const { summary, cells, codeSha, vaultSha } = await runLongNotes(args);
    const dir = resultsDirOf(path.resolve(args.vault));
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = path.join(dir, `${stamp}-${args.modelKey}-long-notes.json`);
    const report = {
      code_sha: codeSha,
      vault_sha: vaultSha,
      model_key: args.modelKey,
      summary,
      cells,
    };
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`production mismatches: ${JSON.stringify(summary.production_mismatches)}`);
    console.log(`long notes: ${JSON.stringify(summary.long_notes)}`);
    console.log(`matched long floor: ${JSON.stringify(summary.matched_long_floor)}`);
    console.log(`matched offset: ${JSON.stringify(summary.matched_offset)}`);
    console.log('cell | MRR | hit@3 | R@10 | ctl hit | ctl mean | +hit@3 | -hit@3');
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
          c.gained.length,
          c.lost.length,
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
