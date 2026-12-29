import { Database } from "bun:sqlite";
import { cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import {
  locations,
  loadJournal,
  lockExisting,
  save,
  settle,
  sha256,
  syncPath,
  withControl,
} from "@/backup/cutover";
import type { Binding, Journal, Locations, Phase } from "@/backup/cutover";
import { stopped, verifyStaged, verifyWhole } from "@/backup/parity";
import { createBackup } from "@/backup/snapshot";
import type { Clock } from "@/clock";
import { holdOfflineDirectory } from "@/db/instance-lock";
import { instanceMigrations, productionMigrations, runMigrations } from "@/db/migrations";
import { withLegacyEvidence } from "@/inbox/migration-evidence";
import { createMigrationCopy } from "@/inbox/migration-copy";
import { removeStagedMail } from "@/inbox/migration-cleanup";
import { domainSnapshot, normalizeLocalDomain, updateDomains } from "@/projects/domains";
import { checkedDirectory, fileSha256, generationSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { preflightPrimaryRetirement, retireStagedPrimary } from "@/projects/retirement";
import type { PrimaryRetirementPlan } from "@/projects/retirement";
import { placeRestoreHold } from "@/settings/hold";

export interface GenerationPlan {
  projects: ReadonlyArray<{ slug: string }>;
  retirePrimary: boolean;
  mappings: ReadonlyArray<{ domain: string; project: string | null }>;
  previousBinarySha256: string;
}
export interface GenerationOptions<P extends GenerationPlan> {
  original: string;
  backup: string;
  clock: Clock;
  plan: P;
  approval?: Binding &
    (
      | { prepare: true }
      | { publish: true; stagedSha256: string; retirement?: PrimaryRetirementPlan }
    );
  steps: {
    inventory(original: string, plan: P): { blockers: ReadonlyArray<string> };
    smoke(heldCopy: string): true;
  };
  checkpoint?: (phase: Phase | "exchanged") => void;
}

function tree(path: string, flush = false): bigint {
  const stat = lstatSync(path, { bigint: true });
  let bytes = stat.size;
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) {
      bytes += tree(join(path, child), flush);
    }
  } else if (!stat.isFile() || stat.nlink !== 1n) {
    throw new Error("Unsafe migration file");
  }
  if (flush) {
    syncPath(path);
  }
  return bytes;
}

