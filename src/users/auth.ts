// Adapted from listmonk internal/auth/auth.go, cmd/auth.go and cmd/init.go at 6fcd95f.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "@/clock";
import { must } from "@/invariant";
import type { Roles } from "@/roles/roles";
import type { Middleware, RequestContext } from "@/server/context";
import { HttpError } from "@/server/response";
import type { Identity, UserRow } from "@/users/models";
import { hashPassword, verifyLogin } from "@/users/password";
import type { UserStore } from "@/users/store";
import { verifyTOTP } from "@/users/totp";

export interface AuthPolicy {
  readonly instanceCookies?:
    | ((request: Request, login: UserRow | null) => Array<string>)
    | undefined;
  /** A signed-in instance administrator can open the primary project through its normal handoff. */
  readonly instanceHandoff?: ((request: Request, next: string) => string | undefined) | undefined;
  readonly sessionDurationMs: number;
  readonly loginWindowMs: number;
  readonly loginAttempts: number;
  readonly maxPeers: number;
  readonly maxHashWorkers: number;
  readonly maxHashQueue: number;
  readonly challengeCapacity: number;
  readonly challengeTtlMs: number;
  /** The address login limits count (D60); the transport peer unless a policy says otherwise. */
  readonly clientAddress?: (context: RequestContext) => string;
}

export const defaultAuthPolicy: AuthPolicy = Object.freeze({
  sessionDurationMs: 7 * 24 * 60 * 60 * 1000,
  loginWindowMs: 60_000,
  loginAttempts: 20,
  maxPeers: 4096,
  maxHashWorkers: 4,
  maxHashQueue: 32,
  challengeCapacity: 4096,
  challengeTtlMs: 300_000,
});

/** listmonk cmd/auth.go passwordResetTTL. */
const resetTtlMs = 30 * 60_000;
const resetMailIntervalMs = 5 * 60_000;

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}
export function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function cookie(request: Request, name: string): string {
  const values = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  return values.length === 1 ? must(values[0], "cookie").slice(name.length + 1) : "";
}

/** Tabs normally share a seed. Concurrent first visits each set a different one, so
 * keep each initial form's own HttpOnly binding too, until the browser signs out. */
export function loginNonces(
  name: string,
  setCookie: (name: string, value: string, httpOnly: boolean, maxAge?: number) => string,
) {
  const key = randomBytes(32);
  const valid = /^[A-Za-z0-9_-]{43}$/;
  const prefix = name + "_";
  const firstCookie = (value: string) =>
    prefix + createHash("sha256").update(value).digest("base64url");
  const field = (request: Request, seed: string) =>
    createHmac("sha256", key)
      .update(seed)
      .update(new URL(request.url).pathname)
      .digest("base64url");
  return {
    nonce(request: Request) {
      const current = cookie(request, name);
      const seed = valid.test(current) ? current : randomValue();
      const value = field(request, seed);
      const cookies = [setCookie(name, seed, true)];
      if (seed !== current) {
        cookies.push(setCookie(firstCookie(value), seed, true));
      }
      return { value, cookies };
    },
    nonceValid(request: Request, value: string): boolean {
      const seed = cookie(request, name);
      if (!valid.test(seed) || !valid.test(value)) {
        return false;
      }
      if (equal(field(request, seed), value)) {
        return true;
      }
      const first = cookie(request, firstCookie(value));
      return valid.test(first) && equal(field(request, first), value);
    },
    resetNonceCookies(request: Request): Array<string> {
      const cookies = [setCookie(name, randomValue(), true)];
      for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
        const key = pair.trim().split("=", 1)[0] ?? "";
        if (key.startsWith(prefix) && valid.test(key.slice(prefix.length))) {
          cookies.push(setCookie(key, "", true, 0));
        }
      }
      return cookies;
    },
  };
}

