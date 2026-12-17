import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fetchPinned, fetchPublic, publicDnsAddresses } from "../dist/remote.js";

test("pinned transport connects to the validated address under the URL's host", async () => {
  // Real socket, no fetcher stub: this is the lookup-callback shape Node's
  // autoSelectFamily rejected (scalar address where a list was expected).
  const server = createServer((req, res) => res.end(`host=${req.headers.host} path=${req.url}`));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const { port } = server.address();
    const response = await fetchPinned(new URL(`http://media.example.org:${port}/photo.jpg`), "127.0.0.1");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), `host=media.example.org:${port} path=/photo.jpg`);
  } finally {
    server.close();
  }
});

test("a public redirect is followed only after its host is checked", async () => {
  const requests = [];
  const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 }];
  const fetcher = async (url) => {
    requests.push(url.href);
    return requests.length === 1
      ? Response.redirect("https://cdn.example.org/image.jpg", 302)
      : new Response("image bytes");
  };
  const response = await fetchPublic(new URL("https://media.example.org/image.jpg"), resolvePublic, fetcher);
  assert.equal(await response.text(), "image bytes");
  assert.deepEqual(requests, ["https://media.example.org/image.jpg", "https://cdn.example.org/image.jpg"]);
});

test("a redirect to loopback is rejected before making a second request", async () => {
  let requests = 0;
  const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 }];
  const fetcher = async () => {
    requests++;
    return Response.redirect("http://127.0.0.1/secret.jpg", 302);
  };
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/image.jpg"), resolvePublic, fetcher),
    (error) => error.code === "unsafe_url" && error.exit === 2,
  );
  assert.equal(requests, 1);
});

test("public DNS names resolving to a private address are rejected", async () => {
  let requests = 0;
  const resolvePrivate = async () => [{ address: "10.0.0.8", family: 4 }];
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/image.jpg"), resolvePrivate, async () => { requests++; return new Response(); }),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 0);
});

test("HTTPS cannot redirect to a public HTTP destination", async () => {
  let requests = 0;
  const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 }];
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/image.jpg"), resolvePublic, async () => {
      requests++;
      return Response.redirect("http://cdn.example.org/image.jpg", 302);
    }),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 1);
});

// Fake-IP / sandboxed-agent DNS: every public hostname resolves locally to a
// synthetic 198.18.0.0/15 address (measured: upload.wikimedia.org ->
// 198.18.6.206 in the blind-test runtime, real records 208.80.153.240 /
// 2620:0:860:ed1a::2:b). That used to reject every public media link.
const resolveSynthetic = async () => [{ address: "198.18.6.206", family: 4 }];
const verifyWikimedia = async () => ["208.80.153.240", "2620:0:860:ed1a::2:b"];

test("a public HTTPS link behind synthetic fake-IP DNS is accepted after public-DNS verification", async () => {
  const response = await fetchPublic(
    new URL("https://upload.wikimedia.org/wikipedia/commons/movie.webm"),
    resolveSynthetic,
    async () => new Response("video bytes"),
    verifyWikimedia,
  );
  assert.equal(await response.text(), "video bytes");
});

test("synthetic DNS is rejected when public DNS shows a private address, nothing, or cannot be checked", async () => {
  for (const verifyHost of [
    async () => ["10.0.0.8"],
    async () => ["208.80.153.240", "169.254.169.254"],
    async () => [],
    async () => { throw new Error("DoH unreachable"); },
  ]) {
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL("https://media.example.org/movie.webm"), resolveSynthetic,
        async () => { requests++; return new Response(); }, verifyHost),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0);
  }
});

test("synthetic DNS never legitimises a literal address or plain HTTP", async () => {
  for (const link of ["https://198.18.6.206/movie.webm", "http://upload.wikimedia.org/movie.webm"]) {
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL(link), resolveSynthetic,
        async () => { requests++; return new Response(); }, verifyWikimedia),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0);
  }
});

test("mixed synthetic and private answers are rejected without verification", async () => {
  let verified = 0;
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"),
      async () => [{ address: "198.18.6.206", family: 4 }, { address: "192.168.1.8", family: 4 }],
      async () => new Response(),
      async () => { verified++; return ["93.184.216.34"]; }),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(verified, 0);
});

test("literal loopback, link-local and unique-local addresses are rejected", async () => {
  for (const link of [
    "https://127.0.0.1/movie.webm",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/movie.webm",
    "https://[fe80::1]/movie.webm",
    "https://[fd00::1]/movie.webm",
    "https://localhost/movie.webm",
  ]) {
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL(link), resolveSynthetic,
        async () => { requests++; return new Response(); }, verifyWikimedia),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0);
  }
});

test("an HTTPS redirect to a host resolving privately is rejected before the second request", async () => {
  let requests = 0;
  const resolveByHost = async (hostname) => hostname === "internal.example.org"
    ? [{ address: "10.0.0.8", family: 4 }]
    : [{ address: "93.184.216.34", family: 4 }];
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/image.jpg"), resolveByHost, async () => {
      requests++;
      return Response.redirect("https://internal.example.org/secret.jpg", 302);
    }),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 1);
});

test("a redirect into synthetic DNS still needs public-DNS verification", async () => {
  let requests = 0;
  const resolveByHost = async (hostname) => hostname === "cdn.example.org"
    ? [{ address: "198.18.9.9", family: 4 }]
    : [{ address: "93.184.216.34", family: 4 }];
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/image.jpg"), resolveByHost, async () => {
      requests++;
      return Response.redirect("https://cdn.example.org/image.jpg", 302);
    }, async () => ["127.0.0.1"]),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 1);
});

