import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { loadJournal, locations } from "@/backup/cutover";
import { migrateGeneration, rollbackGeneration } from "@/backup/generation";
import { migrationApproval, migrationPlan, privateInput } from "@/backup/generation-input";
import { createRealClock } from "@/clock";
import { domainPreflight } from "@/inbox/domain-preflight";
import { checkedDirectory, generationSha256 } from "@/projects/generation";
import { INSTANCE_DATABASE } from "@/projects/layout";
import { originalDatabase } from "@/inbox/migration-copy";
import { createRegistry } from "@/projects/registry";
import { holdRecord } from "@/settings/hold";
import { createAdminAccountStore } from "@/users/account";
import { must } from "@/invariant";

export const migrationHelp = `iglo.email inbox migrate --dry-run --data-dir DIR --backup WHOLE --plan PLAN
       iglo.email inbox migrate --prepare|--publish --data-dir DIR --backup WHOLE --plan PLAN --approval FILE
       iglo.email inbox migrate --rollback --data-dir DIR --previous-binary PATH --approval FILE`;

function smoke(path: string): true {
  const command = import.meta.path.startsWith("/$bunfs/")
    ? [process.execPath]
    : [process.execPath, join(import.meta.dir, "..", "main.ts")];
  const result = Bun.spawnSync([...command, "inbox", "__held-smoke"], {
    stdin: Buffer.from(path),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: "" },
  });
  if (!result.success || result.stdout.toString() !== "verified\n") {
    throw new Error("Offline verification failed");
  }
  return true;
}

export async function heldSmoke() {
  const path = checkedDirectory(readFileSync(0, "utf-8"));
  const control = dirname(path);
  if (basename(path) !== "smoke" || !control.endsWith(".inbox-migration")) {
    throw new Error("Invalid smoke directory");
  }
  const paths = locations(control.slice(0, -".inbox-migration".length));
  const j = loadJournal(paths);
  if (
    !j ||
    !["prepared", "retiring"].includes(j.phase) ||
    generationSha256(paths.root) !== j.sourceSha256 ||
    generationSha256(path) !== generationSha256(paths.stage)
  ) {
    throw new Error("Invalid smoke context");
  }
  const root = originalDatabase(join(path, INSTANCE_DATABASE));
  try {
    if (
      !createAdminAccountStore(root, createRealClock()).get()?.password ||
      holdRecord(root)?.releasedAt !== null
    ) {
      throw new Error("Unheld smoke directory");
    }
  } finally {
    root.close(true);
  }
  const { smokeInstanceMail } = await import("@/projects/instance");
  if ((await smokeInstanceMail(path)) !== true) {
    throw new Error("Smoke failed");
  }
  process.stdout.write("verified\n");
}

function argumentsFor(args: Array<string>) {
  const string = { type: "string" } as const;
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      "data-dir": string,
      backup: string,
      plan: string,
      approval: string,
      "previous-binary": string,
      "dry-run": { type: "boolean" },
      prepare: { type: "boolean" },
      publish: { type: "boolean" },
      rollback: { type: "boolean" },
    },
  });
  if (
    tokens.length !== Object.keys(values).length ||
    [values["dry-run"], values.prepare, values.publish, values.rollback].filter(Boolean).length !==
      1
  ) {
    throw new Error("Choose one migration action");
  }
  return values;
}

export function runGeneration(args: Array<string>) {
  const values = argumentsFor(args);
  const original = must(values["data-dir"], "data directory");
  if (values.rollback) {
    if (values.backup !== undefined || values.plan !== undefined) {
      throw new Error("Unexpected rollback inputs");
    }
    const approval = migrationApproval(
      privateInput(must(values.approval, "approval"), original),
      "rollback",
    );
    if (!("rollback" in approval)) {
      throw new Error("Expected rollback approval");
    }
    const phase = rollbackGeneration(
      original,
      must(values["previous-binary"], "previous binary"),
      approval,
    );
    return { phase };
  }
  if (values["previous-binary"] !== undefined) {
    throw new Error("Unexpected binary");
  }
  const clock = createRealClock();
  const backup = must(values.backup, "backup");
  const plan = migrationPlan(privateInput(must(values.plan, "plan"), original, backup));
  const action = values.prepare ? "prepare" : values.publish ? "publish" : undefined;
  if (Boolean(action) !== (values.approval !== undefined)) {
    throw new Error("Unexpected approval");
  }
  const approval = action
    ? migrationApproval(
        privateInput(must(values.approval, "approval"), original, backup),
        action,
        action === "publish" && plan.retirePrimary,
      )
    : undefined;
  if (approval && "rollback" in approval) {
    throw new Error("Unexpected rollback");
  }
  let counts:
    | {
        projects: number;
        messages: number;
        unresolved: number;
        unmatchedCopies: number;
        assignments: number;
      }
    | undefined;
  const result = migrateGeneration({
    original,
    backup,
    clock,
    plan,
    approval,
    steps: {
      inventory(source) {
        const inventory = domainPreflight(backup, clock);
        const db = originalDatabase(join(source, INSTANCE_DATABASE));
        try {
          const registry = createRegistry(db, clock);
          const projects = registry.list();
          registry.close();
          if (
            !createAdminAccountStore(db, clock).get()?.password ||
            projects.some((p) => !p.hostname)
          ) {
            throw new Error("Missing instance administrator or main hostname");
          }
        } finally {
          db.close(true);
        }
        counts = {
          projects: inventory.projects.length,
          messages: inventory.projects.reduce((sum, p) => sum + p.messages, 0),
          unresolved: inventory.projects.reduce((sum, p) => sum + p.unresolved.messages, 0),
          unmatchedCopies: inventory.unmatchedCopies,
          assignments: plan.mappings.filter((m) => m.project !== null).length,
        };
        return { blockers: [] };
      },
      smoke,
    },
  });
  return { ...result, counts };
}
