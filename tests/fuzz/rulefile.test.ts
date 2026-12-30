// What would drift silently: a rule file whose bytes make the block scanner THROW (the one refusal
// it owes, a begin marker of another version, excepted), report lines that do not partition the
// file, find a block whose span does not start and end on its own markers, deal a shared file's
// blocks out of source order, move the user's bytes between them, fail to hand the file back
// after stripping what it added, or go quadratic on a large file; the name index throwing on odd
// names or timestamps or handing a name to a later installer. Every rule file is one the user also
// edits by hand, so the scanner must answer for any bytes it finds there.
//
// FILE_PIECES are the scanner's own tokens, so a random join lands on its state transitions; the
// version pieces let a join spell a current marker, one of another version and one with none.
//
// A structured file holds whole blocks for this and other sources, duplicates included, between
// user lines, unterminated begins and fence openers: the shapes that reach the span, duplicate and
// deal assertions, which random fragments almost never assemble.
//
// MS_PER_KIB: the scanner is documented linear, and the 3 MiB rows finish in well under a second
// on a slow runner, so a millisecond per KiB is the rate every random file is held to.
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import type { MemoryName } from "../../src/memory/contract.ts";
import {
  MarkerRefused,
  markdownLines,
  ownLineMatcher,
  parseBlocks,
  replaceBlock,
  scanLines,
  stripBlock,
} from "../../src/rulefile/block.ts";
import { buildNameIndex, compareInstalled, type IndexedSource } from "../../src/rulefile/dedupe.ts";
import { ExitCode, MaximsError } from "../../src/util/exit-codes.ts";
import { memoryName } from "../engine/fakes.ts";
import { outcome } from "../shared/outcome.ts";
import { PROPERTY_TIMEOUT_MS } from "../shared/property.ts";
import { anyText, budgetMs, describeError, fragments, fuzz, timedBest } from "./shared.ts";

const SOURCE = "@example-user/rules";
const BEGIN = `<!-- maxims:begin ${SOURCE} sha=3f2a9c1e version=1 -->`;
const END = `<!-- maxims:end ${SOURCE} -->`;
const BLOCK = `${BEGIN}\n- Rule one. (detail: rules/one.md, 3f2a9c1)\n${END}\n`;

const FILE_PIECES = [
  "<!-- maxims:begin ",
  SOURCE,
  "@other/source",
  " sha=",
  "3f2a9c1e",
  " version=1",
  " version=2",
  " version=01",
  " -->",
  "<!-- maxims:end ",
  "-->",
  "<!--",
  BEGIN,
  END,
  "```",
  "~~~",
  "````",
  "\n",
  "\r\n",
  "\r",
  "> ",
  ">",
  "- ",
  "* ",
  "1. ",
  "  ",
  "    ",
  "\t",
  "<pre>",
  "</pre>",
  "<script>",
  "<div>",
  "<details>",
  "<?",
  "?>",
  "<![CDATA[",
  "]]>",
  "<!DOCTYPE",
  "<b>",
  "</b>",
  "[label]: ",
  "[label]:",
  "<dest>",
  '"title',
  "'title",
  "(title",
  "===",
  "---",
  "# ",
  "\ufeff",
  "\\",
  "`",
  "*",
  "a",
  "text",
  " ",
];

const blockFor = fc
  .tuple(
    fc.constantFrom(SOURCE, "@Octocat/rules", "@other/source", "@third/one#v2"),
    fc.stringMatching(/^[0-9a-f]{7}$/),
  )
  .map(
    ([source, sha]) =>
      `<!-- maxims:begin ${source} sha=${sha} version=1 -->\n- Rule. (detail: d.md, ${sha})\n<!-- maxims:end ${source} -->`,
  );

const segment = fc.oneof(
  blockFor,
  fc.constant(BEGIN),
  fc.constant(END),
  fc.constant("```"),
  fc.constant("<!--"),
  fc.constant(""),
  fragments(FILE_PIECES, { maxLength: 6 }),
  anyText({ maxLength: 40 }),
);
const structured = fc
  .tuple(fc.array(segment, { maxLength: 8 }), fc.constantFrom("\n", "\r\n", "\r"))
  .map(([segments, ending]) => segments.join(ending));

