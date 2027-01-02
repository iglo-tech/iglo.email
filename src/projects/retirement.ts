// Explicit offline disposition only. No startup or live lifecycle caller.
import { Database } from "bun:sqlite";
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createRealClock } from "@/clock";
import { checkedDirectory, fileSha256, generationSha256, treeSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE, PROJECTS, projectDirectory } from "@/projects/layout";
import { createRegistry } from "@/projects/registry";
import { instanceInventory, projectBlockers } from "@/projects/retirement-preflight";
import { migratedSettings } from "@/settings/migrated";

export interface PrimaryRetirementPlan {
  readonly action: "retire-primary-main";
  readonly generationSha256: string;
  readonly stagedSha256: string;
  readonly nonMailArchiveVerified: true;
  readonly externalDependenciesReviewed: true;
}

export interface PrimaryRetirementContext {
  readonly original: string;
  readonly staged: string;
  readonly generationSha256: string;
  readonly phase: "prepared" | "quarantined" | "retired";
  readonly mainDirectory: string;
}

/** Private inventory. Report only aggregate counts outside the stopped migration runner. */
export function preflightPrimaryRetirement(original: string) {
  const root = checkedDirectory(original);
  const digest = generationSha256(root);
  const inventory = instanceInventory(join(root, INSTANCE_DATABASE));
  return {
    generationSha256: digest,
    hosts: inventory.hosts.filter((h) => h.project === "main").map((h) => h.hostname),
    ...projectBlockers(root, inventory, projectDirectory(root, "main")),
  };
}

function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function present(path: string) {
  return !!lstatSync(path, { throwIfNoEntry: false });
}

function prepareJournal(staged: string, journal: string, binding: string) {
  // Publish the journal only when both images are durable. Until then the stage is untouched.
  const temp = mkdtempSync(journal + ".preparing-");
  const before = join(temp, "before.db");
  const after = join(temp, "after.db");
  copyFileSync(join(staged, INSTANCE_DATABASE), before);
  copyFileSync(before, after);
  const db = new Database(after, { readwrite: true, safeIntegers: true, strict: true });
  try {
    db.run("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
    const registry = createRegistry(db, createRealClock());
    try {
      if (!registry.remove("main")) {
        throw new Error("Missing staged primary");
      }
    } finally {
      registry.close();
    }
  } finally {
    db.close(true);
  }
  sync(before);
  sync(after);
  const record = join(temp, "plan");
  writeFileSync(record, binding + fileSha256(after), { mode: 0o600 });
  sync(record);
  sync(temp);
  renameSync(temp, journal);
  sync(dirname(journal));
}

/**
 * The runner owns both data-directory locks and the sibling publication lock throughout.
 * Keep databases closed and checkpointed. Verify the restored archive, transferred mail
 * (including files and jobs) and tenant parity against the stopped original at every phase.
 * A throw at any point forbids publication. Resume with the identical private plan.
 */
export function retireStagedPrimary(options: {
  original: string;
  staged: string;
  plan: PrimaryRetirementPlan;
  verify: (context: PrimaryRetirementContext) => {
    backupRestored: true;
    inboxParity: true;
    unrelatedDataPreserved: true;
  };
}): void {
  const { plan, verify } = options;
  const original = checkedDirectory(options.original);
  const staged = checkedDirectory(options.staged);
  const journal = staged + ".retirement";
  if (
    original === staged ||
    original === journal ||
    dirname(original) !== dirname(staged) ||
    lstatSync(original).dev !== lstatSync(staged).dev ||
    lstatSync(staged).dev !== lstatSync(dirname(staged)).dev
  ) {
    throw new Error("Expected distinct sibling generations");
  }
  if (
    plan.action !== "retire-primary-main" ||
    plan.nonMailArchiveVerified !== true ||
    plan.externalDependenciesReviewed !== true
  ) {
    throw new Error("Retirement requires explicit archive and dependency review");
  }
  const source = preflightPrimaryRetirement(original);
  if (source.generationSha256 !== plan.generationSha256 || source.blockers.length) {
    throw new Error("Original generation changed or retirement blocked");
  }
  const base = instanceInventory(join(original, INSTANCE_DATABASE));
  const live = projectDirectory(staged, "main");
  const quarantine = join(journal, "main");
  const instance = join(staged, INSTANCE_DATABASE);
  const before = join(journal, "before.db");
  const after = join(journal, "after.db");
  const record = join(journal, "plan");
  const binding = JSON.stringify([1, original, staged, source.generationSha256, plan.stagedSha256]);
  function check(phase: PrimaryRetirementContext["phase"]) {
    const prepared = phase === "prepared";
    const retired = phase === "retired";
    const mainDirectory = prepared ? live : quarantine;
    const digest = generationSha256(staged);
    if (present(live) !== prepared || present(quarantine) === prepared) {
      throw new Error("Mixed retirement directories");
    }
    const journalDigest = present(journal) ? generationSha256(journal) : null;
    if (journalDigest) {
      if (
        present(after) === retired ||
        readFileSync(record, "utf-8") !== binding + fileSha256(retired ? instance : after) ||
        (!retired && fileSha256(instance) !== fileSha256(before)) ||
        treeSha256(staged, { instance: before, main: mainDirectory }) !== plan.stagedSha256
      ) {
        throw new Error("Retirement journal or staged generation changed");
      }
    } else if (!prepared || digest !== plan.stagedSha256) {
      throw new Error("Unverified staged generation");
    }
    const current = instanceInventory(instance);
    const projects = base.projects.filter((p) => !retired || p.slug !== "main");
    const hosts = base.hosts.filter((h) => !retired || h.project !== "main");
    if (
      JSON.stringify([current.projects, current.hosts, current.admin, current.settings]) !==
        JSON.stringify([
          projects,
          hosts,
          base.admin,
          migratedSettings(base.settings, base.version),
        ]) ||
      current.pending ||
      current.version < base.version ||
      (source.requiresSharedInbox && !current.sharedInbox) ||
      current.hold?.releasedAt !== null ||
      (base.hold?.releasedAt === null && base.hold.since !== current.hold.since) ||
      (retired && !current.several)
    ) {
      throw new Error("Staged registry, administrator or settings mismatch");
    }
    if (!retired && projectBlockers(staged, current, mainDirectory).blockers.length) {
      throw new Error("Staged retirement blocked");
    }
    const proof = verify({
      original,
      staged,
      generationSha256: source.generationSha256,
      phase,
      mainDirectory,
    });
    if (
      proof.backupRestored !== true ||
      proof.inboxParity !== true ||
      proof.unrelatedDataPreserved !== true ||
      generationSha256(original) !== source.generationSha256 ||
      generationSha256(staged) !== digest ||
      (present(journal) ? generationSha256(journal) : null) !== journalDigest
    ) {
      throw new Error("Retirement verification failed");
    }
  }
  if (present(journal)) {
    checkedDirectory(journal);
  }
  if (present(live)) {
    check("prepared");
    if (!present(journal)) {
      prepareJournal(staged, journal, binding);
    }
    renameSync(live, quarantine);
    sync(join(staged, PROJECTS));
    sync(journal);
  }
  if (present(after)) {
    check("quarantined");
    renameSync(after, instance);
    sync(staged);
    sync(journal);
  }
  check("retired");
}
