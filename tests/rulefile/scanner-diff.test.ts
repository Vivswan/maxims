// Differential gate: the shipped scanner in src/rulefile/block.ts must read every non-blank line
// and place every closer exactly as the micromark oracle does, or the row names the CommonMark
// section where the shipped reading is an accepted deviation. A silent divergence would move a
// marker line into or out of a block on some rule file, and a block sync cannot find again is
// appended forever. The oracle never ships: micromark is 20x to 30x slower on 3 MB files and
// quadratic in list nesting, which a session-start hook cannot afford.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import { closerFor, scanLines } from "../../src/rulefile/block.ts";
import { FUZZ_MULTIPLIER, fragments, fuzz } from "../fuzz/shared.ts";
import { PROPERTY_TIMEOUT_MS } from "../shared/property.ts";
import { flowDocument, scanDocument } from "./scanner-oracle.ts";

const BEGIN = "<!-- maxims:begin @Octocat/rules sha=3f2a9c1e -->";
const END = "<!-- maxims:end @Octocat/rules -->";
const RULE = "- A timeout on EVERY call that leaves the process (detail: /home/user/x.md, a1b2c3d)";
const BLOCK = `${BEGIN}\n${RULE}\n${END}\n`;

type Line = { text: string; start: number; end: number; kind: string };
type Reading = { lines: string[]; closer: string };

// Sized so a pull request pays about what the 2000 fixed cases per piece list cost: 800 fresh documents per list by default, 20,000 on the nightly deep run.
const DIFFERENTIAL_MULTIPLIER = 4 * FUZZ_MULTIPLIER;

function shippedReading(text: string): Reading {
  const { lines, open } = scanLines(text);
  return reading(lines, open === null ? "" : closerFor(open, "\n"));
}

function oracleReading(text: string): Reading {
  const { lines, open } = scanDocument(text);
  return reading(lines, open === null ? "" : `${" ".repeat(open.column)}${open.closer}\n`);
}

function reading(lines: Line[], closer: string): Reading {
  const kinds = canonical(lines);
  return {
    lines: lines.map(
      (line, i) => `${line.start}-${line.end} ${kinds[i]} ${JSON.stringify(line.text)}`,
    ),
    closer,
  };
}

// Every line is compared exactly except blank lines inside a fence or a raw HTML block, which
// read as "text" in both: the shipped scanner gives the blank line that ends a block-tag HTML
// block the block's kind, and keeps the kind of a leaf a list leaves open through the blank lines
// after it, where micromark ends the leaf before them; no consumer reads those kinds. A blank line inside
// a comment keeps its kind, since budget.ts strips a comment only when its lines stay together,
// except the trailing blank lines of a comment left open, which budget.ts keeps whole either way.
function canonical(lines: Line[]): string[] {
  const kinds = lines.map((line) => line.kind);
  let index = 0;
  while (index < lines.length) {
    if (!isBlank(lines[index])) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && isBlank(lines[end]) && kinds[end] === kinds[index]) end += 1;
    const kind = kinds[index];
    const trailing = kind === "comment-continuation" && kinds[end] !== "comment-continuation";
    if (kind === "fenced" || kind === "html" || trailing) {
      for (let i = index; i < end; i += 1) kinds[i] = "text";
    }
    index = end;
  }
  return kinds;
}

function isBlank(line: Line): boolean {
  return /^[ \t]*$/.test(line.text);
}

function oracleKinds(text: string): string[] {
  return scanDocument(text).lines.map((line) => line.kind);
}

function shippedKinds(text: string): string[] {
  return scanLines(text).lines.map((line) => line.kind);
}

// Rows whose first line is a link reference definition for `destination`, if it is one: the equals
// signs under a definition are prose and the lone tag continues them, so both markers are read.
function definitions(rows: [string, string][]): [string, string][] {
  return rows.map(([label, destination]) => [
    `a destination with parentheses ${label}`,
    `[x]: ${destination}\n===\n<custom>\n${BLOCK}`,
  ]);
}

