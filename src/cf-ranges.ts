import { BlockList } from "node:net";

// https://www.cloudflare.com/ips-v4/ — Workers connect() cannot open
// sockets to these ranges, so HTTPS/HTTP to them must go through fetch().
const cloudflare = new BlockList();
for (const [address, prefix] of [
	["173.245.48.0", 20],
	["103.21.244.0", 22],
	["103.22.200.0", 22],
	["103.31.4.0", 22],
	["141.101.64.0", 18],
	["108.162.192.0", 18],
	["190.93.240.0", 20],
	["188.114.96.0", 20],
	["197.234.240.0", 22],
	["198.41.128.0", 17],
	["162.158.0.0", 15],
	["104.16.0.0", 13],
	["104.24.0.0", 14],
	["172.64.0.0", 13],
	["131.0.72.0", 22],
] as const) {
	cloudflare.addSubnet(address, prefix, "ipv4");
}

export function isCloudflareIp(host: string) {
	return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && cloudflare.check(host, "ipv4");
}