const fileText = fc.oneof(
  anyText({ maxLength: 4096, size: "large" }),
  fragments(FILE_PIECES, { maxLength: 200 }),
  structured,
);

const MS_PER_KIB = 1;

const LINE_ENDING = /^(\r\n|\r|\n)?$/;

// Whether the file holds a begin marker of another version, or none, restated from the marker
// grammar: the version is the last field of any begin marker line the scanner reads as a comment,
// judged as the token written (`01` is another version). The scanner must refuse exactly these
// files, since reading such a marker as text would leave the block it opens beside a fresh one,
// and must read every other file.
function holdsForeignBegin(text: string): boolean {
  return markdownLines(text).some((line) => {
    if (line.kind !== "comment") return false;
    const marker = /^<!-- maxims:begin (.*) -->$/s.exec(line.text);
    if (marker === null) return false;
    return / version=(\d+)$/.exec(marker[1])?.[1] !== "1";
  });
}

function refusesForeignBegin(read: () => unknown): void {
  const result = outcome(read);
  if (result.kind !== "threw" || !(result.error instanceof MarkerRefused)) {
    throw new Error("a begin marker of another version was read rather than refused");
  }
}

test(
  "markdownLines partitions any file into lines that carry their own bytes",
  async () => {
    await fuzz("markdownLines", fileText, (text) => {
      const budget = budgetMs(text.length, MS_PER_KIB);
      const { value: result, ms } = timedBest(() => outcome(() => markdownLines(text)), budget);
      if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
      expect(ms).toBeLessThan(budget);
      let cursor = text.startsWith("\ufeff") ? 1 : 0;
      for (const line of result.value) {
        expect(line.start).toBe(cursor);
        expect(line.end).toBeGreaterThan(line.start);
        const raw = text.slice(line.start, line.end);
        expect(raw.startsWith(line.text)).toBe(true);
        expect(raw.slice(line.text.length)).toMatch(LINE_ENDING);
        cursor = line.end;
      }
      expect(cursor).toBe(text.length);
    });
  },
  PROPERTY_TIMEOUT_MS,
);

test(
  "parseBlocks finds only spans that open and close on their own markers, one per source, and refuses a marker of another version",
  async () => {
    await fuzz("parseBlocks", fileText, (text) => {
      if (holdsForeignBegin(text)) {
        refusesForeignBegin(() => parseBlocks(text));
        return;
      }
      const result = outcome(() => parseBlocks(text));
      if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
      const { blocks, warnings } = result.value;
      expect(new Set(blocks.map((block) => block.source)).size).toBe(blocks.length);
      let previousEnd = 0;
      for (const block of blocks) {
        expect(block.start).toBeGreaterThanOrEqual(previousEnd);
        const span = text.slice(block.start, block.end);
        expect(
          span.startsWith(`<!-- maxims:begin ${block.source} sha=${block.sha} version=1 -->`),
        ).toBe(true);
        const body = span.replace(/(\r\n|\r|\n)$/, "");
        expect(body.endsWith(`<!-- maxims:end ${block.source} -->`)).toBe(true);
        previousEnd = block.end;
      }
      for (const warning of warnings) expect(warning).toContain("two managed blocks for ");
    });
  },
  PROPERTY_TIMEOUT_MS,
);

type Pair = { key: string; start: number; end: number };

// Every well-formed pair in document order, a hand-duplicated source's later pairs included,
// restated from the marker grammar: `parseBlocks` reports one block per source, but the writers
// keep a slot for every pair, so the model of them needs all of the pairs.
function pairsOf(text: string): Pair[] {
  const pairs: Pair[] = [];
  let begin: { key: string; start: number } | null = null;
  for (const line of markdownLines(text)) {
    if (line.kind !== "comment") continue;
    const opened = /^<!-- maxims:begin (.+) sha=\S+ version=1 -->$/s.exec(line.text);
    if (opened !== null) {
      begin = { key: opened[1], start: line.start };
      continue;
    }
    if (!/^<!-- maxims:end .+ -->$/s.test(line.text)) continue;
    if (begin !== null && line.text === `<!-- maxims:end ${begin.key} -->`) {
      pairs.push({ key: begin.key, start: begin.start, end: line.end });
    }
    begin = null;
  }
  return pairs;
}

