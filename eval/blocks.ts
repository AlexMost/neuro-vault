import { realpathSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import type { ICorpusReader } from '../src/lib/obsidian/corpus/corpus.js';
import { chunkNote, splitNoteLines } from '../src/lib/obsidian/corpus/chunker.js';
import { buildEmbedInputs } from '../src/lib/obsidian/corpus/embed-text.js';
import { corpusIdentityOf } from '../src/lib/obsidian/corpus/identity.js';
import { MIN_CHARS } from '../src/lib/obsidian/corpus/types.js';
import {
  DEFAULT_MODEL_KEY,
  identityOf,
  MODEL_KEYS,
  resolveModelProfile,
  type ModelProfile,
} from '../src/lib/model-profiles.js';
import { EmbeddingService } from '../src/modules/semantic/embedding-service.js';
import {
  createLocalModelLoader,
  type LocalModel,
} from '../src/modules/semantic/local-model-loader.js';
import {
  CHARS_PER_TOKEN_WORK_BOUND,
  type SpecialTokenTemplate,
} from '../src/modules/semantic/tokenization.js';
import type { SearchEffort } from '../src/modules/semantic/types.js';
import { BackendError, loadCorpus, notesWithVectors } from './backends.js';
import {
  GoldenSetError,
  loadGoldenSet,
  QUERY_CLASSES,
  queriesOf,
  type GoldenEntry,
} from './golden.js';
import { aggregate, RECALL_K, scoreQuery, type Metrics } from './metrics.js';
import { gitSha, resultsDirOf } from './report.js';
import {
  emptyRankBuckets,
  rankBucket,
  rankBySimilarity,
  runTrace,
  semanticNoteRanks,
  traceLimits,
  type EntryTrace,
  type NoteRank,
  type TraceLimits,
} from './trace.js';

/**
 * How a note scores against a call, before any floor or pool cap:
 * - `note`: its note-level vector (the semantic leg today);
 * - `block`: its best block vector — a note with no block vector does not rank;
 * - `max`: the better of the two — every note with a note vector ranks.
 */
export const NOTE_RULES = ['note', 'block', 'max'] as const;
export type NoteRule = (typeof NOTE_RULES)[number];
export type RuleRanks = Record<NoteRule, Map<string, NoteRank>>;

/**
 * Each note's best block cosine over the call's strings, for the notes in `paths`. Read through
 * the corpus's own `nearestBlocks`, so a note without a note vector contributes no block, as in
 * production; a note absent from the map has no block vector.
 */
export async function bestBlockSimilarities(
  queryVectors: number[][],
  corpus: ICorpusReader,
  paths: readonly string[],
): Promise<Map<string, number>> {
  const lists = await corpus.nearestBlocks(
    queryVectors.map((vector) => ({ vector })),
    { paths, threshold: -Infinity },
  );
  const best = new Map<string, number>();
  for (const hits of lists) {
    for (const { path: notePath, similarity } of hits ?? []) {
      const previous = best.get(notePath);
      if (previous === undefined || similarity > previous) best.set(notePath, similarity);
    }
  }
  return best;
}

/**
 * The block-ranked read: the notes in `paths` ranked over the whole corpus under each
 * {@link NoteRule}, a note scoring its best cosine over the call's strings. `note` is
 * {@link semanticNoteRanks}; ties break by path under every rule.
 */
export async function ruleNoteRanks(
  queryVectors: number[][],
  corpus: ICorpusReader,
  paths: readonly string[],
): Promise<RuleRanks> {
  const note = await semanticNoteRanks(queryVectors, corpus);
  const block = await bestBlockSimilarities(queryVectors, corpus, paths);
  const max = new Map<string, number>();
  for (const [notePath, { similarity }] of note) {
    max.set(notePath, Math.max(similarity, block.get(notePath) ?? -Infinity));
  }
  return { note, block: rankBySimilarity(block), max: rankBySimilarity(max) };
}

export interface RelevantRank {
  path: string;
  /** Null when the note has nothing to rank by under the rule. */
  rank: number | null;
  similarity: number | null;
}

export interface RuleView {
  /** The rule's top `RECALL_K` notes, best first, and their scores. */
  top: string[];
  top_similarities: number[];
  relevant: RelevantRank[];
}

export interface BlockEntry {
  id: string;
  class: GoldenEntry['class'];
  lang: GoldenEntry['lang'];
  /** How many strings the call holds. */
  strings: number;
  /** A plain-string query: the only kind the positional semantic run takes. */
  string_query: boolean;
  rules: Record<NoteRule, RuleView>;
}

/** One golden entry seen through each rule's ranking. */
export function viewEntry(entry: GoldenEntry, ranks: RuleRanks): BlockEntry {
  const rules = Object.fromEntries(
    NOTE_RULES.map((rule) => {
      const ranked = [...ranks[rule]].slice(0, RECALL_K);
      const view: RuleView = {
        top: ranked.map(([notePath]) => notePath),
        top_similarities: ranked.map(([, r]) => r.similarity),
        relevant: entry.relevant.map((notePath) => {
          const r = ranks[rule].get(notePath);
          return { path: notePath, rank: r?.rank ?? null, similarity: r?.similarity ?? null };
        }),
      };
      return [rule, view];
    }),
  ) as Record<NoteRule, RuleView>;
  return {
    id: entry.id,
    class: entry.class,
    lang: entry.lang,
    strings: queriesOf(entry).length,
    string_query: typeof entry.query === 'string',
    rules,
  };
}

const bestRelevant = (view: RuleView): RelevantRank | null =>
  view.relevant.reduce<RelevantRank | null>(
    (best, r) => (r.rank !== null && (best === null || r.rank < best.rank!) ? r : best),
    null,
  );

const bestRelevantSimilarity = (view: RuleView): number | null =>
  view.relevant.reduce<number | null>(
    (best, r) =>
      r.similarity !== null && (best === null || r.similarity > best) ? r.similarity : best,
    null,
  );

/** Positional metrics (no floor, top `RECALL_K`) of each rule over `entries`. */
export function ruleMetrics(
  golden: GoldenEntry[],
  entries: BlockEntry[],
): Record<NoteRule, Metrics> {
  const byId = new Map(golden.map((e) => [e.id, e]));
  return Object.fromEntries(
    NOTE_RULES.map((rule) => [
      rule,
      aggregate(
        entries.map((e) => {
          const view = e.rules[rule];
          return scoreQuery(
            byId.get(e.id)!,
            view.top.map((p, i) => ({ path: p, score: view.top_similarities[i] })),
            bestRelevantSimilarity(view),
          );
        }),
      ),
    ]),
  ) as Record<NoteRule, Metrics>;
}

/** Relevant notes of answerable entries by full-corpus rank, per rule, per class and in all. */
export function ruleRankBuckets(
  entries: BlockEntry[],
): Record<NoteRule, Record<string, Record<string, number>>> {
  const answerable = entries.filter((e) => e.class !== 'control');
  const classes = QUERY_CLASSES.filter((c) => c !== 'control');
  return Object.fromEntries(
    NOTE_RULES.map((rule) => {
      const table: Record<string, Record<string, number>> = Object.fromEntries(
        [...classes, 'all'].map((c) => [c, emptyRankBuckets()]),
      );
      for (const e of answerable) {
        for (const r of e.rules[rule].relevant) {
          const bucket = rankBucket(r.rank);
          table[e.class][bucket] += 1;
          table.all[bucket] += 1;
        }
      }
      return [rule, table];
    }),
  ) as Record<NoteRule, Record<string, Record<string, number>>>;
}

export interface Distribution {
  n: number;
  min: number | null;
  p10: number | null;
  p25: number | null;
  median: number | null;
  p75: number | null;
  p90: number | null;
  max: number | null;
}

/** Nearest-rank quantiles. */
export function distribution(values: number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number): number | null =>
    sorted.length === 0
      ? null
      : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return {
    n: sorted.length,
    min: sorted[0] ?? null,
    p10: q(0.1),
    p25: q(0.25),
    median: q(0.5),
    p75: q(0.75),
    p90: q(0.9),
    max: sorted.at(-1) ?? null,
  };
}

