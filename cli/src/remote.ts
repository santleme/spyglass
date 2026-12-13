import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { CliError } from "./errors.js";

const MAX_REDIRECTS = 5;

function publicAddress(address: string) {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) || a >= 240);
  }
  if (version === 6) {
    const ip = address.toLowerCase();
    // Only global-unicast IPv6 is accepted. This also rejects loopback, link-local,
    // unique-local, multicast, mapped IPv4, transition and documentation ranges.
    if (ip.startsWith("::ffff:") || ip.startsWith("2001:db8:") || ip.startsWith("2002:") || ip.startsWith("2001:0:")) return false;
    const first = Number.parseInt(ip.split(":")[0] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff;
  }
  return false;
}

async function assertPublicDestination(url: URL, resolveHost: typeof lookup) {
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new CliError("Media links and redirects must use HTTP or HTTPS.", 2, "unsafe_url");
  if (url.username || url.password) throw new CliError("Media links must not include embedded credentials.", 2, "unsafe_url");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local"))
    throw new CliError("The media link resolves to a local or private host.", 2, "unsafe_url");
  let addresses: string[];
  if (isIP(hostname)) addresses = [hostname];
  else {
    try { addresses = (await resolveHost(hostname, { all: true, verbatim: true })).map(({ address }) => address); }
    catch { throw new CliError(`Could not resolve ${hostname}.`, 1, "network"); }
  }
  if (!addresses.length || addresses.some((address) => !publicAddress(address)))
    throw new CliError("The media link resolves to a local or private host.", 2, "unsafe_url");
  return addresses;
}

async function fetchPinned(url: URL, address: string) {
  return await new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      headers: { "accept-encoding": "identity" },
      signal: AbortSignal.timeout(30_000),
      lookup: (_hostname, _options, callback) => callback(null, address, isIP(address)),
    }, (response) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream, { status: response.statusCode ?? 502, headers }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** Fetch a public URL while validating every redirect before following it. */
export async function fetchPublic(url: URL, resolveHost: typeof lookup = lookup, fetcher?: (url: URL) => Promise<Response>) {
  for (let redirects = 0; ; redirects++) {
    const addresses = await assertPublicDestination(url, resolveHost);
    let response: Response;
    try { response = fetcher ? await fetcher(url) : await fetchPinned(url, addresses[0]); }
    catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(`Could not download ${url.host}.`, 1, "network");
    }
    if (response.status < 300 || response.status > 399) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects >= MAX_REDIRECTS)
      throw new CliError("The media link redirected too many times or omitted its destination.", 1, "network");
    const next = new URL(location, url);
    if (url.protocol === "https:" && next.protocol !== "https:")
      throw new CliError("Refusing an insecure redirect from HTTPS to HTTP.", 2, "unsafe_url");
    await assertPublicDestination(next, resolveHost);
    url.href = next.href;
  }
}
