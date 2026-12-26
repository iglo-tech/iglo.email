// How many connections this host has open to a port, as the kernel sees them. The mail server's own
// count lags behind: it can accept a new connection before it has read that an old one is closed.
import { readFileSync } from "node:fs";

/** TCP_ESTABLISHED and TCP_SYN_SENT: one that its client has closed is in neither. */
const OPEN = new Set(["01", "02"]);

/** Connections to `port` on 127.0.0.1 that their client has opened and not closed. Linux only. */
export function connectionsTo(port: number): number {
  const remote = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return readFileSync("/proc/net/tcp", "utf-8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[2] === remote && OPEN.has(fields[3] ?? "")).length;
}