export interface SimilarityDistributions {
  control_top1: Distribution;
  answerable_top1: Distribution;
  /** The best relevant similarity of each answerable entry with a relevant note that ranks. */
  answerable_best_relevant: Distribution;
}

export function similarityDistributions(
  entries: BlockEntry[],
): Record<NoteRule, SimilarityDistributions> {
  const controls = entries.filter((e) => e.class === 'control');
  const answerable = entries.filter((e) => e.class !== 'control');
  const top1 = (list: BlockEntry[], rule: NoteRule) =>
    list.flatMap((e) =>
      e.rules[rule].top_similarities[0] === undefined ? [] : [e.rules[rule].top_similarities[0]],
    );
  return Object.fromEntries(
    NOTE_RULES.map((rule) => [
      rule,
      {
        control_top1: distribution(top1(controls, rule)),
        answerable_top1: distribution(top1(answerable, rule)),
        answerable_best_relevant: distribution(
          answerable.flatMap((e) => {
            const s = bestRelevantSimilarity(e.rules[rule]);
            return s === null ? [] : [s];
          }),
        ),
      },
    ]),
  ) as Record<NoteRule, SimilarityDistributions>;
}

export interface FloorPoint {
  floor: number;
  /** Share of controls whose top note clears the floor: the semantic leg returns something. */
  control_hit_rate: number;
  /** Share of answerable entries with a relevant note in the top 3 at or above the floor. */
  hit_at_3: number;
  /** Share of answerable entries with any relevant note at or above the floor. */
  relevant_above: number;
}

