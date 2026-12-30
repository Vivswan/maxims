// What would drift silently: a hook's stdin whose bytes make the reader reject or hang past its
// budget (a session start that never finishes), a payload that makes the invoker classifier
// THROW instead of answering silence, or a stdout envelope that a JSON-only harness cannot read.
// Every byte here comes from a harness maxims does not control, so the hook path answers for all.
import { expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fc from "fast-check";
import { util } from "zod";
import { HARNESS_IDS } from "../../src/contracts/harness-id.ts";
import type { HookStdout } from "../../src/harnesses/contract.ts";
import {
  classifyInvoker,
  readHookStdin,
  renderHookStdout,
  type StdinLike,
  stdoutVariantFor,
} from "../../src/harnesses/hook-stdin.ts";
import { HARNESSES } from "../../src/harnesses/registry.ts";
import { asyncOutcome, outcome } from "../shared/outcome.ts";
import { PROPERTY_TIMEOUT_MS } from "../shared/property.ts";
import { anyText, describeError, fragments, fuzz } from "./shared.ts";

// The stdin generators and the id table the properties read.
//
//   PAYLOAD_FIELDS  -> the fields the invoker rules read, each in the type that matches and in one that does not, so a random record lands on every rule's boundary and on the order that disambiguates them
//   payloadText     -> stdin texts from a serialized payload down to noise; `null` is a harness that opened no pipe
//   KNOWN_IDS       -> HARNESS_IDS widened to strings, so a classification's id can be looked up without a cast

const PAYLOAD_FIELDS = {
  hook_event_name: fc.constantFrom("SessionStart", "sessionStart", "PreToolUse", 1, null),
  timestamp: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
  prompt_id: fc.oneof(fc.string(), fc.constant(null)),
  scratchpad_dir: fc.oneof(fc.string(), fc.constant(null)),
  transcript_path: fc.constantFrom("", "/tmp/t.jsonl", 0, null),
  permission_mode: fc.oneof(fc.string(), fc.constant(null)),
  sessionId: fc.oneof(fc.string(), fc.constant(null)),
  session_id: fc.oneof(fc.string(), fc.constant(null)),
  source: fc.oneof(fc.string(), fc.constant(null)),
  hookName: fc.constantFrom("TaskStart", "taskStart", 1),
  workspaceRoots: fc.oneof(
    fc.array(fc.oneof(fc.string(), fc.integer()), { maxLength: 2 }),
    fc.string(),
  ),
  workspace_roots: fc.oneof(
    fc.array(fc.oneof(fc.string(), fc.integer()), { maxLength: 2 }),
    fc.string(),
  ),
  agent_action_name: fc.constantFrom("pre_user_prompt", "post_user_prompt", 1),
  trajectory_id: fc.oneof(fc.string(), fc.constant(null)),
  cwd: fc.oneof(fc.string(), fc.constant(""), fc.integer(), fc.constant(null)),
};

const payload = fc.record(PAYLOAD_FIELDS, { requiredKeys: [] });

const payloadText = fc.oneof(
  payload.map((record) => JSON.stringify(record)),
  fc.jsonValue({ maxDepth: 3 }).map((value) => JSON.stringify(value)),
  anyText({ maxLength: 300 }),
  fragments(
    ["{", "}", '"hook_event_name"', ":", '"SessionStart"', ",", '"cwd"', '"/"', " ", "\n"],
    {
      maxLength: 20,
    },
  ),
  fc.constant(null),
);

const KNOWN_IDS: readonly string[] = HARNESS_IDS;

function expectClassification(text: string | null): void {
  const result = outcome(() => classifyInvoker(text));
  if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
  const classification = result.value;
  const blank = text === null || text.trim() === "";
  expect(classification.kind === "none").toBe(blank);
  const variant = outcome(() => stdoutVariantFor(classification, HARNESSES));
  if (variant.kind === "threw") throw new Error(`threw ${describeError(variant.error)}`);
  if (classification.kind === "none") expect(variant.value).toBe("plain");
  if (classification.kind === "unknown-json") expect(variant.value).toBeNull();
  if (classification.kind !== "harness") return;
  expect(KNOWN_IDS).toContain(classification.id);
  if (classification.startDir !== null) expect(classification.startDir).not.toBe("");
}

test(
  "classifyInvoker answers a known harness, unknown JSON or none for any stdin text",
  async () => {
    await fuzz("classifyInvoker", payloadText, expectClassification);
  },
  PROPERTY_TIMEOUT_MS,
);

// A scripted pipe: chunks arrive as bytes split anywhere (inside a multi-byte sequence included)
// or as strings, then the pipe ends, closes, errors, or stays open.
type Ending = "end" | "close" | "error" | "open";
type Script = { chunks: (Uint8Array | string)[]; ending: Ending; tty: boolean };

class FakeStdin extends EventEmitter implements StdinLike {
  isTTY: boolean;
  paused = false;
  constructor(tty: boolean) {
    super();
    this.isTTY = tty;
  }
  pause(): this {
    this.paused = true;
    return this;
  }
}

// A pipe's later events reach whoever is still subscribed: once the read has settled and left,
// an error is the emitter's own throw and no longer the reader's to absorb, so the ending is
// emitted only while the read is still pending (a terminal is never read and never fails).
function play(stream: FakeStdin, script: Script, read: Promise<unknown>): void {
  for (const chunk of script.chunks) {
    stream.emit("data", typeof chunk === "string" ? chunk : Buffer.from(chunk));
  }
  if (script.ending === "open" || Bun.peek.status(read) !== "pending") return;
  if (script.ending === "error") {
    if (!script.tty) stream.emit("error", new Error("EPIPE"));
  } else stream.emit(script.ending);
}

const STREAM_EVENTS = ["data", "end", "close", "error"] as const;

function expectDetached(stream: FakeStdin): void {
  for (const event of STREAM_EVENTS) expect(stream.listenerCount(event)).toBe(0);
}

function decoded(chunks: readonly (Uint8Array | string)[]): string {
  return chunks
    .map((chunk) => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")))
    .join("");
}

const chunk = fc.oneof(
  fc.uint8Array({ maxLength: 64 }),
  payloadText.filter((text) => text !== null).map((text) => String(text)),
  fc.uint8Array({ maxLength: 64 }).map((bytes) => Buffer.from(bytes).toString("utf8")),
);
const script: fc.Arbitrary<Script> = fc.record({
  chunks: fc.array(chunk, { maxLength: 6 }),
  ending: fc.constantFrom("end", "close", "error"),
  tty: fc.boolean(),
});

const FIRST_CHUNK_MS = 20;

test(
  "readHookStdin settles on any closed pipe and hands its text to a classifier that never throws",
  async () => {
    await fuzz("readHookStdin", script, async (played) => {
      const stream = new FakeStdin(played.tty);
      const read = readHookStdin(stream, FIRST_CHUNK_MS);
      play(stream, played, read);
      const result = await asyncOutcome(() => read);
      if (result.kind === "threw") throw new Error(`rejected ${describeError(result.error)}`);
      const text = result.value;
      // A pipe that failed before any byte is not a terminal: its text names the failure, so the
      // caller reads an unknown invoker and stays silent instead of printing into the harness.
      if (played.tty) expect(text).toBeNull();
      else if (decoded(played.chunks) === "") {
        if (played.ending === "error") {
          expect(text).not.toBeNull();
          expect(classifyInvoker(text)).toEqual({ kind: "unknown-json" });
        } else {
          expect(text).toBeNull();
        }
      } else {
        expect(text).not.toBeNull();
        expect(text).not.toBe("");
      }
      expectClassification(text);
      expectDetached(stream);
    });
  },
  PROPERTY_TIMEOUT_MS,
);

// The documented first-chunk wait, spelled here rather than imported so a module constant drifting either way fails.
const FIRST_CHUNK_BUDGET_MS = 200;

// The documented total wait, spelled the same way.
const TOTAL_BUDGET_MS = 1000;

// A pipe the harness never closes: no bytes gives up at the first-chunk wait, bytes that never parse at the total, and neither one millisecond earlier.
const open: [string, (Uint8Array | string)[], number][] = [
  ["no bytes", [], FIRST_CHUNK_BUDGET_MS],
  ["one unfinished object", ['{"hook_event_name": "SessionStart"'], TOTAL_BUDGET_MS],
  ["invalid utf8 then prose", [new Uint8Array([0xff, 0xfe]), "not json"], TOTAL_BUDGET_MS],
];

test.each(open)(
  "readHookStdin gives up on an open pipe with %s at its budget and not before",
  async (_label, chunks, limitMs) => {
    jest.useFakeTimers();
    try {
      const stream = new FakeStdin(false);
      const read = readHookStdin(stream);
      play(stream, { chunks, ending: "open", tty: false }, read);
      jest.advanceTimersByTime(limitMs - 1);
      expect(Bun.peek.status(read)).toBe("pending");
      jest.advanceTimersByTime(1);
      expect(Bun.peek.status(read)).toBe("fulfilled");
      const text = await read;
      expect(text).toBe(chunks.length === 0 ? null : decoded(chunks));
      expectClassification(text);
      expectDetached(stream);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  },
);

// The total is a fixed deadline, not an inactivity timeout: a pipe that keeps dripping bytes that
// never complete a JSON value still lets the session start at the documented total.
test("readHookStdin holds the total deadline while an open pipe keeps sending", async () => {
  jest.useFakeTimers();
  try {
    const stream = new FakeStdin(false);
    const read = readHookStdin(stream);
    stream.emit("data", '{"hook_event_name": ');
    let now = 0;
    const advanceTo = (ms: number): void => {
      jest.advanceTimersByTime(ms - now);
      now = ms;
    };
    for (const at of [300, 600, 900]) {
      advanceTo(at);
      stream.emit("data", " ");
      expect(Bun.peek.status(read)).toBe("pending");
    }
    advanceTo(TOTAL_BUDGET_MS - 1);
    expect(Bun.peek.status(read)).toBe("pending");
    advanceTo(TOTAL_BUDGET_MS);
    expect(Bun.peek.status(read)).toBe("fulfilled");
    const text = await read;
    expect(text).toBe('{"hook_event_name":    ');
    expectClassification(text);
    expectDetached(stream);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

// A pipe that closed after a lone UTF-8 lead byte sent bytes: read as a terminal (null), the hook
// would print plain text into a harness that sent it a payload.
test("readHookStdin hands back the decoded text of a pipe that closed mid-character", async () => {
  const stream = new FakeStdin(false);
  const read = readHookStdin(stream, FIRST_CHUNK_MS);
  play(stream, { chunks: [new Uint8Array([0xc3])], ending: "end", tty: false }, read);
  expect(await read).toBe("\ufffd");
});

const VARIANTS: HookStdout[] = [
  "plain",
  "json:additionalContext",
  "json:hookSpecificOutput.additionalContext",
  "json:contextModification",
  "json:additional_context",
  "none",
];

// A `json:` variant's name IS the path of the key the harness reads (the contract in
// src/harnesses/contract.ts), so the payload is looked up at that path.
function payloadAt(envelope: unknown, variant: HookStdout): unknown {
  let node = envelope;
  for (const step of variant.slice("json:".length).split(".")) {
    if (!util.isObject(node)) return undefined;
    node = node[step];
  }
  return node;
}

// Every JSON envelope carries the joined lines verbatim at its declared path in one parseable
// object and ends in a newline; silence is exactly the empty string, never `{}` or a bare newline.
test(
  "renderHookStdout is silent or one newline-terminated envelope carrying the lines",
  async () => {
    const lines = fc.array(anyText({ maxLength: 80 }), { maxLength: 5 });
    await fuzz(
      "renderHookStdout",
      fc.tuple(fc.constantFrom(...VARIANTS, null), lines),
      ([variant, text]) => {
        const result = outcome(() => renderHookStdout(variant, text));
        if (result.kind === "threw") throw new Error(`threw ${describeError(result.error)}`);
        const out = result.value;
        if (variant === null || variant === "none" || text.length === 0) {
          expect(out).toBe("");
          return;
        }
        expect(out.endsWith("\n")).toBe(true);
        const joined = text.join("\n");
        if (variant === "plain") {
          expect(out).toBe(`${joined}\n`);
          return;
        }
        expect(payloadAt(JSON.parse(out), variant)).toBe(joined);
      },
    );
  },
  PROPERTY_TIMEOUT_MS,
);