describe("both scanners agree", () => {
  const agreed: [string, string][] = [
    ["an empty file", ""],
    ["a block alone", BLOCK],
    ["a block after a heading", `# Mine\n\n${BLOCK}`],
    ["a marker indented four spaces, which is code", `    ${BEGIN}\n${RULE}\n    ${END}\n`],
    ["a marker indented three spaces, which is a comment", `   ${BEGIN}\n${RULE}\n   ${END}\n`],
    ["a marker inside a pre block", `<pre>\n${BLOCK}</pre>\n`],
    ["a marker inside a comment", `<!--\n${BLOCK}-->\n`],
    ["a marker inside a processing instruction", `<?xml\n${BLOCK}?>\n`],
    ["a marker inside a declaration", `<!DOCTYPE\n${BLOCK}>\n`],
    ["a marker inside a lowercase declaration", `<!doctype\n${BLOCK}>\n`],
    ["a lowercase declaration left open", "<!doctype\nx\n"],
    ["a marker inside a CDATA section", `<![CDATA[\n${BLOCK}]]>\n`],
    ["a marker inside a div block", `<div>\n${BLOCK}</div>\n`],
    ["a marker inside a custom tag block", `<custom>\n${BLOCK}</custom>\n`],
    ["a marker after a block-tag block ended by a blank line", `<div>\nx\n\n${BLOCK}`],
    ["a marker after a custom tag block with no blank line", `<custom>\nx\n${BLOCK}`],
    ["a marker interrupting a paragraph", `text\n${BLOCK}`],
    ["a marker after a one-line comment", `<!-- note -->\n${BLOCK}`],
    ["a marker after a self-closing comment", `<!-->\n${BLOCK}`],
    ["a marker after a one-line pre block", `<pre>x</pre>\n${BLOCK}`],
    ["a marker inside a backtick fence", `\`\`\`md\n${BLOCK}\`\`\`\n`],
    ["a marker inside a tilde fence", `~~~\n${BLOCK}~~~\n`],
    ["a marker inside an unclosed fence", `\`\`\`\n${BLOCK}`],
    [
      "a fence closed only by a fence at least as long",
      `\`\`\`\`\n${BEGIN}\n\`\`\`\n${END}\n\`\`\`\`\`\n${BLOCK}`,
    ],
    ["a backtick fence whose info string holds a backtick, which is text", `\`\`\`a\`b\n${BLOCK}`],
    ["a fence opened behind three spaces", `   \`\`\`\n${BLOCK}\`\`\`\n`],
    ["a fence behind a byte order mark", `\ufeff\`\`\`md\n${BLOCK}\`\`\`\n`],
    ["a block behind a byte order mark", `\ufeff${BLOCK}`],
    [
      "a fence closer with a trailing non-breaking space, which leaves it open",
      `\`\`\`\nx\n\`\`\`\u00a0\n${BLOCK}`,
    ],
    ["a fence closed on a line ended by a lone carriage return", `\`\`\`\n\`\`\`\rtext\n${BLOCK}`],
    ["CRLF line endings throughout", BLOCK.replaceAll("\n", "\r\n")],
    ["a CRLF file ending inside a list item's fence", "- a\r\n  ```\r\n  x\r\n"],
    ["a fence inside a list item, ended by the next item", `- a\n  \`\`\`\n  x\n- b\n${BLOCK}`],
    ["a fence inside a list item, ended by the markers", `- a\n  \`\`\`\n  x\n${BLOCK}`],
    ["a fence inside a list item, left open", "- a\n  ```\n  x\n"],
    ["a fence inside a list item, left open behind a blank line", "- a\n  ```\n  x\n\n"],
    ["a fence inside a list item, left open behind two blank lines", "- ```\n\n\n"],
    ["a comment inside a list item, left open behind a blank line", "- <!--\n\n"],
    [
      "a fence inside a list item, closed by a column-0 fence",
      `- a\n  \`\`\`\n  x\n\`\`\`\n${BLOCK}`,
    ],
    [
      "a fence inside a nested item, ended by the outer item",
      `- a\n  - b\n    \`\`\`\n  - c\n${BLOCK}`,
    ],
    ["a fence inside a nested item, left open", "- a\n  - b\n    ~~~\n    x\n"],
    ["a fence indented past its item's column, left open", "- a\n    ```\n    x\n"],
    ["a fence under a tab-padded item, left open", "-\t```\n\tx\n"],
    ["a fence inside an item indented with a tab", `- a\n\t\`\`\`\n\tx\n- b\n${BLOCK}`],
    ["a fence inside an item after a blank line in it", `- a\n  \`\`\`\n\n  x\n- b\n${BLOCK}`],
    [
      "an item's fence indented by a tab reaching column four",
      `- a\n  \t\`\`\`\nx\n  \`\`\`\n${BLOCK}`,
    ],
    ["a fence reached across a lazy paragraph line", `- a\nlazy\n  \`\`\`\n- b\n${BLOCK}`],
    ["a fence reached across a lazy heading-shaped line", "-    a\n    # h\n     ```\n"],
    ["a list item whose content column is five", `1.   a\n     \`\`\`\n     x\n`],
    ["a list item whose content column is six, left open", `10.   a\n      \`\`\`\n`],
    ["a marker after an item whose marker is followed by five spaces", `-     code\n${BLOCK}`],
    ["indented code after a blank line in a list", `- a\n\n      code\n${BLOCK}`],
    ["mixed bullets ending each other", `- a\n+ b\n* c\n  \`\`\`\n- d\n${BLOCK}`],
    [
      "an ordered marker numbered two continuing its own item's paragraph",
      `1. a\n   2. b\n   \`\`\`\n- c\n${BLOCK}`,
    ],
    [
      "an ordered marker numbered two lazily continuing a paragraph",
      `- a\n2. b\n  \`\`\`\n- c\n${BLOCK}`,
    ],
    [
      "an ordered marker numbered one interrupting a paragraph",
      `- a\n1. b\n  \`\`\`\n- c\n${BLOCK}`,
    ],
    ["an empty item ended by a blank line, then an indented fence", `-\n\n  \`\`\`\n${BLOCK}`],
    [
      "an empty item that ends its sibling's paragraph and holds a fence",
      `- a\n-\n  \`\`\`\n${BLOCK}`,
    ],
    ["a heading item ended by a lazy line", `- # h\nfoo\n  \`\`\`\n- b\n${BLOCK}`],
    ["a div inside a list item, ended by the markers", `- <div>\n  x\n${BLOCK}`],
    ["a div inside a list item, left open", "- a\n  <div>\n  x\n"],
    ["a pre block inside a list item, left open", "- a\n  <pre>\n  x\n"],
    ["a pre block opened past its item's column, left open", "- a\n   <pre>\n  x\n"],
    ["a comment inside a list item, left open", "- a\n  <!--\n  x\n"],
    ["a comment inside a list item, ended by the markers", `- <!--\n  x\n${BLOCK}`],
    ["a blockquote holding a fence, ended by the markers", `> \`\`\`\n> x\n${BLOCK}`],
    ["a blockquote holding a fence, left open at the end", "> ```\n> x\n"],
    ["a blockquote holding a comment, left open at the end", "> <!--\n> x"],
    ["a blockquote inside an item holding a fence", `- > \`\`\`\n  > x\n${BLOCK}`],
    [
      "a blockquoted fence inside an item, which a lone tag cannot continue",
      `- > \`\`\`\n<custom>\n${BLOCK}`,
    ],
    ["a lone tag after a blockquote ending in a fence", `> \`\`\`\n> x\n<custom>\n${BLOCK}`],
    [
      "a lazy line continuing a blockquote's paragraph inside an item",
      `- > a\nlazy\n  \`\`\`\n- b\n${BLOCK}`,
    ],
    ["nested quotes whose tabs reach an indented code block", `>\t>\t  x\n<custom>\n${BLOCK}`],
    ["nested quotes whose tab reaches a paragraph", `> >\t  x\n<custom>\n${BLOCK}`],
    ["a lone tag continuing a paragraph, which it cannot interrupt", `text\n<custom>\n${BLOCK}`],
    [
      "a paragraph underlined by equals signs, after which a lone tag opens a block",
      `text\n===\n<custom>\n${BLOCK}`,
    ],
    ["a setext underline under a marker-like line", `${BEGIN}x\n===\n${BLOCK}`],
    ["a thematic break under a marker-like line", `${BEGIN}x\n---\n${BLOCK}`],
    [
      "a paragraph of link reference definitions, which equals signs cannot underline",
      `[x]: /url\n===\n<custom>\n${BLOCK}`,
    ],
    [
      "a definition-shaped line with text after it, which equals signs underline",
      `[x]: /url junk\n===\n<custom>\n${BLOCK}`,
    ],
    ["a definition ended by a thematic break", `[x]: /url\n---\n<custom>\n${BLOCK}`],
    ["a definition whose destination sits on the next line", `[x]:\n/url\n===\n<custom>\n${BLOCK}`],
    [
      "a definition whose title sits on the next line",
      `[x]: /url\n"title"\n===\n<custom>\n${BLOCK}`,
    ],
    ["a label alone, which equals signs underline", `[x]:\n===\n<custom>\n${BLOCK}`],
    ["a title spanning two lines", `[x]: /url "hello\nworld"\n===\n<custom>\n${BLOCK}`],
    ["a label spanning two lines", `[hello\nworld]: /url\n===\n<custom>\n${BLOCK}`],
    [
      "a title left open, which equals signs underline",
      `[x]: /url "hello\n===\n<custom>\n${BLOCK}`,
    ],
    ["a label left open, which equals signs underline", `[hello\n===\n<custom>\n${BLOCK}`],
    ["a destination with an escaped space, which is prose", `[x]: /a\\ b\n===\n<custom>\n${BLOCK}`],
    ["a destination ending in a lone backslash", `[x]: /a\\\n===\n<custom>\n${BLOCK}`],
    ["a destination with balanced parentheses", `[x]: /a(b)\n===\n-\n  \`\`\`\n${BLOCK}`],
    // A definition's destination nests to any depth: micromark passes its cap of 32 only where it
    // reads an inline link. A destination the shipped scanner refused left the lone tag under it
    // opening a block that hid both markers.
    ...definitions([
      ["nested three deep", "a(((a)))"],
      ["nested thirty-two deep, the cap of an inline link", `${"(".repeat(32)}a${")".repeat(32)}`],
      ["nested thirty-three deep, one past it", `${"(".repeat(33)}a${")".repeat(33)}`],
      ["nested five thousand deep", `${"(".repeat(5000)}${")".repeat(5000)}`],
      ["opened and closed side by side", "(a)(b)((c))"],
      ["left open three deep, which is prose", "a(((a))"],
      ["closed once too often, which is prose", "a((a)))"],
      ["closed before they open, which is prose", "a)("],
      ["escaped, which count for nothing", "a\\(\\(b\\)"],
      ["opened behind an escaped backslash and never closed, which is prose", "a\\\\(b"],
      ["closed by an escaped one only, which is prose", "a(b\\)"],
      ["balanced before a title in parentheses", "a((b)) (title)"],
      ["left open before a title in parentheses, which is prose", "a(b (c)"],
    ]),
    ["a destination holding a NUL", `[x]: /a\0b\n===\n<custom>\n${BLOCK}`],
    // A backslash before a line separator, which JavaScript's `.` does not match: the pair is two
    // plain characters to every CommonMark parser.
    [
      "an angle destination holding a backslash before a line separator",
      `[x]: <a\\\u2028>\n===\n<custom>\n${BLOCK}`,
    ],
    [
      "a label holding a backslash before a paragraph separator",
      `[a\\\u2029]: /url\n===\n<custom>\n${BLOCK}`,
    ],
    [
      "a title holding a backslash before a line separator",
      `[x]: /url "a\\\u2028"\n===\n<custom>\n${BLOCK}`,
    ],
    [
      "a title in parentheses holding a backslash before a line separator",
      `[x]: /url (a\\\u2028)\n===\n<custom>\n${BLOCK}`,
    ],
    [
      "a label of a thousand characters written as escape pairs",
      `[${"\\!".repeat(500)}]: /url\n===\n<custom>\n${BLOCK}`,
    ],
    ["a pre block closed by another literal tag's end", `<pre>\nx\n</style>\n${BLOCK}`],
    ["a pre block left open", "<pre>\ncode\n"],
    ["a processing instruction left open", "<?php\n"],
    ["a comment left open", "# Mine\n<!--\nnote\n"],
    ["a comment left open behind blank lines", "<!--\nnote\n\n\n"],
    ["a declaration left open", "<!X\nx\n"],
    ["a CDATA section left open", "<![CDATA[\nx\n"],
    ["a block-tag block left open, which the blank line closes", "<div>\nx\n"],
    ["a custom tag block left open, which the blank line closes", "<custom>\nx\n"],
    ["an indented pre block left open", "  <pre>\nx\n"],
    ["a fence left open with no final newline", "```js\nx"],
    ["a fence closed with no final newline", "```\nx\n```"],
    ["a comment closed with no final newline", "<!--\nx\n-->"],
    ["a fence whose info string holds a line separator", "```js\u2028\nx\n```\n"],
    [
      "a marker whose source holds a line separator",
      `<!-- maxims:begin /home/user/n\u2028m sha=1 -->\n<!-- maxims:end /home/user/n\u2028m -->\n`,
    ],
    ["a lone tag with attributes", `<custom attr="x" data-y='z' flag>\n${BLOCK}`],
    ["a closing tag alone", `</custom>\n${BLOCK}`],
    ["a custom tag followed by text, which is a paragraph", `<custom>text\n${BLOCK}`],
    ["sixty-four nested list items", `${"- ".repeat(64)}x\n${BLOCK}`],
    ["sixty-four nested blockquotes", `${">".repeat(64)}x\n${BLOCK}`],
    ["a hundred lazy lines", `- x\n${"x\n".repeat(100)}${BLOCK}`],
    ["a pre block behind a tab an item's indent consumes in part", "- a\n\t<pre>\n"],
    ["a comment inside an item that starts with a blank line", "-\n  <!--\n"],
    [
      "a pre block inside an item whose marker's tab padding is partly indented code",
      "-\t\tcode\n\n  <pre>\n",
    ],
    ["a pre block inside an item whose marker is followed by whitespace only", "-   \n  <pre>\n"],
    [
      "a pre block inside an item whose marker is followed by five spaces",
      "-     code\n\n  <pre>\n",
    ],
    ["a pre block inside an ordered item that starts with a blank line", "1.\n   <pre>\n"],
    ["a fence behind a tab an item's indent consumes in part", "- a\n\t```\n"],
    ["a comment closed across blank lines inside an item", `- <!--\n\n  x\n\n-->\n${BLOCK}`],
    ["a comment left open across blank lines inside an item", "- <!--\n\n  x\n\n"],
    ["a lone tag lazily continuing a blockquote's paragraph", `>\tx\n<custom>\n${BLOCK}`],
    ["a lone tag after a lazy equals-sign line under a blockquote", `> a\n===\n<custom>\n${BLOCK}`],
    ["a lone tag with text after it on a lazy line under an item", `- a\n<custom> x\n${BLOCK}`],
  ];
  test.each(agreed)("%s", (_label, text) => {
    expect(oracleReading(text)).toEqual(shippedReading(text));
  });
});

