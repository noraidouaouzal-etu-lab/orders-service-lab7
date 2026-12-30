const net = require("net");

const upstreamHost = process.env.KAFKA_UPSTREAM || "172.19.0.1";
const upstreamPort = 9092;
const listenPort = 9092;

const server = net.createServer((client) => {
  const upstream = net.connect(upstreamPort, upstreamHost);

  client.pipe(upstream);
  upstream.pipe(client);

  client.on("error", () => upstream.destroy());
  upstream.on("error", (err) => {
    console.error("Kafka proxy upstream error:", err.message);
    client.destroy();
  });
});

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`Kafka TCP proxy listening on ${listenPort}`);
  console.log(`Forwarding to ${upstreamHost}:${upstreamPort}`);
});

server.on("error", (err) => {
  console.error("Kafka proxy error:", err);
  process.exit(1);
});