/**
 * The semantic leg alone under a floor, per rule: what a floor would let through for
 * controls against what it keeps for answerable entries. Positional otherwise (no pool cap).
 */
export function floorSweep(
  entries: BlockEntry[],
  floors: readonly number[],
): Record<NoteRule, FloorPoint[]> {
  const controls = entries.filter((e) => e.class === 'control');
  const answerable = entries.filter((e) => e.class !== 'control');
  const share = (list: BlockEntry[], hit: (e: BlockEntry) => boolean) =>
    list.length === 0 ? 0 : list.filter(hit).length / list.length;
  return Object.fromEntries(
    NOTE_RULES.map((rule) => [
      rule,
      floors.map((floor) => ({
        floor,
        control_hit_rate: share(
          controls,
          (e) => (e.rules[rule].top_similarities[0] ?? -1) >= floor,
        ),
        hit_at_3: share(answerable, (e) =>
          e.rules[rule].relevant.some(
            (r) => r.rank !== null && r.rank <= 3 && r.similarity! >= floor,
          ),
        ),
        relevant_above: share(answerable, (e) =>
          e.rules[rule].relevant.some((r) => r.similarity !== null && r.similarity >= floor),
        ),
      })),
    ]),
  ) as Record<NoteRule, FloorPoint[]>;
}

/**
 * Per rule, the lowest floor of `sweep` whose control hit rate is no higher than the note rule's
 * at `noteFloor`: the floor that holds the semantic leg's control noise where it is today. Null
 * when no floor of the sweep gets there.
 */
export function matchedFloors(
  sweep: Record<NoteRule, FloorPoint[]>,
  noteFloor: number,
): Record<NoteRule, FloorPoint | null> {
  const target = sweep.note.find((p) => Math.abs(p.floor - noteFloor) < 1e-9)?.control_hit_rate;
  return Object.fromEntries(
    NOTE_RULES.map((rule) => [
      rule,
      target === undefined
        ? null
        : (sweep[rule].find((p) => p.control_hit_rate <= target + 1e-9) ?? null),
    ]),
  ) as Record<NoteRule, FloorPoint | null>;
}

/**
 * Floor-free separation per rule: the chance that an answerable entry's best relevant
 * similarity beats a control's top-1 similarity (ties count half) — the AUC of a floor.
 */
export function separation(entries: BlockEntry[]): Record<NoteRule, number | null> {
  const controls = entries.filter((e) => e.class === 'control');
  const answerable = entries.filter((e) => e.class !== 'control');
  return Object.fromEntries(
    NOTE_RULES.map((rule) => {
      const neg = controls.map((e) => e.rules[rule].top_similarities[0] ?? -1);
      // An entry with no relevant note to rank is a miss at any floor.
      const pos = answerable.map((e) => bestRelevantSimilarity(e.rules[rule]) ?? -Infinity);
      if (neg.length === 0 || pos.length === 0) return [rule, null];
      let wins = 0;
      for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
      return [rule, wins / (pos.length * neg.length)];
    }),
  ) as Record<NoteRule, number | null>;
}

