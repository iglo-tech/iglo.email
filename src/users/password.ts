// The password rules of every path that sets one, adapted from listmonk cmd/users.go at 6fcd95f.
import { strHasLen } from "@/server/validation";

export const validPassword = (password: string): boolean => strHasLen(password, 8, 2000);

/**
 * Test-only seam (D205): `test/preload.ts` sets IGLO_TEST_FAST_PASSWORD_HASH=1 so in-process tests
 * hash with the cheapest Argon2id parameters instead of 64 MiB and two passes per hash. A compiled
 * executable never honours it: its modules live under Bun's embedded `/$bunfs/` root, whatever the
 * environment says, so `dist/iglo.email` and every release build always hash with Bun's production
 * Argon2id defaults (m=65536, t=2, p=1). Verification reads the parameters from the stored hash, so
 * either kind of hash verifies anywhere.
 */
const testHashing = (): boolean =>
  process.env.IGLO_TEST_FAST_PASSWORD_HASH === "1" && !import.meta.path.startsWith("/$bunfs/");

export const hashPassword = (password: string): Promise<string> =>
  testHashing()
    ? Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 1024, timeCost: 1 })
    : Bun.password.hash(password, { algorithm: "argon2id" });
