import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstance, openInstanceDatabase } from "@/projects/instance";
import { holdRecord, placeRestoreHold, releaseRestoreHold } from "@/settings/hold";
import { adminCredentials, registerProjects } from "@/test/projects/fixture";
import { TestClock } from "@/test/server/fixture";

const clock = new TestClock();
const admin = await adminCredentials();
const dirs = [false, true].map(() => mkdtempSync(join(tmpdir(), "measure-instance-inbox-")));
async function sample(shared: boolean, dataDir = dirs[Number(shared)]!) {
  const start = performance.now();
  const instance = await openInstance(
    {
      dataDir,
      rootUrl: "http://127.0.0.1",
      listen: { host: "127.0.0.1", port: 0 },
      seed: { admin },
    },
    clock,
  );
  const elapsed = performance.now() - start;
  try {
    if (instance.inboxes().length !== (shared ? 0 : 2) || instance.projects().length !== 2) {
      throw new Error("Unexpected project stores");
    }
    return elapsed;
  } finally {
    await instance.close();
  }
}
try {
  for (const [index, dir] of dirs.entries()) {
    registerProjects(
      dir,
      ["alpha", "beta"].map((slug) => ({ slug, name: slug, hostname: slug + ".test" })),
    );
    if (index === 1) {
      await sample(false, dir);
      const db = openInstanceDatabase(dir, clock);
      try {
        db.run("INSERT INTO inbox_generation VALUES(1,?)", [crypto.randomUUID()]);
        placeRestoreHold(db, clock.now().toISOString());
        releaseRestoreHold(db, holdRecord(db)!, clock.now().toISOString());
      } finally {
        db.close();
      }
    }
    await sample(index === 1);
  }
  const legacy: Array<number> = [],
    shared: Array<number> = [];
  for (let i = 0; i < 7; i++) {
    for (const active of [i % 2 === 0, i % 2 !== 0]) {
      (active ? shared : legacy).push(Math.round(await sample(active)));
    }
  }
  console.log({ legacy, shared });
} finally {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}
