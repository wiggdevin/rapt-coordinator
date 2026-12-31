// Closed vocabulary of describeDrillError at the pinned private revision.
// Match the entire stream, never a substring or an arbitrary provider code.
const storeCodes = new Set([
  "NoUsableETag", "IncompleteReply", "BodyReadFailed", "BodyTooLarge", "NetworkError", "ShardChanged", "Unknown",
  "AccessDenied", "BadDigest", "ClientDisconnect", "EntityTooLarge", "ExpiredRequest", "IncompleteBody",
  "InternalError", "InvalidBucketName", "InvalidObjectName", "MissingContentLength", "NoSuchBucket",
  "NoSuchKey", "NotEntitled", "ObjectLockedByBucketPolicy", "PreconditionFailed", "ServiceUnavailable",
  "SignatureDoesNotMatch", "TooManyRequests", "Unauthorized", "InvalidAccessKeyId", "InvalidArgument",
  "InvalidRequest", "MethodNotAllowed", "NotImplemented", "RequestTimeTooSkewed", "SlowDown",
]);
const refusals = new Set([
  "ledger_unavailable", "ledger_not_fresh", "ledger_behind_pointer", "ledger_behind_commit",
  "restriction_unreadable", "published_shard_unreadable", "ref_key_unknown", "shard_too_large",
  "pointer_missing", "pointer_exists", "pointer_untrusted", "signer_untrusted",
]);
const messages = new Set([
  "Unexpected error",
  "The head in the bucket is not the one that this run wrote",
  "The request is not JSON",
  "The request names a copy twice",
  "Two cards of the request disagree about their edition",
  "EDGE_PUBLIC_BASE_URL must be a plain https URL",
  "CLOUDFLARE_ACCOUNT_ID is not a bare lower-case account id",
  "R2 bucket name is not valid",
  "Edge publish gave up after 6 attempts: lost the race for the head object",
]);
const field = /^(?:request|prefix|generation|ledger(?:\.(?:epoch|seq))?|cards(?:\.(?:0|[1-9]\d*)(?:\.(?:copy_id|edition_id|state|design_id|bundle_sha256|bundle_url|min_shell_version|publication_rev|release_epoch))?)?)$/;

export function recognisedEdgeReason(reason: string, settings: readonly string[]) {
  if (messages.has(reason)) return true;
  const store = /^(?:Edge publish gave up after 6 attempts: )?R2 (?:get|put|head) failed: (?:[1-5]\d\d|no response) ([A-Za-z]+)$/.exec(reason);
  if (store) return storeCodes.has(store[1]!);
  const refused = "Edge publish refused: ";
  if (reason.startsWith(refused)) return refusals.has(reason.slice(refused.length));
  const missing = "Missing environment: ";
  if (reason.startsWith(missing)) return reason.slice(missing.length).split(", ").every(key => settings.includes(key));
  const invalid = "The request is not valid at: ";
  return reason.startsWith(invalid) && reason.slice(invalid.length).split(", ").every(path => field.test(path));
}
