import type { NetConnection, NetConnectionEvents } from "unkernel/web";
import { startTls13Server, type TlsServer } from "./tls13-server";
import type { HostPump } from "./network";

const te = new TextEncoder();
const dec = new TextDecoder();

const HOP = new Set([
	"connection", "keep-alive", "proxy-connection", "proxy-authenticate",
	"proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
	"host", "content-length", "accept-encoding",
]);

const BODY_LIMIT = 16 * 1024 * 1024;

/** Host + path only; never query, headers, or body (those can carry credentials). */
function describeReq(method: string, host: string, path: string) {
	const cut = path.search(/[?#]/);
	const clean = cut < 0 ? path : path.slice(0, cut);
	return `${method} ${host}${clean}`;
}

type ChunkedState = { buf: Uint8Array; parts: Uint8Array[]; total: number; remain: number; trailers: boolean };

function concatBytes(chunks: Uint8Array[]) {
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	let o = 0;
	for (const c of chunks) { out.set(c, o); o += c.length; }
	return out;
}

function chunkedPush(state: ChunkedState, data: Uint8Array): { done: true; body: Uint8Array; rest: Uint8Array } | { error: string } | undefined {
	if (data.length) {
		const n = new Uint8Array(state.buf.length + data.length);
		n.set(state.buf);
		n.set(data, state.buf.length);
		state.buf = n;
	}
	for (;;) {
		if (state.trailers) {
			// last-chunk already consumed; trailer-part is zero or more headers, then CRLF.
			// The common case is empty trailers: a single remaining CRLF, not CRLFCRLF.
			if (state.buf.length >= 2 && state.buf[0] === 13 && state.buf[1] === 10) {
				return { done: true, body: concatBytes(state.parts), rest: state.buf.subarray(2) };
			}
			const end = indexOfCrlfCrlf(state.buf);
			if (end < 0) {
				if (state.buf.length > 64 * 1024) return { error: "trailers too large" };
				return;
			}
			return { done: true, body: concatBytes(state.parts), rest: state.buf.subarray(end + 4) };
		}
		if (state.remain < 0) {
			const line = indexOfCrlf(state.buf);
			if (line < 0) {
				if (state.buf.length > 4096) return { error: "chunk size line too long" };
				return;
			}
			const raw = dec.decode(state.buf.subarray(0, line));
			state.buf = state.buf.subarray(line + 2);
			const token = raw.split(";", 1)[0]?.trim() ?? "";
			const size = Number.parseInt(token, 16);
			if (!Number.isFinite(size) || size < 0 || token === "") return { error: "invalid chunk size" };
			if (state.total + size > BODY_LIMIT) return { error: "request body too large" };
			if (size === 0) {
				state.trailers = true;
				continue;
			}
			state.remain = size;
			continue;
		}
		if (state.buf.length < state.remain + 2) return;
		const chunk = state.buf.subarray(0, state.remain);
		const crlf = state.buf.subarray(state.remain, state.remain + 2);
		if (crlf[0] !== 13 || crlf[1] !== 10) return { error: "invalid chunk framing" };
		state.parts.push(chunk.slice());
		state.total += chunk.length;
		state.buf = state.buf.subarray(state.remain + 2);
		state.remain = -1;
	}
}

function indexOfCrlf(buf: Uint8Array) {
	for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
	return -1;
}

function indexOfCrlfCrlf(buf: Uint8Array) {
	for (let i = 0; i + 3 < buf.length; i++) {
		if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
	}
	return -1;
}


type HttpReq = {
	method: string;
	path: string;
	headers: [string, string][];
	body: Uint8Array;
	close: boolean;
	host: string;
};

function parseHead(head: string): Omit<HttpReq, "body"> | { error: number } {
	const lines = head.split("\r\n");
	const start = lines[0]?.split(" ");
	if (!start || start.length < 3) return { error: 400 };
	const method = start[0];
	const path = start[1];
	const version = start.slice(2).join(" ");
	if (!method || !path || !version.startsWith("HTTP/")) return { error: 400 };
	const headers: [string, string][] = [];
	let host = "";
	let close = version === "HTTP/1.0";
	for (const line of lines.slice(1)) {
		const i = line.indexOf(":");
		if (i < 0) return { error: 400 };
		const name = line.slice(0, i).trim();
		const value = line.slice(i + 1).trim();
		if (!name) return { error: 400 };
		headers.push([name, value]);
		const lower = name.toLowerCase();
		if (lower === "host") host = value.split(":")[0] ?? value;
		if (lower === "connection" && value.toLowerCase() === "close") close = true;
		if (lower === "connection" && value.toLowerCase() === "keep-alive") close = false;
	}
	return { method, path, headers, close, host };
}

function header(req: Omit<HttpReq, "body">, name: string) {
	const needle = name.toLowerCase();
	for (const [k, v] of req.headers) if (k.toLowerCase() === needle) return v;
}

export function cfHttpConnection(events: NetConnectionEvents, opts: { tls: boolean; fallbackHost?: string; io: HostPump }): NetConnection {
	let closed = false;
	let tls: TlsServer | undefined;
	let headBuf = new Uint8Array(0);
	let reading: { kind: "length"; req: Omit<HttpReq, "body">; need: number; chunks: Uint8Array[] } | { kind: "chunked"; req: Omit<HttpReq, "body">; state: ChunkedState } | undefined;
	const queue: Uint8Array[] = [];
	let processing = false;
	let sni = "";

	const fail = (error: Error | null) => {
		if (closed) return;
		closed = true;
		tls?.destroy();
		if (!error) events.onEnd();
		events.onClose(error);
	};

	const sendPlain = async (data: Uint8Array | string) => {
		if (closed || !data.length) return;
		const bytes = typeof data === "string" ? te.encode(data) : data;
		if (tls) await tls.send(bytes);
		else events.onData(bytes);
	};

	async function answer(req: HttpReq) {
		const host = req.host || sni || opts.fallbackHost || "";
		if (!host) return await simple(req, 400, "missing Host\n");
		const path = req.path.startsWith("/") || req.path.startsWith("http://") || req.path.startsWith("https://")
			? req.path
			: `/${req.path}`;
		const url = path.startsWith("http://") || path.startsWith("https://") ? path : `${opts.tls ? "https" : "http"}://${host}${path}`;
		const headers = new Headers();
		for (const [k, v] of req.headers) if (!HOP.has(k.toLowerCase())) headers.append(k, v);
		if (!headers.has("Host")) headers.set("Host", host);
		const label = describeReq(req.method, host, path);
		const started = Date.now();
		let res: Response;
		try {
			res = await fetch(url, {
				method: req.method,
				headers,
				body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
				redirect: "manual",
				signal: AbortSignal.timeout(20_000),
			});
		} catch (error) {
			const name = error instanceof Error ? error.name : "Error";
			console.log(`[egress] ${label} fetch failed ${Date.now() - started}ms ${name}`);
			return await simple(req, 502, "fetch failed\n");
		}
		console.log(`[egress] ${label} ${res.status} ${Date.now() - started}ms`);
		if (closed) { res.body?.cancel().catch(() => {}); return; }
		const noBody = req.method === "HEAD" || res.status === 204 || res.status === 304 || res.status < 200;
		const parts: string[] = [`HTTP/1.1 ${res.status} ${res.statusText || ""}`.trimEnd()];
		const skip = new Set(["connection", "keep-alive", "transfer-encoding", "content-length"]);
		for (const [k, v] of res.headers) if (!skip.has(k.toLowerCase())) parts.push(`${k}: ${v}`);
		parts.push("Transfer-Encoding: chunked", `Connection: ${req.close ? "close" : "keep-alive"}`, "", "");
		// Coalesce into ~14 KiB TLS records and await each encrypt. Multiple
		// tiny tls.send() jobs were racing and produced a bad record MAC.
		const RECORD = 14 * 1024;
		let out = new TextEncoder().encode(parts.join("\r\n"));
		const flush = async (force = false) => {
			while (out.length >= RECORD || (force && out.length)) {
				const n = Math.min(out.length, RECORD);
				const chunk = out.subarray(0, n);
				out = out.subarray(n);
				await sendPlain(chunk);
			}
		};
		const append = async (data: Uint8Array | string) => {
			const b = typeof data === "string" ? te.encode(data) : data;
			if (!b.length) return;
			const n = new Uint8Array(out.length + b.length);
			n.set(out);
			n.set(b, out.length);
			out = n;
			await flush(false);
		};
		if (!noBody && res.body) {
			const reader = res.body.getReader();
			try {
				for (;;) {
					if (closed) { await reader.cancel().catch(() => {}); return; }
					const { done, value } = await reader.read();
					if (done) break;
					if (!value?.length) continue;
					await append(`${value.length.toString(16)}\r\n`);
					await append(value);
					await append("\r\n");
				}
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
				return;
			}
		}
		if (!noBody) await append("0\r\n\r\n");
		await flush(true);
		if (req.close) fail(null);
	}

	async function simple(req: { close: boolean }, status: number, body: string) {
		const b = te.encode(body);
		const head = te.encode(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${b.length}\r\nConnection: ${req.close ? "close" : "keep-alive"}\r\n\r\n`);
		const out = new Uint8Array(head.length + b.length);
		out.set(head);
		out.set(b, head.length);
		await sendPlain(out);
		if (req.close) fail(null);
	}

	async function pump() {
		if (processing) return;
		processing = true;
		try {
			while (!closed && queue.length) {
				await handleBytes(queue.shift()!);
			}
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		} finally {
			processing = false;
		}
	}

	async function finish(req: Omit<HttpReq, "body">, body: Uint8Array, rest: Uint8Array) {
		reading = undefined;
		headBuf = rest;
		await answer({ ...req, body });
		if (headBuf.length) await handleBytes(new Uint8Array(0));
	}

	async function handleBytes(data: Uint8Array) {
		if (reading?.kind === "length") {
			reading.chunks.push(data);
			const have = reading.chunks.reduce((n, c) => n + c.length, 0);
			if (have < reading.need) return;
			const body = new Uint8Array(reading.need);
			const leftoverParts: Uint8Array[] = [];
			let o = 0;
			for (const c of reading.chunks) {
				if (o < reading.need) {
					const take = Math.min(c.length, reading.need - o);
					body.set(c.subarray(0, take), o);
					o += take;
					if (take < c.length) leftoverParts.push(c.subarray(take));
				} else leftoverParts.push(c);
			}
			const req = reading.req;
			await finish(req, body, leftoverParts.length ? concatBytes(leftoverParts) : new Uint8Array(0));
			return;
		}
		if (reading?.kind === "chunked") {
			const result = chunkedPush(reading.state, data);
			if (!result) return;
			const req = reading.req;
			if ("error" in result) {
				reading = undefined;
				console.log(`[egress] ${describeReq(req.method, req.host || sni || opts.fallbackHost || "", req.path)} ${result.error}`);
				await simple({ close: true }, result.error.includes("too large") ? 413 : 400, `${result.error}\n`);
				return;
			}
			await finish(req, result.body, result.rest);
			return;
		}
		if (data.length) {
			const n = new Uint8Array(headBuf.length + data.length);
			n.set(headBuf); n.set(data, headBuf.length); headBuf = n;
		}
		const text = dec.decode(headBuf);
		const split = text.indexOf("\r\n\r\n");
		if (split < 0) {
			if (headBuf.length > 64 * 1024) throw new Error("HTTP header too large");
			return;
		}
		const parsed = parseHead(text.slice(0, split));
		const after = headBuf.subarray(split + 4);
		headBuf = new Uint8Array(0);
		if ("error" in parsed) {
			await simple({ close: true }, parsed.error, "bad request\n");
			return;
		}
		if (header(parsed, "upgrade")?.toLowerCase().includes("websocket")) {
			console.log(`[egress] ${describeReq(parsed.method, parsed.host || sni || opts.fallbackHost || "", parsed.path)} websocket upgrade rejected`);
			await simple({ close: true }, 501, "websocket upgrades are not supported\n");
			return;
		}
		if (header(parsed, "transfer-encoding")?.toLowerCase().includes("chunked")) {
			const state: ChunkedState = { buf: new Uint8Array(0), parts: [], total: 0, remain: -1, trailers: false };
			const result = chunkedPush(state, after);
			if (result && "error" in result) {
				console.log(`[egress] ${describeReq(parsed.method, parsed.host || sni || opts.fallbackHost || "", parsed.path)} ${result.error}`);
				await simple({ close: true }, result.error.includes("too large") ? 413 : 400, `${result.error}\n`);
				return;
			}
			if (result && "done" in result) {
				await finish(parsed, result.body, result.rest);
				return;
			}
			reading = { kind: "chunked", req: parsed, state };
			return;
		}
		const len = Number(header(parsed, "content-length") ?? "0");
		if (!Number.isFinite(len) || len < 0) {
			await simple({ close: true }, 400, "bad content-length\n");
			return;
		}
		if (len > BODY_LIMIT) {
			await simple({ close: true }, 413, "request body too large\n");
			return;
		}
		if (after.length >= len) {
			await finish(parsed, after.subarray(0, len), after.subarray(len));
		} else {
			reading = { kind: "length", req: parsed, need: len, chunks: [after] };
		}
	}

	const onCleartext = (data: Uint8Array) => {
		queue.push(data);
		opts.io.add(pump);
	};

	if (opts.tls) {
		tls = startTls13Server({
			events,
			onCleartext,
			onHello(name) { sni = name; },
			onOpen() { /* TCP already accepted; HTTP follows */ },
			onClose(error) { fail(error); },
			io: opts.io,
		});
	}

	queueMicrotask(() => { if (!closed) events.onConnect(); });

	return {
		write(data: Uint8Array) {
			if (closed) return;
			if (tls) tls.write(data);
			else onCleartext(data);
		},
		end() { fail(null); },
		destroy() {
			if (closed) return;
			closed = true;
			tls?.destroy();
		},
		pause() {},
		resume() {},
		buffered: 0,
	};
}
