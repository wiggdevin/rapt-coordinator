import { type PrintJob, PrintJobSchema } from "../contract/jan-v1-contract.js";
import { PrintFailure } from "./http.js";

const regions = new Intl.DisplayNames("en", { type: "region", fallback: "none" });

const states = new Set(("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC AS GU MP PR VI AA AE AP").split(" "));

export function normalize(job: PrintJob) {
  const r = job.recipient;
  const country = r.country_code.trim().toUpperCase();
  const state = r.state?.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || !regions.of(country) || /^(ZZ|XX|EU|UN|XA|XB|QO)$/.test(country)
      || (country === "US" && !states.has(state ?? ""))) throw new PrintFailure("validation");
  const recipient = {
    name: r.name.trim(), line1: r.line1.trim(), line2: r.line2?.trim() || undefined,
    city: r.city.trim(), postal_code: r.postal_code.trim().toUpperCase(), country_code: country, state,
    ...(country !== "US" && { email: r.email?.trim(), phone: r.phone?.trim() }),
  };
  if (Object.values(recipient).some(v => v && (v.length > 100 || /[\x00-\x1f]/.test(v))) ||
      recipient.postal_code.length > 20) throw new PrintFailure("validation");
  const parsed = PrintJobSchema.safeParse({ ...job, recipient });
  if (!parsed.success) throw new PrintFailure("validation");
  return parsed.data;
}