function parseAuthorization(header: string) {
  let pair: string;
  if (header.startsWith("token")) {
    pair = header.slice(5).replaceAll(/^ +| +$/g, "");
  } else if (header.startsWith("Basic")) {
    const encoded = header.slice(5).replaceAll(/^ +| +$/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new HttpError(
        403,
        "code=400, message=invalid Base64 value in Basic Authorization header",
        {},
        "invalid_credentials",
      );
    }
    pair = Buffer.from(encoded, "base64").toString("utf-8");
  } else {
    throw new HttpError(
      403,
      "code=400, message=unknown Authorization scheme",
      {},
      "invalid_credentials",
    );
  }
  const separator = pair.indexOf(":");
  if (separator === -1) {
    throw new HttpError(403, "code=400, message=api_key:token missing", {}, "invalid_credentials");
  }
  const user = pair.slice(0, separator),
    token = pair.slice(separator + 1);
  if (!user || !token) {
    throw new HttpError(
      403,
      "code=400, message=empty `api_key` or `token`",
      {},
      "invalid_credentials",
    );
  }
  return { user, token };
}

export class PasswordWork {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly policy: AuthPolicy) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.policy.maxHashWorkers) {
      if (this.waiting.length >= this.policy.maxHashQueue) {
        throw new HttpError(429, "Too many requests");
      }
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
      });
    } else {
      this.active++;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.active--;
      }
    }
  }
}

