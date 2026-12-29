import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rollbackGeneration } from "@/backup/generation";
import { generationFixture } from "@/test/backup/generation-fixture";
import { generationSha256 } from "@/projects/generation";
import { must } from "@/invariant";

function command(args: Array<string>, success = true) {
  const result = Bun.spawnSync(
    [join(process.cwd(), "dist/iglo.email"), "inbox", "migrate", ...args],
    { env: { PATH: "" } },
  );
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  expect(result.exitCode, stderr).toBe(success ? 0 : 1);
  expect(stdout + stderr).not.toMatch(/main|BÜCHER|other|synthetic\.txt|@|\.db|Findable/);
  if (!success) {
    expect(stdout).toBe("");
    expect(stderr).toContain("migration refused");
  }
  return stdout;
}
function digest(output: string, name: string) {
  return must(new RegExp('"' + name + '":"([a-f0-9]{64})"').exec(output)?.[1], name);
}
test("compiled offline operator command keeps inputs private and requires separate approvals through rollback", async () => {
  using f = await generationFixture(false, true);
  const { root, options, binary } = f;
  const { original, backup, plan } = options;
  plan.mappings.push(
    { domain: "one.test", project: "other" },
    { domain: "two.test", project: "other" },
  );
  const input = join(root, "plan.json"),
    approval = join(root, "approval.json");
  const common = ["--data-dir", original, "--backup", backup, "--plan", input];
  const approved = [...common, "--approval", approval];
  const write = (value: unknown) => writeFileSync(approval, JSON.stringify(value), { mode: 0o600 });
  writeFileSync(input, JSON.stringify({ version: 1, ...plan }), { mode: 0o600 });
  const before = generationSha256(root);
  const dry = command(["--dry-run", ...common]);
  expect(dry).toContain('"messages":6');
  expect(generationSha256(root)).toBe(before);
  command(["--prepare", ...common], false);
  const binding = {
    sourceSha256: digest(dry, "sourceSha256"),
    backupSha256: digest(dry, "backupSha256"),
    planSha256: digest(dry, "planSha256"),
  };
  write({ ...binding, action: "prepare" });
  chmodSync(approval, 0o644);
  command(["--prepare", ...approved], false);
  chmodSync(approval, 0o600);
  const prepared = command(["--prepare", ...approved]);
  const stagedSha256 = digest(prepared, "stagedSha256");
  expect(prepared).toContain('"unresolved":6');
  expect(prepared).toContain('"disclosure":{"byProject":[0,1],"ownerOnly":5}');
  const publication = { ...binding, action: "publish", stagedSha256 };
  write(publication);
  command(["--publish", ...approved], false);
  write({ ...publication, historicalDisclosureReviewed: true });
  command(["--publish", ...approved], false);
  write({
    ...publication,
    historicalDisclosureReviewed: true,
    disclosure: { byProject: [1, 0], ownerOnly: 5 },
  });
  command(["--publish", ...approved], false);
  write({
    ...publication,
    historicalDisclosureReviewed: true,
    disclosure: { byProject: [0, 1], ownerOnly: 5 },
  });
  const result = command(["--publish", ...approved]);
  expect(result).toContain('"phase":"completed"');
  expect(command(["--publish", ...approved])).toBe(result);
  const rollback = [
    "--rollback",
    "--data-dir",
    original,
    "--approval",
    approval,
    "--previous-binary",
    binary,
  ];
  command(rollback, false);
  write({ ...binding, action: "rollback", stagedSha256 });
  expect(() =>
    rollbackGeneration(original, binary, publication, (phase) => {
      if (phase === "exchanged") {
        throw new Error("after exchange");
      }
    }),
  ).toThrow("after exchange");
  write({ ...binding, action: "rollback", stagedSha256: "0".repeat(64) });
  command(rollback, false);
  write({ ...binding, action: "rollback", stagedSha256 });
  expect(command(rollback)).toContain('"phase":"rolledBack"');
  expect(generationSha256(original)).toBe(binding.sourceSha256);
});
