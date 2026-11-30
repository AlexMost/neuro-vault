import { describe, expect, it } from 'vitest';
import type { SmartBlock, SmartSource } from '../../src/lib/obsidian/corpus/types.js';
import { corpusOver } from '../_memory-corpus.js';
import {
  bestBlockSimilarities,
  countPopulations,
  distribution,
  floorSweep,
  matchedFloors,
  noteCoverage,
  ruleNoteRanks,
  separation,
  summarizeCoverage,
  tokenWindowKeptChars,
  viewEntry,
  type BlockEntry,
  type RuleRanks,
} from '../../eval/blocks.js';
import type { GoldenEntry } from '../../eval/golden.js';
import type { EntryTrace, NoteRank } from '../../eval/trace.js';

const block = (key: string, v: number[]): SmartBlock => ({
  key,
  heading: key.slice(1),
  lines: [1, 2],
  embedding: Float32Array.from(v),
});

function src(p: string, v: number[], blocks: SmartBlock[] = []): [string, SmartSource] {
  return [p, { path: p, embedding: Float32Array.from(v), blocks }];
}

describe('ruleNoteRanks', () => {
  const corpus = corpusOver(
    new Map([
      // the note vector points away; one block points at the query
      src('a.md', [0, 1, 0], [block('#A1', [1, 0, 0]), block('#A2', [0, 0, 1])]),
      // the note vector is close; its only block is not
      src('b.md', [0.9, 0.1, 0], [block('#B1', [0, 1, 0])]),
      // no block vector at all
      src('c.md', [0.5, 0.5, 0]),
      // below the size gate: neither the note nor its blocks rank
      src('d.md', [], [block('#D1', [1, 0, 0])]),
    ]),
  );
  const paths = ['a.md', 'b.md', 'c.md', 'd.md'];

  it('reads the best block of each note through nearestBlocks', async () => {
    const best = await bestBlockSimilarities([[1, 0, 0]], corpus, paths);
    expect([...best.keys()].sort()).toEqual(['a.md', 'b.md']);
    expect(best.get('a.md')).toBeCloseTo(1);
    expect(best.get('b.md')).toBeCloseTo(0);
  });

  it('ranks notes by note vector, best block and the better of the two', async () => {
    const ranks = await ruleNoteRanks([[1, 0, 0]], corpus, paths);
    const order = (m: Map<string, NoteRank>) => [...m.keys()];
    expect(order(ranks.note)).toEqual(['b.md', 'c.md', 'a.md']);
    // a note with no block vector does not rank by block
    expect(order(ranks.block)).toEqual(['a.md', 'b.md']);
    expect(order(ranks.max)).toEqual(['a.md', 'b.md', 'c.md']);
    expect(ranks.max.get('b.md')?.similarity).toBeCloseTo(0.9 / Math.hypot(0.9, 0.1));
  });

  it('scores a note by its best string under every rule', async () => {
    const ranks = await ruleNoteRanks(
      [
        [0, 0, 1],
        [0, 1, 0],
      ],
      corpus,
      paths,
    );
    // a's #A2 block matches the first string exactly, its note vector the second
    expect(ranks.block.get('a.md')).toEqual({ rank: 1, similarity: expect.closeTo(1) as number });
    expect(ranks.note.get('a.md')?.rank).toBe(1);
  });
});

const ranksOf = (rules: Partial<Record<keyof RuleRanks, [string, number][]>>): RuleRanks => {
  const toMap = (list: [string, number][] = []) =>
    new Map(list.map(([p, similarity], i) => [p, { rank: i + 1, similarity }]));
  return { note: toMap(rules.note), block: toMap(rules.block), max: toMap(rules.max) };
};

const golden = (id: string, relevant: string[], cls: GoldenEntry['class'] = 'concept') =>
  ({ id, query: 'q', class: cls, lang: 'en', relevant }) as GoldenEntry;

describe('viewEntry', () => {
  it('keeps the top 10 and each relevant note per rule', () => {
    const many: [string, number][] = Array.from({ length: 12 }, (_, i) => [
      `n${i}.md`,
      1 - i / 100,
    ]);
    const view = viewEntry(
      golden('q1', ['n11.md', 'gone.md']),
      ranksOf({ note: many, block: many.slice(0, 2) }),
    );
    expect(view.rules.note.top).toHaveLength(10);
    expect(view.rules.note.relevant).toEqual([
      { path: 'n11.md', rank: 12, similarity: expect.closeTo(0.89) as number },
      { path: 'gone.md', rank: null, similarity: null },
    ]);
    expect(view.rules.block.relevant[0]).toEqual({ path: 'n11.md', rank: null, similarity: null });
  });
});

