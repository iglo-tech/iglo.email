import { expect, test } from "bun:test";
import { finalExtension } from "@/inbox/dangerous-attachments";
import { senderIdentity } from "@/inbox/mime";

test("a sender is one identity however the address is spelled", () => {
  for (const spelling of ["Spam@Example.test", '"spam"@example.test', "spam@example.test. ."]) {
    expect(senderIdentity(spelling), spelling).toEqual({
      address: "spam@example.test",
      domain: "example.test",
    });
  }
});

test("a long run of dots and spaces in hostile mail costs linear time", () => {
  const run = ". ".repeat(200_000);
  const started = process.cpuUsage();
  senderIdentity(`a@${run}x`);
  expect(finalExtension(`invoice${run}x`)).toBe(" x");
  expect(finalExtension(`invoice.exe${run}`)).toBe("exe");
  // Backtracking takes tens of seconds here.
  expect(process.cpuUsage(started).user / 1e6).toBeLessThan(3);
});
