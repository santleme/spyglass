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
    // Only global-unicast IPv6 is accepted. This also rejects loopback, link-local,
    // unique-local, multicast, mapped IPv4, transition and documentation ranges.
    // Parse the first two hextets numerically: string prefixes miss
    // non-canonical spellings ("2001:0000:…" is Teredo, not "2001:0:…").
    const [head, tail] = address.toLowerCase().split("::");
    const parts = head ? head.split(":") : [];
    if (tail !== undefined) while (parts.length < 2) parts.push("0");
    const first = Number.parseInt(parts[0] || "0", 16);
    const second = Number.parseInt(parts[1] || "0", 16);
    if (first < 0x2000 || first > 0x3fff) return false;
    if (first === 0x2001 && (second === 0x0000 || second === 0x0002 || second === 0x0db8 ||
        (second & 0xfff0) === 0x0020 || (second & 0xfff0) === 0x0010)) return false; // Teredo, benchmarking, documentation, ORCHID
    if (first === 0x2002) return false; // 6to4 embeds an IPv4 destination
    if (first === 0x3fff && second < 0x1000) return false; // 3fff::/20 documentation
    return true;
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
 * throws; callers fail closed on any error or empty answer. Exported for
 * the transport test, like fetchPinned.
 */
export async function publicDnsAddresses(hostname: string): Promise<string[]> {
  const answers = await Promise.all(["A", "AAAA"].map(async (type) => {
    const response = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, redirect: "error", signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) throw new Error(`DNS-over-HTTPS answered ${response.status}`);
    const body = await response.json() as {
      Status?: number;
      Answer?: { name: string; type: number; data: string }[];
    };
    if (body.Status !== 0) throw new Error(`DNS-over-HTTPS status ${body.Status}`);
    // Only addresses belonging to the queried name or its CNAME chain count.
    // An unrelated public record in the answer must not mask a chain that
    // terminates privately (or nowhere) under a filtering resolver.
    const chain = new Set([hostname]);
    const records = body.Answer ?? [];
    for (let grew = true; grew;) {
      grew = false;
      for (const record of records) {
        const target = record.data.replace(/\.$/, "").toLowerCase();
        if (record.type === 5 && chain.has(record.name.replace(/\.$/, "").toLowerCase()) && !chain.has(target)) {
          chain.add(target);
          grew = true;
        }
      }
    }
    return records
      .filter((record) => (record.type === 1 || record.type === 28) &&
        chain.has(record.name.replace(/\.$/, "").toLowerCase()))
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
  // Strip the root dot before every check: "localhost." is localhost, and a
  // fake-IP resolver happily answers it synthetically (measured), leaving
  // only the DoH lookup between the link and the local machine.
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname.endsWith(".home.arpa"))
    throw new CliError("The media link resolves to a local or private host.", 2, "unsafe_url");
  let addresses: string[];
  if (isIP(hostname)) addresses = [hostname];
  else {
    try { addresses = (await resolveHost(hostname, { all: true, verbatim: true })).map(({ address }) => address); }
    catch { throw new CliError(`Could not resolve ${hostname}.`, 1, "network"); }
  }
  if (addresses.length && addresses.every(publicAddress)) return { address: addresses[0] };
  // Synthetic-resolver path: a hostname (never a literal address) whose local
  // answers are all in 198.18.0.0/15, optionally beside public ones (a
  // dual-stack fake-IP setup may synthesise only the A record). Accept only
  // over HTTPS on the standard port — transport routes by hostname, so a
  // split-horizon name could otherwise reach an internal service on its own
  // port behind a valid certificate — and only when public DNS independently
  // shows the name resolving exclusively to public addresses. Anything else
  // — private, empty, unverifiable — fails closed.
  if (!isIP(hostname) && url.protocol === "https:" && !url.port &&
      addresses.length && addresses.some(syntheticAddress) &&
      addresses.every((address) => syntheticAddress(address) || publicAddress(address))) {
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
    // The timeout covers connect + response headers only; a media body may
    // legitimately stream for minutes (the caller caps its size).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      headers: { "accept-encoding": "identity" },
      signal: controller.signal,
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
      clearTimeout(timer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream, { status: response.statusCode ?? 502, headers }));
    });
    request.on("error", (error) => { clearTimeout(timer); reject(error); });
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
        // Same headers-only timeout as the pinned path.
        : await (async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 30_000);
            try {
              return await fetch(url, {
                redirect: "manual",
                headers: { "accept-encoding": "identity" },
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timer);
            }
          })();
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
    // No pre-validation here: the loop top revalidates the new URL before
    // any request, and validating twice would double the DoH queries.
    url.href = next.href;
  }
}