export interface PopulationCount {
  total: number;
  in_quick_pool: number;
  in_deep_pool: number;
  /** At or above the rule's floor (the deep floor unless a matched floor is given). */
  above_floor: number;
  /** Above the rule's floor where the note vector is under the deep floor (or absent). */
  clears_floor_where_note_does_not: number;
  /** Inside the deep pool and above the floor: a deep seed under the rule. */
  deep_seed: number;
}

export interface Populations {
  /** Relevant notes production deep misses that hold no query token (#283's 17). */
  no_token_missing_from_deep: Record<NoteRule, PopulationCount>;
  /** hit@3 failures per production effort (#283's 5), by each entry's best relevant note. */
  hit_at_3_failures: Record<SearchEffort, Record<NoteRule, PopulationCount>>;
}

const hitAt3 = (entry: EntryTrace, effort: SearchEffort): boolean =>
  entry.relevant.some((r) => {
    const rank = effort === 'quick' ? r.quick_rank : r.deep_rank;
    return rank !== null && rank <= 3;
  });

function countPopulation(
  items: { rule: RelevantRank | null; note: RelevantRank | null }[],
  { pools, floors }: TraceLimits,
  ruleFloor: number,
): PopulationCount {
  const inPool = (r: RelevantRank | null, pool: number) => r?.rank != null && r.rank <= pool;
  const above = (r: RelevantRank | null, floor: number) =>
    r?.similarity != null && r.similarity >= floor;
  return {
    total: items.length,
    in_quick_pool: items.filter((i) => inPool(i.rule, pools.quick)).length,
    in_deep_pool: items.filter((i) => inPool(i.rule, pools.deep)).length,
    above_floor: items.filter((i) => above(i.rule, ruleFloor)).length,
    clears_floor_where_note_does_not: items.filter(
      (i) => above(i.rule, ruleFloor) && !above(i.note, floors.deep),
    ).length,
    deep_seed: items.filter((i) => inPool(i.rule, pools.deep) && above(i.rule, ruleFloor)).length,
  };
}

/**
 * #283's two populations, taken from a trace of the same golden set, re-counted under each rule.
 * A hit@3 failure is counted by its best relevant note under the rule (and, for the floor
 * comparison, under the note vector); a no-token note by itself. A rule is held to the deep
 * floor unless `ruleFloors` names another for it.
 */
export function countPopulations(
  trace: EntryTrace[],
  entries: BlockEntry[],
  limits: TraceLimits,
  ruleFloors: Partial<Record<NoteRule, number>> = {},
): Populations {
  const floorOf = (rule: NoteRule) => ruleFloors[rule] ?? limits.floors.deep;
  const byId = new Map(entries.map((e) => [e.id, e]));
  const relevantOf = (id: string, rule: NoteRule, notePath: string): RelevantRank | null =>
    byId.get(id)?.rules[rule].relevant.find((r) => r.path === notePath) ?? null;
  const noToken = trace.flatMap((e) =>
    e.relevant
      .filter((r) => r.deep_rank === null && r.has_query_token === false)
      .map((r) => ({ id: e.id, path: r.path })),
  );
  const perRule = <T>(fn: (rule: NoteRule) => T): Record<NoteRule, T> =>
    Object.fromEntries(NOTE_RULES.map((rule) => [rule, fn(rule)])) as Record<NoteRule, T>;
  const failures = (effort: SearchEffort) => {
    const failed = trace.filter((e) => !hitAt3(e, effort)).map((e) => byId.get(e.id));
    return perRule((rule) =>
      countPopulation(
        // Rank follows similarity under a rule, so the best-ranked relevant note is also the
        // most similar one.
        failed.map((e) => ({
          rule: e === undefined ? null : bestRelevant(e.rules[rule]),
          note: e === undefined ? null : bestRelevant(e.rules.note),
        })),
        limits,
        floorOf(rule),
      ),
    );
  };
  return {
    no_token_missing_from_deep: perRule((rule) =>
      countPopulation(
        noToken.map(({ id, path: p }) => ({
          rule: relevantOf(id, rule, p),
          note: relevantOf(id, 'note', p),
        })),
        limits,
        floorOf(rule),
      ),
    ),
    hit_at_3_failures: { quick: failures('quick'), deep: failures('deep') },
  };
}

