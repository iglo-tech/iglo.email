import { Database } from "bun:sqlite";
import { cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  controlId,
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
import { visibleMessages } from "@/inbox/scope";
import { createMigrationCopy, originalDatabase } from "@/inbox/migration-copy";
import { removeStagedMail } from "@/inbox/migration-cleanup";
import { domainSnapshot, normalizeLocalDomain, updateDomains } from "@/projects/domains";
import { checkedDirectory, fileSha256, generationSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE, PROJECT_DATABASE, projectDirectory } from "@/projects/layout";
import { preflightPrimaryRetirement, retireStagedPrimary } from "@/projects/retirement";
import type { PrimaryRetirementPlan } from "@/projects/retirement";
import { placeRestoreHold } from "@/settings/hold";

export interface GenerationPlan {
  projects: ReadonlyArray<{ slug: string }>;
  retirePrimary: boolean;
  mappings: ReadonlyArray<{ domain: string; project: string | null }>;
  previousBinarySha256: string;
}
export interface Disclosure {
  byProject: ReadonlyArray<number>;
  ownerOnly: number;
}
export type GenerationResult =
  | (Binding & { phase: "dryRun" })
  | (Binding & { phase: "prepared"; stagedSha256: string; disclosure: Disclosure })
  | (Binding & { phase: Phase; stagedSha256: string | undefined });

// In plan order so the public report never prints project slugs. The owner relation
// attributes a message only if every proven domain maps to the same project.
function disclosure(root: string, plan: GenerationPlan): Disclosure {
  const db = originalDatabase(join(root, INSTANCE_DATABASE));
  try {
    return db.transaction(() => {
      const { sql } = visibleMessages(db, { kind: "owner" });
      const totals = new Map<string | null, number>();
      for (const row of db
        .query<{ project_slug: string | null; total: bigint }, []>(
          `SELECT project_slug,count(DISTINCT id) total FROM (${sql}) GROUP BY project_slug`,
        )
        .iterate()) {
        const count = Number(row.total);
        if (!Number.isSafeInteger(count)) {
          throw new Error("Unrepresentable disclosure count");
        }
        totals.set(row.project_slug, count);
      }
      const byProject = plan.projects.map(({ slug }) => {
        const count = totals.get(slug) ?? 0;
        totals.delete(slug);
        return count;
      });
      const ownerOnly = totals.get(null) ?? 0;
      totals.delete(null);
      if (totals.size) {
        throw new Error("Unexpected disclosure project");
      }
      return { byProject, ownerOnly };
    })();
  } finally {
    db.close(true);
  }
}

function requireDisclosure(root: string, plan: GenerationPlan, review: Disclosure) {
  const actual = disclosure(root, plan);
  if (
    !review ||
    actual.ownerOnly !== review.ownerOnly ||
    actual.byProject.length !== review.byProject.length ||
    actual.byProject.some((count, i) => count !== review.byProject[i])
  ) {
    throw new Error("Historical disclosure totals do not match");
  }
}

export interface GenerationOptions<P extends GenerationPlan> {
  original: string;
  backup: string;
  clock: Clock;
  plan: P;
  approval?:
    | undefined
    | (Binding &
        (
          | { prepare: true }
          | {
              publish: true;
              disclosure: Disclosure;
              stagedSha256: string;
              retirement?: PrimaryRetirementPlan;
            }
        ));
  steps: {
    inventory(original: string, plan: P): { blockers: ReadonlyArray<string> };
    smoke(heldCopy: string): true;
  };
  checkpoint?: (phase: Phase | "exchanged") => void;
}

function tree(path: string, flush = false, top = true): bigint {
  const stat = lstatSync(path, { bigint: true });
  let bytes = stat.size;
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) {
      // Closing another descriptor to the SQLite lock drops this process's fcntl lock.
      bytes += tree(join(path, child), flush && !(top && child === "iglo-email.lock"), false);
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
      JSON.stringify([
        1,
        instanceMigrations,
        productionMigrations,
        locations(options.original).root,
        backup,
        plan,
      ]),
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

function applyMappings(db: Database, plan: GenerationPlan, clock: Clock) {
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
  const after = changes.length ? updateDomains(db, snapshot.revision, changes, clock) : snapshot;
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

function checkSpace(root: string, backup: string, plan: GenerationPlan) {
  const parent = dirname(root);
  const fs = statfsSync(parent, { bigint: true });
  const scratch = process.env.SQLITE_TMPDIR || tmpdir();
  const temp = statfsSync(scratch, { bigint: true });
  // Estimate one rebuilt index and a sort run from the source database sizes.
  const indexes =
    2n *
    plan.projects.reduce(
      (sum, p) =>
        sum +
        lstatSync(join(projectDirectory(root, p.slug), PROJECT_DATABASE), { bigint: true }).size,
      0n,
    );
  const shared = lstatSync(parent).dev === lstatSync(scratch).dev;
  if (
    temp.bavail * temp.bsize < indexes ||
    fs.bavail * fs.bsize < tree(root) * 3n + tree(backup) + (shared ? indexes : 0n)
  ) {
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

export function migrateGeneration<P extends GenerationPlan>(
  options: GenerationOptions<P>,
): GenerationResult {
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
    checkSpace(root, backup, plan);
    return { ...inputs, phase: "dryRun" as const };
  }
  return locked(root, (): GenerationResult => {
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
      checkSpace(root, backup, plan);
    }
    return withControl(paths, holdOfflineDirectory, initial !== undefined, (): GenerationResult => {
      let current = loadJournal(paths);
      if (current) {
        requireBinding(current, approval);
        if (["opened", "rolledBack", "reverting"].includes(current.phase)) {
          throw new Error("Migration window closed");
        }
        if (current.phase === "publishing" || current.phase === "completed") {
          if (
            !(
              "publish" in approval &&
              approval.publish === true &&
              approval.stagedSha256 === current.stagedSha256
            )
          ) {
            throw new Error("Missing matching publication approval");
          }
          return locked(stage, () => {
            const original = generationSha256(root) === current?.sourceSha256 ? root : stage;
            const { inputs } = inspect(original, backup, options);
            const journal = loadJournal(paths);
            if (!journal) {
              throw new Error("Missing migration journal");
            }
            requireBinding(journal, inputs);
            requireDisclosure(original === root ? stage : root, plan, approval.disclosure);
            settle(paths, journal);
            return { ...inputs, phase: journal.phase, stagedSha256: journal.stagedSha256 };
          });
        }
      }
      const { inputs, slugs } = initial ?? inspect(root, backup, options);
      requireBinding(inputs, approval);
      if (!current) {
        if (!initial) {
          throw new Error("Missing migration journal");
        }
        if (
          !("prepare" in approval && approval.prepare === true) ||
          lstatSync(stage, { throwIfNoEntry: false }) ||
          lstatSync(stage + ".retirement", { throwIfNoEntry: false })
        ) {
          throw new Error("Expected preparation approval and empty staging location");
        }
        checkSpace(root, backup, plan);
        current = {
          ...inputs,
          version: 1,
          root,
          controlId: controlId(control),
          generation: crypto.randomUUID(),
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
          j.mappingsSha256 = applyMappings(db, plan, clock);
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
          // A kill during the marker commit leaves SQLite to replay its own journal.
          if (lstatSync(join(stage, INSTANCE_DATABASE + "-journal"), { throwIfNoEntry: false })) {
            update(stage, (db) => {
              const version = db
                .query<{ user_version: bigint }, []>("PRAGMA user_version")
                .get()?.user_version;
              if (version !== BigInt(instanceMigrations.length)) {
                throw new Error("Unrecognized staged database");
              }
              // A kill before SQLite syncs its journal header can leave a cold journal.
              // Commit an unchanged header through SQLite so it cleans up both cases.
              db.run("PRAGMA user_version=" + version);
            });
          }
          removeStagedMail(stage, slugs);
          verify();
          update(stage, (db) =>
            db.run(
              "INSERT INTO inbox_generation(id,generation) VALUES(1,?) ON CONFLICT DO NOTHING",
              [j.generation],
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
            return {
              ...inputs,
              phase: "prepared" as const,
              stagedSha256: j.stagedSha256,
              disclosure: disclosure(stage, plan),
            };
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
        requireDisclosure(stage, plan, approval.disclosure);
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
        if (plan.retirePrimary) {
          requireDisclosure(stage, plan, approval.disclosure);
        }
        stopped(join(stage, INSTANCE_DATABASE), (db) => {
          if (
            !db
              .query("SELECT 1 FROM inbox_generation WHERE id=1 AND generation=?")
              .get(j.generation)
          ) {
            throw new Error("Missing inbox generation");
          }
        });
        j.publishedSha256 = generationSha256(stage);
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
          rmSync(smoke, { recursive: true });
          clone(stage, smoke);
          if (steps.smoke(smoke) !== true) {
            throw new Error("Held smoke failed");
          }
        } finally {
          rmSync(rehearsal, { recursive: true, force: true });
          rmSync(smoke, { recursive: true, force: true });
        }
        tree(stage, true);
        if (generationSha256(stage) !== j.publishedSha256) {
          throw new Error("Generation changed during smoke");
        }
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

export function rollbackGeneration(
  original: string,
  previousBinaryPath: string,
  approval?: Binding & { stagedSha256: string },
  checkpoint?: (phase: "reverting" | "exchanged") => void,
) {
  return recover(original, (paths, j) => {
    if (approval) {
      requireBinding(j, approval);
      if (approval.stagedSha256 !== j.stagedSha256) {
        throw new Error("Different rollback generation");
      }
    }
    if (
      (j.phase !== "completed" && j.phase !== "reverting") ||
      fileSha256(previousBinaryPath) !== j.previousBinarySha256
    ) {
      throw new Error("Rollback requires unopened generation and matching binary");
    }
    if (j.phase === "completed") {
      settle(paths, j);
      j.phase = "reverting";
      save(paths, j);
      checkpoint?.("reverting");
    }
    settle(paths, j, () => checkpoint?.("exchanged"));
  });
}
