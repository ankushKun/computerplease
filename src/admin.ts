import type { Env } from "./index";

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]+=*$/;

function authorized(request: Request, secret?: string) {
	if (!secret) return false;
	const header = request.headers.get("Authorization") ?? "";
	const expected = `Bearer ${secret}`;
	const encode = new TextEncoder();
	const a = encode.encode(header);
	const b = encode.encode(expected);
	if (a.byteLength !== b.byteLength) return false;
	return crypto.subtle.timingSafeEqual(a, b);
}

export async function adminResponse(request: Request, env: Env) {
	const path = new URL(request.url).pathname;
	if (!path.startsWith("/admin")) return;
	if (!authorized(request, env.ADMIN_TOKEN)) {
		return new Response("Unauthorized\n", { status: 401, headers: { "Cache-Control": "no-store" } });
	}
	if (path === "/admin/tenants" && request.method === "GET") {
		return Response.json(await env.ADMISSION.getByName("demo").status(), {
			headers: { "Cache-Control": "no-store" },
		});
	}
	if (path === "/admin/tenants" && request.method === "DELETE") {
		const body = await request.json<{ fingerprint?: unknown }>().catch(() => ({}));
		const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
		if (!FINGERPRINT.test(fingerprint)) {
			return Response.json({ error: "A SHA256 fingerprint is required" }, { status: 400 });
		}
		await env.VM.get(env.VM.idFromName(fingerprint)).wipe();
		const result = await env.ADMISSION.getByName("demo").remove(fingerprint);
		return Response.json({ fingerprint, wiped: true, ...result }, {
			headers: { "Cache-Control": "no-store" },
		});
	}
	return new Response("Not found\n", { status: 404 });
}
