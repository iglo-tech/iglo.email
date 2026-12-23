// Every package.json script is run by a `bun run release:gate` step, or is excluded here with a
// reason (D204, replacing B122's check against the deleted ci.yml). GitHub runs no tests, so a
// test script the gate does not run is a test that no release runs. The gate's steps are read
// through its exported step list, the same list `--dry-run` prints.
import { expect, test } from "bun:test";
import packageJson from "@/../package.json";
import { gateSteps, setupScripts } from "@/../scripts/release-gate";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";

const scripts: Record<string, string> = packageJson.scripts;
const steps = gateSteps({
  gate: "/gate",
  version: "0.0.0",
  commit: "0".repeat(40),
  previous: "v0.0.0",
  oneCore: [],
});

const measurement = "a measurement or spike, not a pass/fail test; run on demand (docs/perf)";
const browserPass =
  "an agent-browser pass over the e2e screens; manual (test/e2e/README.md), never in a workflow";

/** Scripts the gate does not run, each with the reason. */
const excluded: Record<string, string> = {
  check: "the gate runs its chain step by step, with junit on its test step (check-NN)",
  format: "writes files; the gate runs format:check",
  "hooks:install": "configures this checkout's git hooks",
  postinstall: "runs assets:build after bun install, which the gate runs in every export",
  "server:reference": "an alias of contract:reference, which ref-03 runs",
  "release:gate": "the gate itself",
  "release:publish": "the release, which needs the gate's record (D204)",
  "e2e:browser": browserPass,
  "e2e:browser:lists": browserPass,
  "e2e:browser:campaigns": browserPass,
  "e2e:browser:settings": browserPass,
  "e2e:browser:media": browserPass,
  "e2e:browser:analytics": browserPass,
  "e2e:browser:sequences": browserPass,
  "e2e:browser:operator": browserPass,
  "public:browser":
    "an agent-browser check of the public pages, run by hand (AGENTS.md); the gate's e2e step runs the public specs",
  "runner:crash":
    "the opt-in crash measurement of the campaign runner (measure.ts crash), not a threshold; sends:crash and contract:sends gate at-most-once",
  "worked-example":
    "the 05-sequences worked example end to end, run on demand when sequences change; in no workflow before D204 either",
  "db:measure": measurement,
  "auth:measure": measurement,
  "schema:measure": measurement,
  "backup:measure": measurement,
  "retention:measure": measurement,
  "db:spike": measurement,
  "runtime:spike:liquid": measurement,
  "runtime:spike:smtp": measurement,
  "roles:measure": measurement,
  "lists:measure": measurement,
  "subscribers:query:measure": measurement,
  "analytics:measure": measurement,
  "analytics:measure:card": measurement,
  "analytics:measure:report": measurement,
  "unsubscribe:measure": measurement,
  "campaigns:measure": measurement,
  "public:measure": measurement,
  "tx:measure": measurement,
  "scheduler:measure": measurement,
  "maintenance:measure": measurement,
  "import:measure": measurement,
  "bounces:measure": measurement,
  "webhooks:measure": measurement,
  "webhooks:measure:bulk": measurement,
  "events:measure": measurement,
  "runner:measure": measurement,
  "sequences:measure": measurement,
  "sequences:measure:counts": measurement,
  "sequences:measure:reschedule": measurement,
  "perf:mixed": measurement,
};

const gateRuns = new Set([...steps.flatMap((step) => step.scripts), ...setupScripts]);

test("every package.json script is a release:gate step or excluded with a reason", () => {
  const unwired = Object.keys(scripts).filter((name) => !gateRuns.has(name) && !(name in excluded));
  expect(unwired).toEqual([]);
});

test("an exclusion names an existing script, gives a reason and is not also run", () => {
  for (const [name, reason] of Object.entries(excluded)) {
    expect({ name, exists: name in scripts }).toEqual({ name, exists: true });
    expect(reason.trim().length).toBeGreaterThan(0);
    expect({ name, run: gateRuns.has(name) }).toEqual({ name, run: false });
  }
});

test("every script the gate runs exists in package.json", () => {
  expect([...gateRuns].filter((name) => !(name in scripts))).toEqual([]);
});

test("a test has the suite's time limit in the one-core step too, not Bun's 5 s", () => {
  const step = steps.find(({ name }) => name === "one-core");
  const command = step?.kind === "shell" ? step.command.split(" ") : [];
  expect(command).toContain(`--timeout=${TEST_TIMEOUT_MS}`);
});

test("step names are unique, so --from and --only name one step", () => {
  const names = steps.map((step) => step.name);
  expect(new Set(names).size).toBe(names.length);
});
