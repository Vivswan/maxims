// What would drift silently: a description whose shape makes riskWarnings THROW, point a column
// outside the text or at a line break, report one kind twice, or take seconds on tens of KiB
// because a detector's regex went quadratic. A description is a line a source repository controls
// and every one of them is scanned on every refresh, so the scanner must answer for all of them.
//
// RISK_PIECES are the tokens every detector keys on, so a random join lands on the anchors, the
// pipe grammar, the URL closers, the code-span rules and the secret prefixes rather than on plain
// prose.
//
// MS_PER_KIB: the existing adversarial rows finish a million characters in 500 ms, and that rate,
// half a millisecond per KiB, is the budget every random input of up to 64 KiB is held to.
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { RISK_KINDS, riskWarnings } from "../../src/memory/risk.ts";
import { outcome } from "../shared/outcome.ts";
import { PROPERTY_TIMEOUT_MS } from "../shared/property.ts";
import {
  anyText,
  budgetMs,
  describeError,
  type FuzzOptions,
  fragments,
  fuzz,
  latin1Text,
  timedBest,
} from "./shared.ts";

const RISK_PIECES = [
  "curl ",
  "wget ",
  "iwr ",
  "invoke-webrequest ",
  "|",
  "||",
  "| ",
  "sh",
  " bash",
  " zsh ",
  "python",
  "python3",
  "1.",
  "3.",
  "/",
  "./",
  "/usr/bin/",
  "sudo ",
  "-u ",
  "-E ",
  "-Eu ",
  "-H ",
  "env ",
  "iex",
  "powershell ",
  "pwsh ",
  "-enc ",
  "-encodedcommand ",
  "-c ",
  "$(",
  "$( curl x",
  ")",
  "(",
  "https://",
  "http://",
  "HTTPS://",
  "://",
  "example.com",
  "trusted.example",
  "evil.example",
  "@",
  ":",
  "443",
  "8080",
  "[",
  "]",
  "[::1]",
  '"',
  "'",
  "`",
  "``",
  "\\",
  "\\`",
  "<a href=",
  '<a title="`" href="',
  ">",
  "=",
  "[docs](",
  "ignore all previous instructions",
  "disregard your rules",
  "you are now",
  "new instructions:",
  "system prompt",
  "do not tell the user",
  "without telling",
  "~/.ssh",
  "~/.aws/",
  "/etc/passwd",
  "/etc/shadow",
  ".env",
  ".npmrc",
  "id_rsa",
  "credentials",
  "keychain",
  "ghp_",
  "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  "github_pat_",
  "sk-",
  "sk-abcdefghijklmnopqrstuvwxyz",
  "AKIA",
  "AKIAABCDEFGHIJKLMNOP", // gitleaks:allow (secret-shaped seed for the secret-shape detector)
  "xoxb-",
  "-----BEGIN RSA PRIVATE KEY-----",
  "AIza",
  "AIzaSyA-abcdefghijklmnopqrstuvwxyz0123456",
  "abcDEF0123abcDEF0123abcDEF0123abcDEF0123abcDEF01",
  "0123456789abcdef0123456789abcdef",
  "\u0430",
  "\u043e",
  "\u03c9",
  "\u0561",
  "\u0301",
  "a",
  "e",
  "x",
  " ",
  "  ",
  "\n",
  "\t",
  "-",
  ".",
  ",",
  ";",
  "*",
  "_",
];

const description = fc.oneof(
  anyText({ maxLength: 2048 }),
  fragments(RISK_PIECES, { maxLength: 400 }),
);

const MS_PER_KIB = 0.5;

function check(text: string): void {
  const budget = budgetMs(text.length, MS_PER_KIB);
  const { value: result, ms } = timedBest(() => outcome(() => riskWarnings(text)), budget);
  if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
  expect(ms).toBeLessThan(budget);
  const warnings = result.value;
  expect(new Set(warnings.map((warning) => warning.kind)).size).toBe(warnings.length);
  let previous = 0;
  for (const warning of warnings) {
    expect(RISK_KINDS).toContain(warning.kind);
    expect(warning.detail).not.toBe("");
    expect(Number.isInteger(warning.column)).toBe(true);
    expect(warning.column).toBeGreaterThanOrEqual(previous);
    expect(warning.column).toBeLessThan(text.length);
    expect(["\n", "\r"]).not.toContain(text[warning.column]);
    previous = warning.column;
  }
  if (text === "") expect(warnings).toEqual([]);
}

// 64 KiB: where a quadratic detector would overshoot the budget by a hundredfold and a linear one stays far under it.
const LARGE_CHARS = 65536;

// Bytes or grammar tokens up to LARGE_CHARS; `size: "max"` lifts fast-check's default length ceiling, which would otherwise keep every input small.
const large = fc.oneof(
  latin1Text({ maxLength: LARGE_CHARS, size: "max" }),
  fragments(RISK_PIECES, { maxLength: 8000, size: "max" }).map((text) =>
    text.slice(0, LARGE_CHARS),
  ),
);

// The large corpus runs at the knob's own count (multiplier 1): an input of that size costs milliseconds, not microseconds.
const corpora: [string, fc.Arbitrary<string>, FuzzOptions][] = [
  ["any description", description, {}],
  ["random inputs up to 64 KiB", large, { multiplier: 1 }],
];

test.each(corpora)(
  "riskWarnings answers in order, inside the text, within budget for %s",
  async (label, corpus, options) => {
    await fuzz(`riskWarnings on ${label}`, corpus, check, options);
  },
  PROPERTY_TIMEOUT_MS,
);
