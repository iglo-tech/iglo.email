// Runs a release gate (D204) with the injected runner, for test/release/gate-source.test.ts, which
// copies this file into its fixture checkout beside the copied gate and runs it there: every setup
// command and every step passes at once, nothing runs. `bun test/release/gate-driver.ts <step|->
// [gate args...]`: when the named step runs, the driver removes the e2e step from the checkout's
// working copy of the gate, as an edit made while a real gate runs would, so the check before the
// record has something to find. The step named in GATE_FAIL fails.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { releaseGate } from "@/../scripts/release-gate";

const gate = resolve(import.meta.dir, "../../scripts/release-gate.ts");
const [editAt = "-", ...args] = process.argv.slice(2);

process.exitCode = await releaseGate(args, {
  command: async (_command, cwd) => {
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    return { code: 0, output: "" };
  },
  step: async (step) => {
    if (step.name === editAt) {
      writeFileSync(
        gate,
        readFileSync(gate, "utf-8")
          .split("\n")
          .filter((line) => !line.includes('shell("e2e", "e2e"'))
          .join("\n"),
      );
    }
    console.log(`ran ${step.name}`);
    return step.name !== process.env.GATE_FAIL;
  },
});