export async function createAuthentication(
  store: UserStore,
  roles: Roles,
  clock: Clock,
  rootUrl: string,
  policy: AuthPolicy,
  afterLoginVerification?: (username: string) => Promise<void>,
) {
  if (
    policy.sessionDurationMs < 1 ||
    policy.loginWindowMs < 1 ||
    policy.loginAttempts < 1 ||
    policy.maxPeers < 1 ||
    policy.maxHashWorkers < 1 ||
    policy.maxHashQueue < 0 ||
    policy.challengeCapacity < 1 ||
    policy.challengeTtlMs < 1
  ) {
    throw new Error("Invalid authentication policy");
  }
  const root = new URL(rootUrl);
  const work = new PasswordWork(policy);
  const dummy = await work.run(() => hashPassword(randomValue()));
  const attempts = new Map<string, { start: number; count: number }>();
  const challenges = new Map<string, { user: UserRow; expires: number; failed: number }>();
  // Only in-flight proofs have entries; completed operations leave no per-user history.
  const activeProofs = new Map<bigint, Set<{ valid: boolean }>>();
  // One live link per address, as in upstream's tmptokens; a restart drops them all.
  const resets = new Map<
    string,
    { token: string; userId: bigint; expires: number; mailed: number }
  >();
  let activeProofCount = 0;
  function beginProof(userId: bigint) {
    if (activeProofCount >= 4096) {
      throw new HttpError(429, "Too many requests");
    }
    activeProofCount++;
    const proof = { valid: true };
    let entries = activeProofs.get(userId);
    if (!entries) {
      activeProofs.set(userId, (entries = new Set()));
    }
    entries.add(proof);
    return {
      current: () => proof.valid,
      release: () => {
        entries.delete(proof);
        activeProofCount--;
        if (!entries.size) {
          activeProofs.delete(userId);
        }
      },
    };
  }
  function clearChallenges(userId: bigint) {
    for (const [token, challenge] of challenges) {
      if (challenge.user.id === userId) {
        challenges.delete(token);
      }
    }
  }
  function invalidate(userId: bigint) {
    for (const proof of activeProofs.get(userId) ?? []) {
      proof.valid = false;
    }
    clearChallenges(userId);
    for (const [email, entry] of resets) {
      if (entry.userId === userId) {
        resets.delete(email);
      }
    }
  }
  store.onIdentityMutation(invalidate);
  function challenge(token: string) {
    const value = challenges.get(token);
    if (
      value &&
      (value.expires <= clock.now().getTime() ||
        value.expires > clock.now().getTime() + policy.challengeTtlMs)
    ) {
      challenges.delete(token);
      return undefined;
    }
    return value;
  }
  function newChallenge(user: UserRow) {
    for (const key of challenges.keys()) {
      challenge(key);
    }
    clearChallenges(user.id);
    if (challenges.size >= policy.challengeCapacity) {
      throw new HttpError(429, "Too many requests");
    }
    const token = randomValue();
    challenges.set(token, {
      user,
      expires: clock.now().getTime() + policy.challengeTtlMs,
      failed: 0,
    });
    return { token };
  }
  function newSession(user: UserRow): { id: string; csrf: string; duration: number } | null {
    const id = randomValue(),
      csrf = randomValue();
    const duration = policy.sessionDurationMs;
    return store.createSession(user, id, csrf, duration) ? { id, csrf, duration } : null;
  }
  function resetEntry(email: string, token: string) {
    const entry = resets.get(email);
    if (!entry) {
      return undefined;
    }
    if (entry.expires <= clock.now().getTime()) {
      resets.delete(email);
      return undefined;
    }
    // A link goes to one mailbox: it ends if the account has since moved to another.
    if (store.byId(entry.userId)?.email !== email) {
      resets.delete(email);
      return undefined;
    }
    return equal(entry.token, token) ? entry : undefined;
  }
  function checkOrigin(request: Request): void {
    const origin = request.headers.get("origin");
    if (origin === null) {
      return;
    }
    let allowed = false;
    try {
      allowed = new URL(origin).origin === root.origin && origin === new URL(origin).origin;
    } catch {
      /* foreign */
    }
    if (!allowed) {
      throw new HttpError(403, "invalid origin");
    }
  }
  function limit(peer: string): void {
    const time = clock.now().getTime();
    for (const [key, entry] of attempts) {
      if (time - entry.start >= policy.loginWindowMs || time < entry.start) {
        attempts.delete(key);
      }
    }
    let current = attempts.get(peer);
    if (!current) {
      if (attempts.size >= policy.maxPeers) {
        throw new HttpError(429, "Too many requests", {
          "Retry-After": String(Math.ceil(policy.loginWindowMs / 1000)),
        });
      }
      current = { start: time, count: 0 };
      attempts.set(peer, current);
    }
    if (current.count >= policy.loginAttempts) {
      throw new HttpError(429, "Too many requests", {
        "Retry-After": String(Math.ceil((current.start + policy.loginWindowMs - time) / 1000)),
      });
    }
    current.count++;
  }
  function session(request: Request): Identity | null {
    const sessionId = cookie(request, "session");
    const stored = /^[A-Za-z0-9_-]{43}$/.test(sessionId) ? store.session(sessionId) : null;
    const role = stored && roles.userRole(stored.user.user_role_id);
    return stored && role
      ? { user: stored.user, role, transport: "session", sessionId, csrf: stored.csrf }
      : null;
  }
  function identity(request: Request): Identity {
    const authorization = (request.headers.get("authorization") ?? "").trim();
    if (!authorization) {
      const current = session(request);
      if (!current) {
        throw new HttpError(403, "invalid session", {}, "invalid_credentials");
      }
      return current;
    }
    const pair = parseAuthorization(authorization);
    const user = store.byName(pair.user);
    const digest = createHash("sha256").update(pair.token).digest("hex");
    const eligible =
      user?.type === "api" &&
      user.status === "enabled" &&
      /^[a-f0-9]{64}$/.test(user.password ?? "");
    const stored = eligible ? must(user?.password, "API key digest") : "0".repeat(64);
    if (!equal(digest, stored) || !eligible) {
      throw new HttpError(403, "invalid API credentials", {}, "invalid_credentials");
    }
    const role = roles.userRole(user.user_role_id);
    if (!role) {
      throw new HttpError(403, "invalid session", {}, "invalid_credentials");
    }
    return { user, role, transport: "header" };
  }
  function authorize(context: RequestContext, permission?: string): Identity {
    const principal = identity(context.request);
    if (!["GET", "HEAD", "OPTIONS"].includes(context.request.method)) {
      checkOrigin(context.request);
      if (
        principal.transport === "session" &&
        !equal(context.request.headers.get("x-csrf-token") ?? "", principal.csrf ?? "")
      ) {
        throw new HttpError(403, "invalid CSRF token");
      }
    }
    if (permission && !roles.can(principal.role, permission)) {
      throw new HttpError(403, `permission denied: ${permission}`);
    }
    return principal;
  }
  function middleware(permission?: string): Middleware {
    return (context, next) => {
      context.identity = authorize(context, permission);
      return next();
    };
  }
  const secure = root.protocol === "https:" ? "; Secure" : "";
  function setCookie(name: string, value: string, httpOnly: boolean, maxAge?: number): string {
    return `${name}=${value}; Path=/; SameSite=Lax${httpOnly ? "; HttpOnly" : ""}${secure}${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`;
  }
  return {
    middleware,
    authorize,
    session,
    instanceHandoff(request: Request, next: string): string | undefined {
      return (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("authorization")
        ? policy.instanceHandoff?.(request, next)
        : undefined;
    },
    revalidate(context: RequestContext, permission?: string): void {
      const prior = context.identity;
      if (!prior) {
        throw new Error("Authenticated identity is required");
      }
      const current = authorize(context, permission);
      if (
        current.user.id !== prior.user.id ||
        current.transport !== prior.transport ||
        current.sessionId !== prior.sessionId
      ) {
        throw new HttpError(403, "invalid session", {}, "invalid_credentials");
      }
      context.identity = current;
    },
    checkOrigin,
    limit,
    clientAddress: (context: RequestContext) =>
      policy.clientAddress?.(context) ?? context.peerAddress,
    async withIdentityProof<T>(
      id: bigint,
      work: (current: () => boolean) => Promise<T>,
    ): Promise<T> {
      const proof = beginProof(id);
      try {
        return await work(proof.current);
      } finally {
        proof.release();
      }
    },
    ...loginNonces("nonce", setCookie),
    loginCookies(
      request: Request,
      session: { id: string; csrf: string; duration: number },
    ): Array<string> {
      this.replaceSession(request);
      const cookies = this.sessionCookies(session.id, session.csrf, session.duration);
      if (policy.instanceCookies) {
        const user = store.session(session.id)?.user;
        cookies.push(...policy.instanceCookies(request, user ?? null));
      }
      return cookies;
    },
    logoutCookies(request: Request): Array<string> {
      return [...this.clearCookies(request), ...(policy.instanceCookies?.(request, null) ?? [])];
    },
    sessionCookies(id: string, csrf: string, duration: number): Array<string> {
      const age = Math.floor(duration / 1000);
      return [setCookie("session", id, true, age), setCookie("csrf", csrf, false, age)];
    },
    clearCookies(request: Request): Array<string> {
      return [
        setCookie("session", "", true, 0),
        setCookie("csrf", "", false, 0),
        ...this.resetNonceCookies(request),
      ];
    },
    async hash(password: string): Promise<string> {
      return work.run(() => hashPassword(password));
    },
    async login(
      username: string,
      password: string,
      unreadable?: (error: unknown) => void,
    ): Promise<{ id: string; csrf: string; duration: number } | { token: string } | null> {
      const user = store.byName(username);
      const candidate =
        user?.type === "user" &&
        user.status === "enabled" &&
        user.password_login !== 0n &&
        (user.twofa_type === "none" || (user.twofa_type === "totp" && !!user.twofa_key)) &&
        user.password
          ? user
          : null;
      const proof = candidate ? beginProof(candidate.id) : null;
      try {
        const valid = await work.run(() =>
          verifyLogin(password, candidate?.password ?? undefined, dummy, unreadable),
        );
        if (afterLoginVerification) {
          await afterLoginVerification(username);
        }
        if (!valid || !candidate || !proof?.current()) {
          return null;
        }
        if (candidate.twofa_type === "totp") {
          const current = store.byId(candidate.id);
          if (
            !current ||
            current.type !== "user" ||
            current.status !== "enabled" ||
            current.password_login === 0n ||
            current.username !== candidate.username ||
            current.password !== candidate.password ||
            current.twofa_type !== candidate.twofa_type ||
            current.twofa_key !== candidate.twofa_key
          ) {
            return null;
          }
          return newChallenge(current);
        }
        return newSession(candidate);
      } finally {
        proof?.release();
      }
    },
    /**
     * A normal session for one user, as a password login makes it, with no password: the handoff
     * from the instance (B140), which has already proved the admin. Null when the user cannot log in.
     */
    createSession(userId: bigint): { id: string; csrf: string; duration: number } | null {
      const user = store.byId(userId);
      return user ? newSession(user) : null;
    },
    challengeExists(token: string): boolean {
      return !!challenge(token);
    },
    verifyChallenge(
      token: string,
      code: string,
    ): { id: string; csrf: string; duration: number } | null {
      const entry = challenge(token);
      if (!entry) {
        return null;
      }
      if (!verifyTOTP(entry.user.twofa_key ?? "", code, clock.now())) {
        if (++entry.failed >= 5) {
          challenges.delete(token);
        }
        return null;
      }
      challenges.delete(token);
      return newSession(entry.user);
    },
    /** A fresh install with no users has no one to log in as until it is provisioned (D26). */
    provisioned: () => store.count() !== 0n,
    /**
     * The link to mail, or nothing when the address cannot reset a password or was just mailed.
     * A live link is mailed again rather than replaced, so a stranger who knows the address can
     * neither flood the mailbox nor retire the link its owner is about to use.
     */
    issueReset(email: string): { user: UserRow; token: string } | null {
      const user = store.byEmail(email);
      if (
        !user ||
        user.type !== "user" ||
        user.status !== "enabled" ||
        user.password_login === 0n
      ) {
        return null;
      }
      const time = clock.now().getTime();
      for (const [key, entry] of resets) {
        if (entry.expires <= time) {
          resets.delete(key);
        }
      }
      const live = resets.get(email);
      if (live?.userId === user.id) {
        if (time - live.mailed < resetMailIntervalMs) {
          return null;
        }
        live.mailed = time;
        return { user, token: live.token };
      }
      if (resets.size >= policy.challengeCapacity && !resets.has(email)) {
        return null;
      }
      const token = randomValue();
      resets.set(email, { token, userId: user.id, expires: time + resetTtlMs, mailed: time });
      return { user, token };
    },
    resetValid: (email: string, token: string): boolean => !!resetEntry(email, token),
    /**
     * Sets the password and ends every session. The link proves the mailbox, not the second
     * factor, so a TOTP user continues to a challenge (D30); upstream logs them straight in.
     */
    async resetPassword(
      email: string,
      token: string,
      password: string,
    ): Promise<{ id: string; csrf: string; duration: number } | { token: string } | null> {
      if (!resetEntry(email, token)) {
        return null;
      }
      const hash = await work.run(() => hashPassword(password));
      const entry = resetEntry(email, token);
      if (!entry) {
        return null;
      }
      resets.delete(email);
      const user = store.setPassword(entry.userId, hash);
      if (!user) {
        return null;
      }
      return user.twofa_type === "totp" ? newChallenge(user) : newSession(user);
    },
    async verifyPassword(password: string, hash: string): Promise<boolean> {
      return work.run(() => Bun.password.verify(password, hash));
    },
    endSession(context: RequestContext): void {
      if (context.identity?.sessionId) {
        store.deleteSession(context.identity.sessionId);
      }
    },
    replaceSession(request: Request): void {
      const prior = cookie(request, "session");
      if (/^[A-Za-z0-9_-]{43}$/.test(prior)) {
        store.deleteSession(prior);
      }
    },
  };
}

export type Authentication = Awaited<ReturnType<typeof createAuthentication>>;