// Accepted deviations: rows where the shipped scanner reads whitespace as JavaScript does, as
// commonmark.js and markdown-it do, where the CommonMark 0.31.2 text (and the oracle) mean spaces
// and tabs only. Each row pins the shipped reading as the behavior that ships, names the section,
// and says where the reference parsers stand; marked is Claude Code's lexer.
describe("accepted deviations of the shipped scanner from the specification", () => {
  // Columns: what the shipped scanner does, the section it deviates from, where the reference
  // parsers stand (JS = commonmark.js and markdown-it), the document, the shipped kinds and closer.
  const deviations: [string, string, string, string, string[], string][] = [
    [
      "a tag holding a form feed opens a block that hides the marker under it",
      "6.6: attributes are separated by spaces, tabs and up to one line ending",
      "JS agrees; marked reads a paragraph and the marker",
      `<custom\f>\n${BLOCK}`,
      ["html", "html", "html", "html"],
      "",
    ],
    [
      "a tag followed by a form feed opens a block that hides the marker under it",
      "4.6 start condition 7: followed only by spaces or tabs",
      "JS agrees; marked reads a paragraph and the marker",
      `<custom>\f\n${BLOCK}`,
      ["html", "html", "html", "html"],
      "",
    ],
    [
      "a tag followed by a non-breaking space opens a block that hides the marker under it",
      "4.6 start condition 7",
      "JS agrees; marked reads a paragraph and the marker",
      `<b>\u00a0\n${BLOCK}`,
      ["html", "html", "html", "html"],
      "",
    ],
    [
      "a pre tag broken by a non-breaking space opens a block-tag block, closed by the blank line",
      "6.6: tag whitespace is spaces, tabs and one line ending",
      "JS and marked agree",
      "<pre\u00a0>\nx\n",
      ["html", "html"],
      "",
    ],
    [
      "a label of only a non-breaking space is no link label, so the equals signs underline a heading and the lone tag opens a block",
      "6.3: a label holds a character that is not a space, tab or line ending",
      "JS and marked agree",
      `[\u00a0]: /url\n===\n<custom>\n${BLOCK}`,
      ["text", "text", "html", "html", "html", "html"],
      "",
    ],
  ];
  test.each(deviations)(
    "%s (spec %s; %s)",
    (_label, _spec, _sides, text, expectedKinds, expectedCloser) => {
      expect(shippedKinds(text)).toEqual(expectedKinds);
      expect(shippedReading(text).closer).toBe(expectedCloser);
      expect(oracleReading(text)).not.toEqual(shippedReading(text));
    },
  );
});

