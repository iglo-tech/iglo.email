import { expect, test } from "bun:test";
import { labelFiles, newFileId } from "@/web/inbox/lib/files";

const at = (hour: number) => newFileId(new Date(2026, 0, 5, hour, 7, 8).getTime());

test("files of one name are told apart by size, and by the time they were added", () => {
  const [early, late, big, other, forwarded] = [at(9), at(11), at(12), at(9), crypto.randomUUID()];
  const labels = labelFiles([
    { id: early, name: "total.csv", size: 10 },
    { id: late, name: "total.csv", size: 10 },
    { id: big, name: "total.csv", size: 2048 },
    { id: other, name: "plan.txt", size: 10 },
    { id: forwarded, name: "total.csv", size: 10 },
  ]);
  expect(labels.get(early)?.title).toMatch(/^total\.csv \(10 B, added 0?9:07:08.*\)$/);
  expect(labels.get(late)?.title).toMatch(/^total\.csv \(10 B, added 11:07:08.*\)$/);
  expect(labels.get(big)?.title).toBe("total.csv (2 KB)");
  expect(labels.get(other)).toEqual({ detail: "10 B", title: "plan.txt", isUnique: true });
  expect(labels.get(forwarded)?.title).toBe("total.csv (10 B)");
  expect([...labels.values()].every((label) => label.isUnique)).toBe(true);
});

test("files nothing tells apart are known to be alike", () => {
  const file = { name: "total.csv", size: 10 };
  const labels = labelFiles([
    { id: crypto.randomUUID(), ...file },
    { id: crypto.randomUUID(), ...file },
  ]);
  expect([...labels.values()].map((label) => label.isUnique)).toEqual([false, false]);
});

test("a file's id is a lowercase uuid", () => {
  expect(newFileId()).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});
