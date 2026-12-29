import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { locations, sha256 } from "@/backup/cutover";
import type { GenerationPlan } from "@/backup/generation";
import { SLUG_PATTERN } from "@/projects/registry";
import { orderedJson } from "@/settings/json";
import type { Members } from "@/settings/json";

function requireInput(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("Invalid private migration input");
  }
}

export function privateInput(path: string, original: string, backup?: string) {
  const file = resolve(path);
  const { root, control, stage } = locations(original);
  requireInput(realpathSync(file) === file);
  for (const dir of [
    root,
    control,
    stage,
    stage + ".retirement",
    ...(backup ? [resolve(backup)] : []),
  ]) {
    requireInput(!file.startsWith(dir + sep));
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    requireInput(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.geteuid?.() &&
        (stat.mode & 0o7777) === 0o600,
    );
    return orderedJson(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)));
  } finally {
    closeSync(fd);
  }
}

function members(value: unknown): value is Members {
  return !!value && typeof value === "object" && "entries" in value && Array.isArray(value.entries);
}
function fields(value: unknown, keys: ReadonlyArray<string>) {
  requireInput(members(value));
  const result = new Map(value.entries);
  requireInput(
    result.size === value.entries.length &&
      keys.length === result.size &&
      keys.every((key) => result.has(key)),
  );
  return result;
}
function list(value: unknown): Array<unknown> {
  requireInput(Array.isArray(value));
  return value;
}
function digest(value: unknown) {
  requireInput(typeof value === "string" && sha256.test(value));
  return value;
}
export function migrationPlan(value: unknown): GenerationPlan {
  const row = fields(value, [
    "version",
    "projects",
    "mappings",
    "retirePrimary",
    "previousBinarySha256",
  ]);
  const retirePrimary = row.get("retirePrimary");
  requireInput(row.get("version") === 1 && typeof retirePrimary === "boolean");
  const projects = list(row.get("projects")).map((value) => {
    const slug = fields(value, ["slug"]).get("slug");
    requireInput(typeof slug === "string" && SLUG_PATTERN.test(slug));
    return { slug };
  });
  const mappings = list(row.get("mappings")).map((value) => {
    const entry = fields(value, ["domain", "project"]);
    const domain = entry.get("domain"),
      project = entry.get("project");
    requireInput(
      typeof domain === "string" &&
        (project === null || (typeof project === "string" && SLUG_PATTERN.test(project))),
    );
    return { domain, project };
  });
  return {
    projects,
    mappings,
    retirePrimary,
    previousBinarySha256: digest(row.get("previousBinarySha256")),
  };
}

export function migrationApproval(
  value: unknown,
  action: "prepare" | "publish" | "rollback",
  retire = false,
) {
  const keys = ["action", "sourceSha256", "backupSha256", "planSha256"];
  if (action !== "prepare") {
    keys.push("stagedSha256");
  }
  if (action === "publish") {
    keys.push("historicalDisclosureReviewed", "disclosure");
  }
  if (retire) {
    keys.push("retirement");
  }
  const row = fields(value, keys);
  requireInput(row.get("action") === action);
  const binding = {
    sourceSha256: digest(row.get("sourceSha256")),
    backupSha256: digest(row.get("backupSha256")),
    planSha256: digest(row.get("planSha256")),
  };
  if (action === "prepare") {
    return { ...binding, prepare: true as const };
  }
  const stagedSha256 = digest(row.get("stagedSha256"));
  if (action === "rollback") {
    return { ...binding, stagedSha256, rollback: true as const };
  }
  requireInput(row.get("historicalDisclosureReviewed") === true);
  const totals = fields(row.get("disclosure"), ["byProject", "ownerOnly"]);
  const count = (n: unknown) => {
    requireInput(typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
    return n;
  };
  const disclosure = {
    byProject: list(totals.get("byProject")).map(count),
    ownerOnly: count(totals.get("ownerOnly")),
  };
  const approval = { ...binding, publish: true as const, stagedSha256, disclosure };
  if (!retire) {
    return approval;
  }
  const review = fields(row.get("retirement"), [
    "action",
    "nonMailArchiveVerified",
    "externalDependenciesReviewed",
  ]);
  requireInput(
    review.get("action") === "retire-primary-main" &&
      review.get("nonMailArchiveVerified") === true &&
      review.get("externalDependenciesReviewed") === true,
  );
  return {
    ...approval,
    retirement: {
      action: "retire-primary-main",
      generationSha256: binding.sourceSha256,
      stagedSha256,
      nonMailArchiveVerified: true,
      externalDependenciesReviewed: true,
    } as const,
  };
}
