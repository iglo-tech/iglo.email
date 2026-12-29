// How many connections this host has open to a port, as the kernel sees them. The mail server's own
// count lags behind: it can accept a new connection before it has read that an old one is closed.
import { readFileSync } from "node:fs";

/** TCP_ESTABLISHED and TCP_SYN_SENT: one that its client has closed is in neither. */
const OPEN = new Set(["01", "02"]);

/** Connections to `port` on 127.0.0.1 that their client has opened and not closed. Linux only. */
export function connectionsTo(port: number): number {
  const remote = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  // Deduplicate by local address:port: Linux /proc/net/tcp seq_file can emit a row twice across
  // read chunks under concurrent socket churn.
  const local = new Set<string>();
  for (const line of readFileSync("/proc/net/tcp", "utf-8").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[2] === remote && OPEN.has(fields[3] ?? "") && fields[1]) {
      local.add(fields[1]);
    }
  }
  return local.size;
}
