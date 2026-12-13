import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchPublic } from "../dist/remote.js";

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
