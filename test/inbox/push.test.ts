import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { instanceMigrations, runMigrations } from "@/db/migrations";
import { writeTransaction } from "@/db/transaction";
import { enqueuePush } from "@/push/store";
import { TestClock } from "@/test/server/fixture";

test("push fanout rolls back with intake and a replay queues only once per device", () => {
  const db = new Database(":memory:", { safeIntegers: true, strict: true });
  const clock = new TestClock();
  try {
    runMigrations(db, tmpdir(), clock, instanceMigrations);
    for (const id of ["one", "two"]) {
      db.run(
        "INSERT INTO push_subscriptions(uuid,endpoint,p256dh,auth,label,created_at) VALUES(?,?,'fixture','fixture','device',?)",
        [crypto.randomUUID(), "https://example.org/" + id, clock.now().toISOString()],
      );
    }
    const payload = {
      id: crypto.randomUUID(),
      title: "Test",
      body: "Text",
      url: "/_/inbox/",
      tag: crypto.randomUUID(),
      badge: 1,
    };
    const queue = () => enqueuePush(db, "main", payload, clock.now());
    expect(queue).toThrow();
    expect(() =>
      writeTransaction(db, () => {
        queue();
        throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    expect(writeTransaction(db, queue)).toBe(2);
    expect(writeTransaction(db, queue)).toBe(0);
  } finally {
    db.close();
  }
});