type Block = { key: string; text: string };
type Slotted = { gaps: string[]; blocks: Block[] };

// The bytes between a file's pairs, prefix and suffix included, and the pairs' own bytes.
function slotted(text: string): Slotted {
  const gaps: string[] = [];
  const blocks: Block[] = [];
  let cursor = 0;
  for (const pair of pairsOf(text)) {
    gaps.push(text.slice(cursor, pair.start));
    blocks.push({ key: pair.key, text: text.slice(pair.start, pair.end) });
    cursor = pair.end;
  }
  gaps.push(text.slice(cursor));
  return { gaps, blocks };
}

// The order and closing the contract states, spelled without the comparator or the writer under
// test: keys by code unit ascending, a tie in document order, and one LF closing every block.
// `@Octocat/rules` sorts before `@example-user/rules` (an upper-case code unit is lower), so the
// file's own block lands in a middle or last slot as well as the first.
function byKey(blocks: readonly Block[]): Block[] {
  return [...blocks].sort((a, b) => {
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });
}

function closedWithLf(block: Block): Block {
  return { key: block.key, text: `${block.text.replace(/(\r\n|\r|\n)$/, "")}\n` };
}

// The deal: the gaps stay where they were, the blocks fill the slots between them by key, and
// one block more than there are slots opens a slot after the last one, behind an LF blank line.
function dealt(gaps: readonly string[], blocks: readonly Block[]): string {
  const slots = gaps.length - 1;
  let text = "";
  byKey(blocks).forEach((block, index) => {
    text += `${index < slots ? gaps[index] : "\n"}${closedWithLf(block).text}`;
  });
  return text + gaps[slots];
}

function isStrayRefusal(error: unknown): boolean {
  return error instanceof MaximsError && error.code === ExitCode.DestinationWriteFailed;
}

