import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { checkServerIdentity } from "node:tls";
import { aborted } from "node:util";
import { z } from "zod";
import { BadRequestError } from "../errors.ts";
import type { FetchLike } from "./http.ts";

const invalid = "Use a public HTTPS URL for a custom provider.";
const reserved = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) reserved.addSubnet(network, bits);
reserved.addAddress("168.63.129.16"); // Azure platform services

// Only global unicast, excluding special assignments, documentation and 6to4.
const unicast = new BlockList();
unicast.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("2620:4f:8000::", 48, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

function checkAddresses(addresses: string[]) {
  const local = new BlockList();
  for (const nic of Object.values(networkInterfaces()).flat()) {
    if (nic) local.addAddress(nic.address, nic.family === "IPv6" ? "ipv6" : "ipv4");
  }
  for (const address of addresses) {
    const family = isIP(address);
    const type = family === 6 ? "ipv6" : "ipv4";
    if (!family || address.includes("%") || (family === 6 && !unicast.check(address, type)) || reserved.check(address, type) || local.check(address, type)) {
      throw new BadRequestError(invalid);
    }
  }
}

function endpoint(value: string) {
  const url = URL.parse(value);
  if (!url || !/^https:\/\//i.test(value) || url.port === "0" || url.username || url.password || /[?#]/.test(value)) throw new BadRequestError(invalid);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) checkAddresses([host]);
  else if (!z.regexes.hostname.test(host) || !host.replace(/\.$/, "").includes(".") || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/.test(host)) {
    throw new BadRequestError(invalid);
  }
  return { url, host };
}

export function validateMemberUrl(value: string): void {
  endpoint(value);
}

/** Resolve once, then connect only to the checked IP. Keep the original virtual host for HTTP and TLS. */
export async function pinnedDestination(value: string, signal: AbortSignal) {
  const { url, host } = endpoint(value);
  signal.throwIfAborted();
  const headers = new Headers({ host: url.host });
  if (!isIP(host)) {
    const lookup = Bun.dns.lookup(host).catch(() => []);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    const answers = await Promise.race([lookup, aborted(deadline, url)]);
    deadline.throwIfAborted();
    if (!answers?.length) throw new BadRequestError(invalid);
    checkAddresses(answers.map(row => row.address));
    const { address } = answers.find(row => row.family === 4) ?? answers[0];
    url.hostname = isIP(address) === 6 ? `[${address}]` : address;
  }

  return { url, headers, tls: { serverName: host, rejectUnauthorized: true, checkServerIdentity } };
}

export const memberFetch: FetchLike = async (input, init) => {
  const request = new Request(input, init);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5 * 60_000)]);
  const { url, headers, tls } = await pinnedDestination(input instanceof Request ? input.url : String(input), signal);
  for (const name of ["authorization", "content-type", "accept"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    const res = await fetch(url, {
      method: request.method, headers, body: request.body, signal, proxy: false, redirect: "error", verbose: false, tls,
    });
    if (res.ok) return res;
    // Untrusted error pages can echo the key into a chat or log.
    await res.body?.cancel();
    return new Response(null, { status: res.status });
  } catch {
    signal.throwIfAborted();
    throw new TypeError("Could not reach the custom provider over HTTPS.");
  }
};
