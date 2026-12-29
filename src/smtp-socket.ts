import { connect, type TLSSocket } from "node:tls";

/** Workers-compatible hostname TLS path, retaining certificate/SNI verification. */
export function smtpSocket(_options: unknown, callback: (error: Error | null, result?: { connection: TLSSocket; secured: boolean }) => void) {
  const socket = connect({ host: "smtp.seznam.cz", port: 465, servername: "smtp.seznam.cz", rejectUnauthorized: true });
  let finished = false;
  const done = (error?: Error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    socket.removeListener("error", failed);
    if (error) { socket.destroy(); callback(error); }
    else callback(null, { connection: socket, secured: true });
  };
  const failed = (error: Error) => done(error);
  const timer = setTimeout(() => done(new Error("SMTP TLS connection timed out")), 15_000);
  socket.once("error", failed);
  socket.once("secureConnect", () => done());
}
