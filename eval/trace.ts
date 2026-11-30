import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ICorpusReader } from '../src/lib/obsidian/corpus/corpus.js';
import { corpusIdentityOf } from '../src/lib/obsidian/corpus/identity.js';
import { normalizeText, tokenizeQuery } from '../src/lib/obsidian/lexical/normalize.js';
import {
  DEFAULT_MODEL_KEY,
  identityOf,
  MODEL_KEYS,
  resolveModelProfile,
  type SimilarityDefaults,
} from '../src/lib/model-profiles.js';
import { EFFORT_PROFILES } from '../src/modules/semantic/effort-profiles.js';
import { EmbeddingService } from '../src/modules/semantic/embedding-service.js';
import type { SearchEffort } from '../src/modules/semantic/types.js';
import { BackendError, loadCorpus } from './backends.js';
import { GoldenSetError, isControl, loadGoldenSet, queriesOf, type GoldenEntry } from './golden.js';
import { createLexicalContext, rankQuery } from './pipelines.js';
import { gitSha, resultsDirOf } from './report.js';

/** A note's place in one call's full-corpus semantic ranking. */
export interface NoteRank {
  /** 1-based; 1 is the note the semantic leg would seed first. */
  rank: number;
  /** The best cosine between the note's vector and any of the call's strings. */
  similarity: number;
}

/**
 * Every note the corpus holds a vector for, ranked by note-level vector against one call:
 * a note scores its best cosine over the call's strings and ties break by path — the order
 * the semantic leg merges its seeds in, before any floor or pool cap. A note at rank r is
 * a seed of a production call only when r is within the effort's semantic pool.
 */
export async function semanticNoteRanks(
  queryVectors: number[][],
  corpus: ICorpusReader,
): Promise<Map<string, NoteRank>> {
  const lists = await corpus.nearest(
    queryVectors.map((vector) => ({ vector })),
    { threshold: -Infinity },
  );
  const best = new Map<string, number>();
  for (const hits of lists) {
    for (const { path: notePath, similarity } of hits ?? []) {
      const previous = best.get(notePath);
      if (previous === undefined || similarity > previous) best.set(notePath, similarity);
    }
  }
  return rankBySimilarity(best);
}

/**
 * Notes ranked by a score each already holds: similarity descending, ties broken by path —
 * the corpus's own order (`compareNoteHits`).
 */
export function rankBySimilarity(scores: ReadonlyMap<string, number>): Map<string, NoteRank> {
  const ordered = [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return new Map(
    ordered.map(([notePath, similarity], i) => [notePath, { rank: i + 1, similarity }]),
  );
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Whether `token` starts a word somewhere in `text` (both normalized). */
function startsWord(text: string, token: string): boolean {
  for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + 1)) {
    if (i === 0 || !WORD_CHAR.test(text[i - 1])) return true;
  }
  return false;
}

/**
 * Whether any token of any of the call's strings starts a word in `text`, after the
 * lexical leg's normalization (case, diacritics, apostrophes). A note with no such token
 * is out of the lexical leg's reach for that call: only the semantic leg can return it.
 */
export function containsQueryToken(text: string, queries: string[]): boolean {
  const norm = normalizeText(text);
  return queries.flatMap(tokenizeQuery).some((token) => startsWord(norm, token));
}

export interface RelevantTrace {
  path: string;
  /** Null when the note has no vector in the corpus. */
  semantic_rank: number | null;
  similarity: number | null;
  /** 1-based rank in the production list of each effort; null when not returned. */
  quick_rank: number | null;
  deep_rank: number | null;
  /** Null when the note could not be read. */
  has_query_token: boolean | null;
}

export interface EntryTrace {
  id: string;
  class: GoldenEntry['class'];
  lang: GoldenEntry['lang'];
  relevant: RelevantTrace[];
}

export const RANK_BUCKETS = [
  ['1', 1],
  ['2-3', 3],
  ['4-8', 8],
  ['9-20', 20],
  ['21-50', 50],
  ['51+', Infinity],
] as const;

/** The bucket a full-corpus rank falls in; `no_vector` when the note has none to rank by. */
export function rankBucket(rank: number | null): string {
  return rank === null ? 'no_vector' : RANK_BUCKETS.find(([, max]) => rank <= max)![0];
}

/** One zeroed counter per bucket, `no_vector` last. */
export function emptyRankBuckets(): Record<string, number> {
  return Object.fromEntries(
    [...RANK_BUCKETS.map(([name]) => name), 'no_vector'].map((name) => [name, 0]),
  );
}

const hitAt3 = (entry: EntryTrace, effort: SearchEffort): boolean =>
  entry.relevant.some((r) => {
    const rank = effort === 'quick' ? r.quick_rank : r.deep_rank;
    return rank !== null && rank <= 3;
  });

/** The best semantic rank among an entry's relevant notes; Infinity when none has a vector. */
const bestSemanticRank = (entry: EntryTrace): number =>
  Math.min(
    Infinity,
    ...entry.relevant.flatMap((r) => (r.semantic_rank === null ? [] : [r.semantic_rank])),
  );

/** The best similarity among an entry's relevant notes; -Infinity when none has a vector. */
const bestSimilarity = (entry: EntryTrace): number =>
  Math.max(
    -Infinity,
    ...entry.relevant.flatMap((r) => (r.similarity === null ? [] : [r.similarity])),
  );

