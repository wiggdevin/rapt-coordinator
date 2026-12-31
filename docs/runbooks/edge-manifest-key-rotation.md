# Edge manifest key rotation and recovery

**Everything about the new publisher applies once `rapt-private` #5 lands.**
Checked at its `3eccc4e`: check this page again after it merges. No publisher
host, scheduled publish or player exists yet. `main` there has only an older
shared-key scheme: one key, no overlap, and nothing publishes with it.

| Setting | What it does |
| --- | --- |
| `EDGE_MANIFEST_ES256_PRIVATE_KEY` | Secret. Signs the manifest head. |
| `EDGE_MANIFEST_KID` | The name of that key. Not a secret. New for every key. |
| `EDGE_MANIFEST_SIGNING_KEY` | Secret, 32 characters or more. Despite the name it signs nothing: it derives the card and order references. |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The publisher and the signed media links. The ledger uses the same names: give these their own token. |

Live values and live operations stay inside a protected GitHub Actions
environment: see [who runs live operations](README.md#who-runs-live-operations).
**No workflow rotates these keys yet.** Do not do it by hand. Keep things as
they are and escalate to the owner. The steps below are what that workflow must
do. Revoking a Cloudflare token is the exception: the Lead or the owner does it by
hand ([how](README.md#revoking-a-secret-by-hand)). Who makes a replacement and
puts it in GitHub is not settled: escalate, and copy no value to your machine.

## Know this first

- Players have the public keys built in. A player trusts a new key only after a
  release.
- The earlier keys (`previousKeys`, `previousRefs`) are options in code, not
  settings. Every rotation needs a change to the publisher host.
- A head lives for 10 minutes. If publishing stops for that long, every card shows
  as temporarily unavailable.
- **Do not overwrite a secret during a change.** Save the new value under a new
  secret name and keep the old one until the change is finished. GitHub never
  shows a saved secret again, and roll back needs the old value.
- **Never delete an old `EDGE_MANIFEST_SIGNING_KEY` value.** Keep it as long as
  anyone may hold a reference made with it.
- No second copy of these two keys is agreed yet. A saved GitHub secret cannot
  be read back, so ask the owner to have new edge keys saved in the owner's vault
  first and only then in GitHub, as the ledger's keys are. The reference key
  matters most: it cannot be replaced once a restriction is published.
- **Before you need it:** ask the owner to build a second, unused public key into
  every player, with its private key saved in a protected environment that no
  running job uses. A leaked key can then be replaced without waiting for a
  release to add the new one.

## When to rotate

- At once after a leak.
- Otherwise only on the owner's decision. A signing key change needs two player
  releases.

## Signing key: order of steps

1. Create a new P-256 key and a `kid` that was never used. The job must not print
   the private key. Derive the public `x` and `y` from the new private key:
   players pin exactly these. The publisher cannot catch a wrong pairing, because
   it trusts its own key.
2. Release players, and the health monitor, that pin **both** public keys. Wait
   until builds with only the old key are out of use.
3. Deploy every publisher with the old public key in `previousKeys`. Then switch
   the private key and `kid` in one deployment. If they are saved one at a time,
   save the private key **first** and the `kid` **last**. The other order can
   publish a head that players refuse and that no publisher will replace.
4. Publish `v2/jwks.json` again with both keys, then publish. Require the result
   `published`. Check that the head names the new `kid` and that a player pinning
   only the new key accepts it.
5. Remove `previousKeys`. Before step 4 passes, the publisher would stop with
   `pointer_untrusted`.
6. Wait more than 10 minutes after the last head signed with the old key. Then
   release players without the old key, and publish `v2/jwks.json` with only the
   new one. Destroy the old private key after that release has settled.

**Roll back.** Where both settings change, the same rule holds: private key
first, `kid` last.

- At step 2: release the old player again.
- After step 3 or 4: restore the old key and `kid`, **and pass the new public key
  in `previousKeys`**. Without it the publisher stops with `pointer_untrusted`.
- After step 5: the same, with `previousKeys` added back.
- After step 6, while you still hold the old private key: release players and the
  health monitor that pin **both** keys again, and wait until builds with only
  the new key are out of use. Then restore the old key and `kid` with the new
  public key in `previousKeys`, and publish `v2/jwks.json` with both.
- After the old private key is destroyed there is no way back. Rotate again with
  a new key.

## Reference key: order of steps

The rule: every publisher has both keys before anything hands out a new
reference.

1. In the publisher host, pass a deriver for the old key in `previousRefs`.
2. Deploy all publishers together with the new `EDGE_MANIFEST_SIGNING_KEY` and
   the old one in `previousRefs`. A publisher that knows only one of them drops
   the other's references.
3. Publish. Require `published` and read the warnings. `restriction_unmatched`
   means an edition is off because a withdrawn copy or deleted order could not be
   named under the new key. Reinstating the edition alone does not lift it. First
   put the missing copy or order back into the ledger's answer, with the old key
   still in `previousRefs`, then issue a new witnessed reinstatement of the
   edition. Every run reports it until then. Wait 10 minutes.
4. Only then let whatever issues references use the new key.
5. Remove `previousRefs` only when nobody holds an old reference. If references
   are printed on cards, never.

**Forgetting `previousRefs` can publish without any error and break every old
reference.**

**Roll back:** while both keys are configured, move the issuers back to the old
one. After `previousRefs` was removed, configure the old key as the setting and
the newer one in `previousRefs`, or publishing stops with `ref_key_unknown`.

## If the signing key leaked

Players that pin it accept the holder's manifests until a release removes it.
Only a player release ends that.

1. **First decide whether the holder could also write to the bucket.** If yes or
   unsure: revoke the R2 token now ([below](#the-r2-token-for-the-edge-and-media-buckets)),
   do **not** pass the leaked key in `previousKeys`, and escalate. Stop here.
   Removing a bad head needs a tool that does not exist, and restrictions held
   only in the old manifest can be lost. The ledger must be checked for every
   restriction first.
2. Use the standby key, or create a new key and `kid`.
3. Release players that pin **only** the new key, and switch the publisher at the
   same time. Pass the leaked public key in `previousKeys` only until one publish
   returns `published`. Then publish `v2/jwks.json` again with only the keys
   players should pin.

Players that pin only the old key show every card as temporarily unavailable
until they update. That is the cost of a safe switch.

## If the reference key leaked

It cannot sign or forge a manifest. Rotate with the reference key steps. Once you
remove the leaked key from `previousRefs`, references made with it stop working.

## If a key is lost

- **Signing key:** publishing stops and every card goes unavailable within 10
  minutes, until players with a new key ship. A standby key shortens this. When
  you switch, pass the lost key's public half in `previousKeys` until one publish
  returns `published`, or the publisher stops with `pointer_untrusted`.
- **Reference key:** old references can never be matched again. It is worse if
  any card or order restriction has been published: the publisher then refuses
  every publish with a new key (`ref_key_unknown`), new withdrawals included, and
  every card goes unavailable within 10 minutes. No workflow or tool repairs
  this. Escalate at once. The way back is to remove the head and start again with
  `bootstrap` at a higher generation, and only after someone has checked that the
  ledger lists every restriction.

## The R2 token for the edge and media buckets

1. Create a second token limited to those buckets. A person has to, and how is
   not settled yet. Do not use Cloudflare's "Roll":
   the old secret stops working at once.
2. Put it in the protected environment and restart the publisher, the link minter
   and whatever runs the media deletion sweeps. They read it once.
3. Check one publish and one new media link.
4. Wait 5 minutes, the longest life of a signed link. Then the Lead or the owner
   revokes the old token and it is
   [proven refused](README.md#revoking-a-secret-by-hand).

**Roll back:** until step 4 the old token still works. If you no longer hold it,
create another.

**Leaked:** the Lead or the owner revokes it at once, in the Cloudflare dashboard
under R2, Account Details, Manage next to API Tokens. **Prove it:** the page no
longer offers the token you saw there before, and a read with the old token fails
with `R2 get failed: 401` or `403`. Until a protected job has shown that, record
it as not proven. Publishing and media links fail until a new token is in place,
and after 10 minutes every card shows as unavailable. Revoke anyway.
Then treat the customer photos as read, changed or deleted (they have no backup)
and tell the owner. Run the health check on the head and shards before you trust
them. It does not read `v2/jwks.json`: publish that again from your own public
keys, and never take a player's pinned keys from the bucket. Changing the
manifest keys does not affect media links.

## Check it worked

- The health check passes with exactly the public keys you expect players to have.
- The head names the expected `kid`.
- A player check against the public address, with the pinned keys, answers as
  before: an active card plays, a withdrawn card does not.

## Never

- Reuse a `kid` for a different key.
- Sign with a key that released players do not pin.
- Let players fetch keys from `jwks.json` at run time.
- Run publishers with different sets of keys.
- Create the private key where its output is recorded. The command in the
  publisher's documentation prints it to the terminal.
- Put either key in a file, chat, ticket, pull request, command line or log.
