// OpenSSH ProxyCommand. Keep stdout exclusively for the SSH byte stream.
import WebSocket, { createWebSocketStream } from "ws";

const socket = new WebSocket(process.argv[2], {
  perMessageDeflate: false,
});
const stream = createWebSocketStream(socket);
stream.on("error", error => {
  console.error(error.message);
  process.exitCode = 1;
});
process.stdin.pipe(stream).pipe(process.stdout);
