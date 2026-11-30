import page from "./site/page.html";
import style from "./site/page.css";
import machineA from "./site/media/machine-a.png";
import machineB from "./site/media/machine-b.png";
import sans from "./site/media/dm-sans.woff2";
import mono from "./site/media/plex-mono.woff2";

const files = new Map<string, [string | ArrayBuffer, string]>([
	["/", [page, "text/html; charset=utf-8"]],
	["/site/page.css", [style, "text/css; charset=utf-8"]],
	["/site/machine-a.png", [machineA, "image/png"]],
	["/site/machine-b.png", [machineB, "image/png"]],
	["/site/dm-sans.woff2", [sans, "font/woff2"]],
	["/site/plex-mono.woff2", [mono, "font/woff2"]],
]);

export function siteResponse(path: string, method: string) {
	const file = files.get(path);
	if (!file) return;
	if (method !== "GET" && method !== "HEAD") {
		return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const [body, contentType] = file;
	return new Response(method === "HEAD" ? null : body, {
		headers: { "Content-Type": contentType, "X-Content-Type-Options": "nosniff" },
	});
}
