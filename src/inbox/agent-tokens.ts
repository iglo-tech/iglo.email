// The tokens of the inbox's MCP endpoint (D221). They are rows of nothing else: no session, no API
// user, no project knows them, so they open that endpoint and no other route.
//
// Kept like the restore hold (settings/hold.ts): one `settings` row of instance.db that `defaults`
// does not name, so no settings route shows or writes it. Only a token's SHA-256 is stored; the token
// itself is 256 random bits, so the hash needs no salt and no slow function.
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Clock } from "@/clock";
import { writeTransaction } from "@/db/transaction";
import { plain } from "@/inbox/mime";
import type { AgentToken, AgentTokenCreated } from "@/inbox/types";
import { HttpError } from "@/server/response";
import { parseStoredJson } from "@/settings/json";
import { storedValue, writeStoredValue } from "@/settings/stored";

const KEY = "inbox.agent_tokens";
const PREFIX = "iglo_inbox_";
const MAX_NAME = 100;
/** `last_used_at` is for telling a forgotten token from a used one, so it need not cost each call a write. */
const USED_EVERY_MS = 60 * 60 * 1000;

interface Row extends AgentToken {
  readonly hash: string;
}

const isRow = (value: unknown): value is Row =>
  !!value &&
  typeof value === "object" &&
  "uuid" in value &&
  "hash" in value &&
  typeof value.uuid === "string" &&
  typeof value.hash === "string";

const digest = (token: string) => Bun.SHA256.hash(token, "hex");

export class AgentTokens {
  constructor(
    private db: Database,
    private clock: Clock,
  ) {}

  private rows(): Array<Row> {
    const stored = storedValue(this.db, KEY);
    const value: unknown = stored === null ? [] : parseStoredJson(stored);
    return Array.isArray(value) ? value.filter(isRow) : [];
  }
  private change(next: (rows: Array<Row>) => Array<Row>) {
    writeTransaction(this.db, () => writeStoredValue(this.db, KEY, next(this.rows())));
  }

  /** Newest first. */
  list(): Array<AgentToken> {
    return this.rows()
      .map(({ uuid, name, created_at, last_used_at }) => ({ uuid, name, created_at, last_used_at }))
      .toReversed();
  }
  /** The only time the token itself is known. */
  create(input: unknown): AgentTokenCreated {
    const name = typeof input === "string" ? plain(input).trim() : "";
    if (!name || name.length > MAX_NAME) {
      throw new HttpError(400, `Give the token a name of up to ${MAX_NAME} characters.`);
    }
    const token = PREFIX + randomBytes(32).toString("base64url");
    const created: AgentToken = {
      uuid: crypto.randomUUID(),
      name,
      created_at: this.clock.now().toISOString(),
      last_used_at: null,
    };
    this.change((rows) => [...rows, { ...created, hash: digest(token) }]);
    return { ...created, token };
  }
  /** Ends the token at once, also for a call it already began. */
  revoke(uuid: string): void {
    this.change((rows) => rows.filter((row) => row.uuid !== uuid));
  }

  /** The check a request repeats while it runs. 401 unless it carries a token that is still valid. */
  authorize(request: Request): () => void {
    const [, token = ""] =
      /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "") ?? [];
    const hash = digest(token);
    const find = () => {
      const row = this.rows().find((item) => item.hash === hash);
      if (!row) {
        throw new HttpError(
          401,
          "A valid inbox token is needed.",
          { "WWW-Authenticate": 'Bearer realm="iglo.email inbox"' },
          "invalid_credentials",
        );
      }
      return row;
    };
    const { uuid, last_used_at } = find();
    const now = this.clock.now();
    if (!last_used_at || now.getTime() - Date.parse(last_used_at) >= USED_EVERY_MS) {
      this.change((rows) =>
        rows.map((row) => (row.uuid === uuid ? { ...row, last_used_at: now.toISOString() } : row)),
      );
    }
    return () => void find();
  }
}
