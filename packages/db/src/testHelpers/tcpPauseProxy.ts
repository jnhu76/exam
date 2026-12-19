import net from "node:net";

/**
 * Fault-injection harness for the DB timeout-budget contract (#1109): a raw
 * TCP proxy that can freeze byte flow in both directions after connections
 * are established — the in-process equivalent of pausing a PostgreSQL
 * container (`docker compose pause db`: sockets stay open, no bytes move,
 * no FIN, the server cannot even receive a cancel). Shared by the
 * `@exam/db` budget suite and the API auth-failure surface suite so the
 * pause family is driven by ONE proxy implementation, not per-suite copies.
 */
export function startTcpPauseProxy(targetHost: string, targetPort: number) {
  const pairs: Array<{ client: net.Socket; remote: net.Socket }> = [];
  const server = net.createServer();
  let paused = false;
  server.on("connection", (client) => {
    const remote = net.connect(targetPort, targetHost);
    const pair = { client, remote };
    pairs.push(pair);
    // INVARIANT: install the pipes BEFORE pausing — `pipe()` re-enables
    // flowing mode, so a pause taken before the pipe is silently undone
    // and a connection opened while frozen would keep flowing bytes (the
    // cold-connection freeze family depends on the pause holding).
    client.pipe(remote);
    remote.pipe(client);
    if (paused) {
      client.pause();
      remote.pause();
    }
    const drop = () => {
      const i = pairs.indexOf(pair);
      if (i >= 0) pairs.splice(i, 1);
      client.destroy();
      remote.destroy();
    };
    client.on("close", drop);
    remote.on("close", drop);
    client.on("error", drop);
    remote.on("error", drop);
  });
  return {
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("proxy did not bind a TCP port");
          }
          resolve(address.port);
        });
      });
    },
    freeze() {
      paused = true;
      for (const p of pairs) {
        p.client.pause();
        p.remote.pause();
      }
    },
    resume() {
      paused = false;
      for (const p of pairs) {
        p.client.resume();
        p.remote.resume();
      }
    },
    close() {
      for (const p of pairs) {
        p.client.destroy();
        p.remote.destroy();
      }
      server.close();
    },
  };
}