/**
 * How many leading characters of `text` reach the model once it is cut to the token window:
 * the same cut `encodeRow` makes (template-aware budget, profile prefix first, work bound).
 */
export type KeptChars = (text: string) => number;

export interface NoteCoverage {
  chars: number;
  /** Characters inside the note-level vector's window. */
  note: number;
  /** Characters inside any embedded block's window. */
  blocks: number;
  /** Characters inside any embedded vector. */
  covered: number;
  /** Uncovered characters by cause. */
  uncovered_below_gate: number;
  uncovered_cut_by_window: number;
  uncovered_in_no_embedded_block: number;
  note_embedded: boolean;
  note_cut: boolean;
  blocks_embedded: number;
  blocks_cut: number;
  /** Blocks whose text could not be placed by line span (located by search instead). */
  blocks_unplaced: number;
}

type Span = [number, number];

function mark(spans: Span[], length: number): Uint8Array {
  const covered = new Uint8Array(length);
  for (const [from, to] of spans) covered.fill(1, Math.max(0, from), Math.min(length, to));
  return covered;
}

/**
 * Which characters of one note fall inside an embedded vector: the note-level text and every
 * qualifying block, as `buildEmbedInputs` forms them, each cut by `keptChars`.
 */
export function noteCoverage(
  notePath: string,
  content: string,
  keptChars: KeptChars,
): NoteCoverage {
  const inputs = buildEmbedInputs(notePath, content);
  const lines = splitNoteLines(content);
  const lineStart: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStart.push(offset);
    offset += line.length + 1;
  }
  let unplaced = 0;
  const place = (text: string, startLine: number): number => {
    const at = lineStart[startLine - 1] ?? -1;
    if (at >= 0 && content.startsWith(text, at)) return at;
    unplaced += 1;
    return content.indexOf(text);
  };
  const noteSpans: Span[] = [];
  let noteCut = false;
  if (inputs.note !== null) {
    const header = inputs.note.length - content.length;
    const kept = Math.max(0, keptChars(inputs.note) - header);
    noteCut = kept < content.trimEnd().length;
    // Trailing whitespace the input trim dropped counts as covered when the rest fits.
    noteSpans.push([0, noteCut ? kept : content.length]);
  }
  const blockSpans: Span[] = [];
  const fullBlockSpans: Span[] = [];
  let blocksCut = 0;
  for (const block of inputs.blocks) {
    const at = place(block.text, block.lines[0]);
    if (at < 0) continue;
    const header = block.embedText.length - block.text.length;
    const kept = Math.max(0, keptChars(block.embedText) - header);
    const blockCut = kept < block.text.trimEnd().length;
    if (blockCut) blocksCut += 1;
    blockSpans.push([at, at + (blockCut ? kept : block.text.length)]);
    fullBlockSpans.push([at, at + block.text.length]);
  }
  const note = mark(noteSpans, content.length);
  const blocks = mark(blockSpans, content.length);
  const qualifying = mark(fullBlockSpans, content.length);
  let noteChars = 0;
  let blockChars = 0;
  let covered = 0;
  let cut = 0;
  let noBlock = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (note[i]) noteChars += 1;
    if (blocks[i]) blockChars += 1;
    if (note[i] || blocks[i]) covered += 1;
    else if (qualifying[i] || inputs.note !== null) {
      if (qualifying[i]) cut += 1;
      else noBlock += 1;
    }
  }
  const embedded = inputs.note !== null;
  return {
    chars: content.length,
    note: noteChars,
    blocks: blockChars,
    covered,
    uncovered_below_gate: embedded ? 0 : content.length - covered,
    uncovered_cut_by_window: embedded ? cut : 0,
    uncovered_in_no_embedded_block: embedded ? noBlock : 0,
    note_embedded: embedded,
    note_cut: noteCut,
    blocks_embedded: inputs.blocks.length,
    blocks_cut: blocksCut,
    blocks_unplaced: unplaced,
  };
}

