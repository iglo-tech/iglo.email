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

/** What `Bun.password.verify` says of a stored hash it cannot read: that account's fault alone. */
const unreadableHash = new Set([
  "PASSWORD_INVALID_ENCODING",
  "PASSWORD_WEAK_PARAMETERS",
  "PASSWORD_UNSUPPORTED_ALGORITHM",
]);

/**
 * A login's password check. Without a `stored` hash it does the same work on `dummy`, so the answer
 * does not tell whether the account exists. A stored hash that is not Argon2id or cannot be read is
 * reported and is a wrong password to the visitor, for the same reason. Every other failure, such
 * as no memory for the hash, is the server's own and is thrown: it says nothing about the password.
 */
export async function verifyLogin(
  password: string,
  stored: string | undefined,
  dummy: string,
  report?: (error: unknown) => void,
): Promise<boolean> {
  if (stored === undefined) {
    await Bun.password.verify(password, dummy);
    return false;
  }
  if (!stored.startsWith("$argon2id$")) {
    report?.(new Error("A stored password hash is not Argon2id"));
    await Bun.password.verify(password, dummy);
    return false;
  }
  try {
    return await Bun.password.verify(password, stored);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (!unreadableHash.has(code)) {
      throw error;
    }
    report?.(error);
    await Bun.password.verify(password, dummy);
    return false;
  }
}
