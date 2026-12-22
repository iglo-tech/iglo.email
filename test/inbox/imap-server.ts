import { createServer } from "node:tls";
import type { TLSSocket } from "node:tls";
import { join } from "node:path";
import { readFileSync } from "node:fs";

export function certificate(dir: string) {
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
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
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
    gmail: false,
    drop: 0,
    omitOnce: 0,
    omitAlways: 0,
    offset: 0,
    hold: 0,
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
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.write("* OK ready\r\n");
      let buffer = "",
        folder = "INBOX";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let end = buffer.indexOf("\r\n");
        while (end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf("\r\n");
          const [tag, command, arg, range] = line.split(" ");
          let reply = "";
          const box = boxes[folder]!;
          switch (command) {
            case "CAPABILITY":
              reply =
                "* CAPABILITY IMAP4rev1" +
                (state.specialUse ? " SPECIAL-USE" : "") +
                (state.gmail ? " X-GM-EXT-1" : "") +
                "\r\n";
              break;
            case "LOGIN":
              if (!line.includes("fixture-secret")) {
                socket.write(tag + " NO " + line + "\r\n");
                continue;
              }
              break;
            case "LIST":
              if (line.endsWith(' ""')) {
                reply = '* LIST (\\Noselect) "/" ""\r\n';
                break;
              }
              for (const [name, b] of Object.entries(boxes)) {
                reply += "* LIST (" + (state.specialUse ? b.flag : "") + ') "/" "' + name + '"\r\n';
              }
              break;
            case "LSUB":
              break;
            case "EXAMINE": {
              folder = line.slice(line.indexOf("EXAMINE ") + 8).replaceAll('"', "");
              state.examined.push(folder);
              reply = "* " + boxes[folder]!.count + " EXISTS\r\n* OK [UIDVALIDITY 1] valid\r\n";
              break;
            }
            case "FETCH": {
              const [start, last] = arg!.split(":").map(Number);
              for (let i = start!; i <= (last ?? start!); i++) {
                if (i === state.omitOnce) {
                  state.omitOnce = 0;
                  continue;
                }
                if (i === state.omitAlways) {
                  continue;
                }
                const metadata = box.metadata?.(i) ?? "";
                if (
                  metadata &&
                  (!line.includes("X-GM-MSGID") ||
                    (metadata.includes("X-GM-LABELS") && !line.includes("X-GM-LABELS")) ||
                    (metadata.includes("FLAGS") && !line.includes("FLAGS")))
                ) {
                  throw new Error("Missing metadata request");
                }
                reply += "* " + i + " FETCH (UID " + (i + state.offset) + metadata + ")\r\n";
              }
              break;
            }
            case "UID": {
              if (arg === "SEARCH") {
                reply = "* SEARCH " + (Number(range) + state.offset) + "\r\n";
                break;
              }
              const uid = Number(range);
              state.fetched.push(uid);
              if (state.hold === uid) {
                continue;
              }
              if (state.drop === uid) {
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
                String.raw` FLAGS (\Seen \Flagged) INTERNALDATE "02-Jan-2021 12:00:00 +0000" BODY[]<0> {` +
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
