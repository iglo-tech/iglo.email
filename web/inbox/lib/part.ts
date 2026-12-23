import { lazy } from "react";
import type { ComponentType } from "react";

/** A part of the app didn't load: a release took it away, or there is no connection. */
const MISSING = "MissingPart";

export const isMissingPart = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "name" in error && error.name === MISSING;

/** A part that loads when it is first shown. */
export const part = <Props extends object>(load: () => Promise<ComponentType<Props>>) =>
  lazy(async () => ({
    default: await load().catch((error: unknown) => {
      const missing = new Error("A part of the app didn't load", { cause: error });
      missing.name = MISSING;
      throw missing;
    }),
  }));
