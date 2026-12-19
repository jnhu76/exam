import net from "node:net";

/**
 * Fault-injection harness for the DB timeout-budget contract (#1109): a live
 * TCP listener that accepts every connection and immediately half-closes it
 * with no error code — the in-process equivalent of a dead service whose
 * backlog still accepts (accept+FIN). postgres.js treats a code-less close
 * during the initial connect as a silent retry-forever condition: no error
 * ever reaches the waiting query, so only the client-side query deadline can
 * bound this family. Shared by the `@exam/db` budget suite and the API
 * auth-failure surface suite so the close family is driven by ONE listener
 * implementation, not per-suite copies (#1110).
 */
export function startAcceptFinListener() {
  const server = net.createServer((socket) => {
    // tcpPauseProxy's drop convention: harness sockets never propagate
    // transport errors into the vitest worker as uncaught exceptions.
    socket.on("error", () => socket.destroy());
    socket.end();
  });
  // Same convention for the server itself after the listen promise settles:
  // a runtime failure (fd exhaustion, …) must not kill the worker either.
  server.on("error", () => undefined);
  return {
    listen(): Promise<number> {
      return new Promise((resolve, reject) => {
        const rejectOnce = (err: Error) => reject(err);
        // A failed listen (no usable fd, …) must reject the awaiting test —
        // not hang it until the suite timeout.
        server.once("error", rejectOnce);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", rejectOnce);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("accept+FIN server did not bind"));
            return;
          }
          resolve(address.port);
        });
      });
    },
    close() {
      server.close();
    },
  };
}