// Closing a slot can pair the user's stray markers, or open a fence, a raw HTML block or a link reference definition over a kept block, only through one of these code units; a refusal over gaps without any is a defect.
const JOIN_CAN_OPEN = /[<`~[]/;

function expectStripOutcome(before: string, { gaps, blocks }: Slotted, own: number): void {
  const stripped = outcome(() => stripBlock(before, SOURCE));
  if (stripped.kind === "threw") {
    const refusable = own !== -1 && gaps.some((gap) => JOIN_CAN_OPEN.test(gap));
    if (!refusable || !isStrayRefusal(stripped.error)) {
      throw new Error(`threw ${describeError(stripped.error)}`);
    }
    return;
  }

  if (own === -1) {
    expect(stripped.value).toEqual({ text: before, emptied: false });
    return;
  }

  const kept = blocks.filter((_, index) => index !== own);
  expect(slotted(stripped.value.text).blocks).toEqual(byKey(kept).map(closedWithLf));
  expect(stripped.value.emptied).toBe(stripped.value.text.trim() === "");
}

function expectAppendedToUnpaired(before: string, after: string): void {
  expect(after.startsWith(before)).toBe(true);
  const terminated = before === "" || /[\r\n]$/.test(before);
  if (terminated && scanLines(before).open === null) {
    expect(stripBlock(after, SOURCE).text).toBe(before);
  }
}

function expectDealt(after: string, { gaps, blocks }: Slotted, own: number): void {
  const fresh = { key: SOURCE, text: BLOCK };
  const contents =
    own === -1 ? [...blocks, fresh] : blocks.map((block, index) => (index === own ? fresh : block));
  // Stated on its own ahead of the deal: with the block already in the file, no slot opens
  // and no slot closes, so the bytes outside the pairs come back segment for segment.
  if (own !== -1) expect(slotted(after).gaps).toEqual(gaps);
  expect(after).toBe(dealt(gaps, contents));
  if (own === -1) expect(stripBlock(after, SOURCE).text).toBe(dealt(gaps, blocks));
}

// Both writers are held to the deal above. A replacement leaves every byte outside the pairs
// where it was and deals the blocks by key; removing the block it added hands back the file
// dealt without it, which is the file itself once its blocks stood in key order, each closed with
// LF. A file with no pair is appended to behind its own bytes, and stripping restores it when it
// ended on a line ending with no block left open. Removing a block the user's stray markers
// surround may be refused, never answered with a plain throw. A file holding a begin marker of
// another version is refused by both writers, so neither ever rewrites it.
test(
  "replaceBlock deals the blocks by source over the user's bytes and stripBlock hands them back",
  async () => {
    await fuzz("replaceBlock and stripBlock", fileText, (before) => {
      if (holdsForeignBegin(before)) {
        refusesForeignBegin(() => stripBlock(before, SOURCE));
        refusesForeignBegin(() => replaceBlock(before, SOURCE, BLOCK));
        return;
      }
      const pairs = pairsOf(before);
      const firstPerKey = pairs.filter(
        (pair, index) => pairs.findIndex((other) => other.key === pair.key) === index,
      );
      expect(
        parseBlocks(before).blocks.map(({ source, start, end }) => ({ key: source, start, end })),
      ).toEqual(firstPerKey);
      const slots = slotted(before);
      const own = slots.blocks.findIndex((block) => block.key === SOURCE);

      expectStripOutcome(before, slots, own);

      const replaced = outcome(() => replaceBlock(before, SOURCE, BLOCK));
      if (replaced.kind === "threw") throw new Error(`threw ${describeError(replaced.error)}`);
      const after = replaced.value;
      expect(parseBlocks(after).blocks.filter((block) => block.source === SOURCE)).toHaveLength(1);
      if (slots.blocks.length === 0) {
        expectAppendedToUnpaired(before, after);
        return;
      }
      expectDealt(after, slots, own);
    });
  },
  PROPERTY_TIMEOUT_MS,
);

const MIB = 1024 * 1024;
const large: [string, string][] = [
  ["one 3 MiB line", "a".repeat(3 * MIB)],
  ["3 MiB of begin markers", `${BEGIN}\n`.repeat(Math.ceil((3 * MIB) / (BEGIN.length + 1)))],
  ["3 MiB of nested quotes and items", "> - ".repeat(Math.ceil((3 * MIB) / 4))],
  ["3 MiB of fence openers", "```\n".repeat(Math.ceil((3 * MIB) / 4))],
  ["3 MiB of comment openers", "<!--\n".repeat(Math.ceil((3 * MIB) / 5))],
  ["3 MiB of CR", "\r".repeat(3 * MIB)],
];

// One huge line, a marker flood, a blockquote and list nesting flood, opener floods and a CR flood
// at 3 MiB: the shapes where a scanner that re-reads a line per level or per marker goes quadratic.
test.each(large)("parseBlocks stays linear on %s", (_label, text) => {
  const budget = budgetMs(text.length, MS_PER_KIB);
  const { ms } = timedBest(() => parseBlocks(text), budget);
  expect(ms).toBeLessThan(budget);
});

