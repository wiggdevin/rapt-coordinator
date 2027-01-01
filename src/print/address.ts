import { PrintAddressSchema, type PrintAddress, type PrintJob, PrintJobSchema } from "../contract/jan-v1-contract.js";
import { PrintFailure } from "./http.js";

// Assigned ISO 3166-1 alpha-2 codes (IANA tzdata iso3166.tab). Intl also accepts aliases.
const countries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS
BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE
EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM
HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC
LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA
NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO
TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/));

const states = new Set(("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC AS GU MP PR VI AA AE AP").split(" "));

/** The address as it is sent. `validation` means that nobody can be sent a card there as it is written. */
export function normalizeRecipient(r: PrintAddress): PrintAddress {
  if (Object.values(r).some(value => value && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/u.test(value)))
    throw new PrintFailure("validation");
  const rawCountry = r.country_code.trim();
  if (!/^[A-Za-z]{2}$/.test(rawCountry)) throw new PrintFailure("validation");
  const country = rawCountry.toUpperCase();
  const state = r.state?.trim().toUpperCase() || undefined;
  if (!countries.has(country) || (country === "US" &&
      (!states.has(state ?? "") || !/^\d{5}(-\d{4})?$/.test(r.postal_code.trim()))))
    throw new PrintFailure("validation");
  const recipient = {
    name: r.name.trim(), line1: r.line1.trim(), line2: r.line2?.trim() || undefined,
    city: r.city.trim(), postal_code: r.postal_code.trim().toUpperCase(), country_code: country, state,
    ...(country !== "US" && { email: r.email?.trim() || undefined, phone: r.phone?.trim() || undefined }),
  };
  if (Object.values(recipient).some(v => v && v.length > 100) ||
      recipient.postal_code.length > 20) throw new PrintFailure("validation");
  const parsed = PrintAddressSchema.safeParse(recipient);
  if (!parsed.success) throw new PrintFailure("validation");
  return parsed.data;
}

export function normalize(job: PrintJob) {
  const parsed = PrintJobSchema.safeParse({ ...job, recipient: normalizeRecipient(job.recipient) });
  if (!parsed.success) throw new PrintFailure("validation");
  return parsed.data;
}