export interface CoverageSummary {
  notes: number;
  /** Notes whose file size differs from the corpus record: their vectors may predate the text. */
  notes_changed_since_index: number;
  notes_unreadable: number;
  notes_below_gate: number;
  notes_note_vector_cut: number;
  notes_without_block: number;
  blocks_embedded: number;
  blocks_cut: number;
  blocks_unplaced: number;
  chars: number;
  /** Shares of all note characters. */
  share_note: number;
  share_blocks: number;
  share_covered: number;
  share_uncovered_below_gate: number;
  share_uncovered_cut_by_window: number;
  share_uncovered_in_no_embedded_block: number;
  /** The same shares over the notes that have a note vector. */
  embedded_notes: {
    chars: number;
    share_note: number;
    share_blocks: number;
    share_covered: number;
  };
  /** Chunks the chunker produced under MIN_CHARS, of all chunks: never embedded. */
  chunks_total: number;
  chunks_below_gate: number;
}

export function summarizeCoverage(
  notes: NoteCoverage[],
  extra: {
    changed: number;
    unreadable: number;
    chunks_total: number;
    chunks_below_gate: number;
  },
): CoverageSummary {
  const sum = (list: NoteCoverage[], key: keyof NoteCoverage) =>
    list.reduce((a, n) => a + Number(n[key]), 0);
  const chars = sum(notes, 'chars');
  const ratio = (value: number, total: number) => (total === 0 ? 0 : value / total);
  const embedded = notes.filter((n) => n.note_embedded);
  const embeddedChars = sum(embedded, 'chars');
  return {
    notes: notes.length,
    notes_changed_since_index: extra.changed,
    notes_unreadable: extra.unreadable,
    notes_below_gate: notes.length - embedded.length,
    notes_note_vector_cut: embedded.filter((n) => n.note_cut).length,
    notes_without_block: embedded.filter((n) => n.blocks_embedded === 0).length,
    blocks_embedded: sum(notes, 'blocks_embedded'),
    blocks_cut: sum(notes, 'blocks_cut'),
    blocks_unplaced: sum(notes, 'blocks_unplaced'),
    chars,
    share_note: ratio(sum(notes, 'note'), chars),
    share_blocks: ratio(sum(notes, 'blocks'), chars),
    share_covered: ratio(sum(notes, 'covered'), chars),
    share_uncovered_below_gate: ratio(sum(notes, 'uncovered_below_gate'), chars),
    share_uncovered_cut_by_window: ratio(sum(notes, 'uncovered_cut_by_window'), chars),
    share_uncovered_in_no_embedded_block: ratio(
      sum(notes, 'uncovered_in_no_embedded_block'),
      chars,
    ),
    embedded_notes: {
      chars: embeddedChars,
      share_note: ratio(sum(embedded, 'note'), embeddedChars),
      share_blocks: ratio(sum(embedded, 'blocks'), embeddedChars),
      share_covered: ratio(sum(embedded, 'covered'), embeddedChars),
    },
    chunks_total: extra.chunks_total,
    chunks_below_gate: extra.chunks_below_gate,
  };
}

interface Decoder {
  encode(text: string, options: { add_special_tokens: boolean }): number[];
  decode(ids: number[], options: { skip_special_tokens: boolean }): string;
}

/**
 * {@link KeptChars} for a loaded model: the first `budget` content tokens decoded back, checked
 * against the text; a decode that does not reproduce a prefix falls back to a binary search over
 * prefix lengths. `fallbacks` counts those.
 */
