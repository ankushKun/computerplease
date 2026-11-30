import net from "node:net";
import { spawn } from "node:child_process";
import { startTls13Server } from "../src/tls13-server.ts";

const port = 19443;
const host = "tls-test.computerplease.dev";
const ca = new URL("../src/certs/ca.crt", import.meta.url).pathname;

const server = net.createServer(socket => {
	const tls = startTls13Server({
		events: {
			onConnect() {},
			onData(data) { socket.write(data); },
			onEnd() { socket.end(); },
			onDrain() {},
			onClose() { socket.destroy(); },
		},
		onHello(sni) { console.log("sni", sni); },
		onOpen() { console.log("handshake ok"); },
		onCleartext(data) {
			const text = new TextDecoder().decode(data);
			console.log("cleartext", JSON.stringify(text.slice(0, 200)));
			const body = "hello-from-tls13\n";
			const res = `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
			tls.send(new TextEncoder().encode(res));
		},
		onClose(err) { if (err) console.error("tls close", err); socket.destroy(); },
	});
	socket.on("data", d => tls.write(new Uint8Array(d)));
	socket.on("error", () => tls.destroy());
	socket.on("close", () => tls.destroy());
});

await new Promise(res => server.listen(port, "127.0.0.1", res));
console.log("listening", port);

function run(cmd, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		let out = "", err = "";
		child.stdout.on("data", d => out += d);
		child.stderr.on("data", d => err += d);
		child.on("close", code => resolve({ code, out, err }));
		child.on("error", reject);
	});
}

const curl = await run("curl", [
	"-sv", "--max-time", "8",
	"--cacert", ca,
	"--resolve", `${host}:${port}:127.0.0.1`,
	`https://${host}:${port}/`,
]);
console.log("CURL_EXIT", curl.code);
console.log("STDOUT", curl.out);
console.log("STDERR", curl.err.slice(-2500));
server.close();
process.exit(curl.code === 0 && curl.out.includes("hello-from-tls13") ? 0 : 1);
