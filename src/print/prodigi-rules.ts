import { z } from "zod";
import { PrintFailure } from "./http.js";

// What both ways to Prodigi share: the pipeline (prodigi.ts) and the port for the private service (port.ts).
const LIVE = "https://api.prodigi.com/v4.0";
const SANDBOX = "https://api.sandbox.prodigi.com/v4.0";
export const PRODIGI_SKU_DIRECT = "GLOBAL-GRE-MOH-7X5-DIR";

export function prodigiBaseUrl(config: { baseUrl?: string; sandbox?: boolean }) {
  const url = (config.baseUrl?.trim() || process.env.PRODIGI_BASE_URL?.trim() ||
    (config.sandbox === false ? LIVE : SANDBOX)).replace(/\/+$/, "");
  if (![LIVE, SANDBOX].includes(url) || (config.sandbox !== undefined && config.sandbox !== (url === SANDBOX)))
    throw new PrintFailure("configuration");
  return url;
}

export function permittedAsset(asset: URL) {
  if (asset.protocol !== "https:" || asset.username || asset.password || /%(?:2f|5c|25)/i.test(asset.pathname))
    return false;
  // Reject invalid UTF-8 and dot segments hidden by path parameters.
  try {
    const path = decodeURIComponent(asset.pathname);
    if (/\p{Cc}/u.test(path) || /\/\.{1,2};/.test(path)) return false;
  } catch { return false; }
  return process.env.PRINT_ASSET_ALLOWED_HOSTS?.split(",").some(entry => {
    const rule = entry.trim();
    const slash = rule.indexOf("/");
    if (slash <= 0 || rule.slice(0, slash).toLowerCase() !== asset.host) return false;
    const prefix = rule.slice(slash).replace(/\/+$/, "");
    if (!prefix || !asset.pathname.startsWith(prefix + "/")) return false;
    return /[^\s/\p{Default_Ignorable_Code_Point}]/u.test(decodeURIComponent(asset.pathname.slice(prefix.length + 1)));
  });
}

export const orderId = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
export function validId(id: string) {
  if (!orderId.safeParse(id).success) throw new PrintFailure("validation");
  return id;
}
