import { expect, test } from "bun:test";
import { onlyLoopback } from "@/test/loopback-only";

const devices = (...names: Array<string>) =>
  [
    "Inter-|   Receive                |  Transmit",
    " face |bytes    packets errs drop|bytes    packets errs drop",
    ...names.map((name) => `${name.padStart(6)}: 100 1 0 0 100 1 0 0`),
    "",
  ].join("\n");

test("only a single interface named lo is loopback only", () => {
  expect(onlyLoopback(devices("lo"))).toBe(true);
  for (const names of [
    [],
    ["eth0"],
    ["lo", "eth0"],
    ["lo", "lan|0"],
    ["lan|0"],
    ["lo|0"],
    ["xlo"],
  ]) {
    expect(onlyLoopback(devices(...names)), names.join()).toBe(false);
  }
});