function clone(from: string, to: string) {
  mkdirSync(to, { mode: 0o700 });
  for (const name of readdirSync(from)) {
    if (name !== "iglo-email.lock") {
      cpSync(join(from, name), join(to, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
  }
  if (generationSha256(from) !== generationSha256(to)) {
    throw new Error("Copied generation differs");
  }
}

function update(staged: string, work: (db: Database) => void) {
  const db = new Database(join(staged, INSTANCE_DATABASE), {
    readwrite: true,
    safeIntegers: true,
    strict: true,
  });
  try {
    db.run("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
    work(db);
  } finally {
    db.close(true);
  }
}

function requireBinding(expected: Binding, actual: Binding) {
  if (
    expected.sourceSha256 !== actual.sourceSha256 ||
    expected.backupSha256 !== actual.backupSha256 ||
    expected.planSha256 !== actual.planSha256
  ) {
    throw new Error("Changed migration inputs or approval");
  }
}

function binding<P extends GenerationPlan>(
  original: string,
  backup: string,
  options: GenerationOptions<P>,
) {
  const { plan } = options;
  if (typeof plan.retirePrimary !== "boolean" || !sha256.test(plan.previousBinarySha256)) {
    throw new Error("Expected explicit migration plan and rollback binary");
  }
  const planSha256 = new Bun.SHA256()
    .update(
      JSON.stringify([1, instanceMigrations.length, productionMigrations.length, backup, plan]),
    )
    .digest("hex");
  return {
    sourceSha256: generationSha256(original),
    backupSha256: generationSha256(backup),
    planSha256,
  };
}

function assignments(plan: GenerationPlan) {
  const domains = new Map<string, string | null>();
  const projects = new Set(plan.projects.map(({ slug }) => slug));
  if (plan.retirePrimary) {
    projects.delete("main");
  }
  const supplied: unknown = plan.mappings;
  if (!Array.isArray(supplied)) {
    throw new Error("Missing explicit mappings");
  }
  for (const { domain, project } of plan.mappings) {
    const key = normalizeLocalDomain(domain);
    if (!key || domains.has(key) || (project !== null && !projects.has(project))) {
      throw new Error("Invalid or duplicate domain assignment");
    }
    domains.set(key, project);
  }
  return domains;
}

function applyMappings(db: Database, plan: GenerationPlan) {
  const snapshot = domainSnapshot(db);
  const projects = new Map(snapshot.projects.map(({ slug, id }) => [slug, id]));
  const domains = assignments(plan);
  const changes = Array.from(domains, ([domain, slug]) => {
    const project_id = slug === null ? null : projects.get(slug);
    if (project_id === undefined) {
      throw new Error("Missing staged domain project");
    }
    return { domain, project_id };
  });
  const after = changes.length ? updateDomains(db, snapshot.revision, changes) : snapshot;
  const expected = changes
    .filter((item) => item.project_id !== null)
    .sort((a, b) => (a.domain < b.domain ? -1 : 1));
  if (JSON.stringify(expected) !== JSON.stringify(after.mappings)) {
    throw new Error("Unexpected domain assignments");
  }
  return mappingDigest(db);
}

function mappingDigest(db: Database) {
  const snapshot = domainSnapshot(db);
  const slugs = new Map(snapshot.projects.map((p) => [p.id, p.slug]));
  return new Bun.SHA256()
    .update(
      JSON.stringify(
        snapshot.mappings.map((m) => [m.domain, m.project_id, slugs.get(m.project_id)]),
      ),
    )
    .digest("hex");
}

function inspect<P extends GenerationPlan>(
  original: string,
  backup: string,
  options: GenerationOptions<P>,
) {
  const { plan, clock, steps } = options;
  const inputs = binding(original, backup, options);
  const slugs = verifyWhole(original, backup, clock);
  if (JSON.stringify(slugs) !== JSON.stringify(plan.projects.map((p) => p.slug).sort())) {
    throw new Error("Migration plan must include every project");
  }
  const domains = assignments(plan);
  stopped(join(original, INSTANCE_DATABASE), (db) => {
    if (
      db.query("SELECT 1 FROM sqlite_schema WHERE name='domain_mappings'").get() &&
      domainSnapshot(db).mappings.some(({ domain }) => !domains.has(domain))
    ) {
      throw new Error("Unexpected domain assignments");
    }
  });
  if (
    steps.inventory(original, plan).blockers.length ||
    (plan.retirePrimary && preflightPrimaryRetirement(original).blockers.length)
  ) {
    throw new Error("Migration inventory blocked");
  }
  requireBinding(inputs, binding(original, backup, options));
  return { inputs, slugs };
}

function checkSpace(root: string, backup: string) {
  const fs = statfsSync(dirname(root), { bigint: true });
  if (fs.bavail * fs.bsize < tree(root) * 3n + tree(backup)) {
    throw new Error("Insufficient migration space");
  }
}

function locked<T>(path: string, work: () => T) {
  const lock = lockExisting(path, holdOfflineDirectory);
  try {
    return work();
  } finally {
    lock.release();
  }
}

export function migrateGeneration<P extends GenerationPlan>(options: GenerationOptions<P>) {
  const { approval, plan, steps, clock } = options;
  const paths = locations(checkedDirectory(options.original));
  const { root, control, stage } = paths;
  const backup = checkedDirectory(options.backup);
  for (const dir of [root, control, stage, stage + ".retirement"]) {
    if (backup === dir || backup.startsWith(dir + sep) || dir.startsWith(backup + sep)) {
      throw new Error("Expected a separate whole backup");
    }
  }
  if (!approval) {
    const { inputs } = inspect(root, backup, options);
    checkSpace(root, backup);
    return { ...inputs, phase: "dryRun" as const };
  }
  return locked(root, () => {
    const initial = !lstatSync(control, { throwIfNoEntry: false })
      ? inspect(root, backup, options)
      : undefined;
    if (initial) {
      requireBinding(initial.inputs, approval);
      if (
        !("prepare" in approval && approval.prepare === true) ||
        lstatSync(stage, { throwIfNoEntry: false }) ||
        lstatSync(stage + ".retirement", { throwIfNoEntry: false })
      ) {
        throw new Error("Expected an unused staging location and preparation approval");
      }
      checkSpace(root, backup);
    }
    return withControl(paths, holdOfflineDirectory, true, () => {
      let current = loadJournal(paths);
      if (current) {
        requireBinding(current, approval);
        if (["opened", "rolledBack", "reverting"].includes(current.phase)) {
          throw new Error("Migration window closed");
        }
        if (current.phase === "publishing" || current.phase === "completed") {
          return locked(stage, () => {
            const original = generationSha256(root) === current?.sourceSha256 ? root : stage;
            const { inputs } = inspect(original, backup, options);
            const journal = loadJournal(paths);
            if (!journal) {
              throw new Error("Missing migration journal");
            }
            requireBinding(journal, inputs);
            settle(paths, journal);
            return { ...inputs, phase: journal.phase, stagedSha256: journal.stagedSha256 };
          });
        }
      }
      const { inputs, slugs } = initial ?? inspect(root, backup, options);
      requireBinding(inputs, approval);
      if (!current) {
        if (
          !("prepare" in approval && approval.prepare === true) ||
          lstatSync(stage, { throwIfNoEntry: false }) ||
          lstatSync(stage + ".retirement", { throwIfNoEntry: false })
        ) {
          throw new Error("Expected preparation approval and empty staging location");
        }
        checkSpace(root, backup);
        current = {
          ...inputs,
          version: 1,
          root,
          phase: "rehearsing",
          previousBinarySha256: plan.previousBinarySha256,
        };
        save(paths, current);
        options.checkpoint?.("rehearsing");
      }
      const j = current;
      const advance = (phase: Phase) => {
        j.phase = phase;
        save(paths, j);
        options.checkpoint?.(phase);
      };
      const restored = join(control, "restore");
      const building = join(control, "building");
      if (j.phase === "rehearsing") {
        rmSync(restored, { recursive: true, force: true });
        clone(backup, restored);
        verifyWhole(root, restored, clock);
        tree(restored, true);
        rmSync(building, { recursive: true, force: true });
        clone(root, building);
        update(building, (db) => {
          runMigrations(db, building, clock, instanceMigrations, {
            directory: join(control, "snapshots"),
            name: "instance",
          });
          placeRestoreHold(db, clock.now().toISOString());
          j.mappingsSha256 = applyMappings(db, plan);
        });
        tree(building, true);
        advance("copying");
      }
      if (j.phase === "copying" && lstatSync(building, { throwIfNoEntry: false })) {
        if (lstatSync(stage, { throwIfNoEntry: false })) {
          throw new Error("Conflicting staged generation");
        }
        renameSync(building, stage);
        syncPath(control);
        syncPath(dirname(root));
      }
      return locked(stage, () => {
        tree(stage);
        tree(control);
        const context = {
          original: root,
          staged: stage,
          plan,
          progress: join(control, "progress.db"),
        };
        const verifyMail = () =>
          withLegacyEvidence(root, (evidence) => createMigrationCopy(evidence).verify(context));
        if (j.phase === "copying") {
          withLegacyEvidence(root, (evidence) => createMigrationCopy(evidence).copy(context));
          verifyMail();
          tree(stage, true);
          advance("cleaning");
        }
        function verify(quarantined = false, retired = false) {
          requireBinding(j, binding(root, backup, options));
          if (generationSha256(restored) !== j.backupSha256) {
            throw new Error("Restore rehearsal changed");
          }
          verifyWhole(root, restored, clock);
          generationSha256(stage);
          verifyMail();
          verifyStaged(root, stage, quarantined, retired);
          if (stopped(join(stage, INSTANCE_DATABASE), mappingDigest) !== j.mappingsSha256) {
            throw new Error("Staged mappings changed");
          }
          return { backupRestored: true, inboxParity: true, unrelatedDataPreserved: true } as const;
        }
        if (j.phase === "cleaning") {
          removeStagedMail(stage, slugs);
          verify();
          update(stage, (db) =>
            db.run(
              "INSERT INTO inbox_generation(id,generation) VALUES(1,?) ON CONFLICT DO NOTHING",
              [crypto.randomUUID()],
            ),
          );
          tree(stage, true);
          j.stagedSha256 = generationSha256(stage);
          advance("prepared");
        }
        if (j.phase === "prepared") {
          if (generationSha256(stage) !== j.stagedSha256) {
            throw new Error("Prepared generation changed");
          }
          verify();
          if ("prepare" in approval && approval.prepare === true) {
            return { ...inputs, phase: j.phase, stagedSha256: j.stagedSha256 };
          }
        }
        if (
          !(
            "publish" in approval &&
            approval.publish === true &&
            approval.stagedSha256 === j.stagedSha256
          )
        ) {
          throw new Error("Explicit prepared generation approval required");
        }
        if (plan.retirePrimary) {
          if (!approval.retirement || approval.retirement.stagedSha256 !== j.stagedSha256) {
            throw new Error("Missing retirement approval");
          }
          if (j.phase === "prepared") {
            advance("retiring");
          }
          retireStagedPrimary({
            original: root,
            staged: stage,
            plan: approval.retirement,
            verify: ({ phase }) => verify(phase !== "prepared", phase === "retired"),
          });
        } else if (j.phase !== "prepared" || approval.retirement) {
          throw new Error("Unexpected retirement");
        }
        verify(plan.retirePrimary, plan.retirePrimary);
        stopped(join(stage, INSTANCE_DATABASE), (db) => {
          if (
            !db
              .query("SELECT 1 FROM inbox_generation WHERE id=1 AND length(trim(generation))>0")
              .get()
          ) {
            throw new Error("Missing inbox generation");
          }
        });
        const smoke = join(control, "smoke");
        rmSync(smoke, { recursive: true, force: true });
        clone(stage, smoke);
        const rehearsal = join(control, "held-backup");
        rmSync(rehearsal, { recursive: true, force: true });
        try {
          createBackup({
            dataDir: smoke,
            output: rehearsal,
            clock,
            supportedVersion: productionMigrations.length,
            warn(message) {
              throw new Error(message);
            },
          });
          verifyWhole(stage, rehearsal, clock, true);
          if (steps.smoke(smoke) !== true) {
            throw new Error("Held smoke failed");
          }
        } finally {
          rmSync(rehearsal, { recursive: true, force: true });
          rmSync(smoke, { recursive: true, force: true });
        }
        tree(stage, true);
        j.publishedSha256 = generationSha256(stage);
        requireBinding(j, binding(root, backup, options));
        advance("publishing");
        settle(paths, j, () => options.checkpoint?.("exchanged"));
        return { ...inputs, phase: j.phase, stagedSha256: j.stagedSha256 };
      });
    });
  });
}

function recover(original: string, work: (paths: Locations, j: Journal) => void) {
  const paths = locations(checkedDirectory(original));
  return withControl(paths, holdOfflineDirectory, false, () =>
    locked(paths.root, () =>
      locked(paths.stage, () => {
        const j = loadJournal(paths);
        if (!j) {
          throw new Error("Missing migration journal");
        }
        work(paths, j);
        return j.phase;
      }),
    ),
  );
}

export function recoverGeneration(original: string) {
  return recover(original, settle);
}

export function rollbackGeneration(original: string, previousBinaryPath: string) {
  return recover(original, (paths, j) => {
    if (j.phase !== "completed" || fileSha256(previousBinaryPath) !== j.previousBinarySha256) {
      throw new Error("Rollback requires unopened generation and matching binary");
    }
    settle(paths, j);
    j.phase = "reverting";
    save(paths, j);
    settle(paths, j);
  });
}
