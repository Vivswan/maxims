// The two knobs every property run reads: MAXIMS_PROPERTY_ITERATIONS is the run count (each suite
// names its own default; a deep run sets hundreds), MAXIMS_PROPERTY_SEED replays one failing run.
// A failure names the seed to set, so a red run elsewhere is reproduced here with one variable.
import * as fc from "fast-check";

export type PropertyKnobs = { numRuns: number; seed: number | undefined };

type RunParameters = {
  numRuns: number;
  seed?: number;
  noDefaultPlugins: true;
  plugins: fc.UniversalPlugin[];
};

// Sized for the engine convergence suite, whose every run drives the whole engine; a suite whose runs are cheaper scales it (the fuzz multiplier) or passes its own default (the marker corpus).
const DEFAULT_ITERATIONS = 8;

// A property runs the engine hundreds of times on a deep run, so its test outlives the runner's default five seconds by a wide margin.
export const PROPERTY_TIMEOUT_MS = 15 * 60 * 1000;

// A knob that is set but unreadable stops the run: a typo that fell back to the default would
// run the default count while the caller believes it ran two hundred, or a fresh seed while the
// caller believes it replayed a failure. An empty value is the shell's way of leaving a knob
// unset; a seed is the signed 32-bit integer a failure report prints.
export function propertyKnobs(
  env: NodeJS.ProcessEnv = process.env,
  defaultRuns: number = DEFAULT_ITERATIONS,
): PropertyKnobs {
  const numRuns = knob(env, "MAXIMS_PROPERTY_ITERATIONS", /^[1-9]\d*$/, [
    1,
    Number.MAX_SAFE_INTEGER,
  ]);
  const seed = knob(env, "MAXIMS_PROPERTY_SEED", /^-?\d+$/, [-(2 ** 31), 2 ** 31 - 1]);
  return { numRuns: numRuns ?? defaultRuns, seed };
}

function knob(
  env: NodeJS.ProcessEnv,
  name: string,
  shape: RegExp,
  [min, max]: [number, number],
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!shape.test(raw) || value < min || value > max) {
    throw new Error(`${name}=${JSON.stringify(raw)} is not an integer in [${min}, ${max}]`);
  }
  return value;
}

// Parameters for a bare fc.assert under the knobs, read for the given default run count.
export function propertyOptions(defaultRuns: number = DEFAULT_ITERATIONS): RunParameters {
  return runParameters(propertyKnobs(process.env, defaultRuns), []);
}

// Runs the property under the knobs and puts this repository's replay line above fast-check's own
// failure report. A caller that scales the run count past the knob names the knob's own value as
// `replayIterations`, so the printed line reproduces the run instead of scaling it again.
export async function checkProperty<T>(
  name: string,
  property: fc.Property<T>,
  knobs: PropertyKnobs = propertyKnobs(),
  replayIterations: number = knobs.numRuns,
): Promise<void> {
  let seed: number | undefined;
  const keepSeed: fc.UniversalPlugin = () => ({
    onAllRunsComplete: (details) => {
      seed = details.seed;
    },
  });
  try {
    await fc.assert(property, runParameters(knobs, [keepSeed]));
  } catch (error) {
    if (seed === undefined) throw error;
    const report = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${name} failed; replay with MAXIMS_PROPERTY_SEED=${seed} MAXIMS_PROPERTY_ITERATIONS=${replayIterations}\n${report}`,
    );
  }
}

// The knobs as fast-check parameters, the given plugins ahead of its reporter, which runs last so a
// plugin before it has seen the run's details. bun test prints an error's message and never its
// cause, so the reporter puts the failing assertion's text inline under the counterexample.
function runParameters(knobs: PropertyKnobs, plugins: fc.UniversalPlugin[]): RunParameters {
  return {
    numRuns: knobs.numRuns,
    ...(knobs.seed === undefined ? {} : { seed: knobs.seed }),
    noDefaultPlugins: true,
    plugins: [...plugins, fc.defaultReporter({ includeErrorInReport: true })],
  };
}