describe('floorSweep', () => {
  const entries: BlockEntry[] = [
    viewEntry(
      golden('c1', [], 'control'),
      ranksOf({ note: [['x.md', 0.5]], block: [['x.md', 0.7]] }),
    ),
    viewEntry(
      golden('q1', ['r.md']),
      ranksOf({
        note: [
          ['x.md', 0.6],
          ['r.md', 0.42],
        ],
        block: [['r.md', 0.8]],
      }),
    ),
  ];

  it('counts controls whose top note clears a floor and answerable top-3 hits above it', () => {
    const sweep = floorSweep(entries, [0.4, 0.45, 0.75]);
    expect(sweep.note).toEqual([
      { floor: 0.4, control_hit_rate: 1, hit_at_3: 1, relevant_above: 1 },
      { floor: 0.45, control_hit_rate: 1, hit_at_3: 0, relevant_above: 0 },
      { floor: 0.75, control_hit_rate: 0, hit_at_3: 0, relevant_above: 0 },
    ]);
    expect(sweep.block[2]).toEqual({
      floor: 0.75,
      control_hit_rate: 0,
      hit_at_3: 1,
      relevant_above: 1,
    });
  });
});

describe('matchedFloors and separation', () => {
  const entries: BlockEntry[] = [
    viewEntry(
      golden('c1', [], 'control'),
      ranksOf({ note: [['x.md', 0.46]], block: [['x.md', 0.52]] }),
    ),
    viewEntry(golden('q1', ['r.md']), ranksOf({ note: [['r.md', 0.5]], block: [['r.md', 0.6]] })),
    viewEntry(golden('q2', ['s.md']), ranksOf({ note: [['s.md', 0.4]], block: [['s.md', 0.5]] })),
  ];

  it('finds the lowest floor holding control noise at the note rule level', () => {
    const sweep = floorSweep(entries, [0.45, 0.5, 0.55]);
    const matched = matchedFloors(sweep, 0.5);
    expect(matched.note?.floor).toBe(0.5);
    expect(matched.block).toEqual({
      floor: 0.55,
      control_hit_rate: 0,
      hit_at_3: 0.5,
      relevant_above: 0.5,
    });
    expect(matchedFloors(sweep, 0.6).block).toBeNull();
  });

  // max is empty here: an entry with no relevant note to rank loses to every control
  it('measures how often an answerable entry outscores a control', () => {
    expect(separation(entries)).toEqual({ note: 0.5, block: 0.5, max: 0 });
  });
});

describe('countPopulations', () => {
  const LIMITS = { pools: { quick: 3, deep: 8 }, floors: { quick: 0.45, deep: 0.45 } };
  const trace: EntryTrace[] = [
    {
      id: 'q1',
      class: 'concept',
      lang: 'en',
      relevant: [
        // a no-token miss
        {
          path: 'r.md',
          semantic_rank: 20,
          similarity: 0.4,
          quick_rank: null,
          deep_rank: null,
          has_query_token: false,
        },
      ],
    },
    {
      id: 'q2',
      class: 'concept',
      lang: 'en',
      relevant: [
        {
          path: 's.md',
          semantic_rank: 2,
          similarity: 0.5,
          quick_rank: 1,
          deep_rank: 1,
          has_query_token: true,
        },
      ],
    },
  ];
  const filler = (n: number): [string, number][] =>
    Array.from({ length: n }, (_, i) => [`f${i}.md`, 0.9 - i / 100]);
  const entries = [
    viewEntry(
      golden('q1', ['r.md']),
      ranksOf({
        note: [...filler(19), ['r.md', 0.4]],
        block: [['r.md', 0.6]],
        max: [['r.md', 0.6]],
      }),
    ),
    viewEntry(golden('q2', ['s.md']), ranksOf({ note: [['s.md', 0.5]] })),
  ];

  it('re-counts the no-token misses and the hit@3 failures under each rule', () => {
    const p = countPopulations(trace, entries, LIMITS);
    expect(p.no_token_missing_from_deep.note).toEqual({
      total: 1,
      in_quick_pool: 0,
      in_deep_pool: 0,
      above_floor: 0,
      clears_floor_where_note_does_not: 0,
      deep_seed: 0,
    });
    expect(p.no_token_missing_from_deep.block).toEqual({
      total: 1,
      in_quick_pool: 1,
      in_deep_pool: 1,
      above_floor: 1,
      clears_floor_where_note_does_not: 1,
      deep_seed: 1,
    });
    // q1 fails hit@3 at both efforts; q2 passes
    expect(p.hit_at_3_failures.quick.max.total).toBe(1);
    expect(p.hit_at_3_failures.deep.max.deep_seed).toBe(1);
    expect(p.hit_at_3_failures.deep.note.deep_seed).toBe(0);
  });

  it('holds a rule to its matched floor when one is given', () => {
    const p = countPopulations(trace, entries, LIMITS, { block: 0.65 });
    expect(p.no_token_missing_from_deep.block.deep_seed).toBe(0);
    expect(p.no_token_missing_from_deep.max.deep_seed).toBe(1);
  });
});

