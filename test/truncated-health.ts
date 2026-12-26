// A server whose first answer breaks off in its body; every later one is good. It ends by itself.
let answers = 0;
const good = '{"data":true}\n';
const head = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${good.length}\r\nConnection: close\r\n\r\n`;
const server = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket) {
      if (answers++ > 0) {
        socket.end(head + good);
        return;
      }
      socket.write(head + good.slice(0, 1));
      setTimeout(() => socket.end(), 150);
    },
  },
});
setTimeout(() => process.exit(9), 60_000);
console.log(`listening on port ${server.port}`);