test("root-dot spellings of local names are rejected before verification", async () => {
  // Measured in the fake-IP runtime: "localhost." resolves synthetically,
  // so the name guard — not just the DoH lookup — has to catch it.
  for (const link of [
    "https://localhost./movie.webm",
    "https://foo.localhost./movie.webm",
    "https://printer.local./movie.webm",
    "https://metadata.google.internal/movie.webm",
    "https://router.home.arpa/movie.webm",
  ]) {
    let verified = 0;
    await assert.rejects(
      fetchPublic(new URL(link), resolveSynthetic,
        async () => new Response(),
        async () => { verified++; return ["93.184.216.34"]; }),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(verified, 0, link);
  }
});

test("synthetic DNS requires the standard HTTPS port", async () => {
  // Transport routes by hostname; a split-horizon name must not reach an
  // internal service on its own port behind a valid certificate.
  for (const link of ["https://media.example.org:8443/movie.webm", "https://media.example.org:2375/movie.webm"]) {
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL(link), resolveSynthetic,
        async () => { requests++; return new Response(); }, verifyWikimedia),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0, link);
  }
  let requests = 0;
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"), resolveSynthetic, async () => {
      requests++;
      return Response.redirect("https://cdn.example.org:8443/movie.webm", 302);
    }, verifyWikimedia),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 1);
});

test("mixed synthetic and public answers are accepted only with public-DNS verification", async () => {
  const resolveMixed = async () => [
    { address: "198.18.6.206", family: 4 },
    { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
  ];
  const response = await fetchPublic(
    new URL("https://media.example.org/movie.webm"), resolveMixed,
    async () => new Response("video bytes"), verifyWikimedia,
  );
  assert.equal(await response.text(), "video bytes");
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"), resolveMixed,
      async () => new Response(), async () => ["10.0.0.8"]),
    (error) => error.code === "unsafe_url",
  );
  // A unique-local answer beside the synthetic one still fails closed.
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"),
      async () => [{ address: "198.18.6.206", family: 4 }, { address: "fd00::1", family: 6 }],
      async () => new Response(), verifyWikimedia),
    (error) => error.code === "unsafe_url",
  );
});

test("encoded and transition-range literal addresses are rejected", async () => {
  for (const link of [
    "https://0x7f000001/movie.webm",
    "https://2130706433/movie.webm",
    "https://0177.0.0.1/movie.webm",
    "https://2852039166/movie.webm", // 169.254.169.254
    "https://[64:ff9b::a9fe:a9fe]/movie.webm", // NAT64 embedding the metadata address
    "https://[2002:7f00:1::]/movie.webm", // 6to4 embedding loopback
  ]) {
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL(link), resolveSynthetic,
        async () => { requests++; return new Response(); }, verifyWikimedia),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0, link);
  }
  // Non-canonical Teredo in a DoH answer is not a public address.
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"), resolveSynthetic,
      async () => new Response(),
      async () => ["2001:0000:4136:e378:8000:63bf:3fff:fdd2"]),
    (error) => error.code === "unsafe_url",
  );
});

test("public DNS verification follows only the queried name's CNAME chain", async () => {
  const realFetch = globalThis.fetch;
  const doh = (body) => async () => new Response(JSON.stringify(body), { status: 200 });
  try {
    // CNAME to a private target, masked by an unrelated public record.
    globalThis.fetch = doh({ Status: 0, Answer: [
      { name: "media.example.org", type: 5, data: "internal.example.org." },
      { name: "internal.example.org", type: 1, data: "10.0.0.8" },
      { name: "unrelated.example.org", type: 1, data: "93.184.216.34" },
    ] });
    assert.deepEqual(await publicDnsAddresses("media.example.org"), ["10.0.0.8", "10.0.0.8"]);
    // A chain that terminates nowhere yields nothing, however public the
    // unrelated records are.
    globalThis.fetch = doh({ Status: 0, Answer: [
      { name: "media.example.org", type: 5, data: "gone.example.org." },
      { name: "unrelated.example.org", type: 1, data: "93.184.216.34" },
    ] });
    assert.deepEqual(await publicDnsAddresses("media.example.org"), []);
    // Non-zero DNS status is an error, never a partial answer.
    globalThis.fetch = doh({ Status: 2, Answer: [
      { name: "media.example.org", type: 1, data: "93.184.216.34" },
    ] });
    await assert.rejects(publicDnsAddresses("media.example.org"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("embedded credentials are rejected on the link and on redirects", async () => {
  let requests = 0;
  await assert.rejects(
    fetchPublic(new URL("https://user:pass@media.example.org/movie.webm"), resolveSynthetic,
      async () => { requests++; return new Response(); }, verifyWikimedia),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 0);
  await assert.rejects(
    fetchPublic(new URL("https://media.example.org/movie.webm"), resolveSynthetic, async () => {
      requests++;
      return Response.redirect("https://user:pass@cdn.example.org/movie.webm", 302);
    }, verifyWikimedia),
    (error) => error.code === "unsafe_url",
  );
  assert.equal(requests, 1);
});

test("only 198.18.0.0/15 counts as synthetic, not its neighbours", async () => {
  // Documentation ranges beside 198.18.0.0/15 are not synthetic and not
  // public; public-DNS verification must not legitimise them.
  for (const address of ["198.51.100.7", "192.0.2.1", "203.0.113.1"]) {
    const answers = [{ address, family: 4 }];
    let requests = 0;
    await assert.rejects(
      fetchPublic(new URL("https://media.example.org/movie.webm"), async () => answers,
        async () => { requests++; return new Response(); }, verifyWikimedia),
      (error) => error.code === "unsafe_url",
    );
    assert.equal(requests, 0, address);
  }
});
