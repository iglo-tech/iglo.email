// D205: in-process tests hash passwords with cheap Argon2id parameters (test/preload.ts sets
// IGLO_TEST_FAST_PASSWORD_HASH), and nothing else does. The compiled executable stores production
// Argon2id hashes even when its environment asks for the test parameters, and so does the source
// without the flag.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureProductionBuild } from "@/test/production-build";
import { portZeroRootUrl, readyOnPortZero, stopChild } from "@/test/serve-port";
import { hashPassword } from "@/users/password";

const production = "$argon2id$v=19$m=65536,t=2,p=1$";
const fast = "$argon2id$v=19$m=1024,t=1,p=1$";

test("the test preload asks for the cheap test parameters", () => {
  expect(process.env.IGLO_TEST_FAST_PASSWORD_HASH).toBe("1");
});

test("without the test flag a password is hashed with production Argon2id parameters", async () => {
  const flag = process.env.IGLO_TEST_FAST_PASSWORD_HASH;
  try {
    delete process.env.IGLO_TEST_FAST_PASSWORD_HASH;
    const hash = await hashPassword("a-production-password");
    expect(hash.startsWith(production)).toBe(true);
    expect(await Bun.password.verify("a-production-password", hash)).toBe(true);
    process.env.IGLO_TEST_FAST_PASSWORD_HASH = "0";
    expect((await hashPassword("a-production-password")).startsWith(production)).toBe(true);
  } finally {
    if (flag === undefined) {
      delete process.env.IGLO_TEST_FAST_PASSWORD_HASH;
    } else {
      process.env.IGLO_TEST_FAST_PASSWORD_HASH = flag;
    }
  }
});

test("with the test flag in-process hashes use the cheap parameters and still verify", async () => {
  const hash = await hashPassword("a-test-password");
  expect(hash.startsWith(fast)).toBe(true);
  expect(await Bun.password.verify("a-test-password", hash)).toBe(true);
  expect(await Bun.password.verify("another-password", hash)).toBe(false);
});

test("the compiled executable stores a production Argon2id hash even with the test flag set", async () => {
  await ensureProductionBuild();
  const executable = resolve(import.meta.dir, "../../dist/iglo.email");
  const dataDir = mkdtempSync(join(tmpdir(), "iglo-password-cost-"));
  try {
    const child = Bun.spawn(
      [
        executable,
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--root-url",
        portZeroRootUrl,
        "--data-dir",
        dataDir,
      ],
      {
        env: {
          PATH: "",
          IGLO_EMAIL_ADMIN_USER: "cost-admin",
          IGLO_EMAIL_ADMIN_PASSWORD: "cost-admin-password",
          IGLO_TEST_FAST_PASSWORD_HASH: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await readyOnPortZero(child, 30_000);
    expect(await stopChild(child, "SIGTERM")).toBe(0);
    const db = new Database(join(dataDir, "instance.db"), { readonly: true });
    try {
      const row = db.query<{ password: string }, []>("SELECT password FROM admin_account").get();
      expect(row?.password.startsWith(production)).toBe(true);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 60_000);