// Where the oracle departs from the other CommonMark parsers. Each row pins the oracle's reading
// so that a micromark release changing it is noticed, and says what the marker after the
// construct becomes.
describe("the oracle departs from the reference parsers", () => {
  // A complete tag alone on a lazy line under a list item: the spec's laziness rule (5.2) makes it
  // paragraph text, as the shipped scanner and commonmark.js read it, since the tag could not
  // interrupt the paragraph behind the item's indentation. micromark opens an HTML block inside
  // the item, which the unindented marker line then ends, so the marker is recognized either way;
  // cmark and marked open the block at the top level and hide the marker in it.
  test("a lone tag on a lazy line under a list item reads as HTML, and the marker after it stays a marker", () => {
    const text = `- a\n<custom>\n${BLOCK}`;
    expect(shippedKinds(text)).toEqual(["text", "text", "comment", "text", "comment"]);
    expect(oracleKinds(text)).toEqual(["text", "html", "comment", "text", "comment"]);
    expect(oracleKinds(`- a\n<custom>\n\n${BLOCK}`)).toEqual([
      "text",
      "html",
      "text",
      "comment",
      "text",
      "comment",
    ]);
  });

  // The same tag under a blockquote's paragraph (spec 5.1 laziness): micromark opens the HTML block
  // inside the quote, where the oracle reads every line as text, so the readings agree by chance.
  // When the file ends on the tag with no line ending, micromark ends the quote first and the block
  // stands at the top level. The shipped scanner reads paragraph text both ways.
  test("a lone tag on a lazy line under a blockquote reads as top-level HTML only when the file ends on it", () => {
    expect(shippedKinds("> a\n</custom>")).toEqual(["text", "text"]);
    expect(oracleKinds("> a\n</custom>")).toEqual(["text", "html"]);
    expect(oracleKinds("> a\n</custom>\n")).toEqual(["text", "text"]);
  });

  // The same again when the item's content is a link reference definition: micromark keeps the tag
  // as content after a top-level definition, and opens an HTML block for it on the lazy line.
  test("a lone tag on a lazy line under an item's definition reads as HTML, and as text under a top-level one", () => {
    expect(shippedKinds("- [x]: /url\n</pre>\n")).toEqual(["text", "text"]);
    expect(oracleKinds("- [x]: /url\n</pre>\n")).toEqual(["text", "html"]);
    expect(shippedKinds("[x]: /url\n</pre>\n")).toEqual(["text", "text"]);
    expect(oracleKinds("[x]: /url\n</pre>\n")).toEqual(["text", "text"]);
  });

  // The precondition of the random documents below must name these readings' lines and nothing
  // else: a wider one would discard a disagreement nobody has attributed.
  const lazyTags: [string, string, number[]][] = [
    ["a lone tag on a lazy line under a list item", "- a\n<custom>\n", [1]],
    ["a lone tag spelled from pieces under a list item", "- x\n<a-->\n", [1]],
    [
      "a lone tag on a lazy line under an item holding only a definition",
      "- [x]: /url\n</pre>\n",
      [1],
    ],
    ["a lone tag ending the file on a lazy line under a blockquote", "> a\n</custom>", [1]],
    ["a lone tag on a lazy line under a blockquote inside an item", "- > a\n<custom>\n", [1]],
    ["a lone tag continuing a top-level paragraph", "text\n<custom>\n", []],
    [
      "a lone tag after a quoted thematic break, where no paragraph is open",
      "> ***\n</custom>\n",
      [],
    ],
    ["a block tag, which interrupts the item's paragraph", "- a\n<div>\n", []],
    ["a comment, which interrupts the item's paragraph", "- a\n<!--\n", []],
    ["a lone tag indented into the item, which is no lazy line", "- a\n\n  <custom>\n", []],
  ];
  test.each(lazyTags)("the lazy-tag precondition on %s", (_label, text, expected) => {
    expect(lazyTagLines(text)).toEqual(expected);
  });

  // A self-closing raw tag alone on a line: spec 4.6 condition 7 excludes the four raw names, so
  // marked reads a paragraph and the marker under it; cmark, commonmark.js, micromark and the
  // shipped scanner all open a block that hides the marker until a blank line.
  test("a self-closing pre tag alone opens an HTML block, as every CommonMark parser but the specification reads it", () => {
    const text = `<pre/>\n${BLOCK}`;
    expect(oracleReading(text)).toEqual(shippedReading(text));
    expect(oracleKinds(text)).toEqual(["html", "html", "html", "html"]);
  });

  // micromark keeps the paragraph-interrupting rule (spec 5.3, example 304: an ordered list that
  // interrupts a paragraph starts at 1) switched on for every container opened later on the same
  // line, so `2)` after `1. +` reads as paragraph text; cmark, commonmark.js, markdown-it and
  // marked all open the list. micromark also ends an unquoted attribute value at a slash, which
  // spec 6.6 allows there, so a tag holding one is no tag and the marker under it interrupts the
  // paragraph; cmark, commonmark.js, marked and the shipped scanner read the block. micromark
  // lets a title in parentheses hold an unescaped `(`, which spec 6.3 allows only behind a
  // backslash, so the line is a definition the equals signs cannot underline; commonmark.js,
  // markdown-it and the shipped scanner read prose. Each row fails on purpose until a micromark
  // release corrects it.
  const defects: [string, string][] = [
    [
      "an ordered marker numbered two after containers opened on a paragraph-interrupting line",
      "x\n1. + 2) <pre>\n",
    ],
    ["a tag whose unquoted attribute value holds a slash", `<custom a=b/c>\n${BLOCK}`],
    [
      "a title in parentheses holding an unescaped parenthesis",
      `[x]: /url (a(b)\n===\n<custom>\n${BLOCK}`,
    ],
  ];
  test.failing.each(defects)("%s", (_label, text) => {
    expect(oracleReading(text)).toEqual(shippedReading(text));
  });
});

