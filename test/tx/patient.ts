// The SMTP client has limits of its own, on real time. A test whose clock stands still takes them
// away: then nothing but the product's own clock can end a message.
import { Socket } from "node:net";
import { asBody } from "@/test/read-body";

/** For the server's settings: the wait for a connection and a greeting at its longest. */
export const PATIENT = { wait_timeout: "5m", idle_timeout: "5m" };

/**
 * Connections to `port` no longer end after 30 s of silence. Returns what undoes it.
 */
export function withoutSocketLimits(port: number) {
  type Connect = (...args: Array<unknown>) => Socket;
  const real = asBody<Connect>(Socket.prototype.connect);
  const patient: Connect = function patient(this: Socket, ...args) {
    const list = asBody<Array<unknown>>(Array.isArray(args[0]) ? args[0] : args);
    if (asBody<{ port?: number }>(list[0]).port === port) {
      this.setTimeout = () => this;
    }
    return real.apply(this, args);
  };
  Socket.prototype.connect = asBody(patient);
  return () => {
    Socket.prototype.connect = asBody(real);
  };
}