export function tokenWindowKeptChars(
  tokenizer: Decoder,
  template: SpecialTokenTemplate,
  maxTokens: number,
  prefix: string,
): { kept: KeptChars; fallbacks: () => number } {
  const budget = maxTokens - template.prefix.length - template.suffix.length;
  const count = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;
  let fallbacks = 0;
  const kept = (raw: string): number => {
    const text = raw.trim().slice(0, maxTokens * CHARS_PER_TOKEN_WORK_BOUND);
    const ids = tokenizer.encode(prefix + text, { add_special_tokens: false });
    if (ids.length <= budget) return text.length;
    const decoded = tokenizer.decode(ids.slice(0, budget), { skip_special_tokens: true });
    if (decoded.length >= prefix.length && (prefix + text).startsWith(decoded)) {
      return decoded.length - prefix.length;
    }
    fallbacks += 1;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (count(prefix + text.slice(0, mid)) <= budget) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return { kept, fallbacks: () => fallbacks };
}

export interface ScanTiming {
  calls: number;
  strings: number;
  note_vectors: number;
  block_vectors: number;
  /** Mean wall time of the note-vector read alone, and of the block-ranked read (all rules). */
  note_read_ms_per_call: number;
  block_read_ms_per_call: number;
  block_read_ms_per_string: number;
  /** Linear in vectors scanned: an estimate, not a measurement. */
  estimate: { vectors: number; block_read_ms_per_string: number; block_read_ms_per_call: number };
}

export const ESTIMATE_VECTORS = 56_000;
export const FLOOR_GRID = Array.from(
  { length: 51 },
  (_, i) => Math.round((0.3 + i * 0.01) * 100) / 100,
);

export interface BlockSummary {
  entries: number;
  answerable: number;
  controls: number;
  /**
   * Positional metrics per rule over every entry, and over plain-string entries only (the
   * population of the positional semantic run).
   */
  metrics: Record<NoteRule, Metrics>;
  metrics_string_entries: Record<NoteRule, Metrics>;
  rank_buckets: Record<NoteRule, Record<string, Record<string, number>>>;
  populations: Populations;
  /** The same populations with each rule held to its matched floor instead of the deep floor. */
  populations_at_matched_floor: Populations;
  similarity: Record<NoteRule, SimilarityDistributions>;
  floors: Record<NoteRule, FloorPoint[]>;
  /** Per rule, the floor that holds control noise at the note rule's level under the deep floor. */
  matched_floors: Record<NoteRule, FloorPoint | null>;
  separation: Record<NoteRule, number | null>;
  coverage: CoverageSummary;
  relevant_notes: { total: number; no_vector: number; no_block_vector: number };
  timing: ScanTiming;
  /** Relevant notes whose note-rule rank differs from the trace's semantic rank: 0 when consistent. */
  note_rule_trace_mismatches: number;
}

/** Shares one model load between query embedding and the coverage tokenizer. */
function sharedModel(profile: ModelProfile): { model: () => Promise<LocalModel> } {
  const loader = createLocalModelLoader();
  let loaded: Promise<LocalModel> | undefined;
  return { model: () => (loaded ??= loader(profile)) };
}

export async function runBlocks(args: { vault: string; modelKey: string }): Promise<{
  summary: BlockSummary;
  entries: BlockEntry[];
  codeSha: string | null;
  vaultSha: string | null;
}> {
  const vaultRoot = path.resolve(args.vault);
  const golden = await loadGoldenSet(vaultRoot);
  const profile = resolveModelProfile(args.modelKey);
  const corpus = await loadCorpus(vaultRoot, corpusIdentityOf(identityOf(profile)));
  const { model } = sharedModel(profile);
  const service = new EmbeddingService({ profile, loader: model });
  const vectors = new Map<string, number[]>();
  const embed = async (text: string) => {
    const cached = vectors.get(text);
    if (cached) return cached;
    const vector = await service.embedQuery(text);
    vectors.set(text, vector);
    return vector;
  };
  const paths = await notesWithVectors(corpus);

  const entries: BlockEntry[] = [];
  let noteMs = 0;
  let blockMs = 0;
  let strings = 0;
  for (const entry of golden) {
    const queryVectors = await Promise.all(queriesOf(entry).map(embed));
    strings += queryVectors.length;
    let t = performance.now();
    await semanticNoteRanks(queryVectors, corpus);
    noteMs += performance.now() - t;
    t = performance.now();
    const ranks = await ruleNoteRanks(queryVectors, corpus, paths);
    blockMs += performance.now() - t;
    entries.push(viewEntry(entry, ranks));
  }

  const [allBlocks] = await corpus.nearestBlocks([{ vector: [...vectors.values()][0] }], {
    paths,
    threshold: -Infinity,
  });
  const blockVectors = allBlocks?.length ?? 0;
  const noteVectors = paths.length;
  const perString = blockMs / strings;
  const scale = ESTIMATE_VECTORS / (noteVectors + blockVectors);
  const timing: ScanTiming = {
    calls: golden.length,
    strings,
    note_vectors: noteVectors,
    block_vectors: blockVectors,
    note_read_ms_per_call: noteMs / golden.length,
    block_read_ms_per_call: blockMs / golden.length,
    block_read_ms_per_string: perString,
    estimate: {
      vectors: ESTIMATE_VECTORS,
      block_read_ms_per_string: perString * scale,
      block_read_ms_per_call: (blockMs / golden.length) * scale,
    },
  };

  const trace = await runTrace({ vault: vaultRoot, modelKey: args.modelKey, embed });
  const limits = traceLimits(profile.similarity);
  const byId = new Map(entries.map((e) => [e.id, e]));
  let mismatches = 0;
  for (const t of trace.entries) {
    for (const r of t.relevant) {
      const mine = byId.get(t.id)?.rules.note.relevant.find((x) => x.path === r.path);
      if ((mine?.rank ?? null) !== r.semantic_rank) mismatches += 1;
    }
  }

  const loaded = await model();
  const window = tokenWindowKeptChars(
    loaded.tokenizer as unknown as Decoder,
    loaded.template,
    profile.maxTokens,
    profile.documentPrefix,
  );
  const records = await corpus.entries();
  const notes: NoteCoverage[] = [];
  let changed = 0;
  let unreadable = 0;
  let chunksTotal = 0;
  let chunksBelowGate = 0;
  for (const [notePath, record] of records) {
    const file = path.join(vaultRoot, notePath);
    let content: string;
    try {
      content = await readFile(file, 'utf8');
      if ((await stat(file)).size !== record.size) changed += 1;
    } catch {
      unreadable += 1;
      continue;
    }
    const chunks = chunkNote(content);
    chunksTotal += chunks.length;
    chunksBelowGate += chunks.filter((c) => c.text.length < MIN_CHARS).length;
    notes.push(noteCoverage(notePath, content, window.kept));
  }
  const coverage = summarizeCoverage(notes, {
    changed,
    unreadable,
    chunks_total: chunksTotal,
    chunks_below_gate: chunksBelowGate,
  });

  const answerable = entries.filter((e) => e.class !== 'control');
  const relevant = answerable.flatMap((e) =>
    e.rules.note.relevant.map((r, i) => ({ note: r, block: e.rules.block.relevant[i] })),
  );
  const sweep = floorSweep(entries, FLOOR_GRID);
  const matched = matchedFloors(sweep, limits.floors.deep);
  const summary: BlockSummary = {
    entries: entries.length,
    answerable: answerable.length,
    controls: entries.length - answerable.length,
    metrics: ruleMetrics(golden, entries),
    metrics_string_entries: ruleMetrics(
      golden,
      entries.filter((e) => e.string_query),
    ),
    rank_buckets: ruleRankBuckets(entries),
    populations: countPopulations(trace.entries, entries, limits),
    populations_at_matched_floor: countPopulations(
      trace.entries,
      entries,
      limits,
      Object.fromEntries(
        Object.entries(matched).flatMap(([rule, p]) => (p === null ? [] : [[rule, p.floor]])),
      ),
    ),
    similarity: similarityDistributions(entries),
    floors: sweep,
    matched_floors: matched,
    separation: separation(entries),
    coverage,
    relevant_notes: {
      total: relevant.length,
      no_vector: relevant.filter((r) => r.note.rank === null).length,
      no_block_vector: relevant.filter((r) => r.note.rank !== null && r.block.rank === null).length,
    },
    timing,
    note_rule_trace_mismatches: mismatches,
  };
  if (window.fallbacks() > 0) {
    console.error(`coverage: ${window.fallbacks()} inputs measured by binary search`);
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return { summary, entries, codeSha: await gitSha(moduleDir), vaultSha: await gitSha(vaultRoot) };
}

const USAGE = 'usage: npm run eval:blocks -- --vault <path> [--model <key>]';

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

async function main(): Promise<void> {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { summary, entries, codeSha, vaultSha } = await runBlocks(args);
    const dir = resultsDirOf(path.resolve(args.vault));
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = path.join(dir, `${stamp}-${args.modelKey}-blocks.json`);
    const report = {
      code_sha: codeSha,
      vault_sha: vaultSha,
      model_key: args.modelKey,
      summary,
      entries,
    };
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(summary, null, 2));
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