// Without the inline tags and the non-breaking space: a lone tag under a list item and a non-breaking space beside a tag are the two readings the rows above attribute, and every generated document must read alike.
const PIECES = [
  "-->",
  "<!--",
  "<!-->",
  "@",
  "@~/.ssh/id_rsa",
  "@../../secrets.env",
  "#file:x",
  "`",
  "``",
  "```",
  "\\",
  "\\`",
  "<",
  "[x](",
  "](`",
  "]",
  "*",
  "_",
  "~~",
  "[x]: ",
  "<![CDATA[",
  "<?",
  "<div>",
  "\u2028",
  '"',
  "<pre>",
  "~~~",
  "\n",
  "\r\n",
  " ",
  "\t",
  "\u65e5\u672c\u8a9e",
  "\u00e9",
  "\u{1F600}",
  "a",
  "word",
  "-",
  "(",
  ")",
  END,
  BEGIN,
  "<!-- maxims:end @Octocat/rules",
];

// Container and leaf openers with the list markers and no lone inline tag; `1. ` is the only ordered marker, since a later number after another container on a paragraph-interrupting line hits the micromark defect pinned above.
const LISTS = [
  "- ",
  "* ",
  "+ ",
  "1. ",
  "> ",
  "  ",
  "   ",
  "    ",
  "\t",
  "\n",
  "\n\n",
  "\r\n",
  "```",
  "~~~",
  "````",
  "```js",
  "<pre>",
  "</pre>",
  "<!--",
  "-->",
  "<!-->",
  "<div>",
  "</div>",
  "<?x",
  "?>",
  "<![CDATA[",
  "]]>",
  "<!X",
  ">",
  "# h",
  "===",
  "---",
  "***",
  "[x]: /url",
  "[x]:",
  "/url",
  '"title"',
  "[x",
  "]: ",
  "x",
  "word",
  "a",
  "\\",
  "[x]: a(((a)))",
  "[x]: a((a)",
  "(((a)))",
  END,
  BEGIN,
  "<!-- maxims:begin s sha=1 -->",
  "<!-- maxims:end s -->",
];

