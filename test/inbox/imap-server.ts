import { createServer } from "node:tls";
import type { TLSSocket } from "node:tls";
import { join } from "node:path";
import { readFileSync } from "node:fs";

/** `names` are the certificate's further subject names, such as `DNS:mail.example.com`. */
export function certificate(dir: string, names: ReadonlyArray<string> = []) {
  const key = join(dir, "key.pem"),
    cert = join(dir, "cert.pem");
  const result = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=" + ["DNS:localhost", "IP:127.0.0.1", ...names].join(","),
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  if (result.exitCode) {
    throw new Error("Cannot issue test certificate");
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

export async function imapServer(
  dir: string,
  boxes: Record<
    string,
    {
      flag: string;
      count: number;
      message: (uid: number) => Buffer;
      metadata?: (uid: number) => string;
    }
  >,
) {
  const sockets = new Set<TLSSocket>();
  const state = {
    specialUse: true,
    delimiter: "/",
    gmail: false,
    expunge: 0,
    drop: 0,
    alwaysDrop: 0,
    limit: 0,
    brokenListing: 0,
    rangeFailure: "",
    dropListing: "",
    closeCommand: (_n: number): boolean => false,
    openFailure: (_folder: string): string => "",
    failure: (_folder: string, _uid: number, _listing: boolean): string => "",
    refused: Array<number>(),
    disconnect: 0,
    bye: false,
    uidNext: 0,
    generic: false,
    loginLimit: "",
    refuse: "",
    unsolicited: false,
    validity: 1,
    unseen: false,

    missingSearch: 0,
    searchLimit: 0,
    expungeBeforeSearch: false,
    omitOnce: 0,
    omitAlways: 0,
    offset: 0,
    hold: 0,
    partial: false,
    closed: 0,
    connections: 0,
    examined: Array<string>(),
    fetched: Array<number>(),
  };
  const server = createServer(
    { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) },
    (socket) => {
      sockets.add(socket);
      socket.setNoDelay(true);
      state.connections++;
      socket.on("close", () => {
        state.closed++;
        sockets.delete(socket);
      });
      socket.on("error", () => {});
      socket.write("* OK ready\r\n");
      let commands = 0;
      let buffer = "",
        folder = "INBOX";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let end = buffer.indexOf("\r\n");
        while (end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf("\r\n");
          const [tag, command, arg, range, criteria] = line.split(" ");
          if (state.closeCommand(++commands)) {
            socket.destroy();
            return;
          }
          const metadataByUid = command === "UID" && arg === "FETCH" && !line.includes("BODY");

          let reply = "";
          const box = boxes[folder]!;
          if (
            folder === state.dropListing &&
            (command === "FETCH" || (command === "UID" && arg === "SEARCH"))
          ) {
            socket.destroy();
            return;
          }
          switch (metadataByUid ? "FETCH" : command) {
            case "CAPABILITY":
              reply =
                "* CAPABILITY IMAP4rev1" +
                (state.specialUse ? " SPECIAL-USE" : "") +
                (state.gmail ? " X-GM-EXT-1" : "") +
                "\r\n";
              break;
            case "LOGIN":
              if (state.loginLimit) {
                socket.write(tag + " NO " + state.loginLimit + "\r\n");
                continue;
              }
              if (!line.includes("fixture-secret")) {
                socket.write(tag + " NO " + line + "\r\n");
                continue;
              }
              break;
            case "LIST":
              if (line.endsWith(' ""')) {
                reply = String.raw`* LIST (\Noselect) "` + state.delimiter + '" ""\r\n';
                break;
              }
              for (const [name, b] of Object.entries(boxes)) {
                reply +=
                  "* LIST (" +
                  (state.specialUse ? b.flag : "") +
                  ') "' +
                  state.delimiter +
                  '" "' +
                  name +
                  '"\r\n';
              }
              break;
            case "LSUB":
              break;
            case "EXAMINE": {
              folder = line.slice(line.indexOf("EXAMINE ") + 8).replaceAll('"', "");
              state.examined.push(folder);
              const fault = state.openFailure(folder);
              if (fault === "drop") {
                socket.destroy();
                return;
              }
              if (fault === "stall") {
                continue;
              }
              if (state.refuse === folder || fault) {
                socket.write(tag + " NO denied\r\n");
                continue;
              }
              reply =
                "* " +
                boxes[folder]!.count +
                " EXISTS\r\n* OK [UIDVALIDITY " +
                state.validity +
                "] valid\r\n" +
                (state.uidNext ? "* OK [UIDNEXT " + state.uidNext + "] next\r\n" : "");
              break;
            }
            case "FETCH": {
              const [a, b] = (metadataByUid ? range! : arg!).split(":").map(Number);
              const start = metadataByUid ? Math.max(1, a! - state.offset) : a!;
              const last =
                metadataByUid && b !== undefined ? Math.min(box.count, b - state.offset) : b;
              if (
                start > box.count ||
                (last ?? start) < start ||
                (metadataByUid && a! <= state.offset && !b)
              ) {
                break;
              }

              const fault =
                (last !== undefined && state.rangeFailure) ||
                Array.from({ length: (last ?? start) - start + 1 }, (_, i) =>
                  state.failure(folder, start + i, true),
                ).find(Boolean);
              if (fault === "stall") {
                continue;
              }
              if (fault) {
                if (fault === "drop") {
                  socket.destroy();
                  return;
                }
                socket.write(tag + " " + fault + "\r\n");
                continue;
              }
              if (state.brokenListing >= start && state.brokenListing <= (last ?? start)) {
                socket.write(tag + " NO [SERVERBUG] listing\r\n");
                continue;
              }
              for (let i = start; i <= (last ?? start); i++) {
                if (i === state.omitOnce) {
                  state.omitOnce = 0;
                  continue;
                }
                if (i === state.omitAlways) {
                  continue;
                }
                const raw = box.metadata?.(i) ?? "";
                const metadata = line.includes("X-GM-LABELS")
                  ? raw
                  : raw.replace(/ X-GM-LABELS \([^)]*\)/, "");
                if (
                  metadata &&
                  ((metadata.includes("X-GM-MSGID") && !line.includes("X-GM-MSGID")) ||
                    (metadata.includes("FLAGS") && !line.includes("FLAGS")))
                ) {
                  throw new Error("Missing metadata request");
                }
                reply += "* " + i + " FETCH (UID " + (i + state.offset) + metadata + ")\r\n";
              }
              if (state.unsolicited) {
                reply += "* 600 FETCH (UID 600 FLAGS ())\r\n* 1 FETCH (FLAGS ())\r\n";
              }
              break;
            }
            case "UID": {
              if (arg === "SEARCH") {
                if (state.generic) {
                  socket.write(tag + " NO refused\r\n");
                  continue;
                }
                const byUid = range === "UID";
                if (byUid && state.expungeBeforeSearch) {
                  state.expungeBeforeSearch = false;
                  box.count--;
                  state.offset++;
                  socket.write("* 1 EXPUNGE\r\n");
                  continue;
                }
                const [a, b] = (byUid ? criteria! : range!).split(":").map(Number);
                const first = byUid ? Math.max(1, a! - state.offset) : a!;
                const last = byUid ? Math.min(box.count, (b ?? a!) - state.offset) : b;
                reply =
                  "* SEARCH " +
                  Array.from(
                    { length: (last ?? first) - first + 1 },
                    (_, i) => i + first + state.offset,
                  )
                    .filter((uid) => !byUid || uid !== state.missingSearch)
                    .slice(0, state.searchLimit || undefined)
                    .join(" ") +
                  "\r\n";
                if (
                  state.searchLimit &&
                  last !== undefined &&
                  last - first + 1 > state.searchLimit
                ) {
                  socket.write(
                    reply +
                      tag +
                      " OK [MESSAGELIMIT " +
                      state.searchLimit +
                      " " +
                      (first + state.searchLimit - 1 + state.offset) +
                      "] capped\r\n",
                  );
                  continue;
                }
                break;
              }
              const uid = Number(range);
              state.fetched.push(uid);
              const fault = state.failure(folder, uid, false);
              if (fault === "stall") {
                continue;
              }
              if (fault) {
                if (fault === "drop") {
                  socket.destroy();
                  return;
                }
                socket.write(tag + " " + fault + "\r\n");
                continue;
              }
              if (state.disconnect && uid >= state.disconnect) {
                if (state.bye) {
                  socket.end("* BYE [UNAVAILABLE] Account exceeded limits\r\n");
                } else {
                  socket.destroy();
                }
                return;
              }
              if (state.refused.includes(uid) && folder !== "All Mail") {
                socket.write(tag + " NO [SERVERBUG] refused\r\n");
                continue;
              }
              if (state.limit && uid >= state.limit) {
                socket.write(tag + (state.generic ? " NO refused" : " NO [LIMIT] quota") + "\r\n");
                continue;
              }
              if (state.expunge === uid) {
                state.expunge = 0;
                box.count--;
                socket.write("* " + uid + " EXPUNGE\r\n");
                continue;
              }
              if (state.hold === uid) {
                if (state.partial) {
                  socket.write("* 1 FETCH (UID 1 BODY[]<0> {100}\r\nslow");
                }
                continue;
              }
              if (state.drop === uid || state.alwaysDrop === uid) {
                state.drop = 0;
                socket.destroy();
                return;
              }
              const body = box.message(uid);
              const header =
                "* " +
                (uid - state.offset) +
                " FETCH (UID " +
                uid +
                (line.includes("X-GM-LABELS")
                  ? (box.metadata?.(uid - state.offset).match(/ X-GM-LABELS \([^)]*\)/)?.[0] ?? "")
                  : "") +
                (state.unseen ? " FLAGS ()" : String.raw` FLAGS (\Seen \Flagged)`) +
                String.raw` INTERNALDATE "02-Jan-2021 12:00:00 +0000" BODY[]<0> {` +
                body.length +
                "}\r\n";
              socket.write(
                Buffer.concat([
                  Buffer.from(header),
                  body,
                  Buffer.from(")\r\n" + tag + " OK done\r\n"),
                ]),
              );
              continue;
            }
            default:
              socket.write(tag + " BAD unsupported\r\n");
              continue;
          }
          socket.write(reply + tag + " OK done\r\n");
        }
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error();
  }
  return {
    port: address.port,
    state,
    close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}
