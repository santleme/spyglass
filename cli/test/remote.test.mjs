import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fetchPinned, fetchPublic } from "../dist/remote.js";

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