export interface TraceSummary {
  entries: number;
  relevant_notes: number;
  /** Relevant notes by full-corpus semantic rank; `no_vector` holds those the corpus lacks. */
  semantic_rank_buckets: Record<string, number>;
  /**
   * Relevant notes production deep does not return; of them the ones with no query token
   * (only the semantic leg can return them), split into those below the deep semantic pool
   * and those inside it but under the deep floor.
   */
  missing_from_deep: {
    total: number;
    no_query_token: number;
    no_query_token_below_deep_pool: number;
    no_query_token_in_pool_below_deep_floor: number;
  };
  /**
   * Entries failing hit@3 per production effort; of them the ones whose best relevant note
   * is below that effort's semantic pool, and the ones whose best relevant similarity is
   * under that effort's floor. A note with no vector counts in both.
   */
  hit_at_3_failures: Record<
    SearchEffort,
    { pool: number; floor: number; total: number; below_pool: number; below_floor: number }
  >;
}

export interface TraceLimits {
  pools: Record<SearchEffort, number>;
  floors: Record<SearchEffort, number>;
}

/** The production pools and a profile's floors, as a production run applies them. */
export function traceLimits(similarity: SimilarityDefaults): TraceLimits {
  return {
    pools: { quick: EFFORT_PROFILES.quick.semanticPool, deep: EFFORT_PROFILES.deep.semanticPool },
    floors: { quick: similarity.quick, deep: similarity.deep },
  };
}

export function summarizeTrace(
  entries: EntryTrace[],
  { pools, floors }: TraceLimits,
): TraceSummary {
  const relevant = entries.flatMap((e) => e.relevant);
  const buckets = emptyRankBuckets();
  for (const r of relevant) buckets[rankBucket(r.semantic_rank)] += 1;
  const missing = relevant.filter((r) => r.deep_rank === null);
  const noToken = missing.filter((r) => r.has_query_token === false);
  const failures = (effort: SearchEffort) => {
    const failed = entries.filter((e) => !hitAt3(e, effort));
    return {
      pool: pools[effort],
      floor: floors[effort],
      total: failed.length,
      below_pool: failed.filter((e) => bestSemanticRank(e) > pools[effort]).length,
      below_floor: failed.filter((e) => bestSimilarity(e) < floors[effort]).length,
    };
  };
  const belowDeepPool = (r: RelevantTrace) =>
    r.semantic_rank === null || r.semantic_rank > pools.deep;
  return {
    entries: entries.length,
    relevant_notes: relevant.length,
    semantic_rank_buckets: buckets,
    missing_from_deep: {
      total: missing.length,
      no_query_token: noToken.length,
      no_query_token_below_deep_pool: noToken.filter(belowDeepPool).length,
      no_query_token_in_pool_below_deep_floor: noToken.filter(
        (r) => !belowDeepPool(r) && r.similarity! < floors.deep,
      ).length,
    },
    hit_at_3_failures: { quick: failures('quick'), deep: failures('deep') },
  };
}

async function readNote(vaultRoot: string, notePath: string): Promise<string | null> {
  try {
    return await readFile(path.join(vaultRoot, notePath), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Trace every answerable golden entry: each relevant note's full-corpus semantic rank, its
 * rank in the production quick and deep lists, and whether it holds a query token.
 */
export async function runTrace(args: {
  vault: string;
  modelKey: string;
  embed?: (text: string) => Promise<number[]>;
}): Promise<{
  entries: EntryTrace[];
  summary: TraceSummary;
  codeSha: string | null;
  vaultSha: string | null;
}> {
  const vaultRoot = path.resolve(args.vault);
  const golden = await loadGoldenSet(vaultRoot);
  const profile = resolveModelProfile(args.modelKey);
  const corpus = await loadCorpus(vaultRoot, corpusIdentityOf(identityOf(profile)));
  const embed =
    args.embed ??
    (() => {
      const service = new EmbeddingService({ profile });
      return (text: string) => service.embedQuery(text);
    })();
  const context = await createLexicalContext(vaultRoot);
  const vectors = new Map<string, number[]>();
  const entries: EntryTrace[] = [];
  for (const entry of golden.filter((e) => !isControl(e))) {
    const queries = queriesOf(entry);
    for (const query of queries) {
      if (!vectors.has(query)) vectors.set(query, await embed(query));
    }
    const ranks = await semanticNoteRanks(
      queries.map((q) => vectors.get(q)!),
      corpus,
    );
    const production = async (effort: SearchEffort) =>
      (
        await rankQuery({
          pipeline: 'fused',
          shape: { run: 'production', effort },
          queries,
          vectors,
          corpus,
          context,
          similarity: profile.similarity,
        })
      ).map((r) => r.path);
    const quick = await production('quick');
    const deep = await production('deep');
    const rankIn = (list: string[], notePath: string) => {
      const i = list.indexOf(notePath);
      return i < 0 ? null : i + 1;
    };
    const relevant: RelevantTrace[] = [];
    for (const notePath of entry.relevant) {
      const text = await readNote(vaultRoot, notePath);
      const rank = ranks.get(notePath);
      relevant.push({
        path: notePath,
        semantic_rank: rank?.rank ?? null,
        similarity: rank?.similarity ?? null,
        quick_rank: rankIn(quick, notePath),
        deep_rank: rankIn(deep, notePath),
        has_query_token:
          text === null
            ? null
            : containsQueryToken(`${path.basename(notePath, '.md')}\n${text}`, queries),
      });
    }
    entries.push({ id: entry.id, class: entry.class, lang: entry.lang, relevant });
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return {
    entries,
    summary: summarizeTrace(entries, traceLimits(profile.similarity)),
    codeSha: await gitSha(moduleDir),
    vaultSha: await gitSha(vaultRoot),
  };
}

const USAGE = 'usage: npm run eval:trace -- --vault <path> [--model <key>]';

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
    const { entries, summary, codeSha, vaultSha } = await runTrace(args);
    const dir = resultsDirOf(path.resolve(args.vault));
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = path.join(dir, `${stamp}-${args.modelKey}-trace.json`);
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