// The inline tags and no list marker, since a lone inline tag on a lazy line under a list item is the micromark departure pinned above.
const TAGS = [
  "> ",
  "  ",
  "   ",
  "    ",
  "\t",
  "\n",
  "\n\n",
  "\r\n",
  "```",
  "~~~",
  "````",
  "```js",
  "<pre>",
  "</pre>",
  "<!--",
  "-->",
  "<!-->",
  "<div>",
  "<custom>",
  "<custom attr='x'>",
  "</custom>",
  "</div>",
  "<?x",
  "?>",
  "<![CDATA[",
  "]]>",
  "<!X",
  ">",
  "# h",
  "===",
  "---",
  "***",
  "[x]: /url",
  "[x]:",
  "/url",
  '"title"',
  "[x",
  "]: ",
  "x",
  "word",
  "a",
  "\\",
  "[x]: a(((a)))",
  "[x]: a((a)",
  "(((a)))",
  END,
  BEGIN,
  "<!-- maxims:begin s sha=1 -->",
  "<!-- maxims:end s -->",
];

// Mostly a line or two, where a shrunk failure is short; one draw in twenty is up to thousands of
// pieces, where blocks nest and close each other. `size: "max"` lifts fast-check's default length
// ceiling of ten pieces.
function documents(pieces: readonly string[]): fc.Arbitrary<string> {
  return fc.oneof(
    { weight: 19, arbitrary: fragments(pieces, { maxLength: 24, size: "max" }) },
    { weight: 1, arbitrary: fragments(pieces, { maxLength: 2500, size: "max" }) },
  );
}

