// Test-only preload for the parent and crash writer. Forward only synthetic
// request bodies and conditional headers to the shared in-process fake S3.
// Fail inside the actual crash writer if its parent passes unrelated settings.
if (process.argv[2] === "writer" && Object.keys(process.env).some(key =>
  key.startsWith("AGENT_") || key.startsWith("VERCEL_") || key.startsWith("EDGE_") ||
  key.startsWith("PRINT_") || key.startsWith("PRODIGI_") || ["R2_BUCKET_MEDIA", "R2_BUCKET_EDGE"].includes(key))) {
  throw new Error("Unexpected crash writer settings");
}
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
  const auth = req.headers.get("authorization") ?? "";
  const agent = auth === "Bearer fixture-agent" || auth.includes("Credential=fixture-agent/");
  headers.set("x-fixture-role", agent ? "agent" : "shop");
  const path = (url.hostname === "delivery.invalid" ? "/edge-staging-abcdef" : "") + url.pathname + url.search;
  return send("http://127.0.0.1:" + process.env.FAKE_PORT + path, {
    method: req.method, headers, body: req.body, duplex: "half", signal: init?.signal ?? req.signal, redirect: "error",
  }).then(response => {
    if (response.headers.has("x-fixture-timeout")) {
      const now = Date.now;
      const offset = response.headers.get("x-fixture-timeout") === "181" ? 181_000 : 360_000;
      Date.now = () => now() + offset;
    }
    return response;
  });
};
