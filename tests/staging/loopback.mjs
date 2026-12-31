// Test-only preload for the parent and crash writer. Forward only synthetic
// request bodies and conditional headers to the shared in-process fake S3.
const send = globalThis.fetch;
globalThis.fetch = (req, init) => {
  const url = new URL(req.url);
  const headers = new Headers();
  for (const name of ["if-match", "if-none-match", "x-amz-meta-write-id"]) {
    if (req.headers.has(name)) headers.set(name, req.headers.get(name));
  }
  // Forward a role label only. Neither a signature nor a bearer value leaves the fixture.
  const auth = req.headers.get("authorization") ?? "";
  const agent = auth === "Bearer fixture-agent" || auth.includes("Credential=fixture-agent/");
  headers.set("x-fixture-role", agent ? "agent" : "shop");
  const path = url.pathname + url.search;
  return send("http://127.0.0.1:" + process.env.FAKE_PORT + path, {
    method: req.method, headers, body: req.body, duplex: "half", signal: init.signal, redirect: req.redirect,
  });
};