// What a bare destination is spelled from: the parentheses and what takes one out of the count. No
// whitespace: behind it these pieces spell a title in parentheses holding an unescaped one, the
// micromark defect pinned above.
const DESTINATION_PIECES = ["(", ")", "((", "))", "a", "\\", "\\(", "\\)", "<", ">", '"', "\u2028"];

// What follows a destination on its line: nothing, a title, a title left open, or prose.
const DESTINATION_TAILS = ["", " (t)", ' "t"', " (t", " )", " junk", "\t"];

// A definition line above the equals signs and the lone tag that tell a definition from prose: the
// piece lists reach that shape about once in a billion draws. The depth runs past 32, micromark's
// cap inside an inline link, and the skew leaves the wrapping one parenthesis short or over.
function definitionDocuments(): fc.Arbitrary<string> {
  const skew = fc.oneof(
    { weight: 3, arbitrary: fc.constant(0) },
    { weight: 1, arbitrary: fc.constantFrom(-1, 1) },
  );
  const filling = fragments(DESTINATION_PIECES, { maxLength: 8, size: "max" });
  return fc
    .tuple(fc.nat({ max: 40 }), skew, filling, fc.constantFrom(...DESTINATION_TAILS))
    .map(([depth, extra, inner, tail]) => {
      const destination = `${"(".repeat(depth)}${inner}${")".repeat(Math.max(0, depth + extra))}`;
      return `[x]: ${destination}${tail}\n===\n<custom>`;
    });
}