const sourceKey = fc.oneof(
  anyText({ maxLength: 60 }),
  fc.constant(SOURCE),
  fc.stringMatching(/^@[a-z]{1,5}\/[a-z]{1,5}(#[a-z0-9.]{1,4})?$/),
);
const line = fc.oneof(
  anyText({ maxLength: 200 }),
  fragments(FILE_PIECES, { maxLength: 8 }),
  fc.constant(BEGIN),
  fc.constant(END),
);

test(
  "ownLineMatcher builds for any source, owns its end marker and never a line without maxims in it",
  async () => {
    await fuzz("ownLineMatcher", fc.tuple(sourceKey, line), ([source, text]) => {
      const built = outcome(() => ownLineMatcher(source));
      if (built.kind === "threw") throw new Error(`threw ${describeError(built.error)}`);
      const matcher = built.value;
      const judged = outcome(() => matcher(text));
      if (judged.kind === "threw") throw new Error(`threw ${describeError(judged.error)}`);
      if (text.includes("maxims")) expect(typeof judged.value).toBe("boolean");
      else expect(judged.value).toBe(false);
      if (source !== "") expect(matcher(`<!-- maxims:end ${source} -->`)).toBe(true);
    });
  },
  PROPERTY_TIMEOUT_MS,
);

const name = fc.stringMatching(/^[a-z][a-z0-9]{0,2}(-[a-z0-9]{1,2}){0,1}$/).map(memoryName);
const timestamp = fc.oneof(
  fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
  fc.constantFrom("2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z", "not a date", ""),
  anyText({ maxLength: 30 }),
);
const indexedSource: fc.Arbitrary<IndexedSource> = fc.record({
  key: fc.stringMatching(/^@[a-z]{1,4}\/[a-z]{1,4}$/),
  addedAt: timestamp,
  intent: fc.record({
    select: fc.oneof(fc.constant("*" as const), fc.array(name, { maxLength: 4 })),
    rename: fc.dictionary(name, name, { maxKeys: 3 }),
  }),
  names: fc.array(name, { maxLength: 5 }),
});

function localNames(source: IndexedSource): MemoryName[] {
  const selected =
    source.intent.select === "*"
      ? source.names
      : source.names.filter((candidate) => source.intent.select.includes(candidate));
  return selected.map((candidate) =>
    Object.hasOwn(source.intent.rename, candidate) ? source.intent.rename[candidate] : candidate,
  );
}

// Installation order as the contract states it: the earlier instant first, the smaller key on a
// tie; spelled without the comparator under test.
function installedBefore(a: IndexedSource, b: IndexedSource): boolean {
  const gap = Date.parse(a.addedAt) - Date.parse(b.addedAt);
  if (gap === 0) return a.key < b.key;
  return gap < 0;
}

function expectAntisymmetric(sources: readonly IndexedSource[]): void {
  for (const a of sources) {
    expect(compareInstalled(a, a)).toBe(0);
    for (const b of sources) {
      expect(Math.sign(compareInstalled(a, b)) + Math.sign(compareInstalled(b, a))).toBe(0);
    }
  }
}

function carriersByName(sources: readonly IndexedSource[]): Map<string, IndexedSource[]> {
  const carriers = new Map<string, IndexedSource[]>();
  for (const source of sources) {
    for (const local of localNames(source)) {
      carriers.set(local, [...(carriers.get(local) ?? []), source]);
    }
  }
  return carriers;
}

function earliestInstalled(candidates: readonly IndexedSource[]): IndexedSource | undefined {
  let earliest: IndexedSource | undefined;
  for (const candidate of candidates) {
    if (earliest === undefined || installedBefore(candidate, earliest)) earliest = candidate;
  }
  return earliest;
}

test(
  "compareInstalled is antisymmetric and buildNameIndex gives each name to the earliest carrier",
  async () => {
    await fuzz(
      "buildNameIndex",
      fc.uniqueArray(indexedSource, { maxLength: 5, selector: (source) => source.key }),
      (sources) => {
        expectAntisymmetric(sources);
        const result = outcome(() => buildNameIndex(sources));
        if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
        const index = result.value;
        const carriers = carriersByName(sources);
        expect([...index.keys()].map(String).sort()).toEqual([...carriers.keys()].sort());
        // The state boundary admits only ISO instants, so the earliest-carrier fact is pinned for
        // those; a timestamp that is not one still gets an answer, never a throw.
        if (sources.some((source) => Number.isNaN(Date.parse(source.addedAt)))) return;
        for (const [local, owner] of index) {
          const earliest = earliestInstalled(carriers.get(local) ?? []);
          expect<string | undefined>(owner).toBe(earliest?.key);
        }
      },
    );
  },
  PROPERTY_TIMEOUT_MS,
);
