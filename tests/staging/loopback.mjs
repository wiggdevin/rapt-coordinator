// Test-only preload for the parent and crash writer. Forward only synthetic
// request bodies and conditional headers to the shared in-process fake S3.
const send = globalThis.fetch;
globalThis.fetch = (req, init) => {
  if (typeof req === "string") {
    if (new URL(req).origin !== "https://api.sandbox.prodigi.com" || init.redirect !== "manual") throw new Error();
    req = new Request(req, init);
  }
  const url = new URL(req.url);
  const headers = new Headers();
  for (const name of ["content-type", "if-match", "if-none-match", "x-amz-meta-write-id"]) {
    if (req.headers.has(name)) headers.set(name, req.headers.get(name));
  }
  if (url.hostname.endsWith(".vercel.app") || url.hostname === "api.vercel.com") {
    headers.set("x-fixture-host", url.hostname);
    if (req.headers.get("authorization") === "Bearer invalid-drill-token") headers.set("x-denied", "1");
    if (req.headers.has("authorization") !== (url.hostname === "api.vercel.com")) throw new Error();
  }
  const path = url.pathname + url.search;
  return send("http://127.0.0.1:" + process.env.FAKE_PORT + path, {
    method: req.method, headers, body: req.body, duplex: "half", signal: init?.signal ?? req.signal, redirect: "error",
  }).then(response => {
    if (response.headers.has("x-fixture-timeout")) {
      const now = Date.now;
      Date.now = () => now() + 360_000;
    }
    return response;
  });
};