// The one departure the piece lists can still spell: a complete tag alone on a lazy line under
// content a container holds, such as `<a-->` from `<`, `a` and `-->`, or `</pre>` under `- x`.
// The rows "a lone tag on a lazy line" above attribute it to micromark. It is read off micromark
// alone, never off the comparison: an HTML block micromark opens on a line it recorded as lazy,
// straight after a line of content (a paragraph, or the definitions one opened with), with an
// opening it keeps as content after a plain top-level line. The result is the 0-based indexes of
// those lines.
function lazyTagLines(text: string): number[] {
  const { events, lazy } = flowDocument(text);
  const found: number[] = [];
  let contentEnd = 0;
  for (const [step, token] of events) {
    if (step === "exit" && token.type === "content") contentEnd = token.end.line;
    if (step !== "enter" || token.type !== "htmlFlow") continue;
    if (!lazy[token.start.line] || contentEnd !== token.start.line - 1) continue;
    const opening = text.slice(token.start.offset).split(/\r\n|\r|\n/, 1)[0];
    if (!interruptsContent(opening)) found.push(token.start.line - 1);
  }
  return found;
}

function interruptsContent(opening: string): boolean {
  return flowDocument(`x\n${opening}\n`).events.some(([, token]) => token.type === "htmlFlow");
}

function assertReadAlike(doc: string): void {
  const oracle = oracleReading(doc);
  const shipped = shippedReading(doc);
  if (Bun.deepEquals(oracle, shipped)) return;
  // Discarded only when the first line read differently is the departure itself: what follows it
  // cannot be compared, and a departure line both sides read alike excuses nothing after it.
  const first = oracle.lines.findIndex((line, index) => line !== shipped.lines[index]);
  fc.pre(!lazyTagLines(doc).includes(first));
  throw new Error(
    `the readings differ on ${JSON.stringify(doc)}\noracle  ${JSON.stringify(oracle)}\nshipped ${JSON.stringify(shipped)}`,
  );
}

// What appendBlock writes behind `body`, with the closer the oracle reads: the body's final line
// ending or a line feed, the closer at its column, a blank line, the block; an empty body is the block alone.
function appendedByOracle(body: string): string {
  if (body === "") return BLOCK;
  const { open } = scanDocument(body);
  const ending = /(\r\n|\r|\n)$/.exec(body)?.[1] ?? "\n";
  const terminated = body.endsWith(ending) ? body : `${body}${ending}`;
  const closer = open === null ? "" : `${" ".repeat(open.column)}${open.closer}${ending}`;
  return `${terminated}${closer}${ending}${BLOCK}`;
}

// The spans read as HTML blocks outside every list and blockquote.
function topLevelHtml(text: string): Set<string> {
  const spans = new Set<string>();
  for (const node of fromMarkdown(text).children) {
    if (node.type === "html")
      spans.add(`${node.position?.start.offset}-${node.position?.end.offset}`);
  }
  return spans;
}

const GENERATORS: [string, fc.Arbitrary<string>, string][] = [
  ["inline pieces", documents(PIECES), ""],
  ["list pieces", documents(LISTS), "\n"],
  ["tag pieces", documents(TAGS), "\n"],
  ["definitions with parentheses", definitionDocuments(), "\n"],
];

describe("random documents", () => {
  test.each(GENERATORS)(
    "%s: both scanners read every generated document alike",
    async (label, bodies, separator) => {
      await fuzz(
        `the scanner differential over ${label}`,
        bodies,
        (body) => {
          assertReadAlike(body);
          assertReadAlike(`${body}${separator}${BLOCK}`);
        },
        { multiplier: DIFFERENTIAL_MULTIPLIER },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  // The differential compares two closers written from one reading of the specification; here
  // micromark alone says whether the block appended behind the oracle's closer can be found again.
  // Without it, a closer both sides misplace alike leaves the markers inside the block it meant to end.
  test.each(GENERATORS)(
    "%s: micromark reads both markers of a block appended behind the closer as top-level comments",
    async (label, bodies) => {
      await fuzz(`the appended block over ${label}`, bodies, (body) => {
        const doc = appendedByOracle(body);
        const begin = doc.length - BLOCK.length;
        const end = doc.length - END.length - 1;
        const html = topLevelHtml(doc);
        for (const [marker, at] of [
          [BEGIN, begin],
          [END, end],
        ] as const) {
          if (html.has(`${at}-${at + marker.length}`)) continue;
          throw new Error(
            `micromark does not read ${marker} as a top-level comment in ${JSON.stringify(doc)}`,
          );
        }
      });
    },
    PROPERTY_TIMEOUT_MS,
  );
});
