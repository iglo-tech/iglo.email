// Says where a test that ran out of time was waiting. Playwright's own report names the step only for
// some of them: not for `expect.poll`, `toPass` or a plain promise.
import { relative } from "node:path";

const root = new URL("../..", import.meta.url).pathname;
/** A step of the spec itself, not of what Playwright runs around it. */
const OURS = new Set(["expect", "pw:api", "test.step"]);
const flat = (steps) => steps.flatMap((step) => [step, ...flat(step.steps)]);
const at = ({ title, location }) => `${relative(root, location.file)}:${location.line} (${title})`;

export default class Pending {
  onTestEnd(_test, result) {
    if (result.status !== "timedOut") {
      return;
    }
    const steps = flat(result.steps).filter((step) => step.location && OURS.has(step.category));
    const waiting =
      steps.findLast((step) => step.duration < 0) ?? steps.findLast((step) => step.error);
    const last = steps.at(-1);
    if (waiting) {
      console.log(`     waiting at ${at(waiting)}`);
    } else if (last) {
      console.log(`     waiting after ${at(last)}`);
    }
  }
}
