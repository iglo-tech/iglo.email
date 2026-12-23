// The internet as the compiled executable sees it in a test. It has no switch for another S3, SNS
// or push address, so it runs with its production checks and reaches the outside through HTTPS_PROXY:
// this loopback proxy opens a tunnel for the given hosts alone, ends TLS with a certificate issued
// here (trusted through NODE_EXTRA_CA_CERTS) and refuses, and records, every other destination.
import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { must } from "@/invariant";
import { certificate } from "@/test/inbox/imap-server";
import { asBody } from "@/test/read-body";

export type Site = (request: Request) => Response | Promise<Response>;

const isAddress = (host: string) => /^[\d.]+$/.test(host);

/** Leaves the certificate (`cert.pem`, `key.pem`), also valid for 127.0.0.1, in `directory`. */
export async function startInternet(directory: string, sites: Readonly<Record<string, Site>>) {
  const hosts = Object.keys(sites);
  const tls = certificate(
    directory,
    hosts.map((host) => (isAddress(host) ? "IP:" : "DNS:") + host),
  );
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls,
    fetch: (request) =>
      (sites[new URL(request.url).hostname] ?? (() => new Response(null, { status: 421 })))(
        request,
      ),
  });
  const port = must(server.port, "TLS port");
  const refused: Array<string> = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  };
  const proxy = createServer((client) => {
    track(client);
    client.once("data", (chunk) => {
      const line = chunk.toString("latin1").split("\r\n")[0] ?? "";
      if (!hosts.some((host) => line === `CONNECT ${host}:443 HTTP/1.1`)) {
        refused.push(line);
        client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        return;
      }
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      track(upstream);
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
  });
  await new Promise<void>((resolve) => {
    proxy.listen(0, "127.0.0.1", resolve);
  });
  return {
    /** Added to the compiled process's environment. */
    environment: {
      HTTPS_PROXY: `http://127.0.0.1:${asBody<AddressInfo>(proxy.address()).port}`,
      NO_PROXY: "127.0.0.1,localhost",
      NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
    },
    /** The request lines the proxy turned away. */
    refused,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
      });
      await server.stop(true);
    },
  };
}
