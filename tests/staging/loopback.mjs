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
  for (const name of ["if-match", "if-none-match", "x-amz-meta-write-id"]) {
    if (req.headers.has(name)) headers.set(name, req.headers.get(name));
  }
  const path = url.pathname + url.search;
  return send("http://127.0.0.1:" + process.env.FAKE_PORT + path, {
    method: req.method, headers, body: req.body, duplex: "half", signal: init.signal, redirect: "error",
  });
};
