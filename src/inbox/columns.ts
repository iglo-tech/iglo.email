import type { Address, FilterHit, RefusedRecipient } from "@/inbox/types";

function list(json: string): Array<unknown> {
  const values: unknown = JSON.parse(json);
  if (!Array.isArray(values)) {
    throw new Error("Invalid inbox list");
  }
  return values;
}
function object(value: unknown): value is {
  address?: unknown;
  name?: unknown;
  reason?: unknown;
  rule?: unknown;
  mode?: unknown;
  action?: unknown;
  at?: unknown;
  spam?: unknown;
  virus?: unknown;
  spf?: unknown;
  dkim?: unknown;
  dmarc?: unknown;
  policy?: unknown;
} {
  return !!value && typeof value === "object";
}
export function addresses(json: string): Array<Address> {
  return list(json).map((value) => {
    if (!object(value) || typeof value.name !== "string" || typeof value.address !== "string") {
      throw new Error("Invalid inbox address");
    }
    return { name: value.name, address: value.address };
  });
}
export function refused(json: string): Array<RefusedRecipient> {
  return list(json).map((value) => {
    if (!object(value) || typeof value.reason !== "string" || typeof value.address !== "string") {
      throw new Error("Invalid refused recipient");
    }
    return { reason: value.reason, address: value.address };
  });
}
export function references(json: string) {
  return list(json).filter((value): value is string => typeof value === "string");
}
export function filterHits(json: string): Array<FilterHit> {
  return list(json).map((value) => {
    if (!object(value)) {
      throw new Error("Invalid filter hit");
    }
    const { rule, mode, action, reason, at } = value;
    if (
      typeof rule !== "string" ||
      typeof reason !== "string" ||
      typeof at !== "string" ||
      (mode !== "shadow" && mode !== "enforce") ||
      (action !== "spam" && action !== "archive-no-push")
    ) {
      throw new Error("Invalid filter hit");
    }
    return { rule, mode, action, reason, at };
  });
}
export function verdicts(json: string) {
  const value: unknown = JSON.parse(json);
  if (!object(value)) {
    throw new Error("Invalid inbox verdicts");
  }
  return value;
}