describe('distribution', () => {
  it('reports nearest-rank quantiles', () => {
    const d = distribution([5, 1, 4, 2, 3, 6, 7, 8, 9, 10]);
    expect(d).toEqual({ n: 10, min: 1, p10: 1, p25: 3, median: 5, p75: 8, p90: 9, max: 10 });
    expect(distribution([]).median).toBeNull();
  });
});

describe('noteCoverage', () => {
  const para = (ch: string) => ch.repeat(250);
  const content = `# One\n${para('a')}\n\n# Two\nshort\n`;
  const all = (text: string) => text.trim().length;

  it('covers the whole note when nothing is cut', () => {
    const c = noteCoverage('n.md', content, all);
    expect(c.note_embedded).toBe(true);
    expect(c.covered).toBe(content.length);
    expect(c.blocks_embedded).toBe(1);
    expect(c.blocks_unplaced).toBe(0);
    expect(c.note_cut).toBe(false);
  });

  it('splits uncovered text into window cuts and text in no embedded block', () => {
    // every input keeps only its first 60 characters
    const c = noteCoverage('n.md', content, (text) => Math.min(60, text.trim().length));
    expect(c.note_cut).toBe(true);
    expect(c.blocks_cut).toBe(1);
    // "# Two\nshort" sits in a block under the size gate
    expect(c.uncovered_in_no_embedded_block).toBe('\n# Two\nshort\n'.length);
    expect(c.covered + c.uncovered_cut_by_window + c.uncovered_in_no_embedded_block).toBe(
      content.length,
    );
  });

  it('counts a note under the size gate as uncovered', () => {
    const c = noteCoverage('n.md', 'tiny note', all);
    expect(c).toMatchObject({ note_embedded: false, covered: 0, uncovered_below_gate: 9 });
    const s = summarizeCoverage([c, noteCoverage('n.md', content, all)], {
      changed: 0,
      unreadable: 0,
      chunks_total: 3,
      chunks_below_gate: 1,
    });
    expect(s.notes_below_gate).toBe(1);
    expect(s.share_covered).toBeCloseTo(content.length / (content.length + 9));
    expect(s.embedded_notes.share_covered).toBe(1);
  });
});

describe('tokenWindowKeptChars', () => {
  // one token per character, two template tokens: a 12-token window holds 10 characters
  const chars = {
    encode: (text: string) => [...text].map((c) => c.codePointAt(0)!),
    decode: (ids: number[]) => String.fromCodePoint(...ids),
  };
  const template = { prefix: [1], suffix: [2] };

  it('keeps the whole text when it fits, the window otherwise', () => {
    const { kept, fallbacks } = tokenWindowKeptChars(chars, template, 12, '');
    expect(kept('short')).toBe(5);
    expect(kept('a'.repeat(40))).toBe(10);
    expect(fallbacks()).toBe(0);
  });

  it('charges the profile prefix to the window', () => {
    const { kept } = tokenWindowKeptChars(chars, template, 12, 'pre: ');
    expect(kept('a'.repeat(40))).toBe(5);
  });

  it('falls back to a search when decoding does not reproduce the text', () => {
    const lossy = { ...chars, decode: (ids: number[]) => chars.decode(ids).toUpperCase() };
    const { kept, fallbacks } = tokenWindowKeptChars(lossy, template, 12, '');
    expect(kept('b'.repeat(40))).toBe(10);
    expect(fallbacks()).toBe(1);
  });
});
