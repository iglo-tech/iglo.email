// Minimal loopback SMTP sink for in-process tests; never a real server.
import { createServer } from "node:net";
import type { Socket } from "node:net";
import type { Clock } from "@/clock";

export interface Captured {
  from: string;
  to: Array<string>;
  data: string;
  at?: number;
}
/**
 * `pauseMs` stops reading after each chunk: an SMTP server on a slow link. `discardData` keeps
 * no message text, so a memory measurement does not count the sink's own copy (B26). `hold` keeps a
 * matching message's final reply back, with its connection open, until `release()`: a send in SMTP
 * flight for as long as a test needs. `reply` answers a message as a certain server would, and
 * `reject` a recipient: true for the usual refusal, or the reply itself.
 */
export async function startSink(
  options: {
    reject?: ((to: string) => boolean | string) | undefined;
    pauseMs?: number | undefined;
    discardData?: boolean | undefined;
    clock?: Clock | undefined;
    hold?: ((to: Array<string>) => boolean) | undefined;
    /** The final reply to a message; null closes the connection instead, after the whole message. */
    reply?: ((message: Captured) => string | null) | undefined;
    /** Answers a command itself, `CONN` for the greeting; undefined leaves the usual answer. */
    answer?: ((verb: string) => string | undefined) | undefined;
  } = {},
) {
  const messages: Array<Captured> = [];
  const sockets = new Set<Socket>();
  const held: Array<{ message: Captured; socket: Socket; answered: () => void }> = [];
  const cut: Array<string> = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    // The sender of a message from its MAIL command to the final reply.
    let talking: string | undefined;
    socket.on("close", () => {
      sockets.delete(socket);
      if (talking !== undefined) {
        cut.push(talking);
      }
    });
    socket.setEncoding("latin1");
    let buffer = "";
    let data: Array<string> | null = null;
    let current: Captured = { from: "", to: [], data: "" };
    socket.write(`${options.answer?.("CONN") ?? "220 sink.test ESMTP"}\r\n`);
    socket.on("data", (chunk: string) => {
      if (options.pauseMs) {
        socket.pause();
        setTimeout(() => socket.resume(), options.pauseMs);
      }
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (data) {
          if (line === ".") {
            current.data = options.discardData ? "" : data.join("\r\n");
            current.at = options.clock ? options.clock.now().getTime() : Date.now();
            data = null;
            if (options.hold?.(current.to)) {
              held.push({ message: current, socket, answered: () => (talking = undefined) });
            } else {
              messages.push(current);
              const reply = options.reply ? options.reply(current) : "250 queued";
              if (reply === null) {
                socket.destroy();
              } else {
                socket.write(`${reply}\r\n`);
                talking = undefined;
              }
            }
            current = { from: "", to: [], data: "" };
          } else if (!options.discardData) {
            data.push(line.startsWith("..") ? line.slice(1) : line);
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        const answer = options.answer?.(verb);
        if (answer) {
          socket.write(`${answer}\r\n`);
        } else if (verb === "EHLO") {
          socket.write("250-sink.test\r\n250 8BITMIME\r\n");
        } else if (verb === "HELO") {
          socket.write("250 sink.test\r\n");
        } else if (verb === "MAIL") {
          current.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          talking = current.from;
          socket.write("250 ok\r\n");
        } else if (verb === "RCPT") {
          const to = /<([^>]*)>/.exec(line)?.[1] ?? "";
          const refusal = options.reject?.(to);
          if (refusal) {
            socket.write(`${refusal === true ? "550 no such user" : refusal}\r\n`);
          } else {
            current.to.push(to);
            socket.write("250 ok\r\n");
          }
        } else if (verb === "DATA") {
          data = [];
          socket.write("354 go\r\n");
        } else if (verb === "RSET") {
          talking = undefined;
          socket.write("250 ok\r\n");
        } else if (verb === "NOOP") {
          socket.write("250 ok\r\n");
        } else if (verb === "QUIT") {
          talking = undefined;
          socket.end("221 bye\r\n");
        } else {
          socket.write("502 unsupported\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing sink address");
  }
  return {
    port: address.port,
    messages,
    /** Connections still open. */
    open: () => sockets.size,
    /**
     * The sender of every message whose connection ended after its MAIL command and before its final
     * reply. A connection that never named one is not here.
     */
    cut,
    /** Held messages whose connection is still open: none was cut. */
    heldOpen: () => held.filter((entry) => sockets.has(entry.socket)).length,
    /**
     * Answers every held message: it is accepted now, joins `messages` and is returned. A sender
     * that is gone by then never learns of it.
     */
    release() {
      return held.splice(0).map(({ message, socket, answered }) => {
        messages.push(message);
        answered();
        socket.write("250 queued\r\n");
        return message;
      });
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/** Greets and then never answers. */
export async function startStalledSink() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.write("220 stalled.test ESMTP\r\n");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing sink address");
  }
  return {
    port: address.port,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
