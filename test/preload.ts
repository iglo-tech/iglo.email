// Loaded by bunfig.toml before every test file. Makes sure `dist/assets` and `dist/iglo.email` are
// built from the current sources before the file imports the generated asset manifest, so a single
// file, a directory and a bare `bun test --parallel=N` run all find complete assets. It builds only
// when the build is missing or out of date, and never under another run (test/production-build.ts).
// `bun run test` has already checked and sets IGLO_TEST_PREBUILT, which makes this a no-op.
//
// It also turns on the test-only password hashing seam (D205, src/users/password.ts): in-process
// code hashes with Argon2id m=1024,t=1 instead of the production m=65536,t=2. The compiled
// executable ignores the flag; test/users/password-cost.test.ts checks both.
//
// And it sets the last-resort time limit of every test that sets none (scripts/test.ts).
import { setDefaultTimeout } from "bun:test";
import { TEST_TIMEOUT_MS } from "@/../scripts/test";
import { ensureProductionBuild } from "@/test/production-build";

process.env.IGLO_TEST_FAST_PASSWORD_HASH = "1";
setDefaultTimeout(TEST_TIMEOUT_MS);
await ensureProductionBuild();
