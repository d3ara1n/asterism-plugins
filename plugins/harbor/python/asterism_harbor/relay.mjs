// Opt-in loopback forwarding for a local Docker evaluation, scoped to the CLI process.
import { createServer, connect } from "node:net";
import { once } from "node:events";

const port = Number(process.env.ASTERISM_RELAY_PORT);
delete process.env.ASTERISM_RELAY_PORT;
if (port) {
  const server = createServer(client => {
    const host = connect(port, "host.docker.internal");
    client.on("error", () => host.destroy());
    host.on("error", error => {
      console.error("Harbor relay:", error.message);
      client.destroy();
    });
    client.pipe(host).pipe(client);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  server.unref();
}
