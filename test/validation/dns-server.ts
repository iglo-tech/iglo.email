// B186 (D206): a loopback DNS server for the address validation tests, so no test reaches a real
// resolver. It answers MX, A and AAAA questions from a fixed zone table over UDP.

/** What a name answers: MX exchanges, A addresses, or an error code. */
export interface Zone {
  mx?: Array<string>;
  a?: Array<string>;
  /** 3: NXDOMAIN. 2: SERVFAIL (a transient failure). */
  rcode?: number;
  /** Never answered, as a zone whose nameserver is down. */
  silent?: boolean;
}

const TYPE_A = 1;
const TYPE_MX = 15;
const TYPE_AAAA = 28;

function encodeName(name: string): Buffer {
  const parts = name === "." || name === "" ? [] : name.replace(/\.$/, "").split(".");
  return Buffer.concat([
    ...parts.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);
}

function answer(type: number, rdata: Buffer): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0xc0_0c, 0); // the question's name
  head.writeUInt16BE(type, 2);
  head.writeUInt16BE(1, 4); // IN
  head.writeUInt32BE(60, 6);
  head.writeUInt16BE(rdata.length, 10);
  return Buffer.concat([head, rdata]);
}

/** The reply to one query, or null for a packet that is not one. */
export function reply(query: Buffer, zones: ReadonlyMap<string, Zone>): Buffer | null {
  if (query.length < 17) {
    return null;
  }
  let offset = 12;
  const labels: Array<string> = [];
  while (offset < query.length) {
    const length = query[offset] ?? 0;
    offset++;
    if (length === 0) {
      break;
    }
    labels.push(query.subarray(offset, offset + length).toString());
    offset += length;
  }
  const type = query.readUInt16BE(offset);
  const question = query.subarray(12, offset + 4);
  const zone = zones.get(labels.join(".").toLowerCase());
  if (zone?.silent) {
    return null;
  }
  const answers: Array<Buffer> = [];
  let rcode = zone ? (zone.rcode ?? 0) : 3;
  if (zone && rcode === 0) {
    if (type === TYPE_MX) {
      for (const [index, exchange] of (zone.mx ?? []).entries()) {
        const preference = Buffer.alloc(2);
        preference.writeUInt16BE(10 + index, 0);
        answers.push(answer(TYPE_MX, Buffer.concat([preference, encodeName(exchange)])));
      }
    } else if (type === TYPE_A) {
      for (const address of zone.a ?? []) {
        answers.push(answer(TYPE_A, Buffer.from(address.split(".").map(Number))));
      }
    } else if (type !== TYPE_AAAA) {
      rcode = 4;
    }
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.readUInt16BE(0), 0);
  header.writeUInt16BE(0x81_80 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  return Buffer.concat([header, question, ...answers]);
}

/** A DNS server on a loopback port; `queries` counts the questions per name. */
export async function startDnsServer(zones: ReadonlyMap<string, Zone>) {
  const queries = new Map<string, number>();
  const socket = await Bun.udpSocket({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(sock, data, port, address) {
        const query = Buffer.from(data);
        const out = reply(query, zones);
        if (out) {
          const name = query.subarray(13, 13 + (query[12] ?? 0)).toString();
          queries.set(name, (queries.get(name) ?? 0) + 1);
          sock.send(out, port, address);
        }
      },
    },
  });
  return {
    address: `127.0.0.1:${socket.port}`,
    queries,
    close: () => socket.close(),
  };
}
