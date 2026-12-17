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

// 198.18.0.0/15 is the RFC 2544 benchmarking range. Fake-IP proxies and
// sandboxed agent runtimes answer every public hostname with a synthetic
// address from this range and route by hostname (TUN interception or an
// env-configured egress proxy), so the local answer says nothing about
// whether the host is public. It is never accepted on its own: see below.
function syntheticAddress(address: string) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 198 && (b === 18 || b === 19);
}

/**
 * Ground truth for a hostname whose local resolver answered synthetically:
 * its public A/AAAA records over DNS-over-HTTPS. Returns every address, or
 * throws; callers fail closed on any error or empty answer.
 */
async function publicDnsAddresses(hostname: string): Promise<string[]> {
  const answers = await Promise.all(["A", "AAAA"].map(async (type) => {
    const response = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) throw new Error(`DNS-over-HTTPS answered ${response.status}`);
    const body = await response.json() as { Answer?: { type: number; data: string }[] };
    return (body.Answer ?? []).filter((record) => record.type === 1 || record.type === 28)
      .map((record) => record.data);
  }));
  return answers.flat();
}

type Destination = { address: string } | { synthetic: true };

async function assertPublicDestination(
  url: URL,
  resolveHost: typeof lookup,
  verifyHost: (hostname: string) => Promise<string[]>,
): Promise<Destination> {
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
  if (addresses.length && addresses.every(publicAddress)) return { address: addresses[0] };
  // Synthetic-resolver path: a hostname (never a literal address) whose every
  // local answer is in 198.18.0.0/15. Accept only over HTTPS, where the
  // certificate proves the endpoint is the named host, and only when public
  // DNS independently shows the name resolving exclusively to public
  // addresses. Anything else — private, empty, unverifiable — fails closed.
  if (!isIP(hostname) && url.protocol === "https:" &&
      addresses.length && addresses.every(syntheticAddress)) {
    let verified: string[] = [];
    try { verified = await verifyHost(hostname); } catch { /* fail closed below */ }
    if (verified.length && verified.every(publicAddress)) return { synthetic: true };
  }
  throw new CliError("The media link resolves to a local or private host.", 2, "unsafe_url");
}

/**
 * Connect to one already-validated address while keeping the URL's host for
 * Host/TLS. Exported for the transport test; callers must validate the
 * address first (fetchPublic does), this function performs no checks.
 */
export async function fetchPinned(url: URL, address: string) {
  return await new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      headers: { "accept-encoding": "identity" },
      signal: AbortSignal.timeout(30_000),
      // No shared agent: an env-configured proxy (NODE_USE_ENV_PROXY) would
      // resolve the host itself and silently defeat the address pinning.
      agent: false,
      // autoSelectFamily asks lookup for a list (all: true) and rejects a
      // scalar answer with ERR_INVALID_IP_ADDRESS; answer in the shape
      // asked for, with only the one validated address either way.
      lookup: (_hostname, options, callback) => options.all
        ? callback(null, [{ address, family: isIP(address) }])
        : callback(null, address, isIP(address)),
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

/**
 * Fetch a public URL while validating every redirect before following it.
 * `verifyHost` is injectable for tests; production verifies synthetic-DNS
 * hostnames against public DNS-over-HTTPS.
 */
export async function fetchPublic(
  url: URL,
  resolveHost: typeof lookup = lookup,
  fetcher?: (url: URL) => Promise<Response>,
  verifyHost: (hostname: string) => Promise<string[]> = publicDnsAddresses,
) {
  for (let redirects = 0; ; redirects++) {
    const destination = await assertPublicDestination(url, resolveHost, verifyHost);
    let response: Response;
    try {
      response = fetcher ? await fetcher(url)
        : "address" in destination ? await fetchPinned(url, destination.address)
        // Synthetic DNS: pinning is meaningless (the local address is a
        // proxy fiction, and the real one may be unreachable directly).
        // Let the runtime route by hostname — env egress proxy or TUN —
        // with redirects manual so every hop is revalidated above. The
        // HTTPS certificate still proves the endpoint is the named host.
        : await fetch(url, { redirect: "manual", headers: { "accept-encoding": "identity" } });
    } catch (error) {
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
    await assertPublicDestination(next, resolveHost, verifyHost);
    url.href = next.href;
  }
}
