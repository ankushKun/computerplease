import { BlockList } from "node:net";
import { directBackend } from "unkernel/node";
import { NetStack, type NetBackend, type NetConnection, type NetConnectionEvents } from "unkernel/web";
import { isCloudflareIp } from "./cf-ranges";
import { cfHttpConnection } from "./http-bridge";
import { setMitmCaKey } from "./leaf-cert";

// Crypto and fetch() must run in a live Worker request, not from the
// kernel's JSPI syscall path. A job queued here is performed by
// GuestSession.read() (and boot's drive loop, if wired) in that request.
export class HostPump {
	#jobs: (() => Promise<void>)[] = [];
	#waiters: (() => void)[] = [];
	add(job: () => Promise<void>) {
		this.#jobs.push(job);
		for (const wake of this.#waiters.splice(0)) wake();
	}
	needed(): Promise<void> {
		if (this.#jobs.length) return Promise.resolve();
		return new Promise(resolve => this.#waiters.push(resolve));
	}
	#pumping?: Promise<void>;
	async pump() {
		// stdout and stderr session.read() RPCs can pump at the same time.
		// TLS record encryption must stay single-file so sequence numbers
		// never race (a reused nonce looks like a bad record MAC to curl).
		if (this.#pumping) return this.#pumping;
		this.#pumping = (async () => {
			try {
				while (this.#jobs.length) {
					const jobs = this.#jobs.splice(0);
					for (const job of jobs) await job();
				}
			} finally {
				this.#pumping = undefined;
			}
		})();
		return this.#pumping;
	}
}

// Wrangler allows sockets to the developer's private network. Check the
// numeric destination of each flow, including addresses returned by DNS.
const reserved = new BlockList();
for (const [address, prefix] of [
	["10.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16],
	["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
	["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
	["198.51.100.0", 24], ["203.0.113.0", 24], ["240.0.0.0", 4],
] as const) {
	reserved.addSubnet(address, prefix, "ipv4");
}

// Refuse before opening a host socket. unkernel expects the transport to
// deliver failure asynchronously after it returns a connection handle.
const refused: NetConnection = {
	write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0,
};

// Raw connect() to a Cloudflare IP is documented as rejected. Try it
// anyway, briefly: if it works, the guest's own TLS reaches the origin
// and is not a Worker fetch(). chatgpt.com answers Worker fetch() to
// /backend-api/* with a 403 HTML challenge, and a normal client gets
// JSON (401 unauthenticated). Do not wait for unkernel's 20s connect
// timeout; Codex's workspace-routing budget is 15s.
const RAW_CF_PROBE_MS = 400;

function connectCloudflare(backend: NetBackend, address: { host: string; port: number }, events: NetConnectionEvents, io: HostPump): NetConnection {
	let selected: NetConnection | undefined;
	let destroyed = false;
	let ended = false;
	const pending: Uint8Array[] = [];
	let raw: NetConnection | undefined;
	let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

	const pick = (conn: NetConnection) => {
		selected = conn;
		if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
		for (const chunk of pending) conn.write(chunk);
		pending.length = 0;
		if (ended) conn.end();
	};

	const useBridge = (why: string) => {
		if (destroyed || selected) return;
		console.log(`[egress] raw ${address.host}:${address.port} ${why}; using fetch bridge`);
		raw?.destroy();
		pick(cfHttpConnection(events, { tls: address.port === 443, fallbackHost: address.host, io }));
	};

	const rawEvents: NetConnectionEvents = {
		onConnect() {
			if (destroyed || selected) return;
			console.log(`[egress] raw ${address.host}:${address.port} opened`);
			if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
			selected = raw;
			for (const chunk of pending) raw!.write(chunk);
			pending.length = 0;
			if (ended) raw!.end();
			events.onConnect();
		},
		onData(data) { if (selected === raw) events.onData(data); },
		onEnd() { if (selected === raw) events.onEnd(); },
		onDrain() { if (selected === raw) events.onDrain(); },
		onClose(error) {
			if (destroyed) return;
			if (selected === raw) events.onClose(error);
			else if (!selected) useBridge(error?.message || "closed");
		},
	};

	raw = backend.connect(address, rawEvents);
	fallbackTimer = setTimeout(() => useBridge("probe timeout"), RAW_CF_PROBE_MS);

	return {
		write(data) {
			if (destroyed) return;
			if (selected) selected.write(data);
			else pending.push(data.slice());
		},
		end() {
			ended = true;
			selected?.end();
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
			raw?.destroy();
			if (selected && selected !== raw) selected.destroy();
		},
		pause() { selected?.pause(); },
		resume() { selected?.resume(); },
		get buffered() { return selected?.buffered ?? pending.reduce((n, c) => n + c.length, 0); },
	};
}

function demoBackend(io: HostPump): NetBackend {
	const backend = directBackend();
	const active = new Set<NetConnection>();
	return {
		lookup: name => backend.lookup(name),
		close: () => backend.close?.(),
		connect(address, events) {
			// Codex TUI startup can open several connections at once (chatgpt.com,
			// auth.openai.com, and friends). Eight was tight enough to stall a
			// 15s workspace-routing budget when a slot leaked or was busy.
			if (active.size >= 16 || (address.port !== 80 && address.port !== 443)) {
				console.log(`[egress] refused ${address.host}:${address.port} active=${active.size} port=${address.port}`);
				queueMicrotask(() => events.onClose(new Error("Demo egress limit")));
				return refused;
			}
			const wrapped: NetConnectionEvents = { ...events, onClose(error) {
				active.delete(connection);
				events.onClose(error);
			} };
			// connect() cannot reach Cloudflare IPs. For those destinations
			// only, terminate HTTP/HTTPS in the Worker and use fetch(). Try a
			// raw socket first in case the restriction does not apply; fall
			// back to the fetch bridge quickly if it does not open.
			const connection = isCloudflareIp(address.host)
				? connectCloudflare(backend, address, wrapped, io)
				: backend.connect(address, wrapped);
			active.add(connection);
			const destroy = connection.destroy.bind(connection);
			connection.destroy = () => { active.delete(connection); destroy(); };
			return connection;
		},
	};
}

export class GuestNetwork extends NetStack {
	readonly io: HostPump;
	constructor(caKeyPem: string, io = new HostPump()) {
		setMitmCaKey(caKeyPem);
		// Workers implements node:net via cloudflare:sockets and node:dns via DoH.
		super({ backend: demoBackend(io) });
		this.io = io;
	}

	needed() { return this.io.needed(); }
	pump() { return this.io.pump(); }

	override backendHost(ip: number) {
		const host = super.backendHost(ip);
		return host && reserved.check(host, "ipv4") ? null : host;
	}
}
