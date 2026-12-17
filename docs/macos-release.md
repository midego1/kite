# Releasing the Mac app

How Kite for macOS is signed, notarised, shipped and updated, which secrets that takes, where each comes from, and the
steps the owner of the Apple Developer account runs. The plan behind it is `docs/macos-app/PLAN.md`, section 5.2; the
app itself is `apps/macos/README.md`.

No key, certificate or password is ever in this repository, in a log or in an artifact. They live as secrets of the
GitHub environments `macos-release` and `macos-beta` and reach only the workflow steps that use them, as files in the
runner's temporary folder that the job removes at its end.

## What runs where

- **Every pull request** (`.github/workflows/macos.yml`) builds `Kite.app`, signs it ad hoc with the hardened runtime
  (`apps/macos/scripts/bundle.sh`, which calls `scripts/sign.sh`), and makes the disk image as a dry run
  (`scripts/dmg.sh`): unsigned, mounted read-only, the app inside checked with `codesign`. No secret is used.
- **A `macos-v*` tag** (`.github/workflows/macos-release.yml`) runs in the environment `macos-release`, after your
  approval. It builds the app from scratch (no cache), signs it with the Developer ID certificate
  (`scripts/sign.sh <identity>`), notarises and staples it (`scripts/notarize.sh dist/Kite.app`), then makes the disk
  image, signs, notarises and staples that too, and keeps it as the run's artifact `kite-macos`. Before anything is
  built the job checks that the commit is on `main` (`apps/macos/scripts/on-main.sh`, which fetches `main` itself and
  compares full ref names, so a tag or branch named `origin/main` cannot stand in for it), whatever the environment's
  rules say, so a tag put by mistake on a commit that `main` does not contain is refused. It then publishes
  the build as the Stable update (`scripts/publish-update.sh`, below) and keeps the version's section of
  `apps/macos/CHANGELOG.md` (`scripts/release-notes.mjs`) as the artifact `kite-macos-notes`. A second job, which
  holds no secret and checks out no code (only its `GITHUB_TOKEN` may write releases), makes the GitHub release "Kite
  for macOS `<version>`" from those two artifacts. That release is never marked as the repository's latest, which
  stays the web app's.
- **A push to `main` that changes the Mac app** (`apps/macos/**` or the release workflow) runs the same build in the
  environment `macos-beta` as a Beta (`KITE_CHANNEL=beta`) and publishes it as the Beta update only: no disk image,
  no GitHub release. While one runs, the newest push after it waits and the ones in between are skipped. The job
  itself refuses a Beta from anything but `refs/heads/main`, whatever the environment's rules say.
- **A run by hand** (Actions → macOS release → Run workflow) is a `trial` by default: signed, notarised, the disk
  image as the artifact, nothing published (`macos-release`, after your approval). Choose `beta` to publish a Beta
  from `main` at once (`macos-beta`; refused on any other branch).
- **These checks only catch mistakes.** The workflow and `on-main.sh` come from the tagged or dispatched commit, so a
  malicious commit can change or delete them. What keeps a release in the right hands is the tag ruleset and the
  environments' required reviewers (step 1).
- **Without the secrets** the release job's first step names the missing ones in a notice and the run's summary, and
  every other step is skipped. The run stays green, so `main` never shows a failure for secrets that are not set yet.
  Without the update secrets, or without the public key in the app's `Info.plist`, only the publishing step is
  skipped, with a notice: the disk image is still the release. Until you make the environments (step 1), GitHub
  makes each one, empty and unprotected, the first time a run names it; that is harmless, because it holds no secret.

## Updates

The app updates itself with [Sparkle](https://sparkle-project.org) 2 (`scripts/sparkle-version.sh` pins the release
and its SHA-256; `bundle.sh` puts the framework in `Contents/Frameworks` and its licence in `Contents/Resources`).
**Kite → Check for Updates…** asks at once, Sparkle also checks by itself once a day after asking the person the first
time, and **Kite → Get Beta Updates** chooses the channel.

- **One feed, two channels.** `https://kite-updates.midego.net/macos/appcast.xml` (`SUFeedURL` in
  `apps/macos/resources/Info.plist`) lists the newest ten updates of each channel. A Stable update names no channel,
  so every installation is offered it; a Beta update says `<sparkle:channel>beta</sparkle:channel>`, which only an
  app with Get Beta Updates on is offered. A build made with `KITE_CHANNEL=beta` starts on Beta, any other on Stable,
  until the person chooses (the choice is kept in Kite's data folder, `updates.json`).
- **What's new is in the feed.** Each update carries its notes as Markdown in its `<description>`: a Stable update
  its version's section of `apps/macos/CHANGELOG.md`, a Beta the "Unreleased" one (`scripts/release-notes.mjs`). So
  the feed's signature covers them; a signed feed cannot link to notes elsewhere unless those are signed too. The
  feed also names the app it is for (`<sparkle:bundleIdentifier>net.midego.kite</sparkle:bundleIdentifier>`), which
  the app requires (`SURequireFeedBundleIdentifier`), so a feed signed with the same key for anything else is refused.
- **Everything is signed.** Each archive (the notarised and stapled app, `Kite-<version>-<build>-<digest>.zip`, or
  `Kite-<version>-<build>-beta-<digest>.zip` for a Beta; the digest is the start of its SHA-256, so an archive is never
  replaced, even when a build is published again) carries an EdDSA signature in the feed, and the feed carries one of
  its own (`SURequireSignedFeed`). The app checks both with the public key in its `Info.plist` (`SUPublicEDKey`) and
  refuses anything else, on top of the Developer ID signature and notarisation it checks anyway. Without a public key
  in the `Info.plist` the updater does not start and both menu items do nothing (the command palette leaves them
  out), which is what every build before step 5 below gets.
- **Publishing** (`scripts/publish-update.sh`) refuses an app without a notarisation ticket and a private key that
  does not belong to the app's public key, zips the app, signs the archive and checks that signature with the public
  key, reads the current feed from R2, adds the update with `scripts/appcast.mjs`, signs the feed, and uploads the
  archive and then the feed. The archive is uploaded only if no object has its name yet (`If-None-Match: *`); one
  that is there already has the same digest, so it is kept and the log says so. The feed is replaced only if nobody
  changed it in between (its ETag), so two releases at once cannot drop each other's update; the second one fails and
  is simply run again.

## The secrets

All of them are secrets of both environments, `macos-release` and `macos-beta` (Settings → Environments → the
environment → Environment secrets), not of the repository, so only a job in one of them can read them. The commands
below store each one in both at once.

| Secret | What it is | Where it comes from |
| --- | --- | --- |
| `MACOS_DEVELOPER_ID_P12` | The Developer ID Application certificate with its private key, as a `.p12` file in base64 | Exported from Keychain Access (step 2) |
| `MACOS_DEVELOPER_ID_P12_PASSWORD` | The password the `.p12` was exported with | Chosen at the export (step 2) |
| `APPLE_TEAM_ID` | The team's ten-character ID, which picks the right identity from the certificate file | developer.apple.com → Account → Membership details |
| `APPLE_API_KEY_P8` | An App Store Connect API key for the notary service: the whole `.p8` file, as text | App Store Connect → Users and Access → Integrations (step 3) |
| `APPLE_API_KEY_ID` | That key's ID | The same page, beside the key |
| `APPLE_API_ISSUER_ID` | The issuer ID of the team's API keys | The same page, above the list of keys |

For updates (steps 5 and 6):

| Secret | What it is | Where it comes from |
| --- | --- | --- |
| `SPARKLE_ED_PRIVATE_KEY` | Sparkle's EdDSA private key, as `generate_keys -x` exports it (one line of base64) | Made on your Mac (step 5) |
| `R2_ACCESS_KEY_ID` | The access key ID of an R2 API token that may write only the update bucket | Cloudflare dashboard → R2 → Manage API tokens (step 6) |
| `R2_SECRET_ACCESS_KEY` | That token's secret access key | The same page, shown once |
| `R2_BUCKET` | The bucket's name, `kite-macos-updates` | Chosen in step 6 |
| `R2_ENDPOINT` | The bucket's S3 endpoint, `https://<account id>.r2.cloudflarestorage.com` | The same page |

The public half of the Sparkle key is not a secret: it goes into `apps/macos/resources/Info.plist` in a pull request.

## Steps for the account owner

These are run once, on a Mac signed in to the Apple Developer account as its Account Holder (only that role may make
Developer ID certificates), with the GitHub CLI signed in to this repository (`gh auth status`).

### 1. Make the environments

In the repository's Settings → Environments → New environment, make `macos-release`:

- **Required reviewers:** yourself. A release then waits for your approval before the job starts.
- **Deployment branches and tags:** Selected branches and tags, with the tag rule `macos-v*` and the branch `main`.
  A run from any other branch is refused before it can read a secret.

and `macos-beta`:

- **Deployment branches and tags:** Selected branches and tags, with only the branch `main`.
- **Required reviewers:** yourself. Each Beta then waits for your approval, as a release does. A Beta is not a
  lesser target: it is signed with the same Developer ID, its archive is signed with the same EdDSA key and uploaded
  with the same R2 token into the same bucket as Stable updates, and it goes into the same feed. A run that could
  publish a Beta without you could therefore also replace what every Stable installation is offered. A merge to
  `main` is not that approval either: its branch rule asks for no approving review (its required check is the
  independent review). A Beta you do not approve is simply never published, and the newest one waiting replaces the
  older ones.

Then protect the tags themselves, so that only you can make a release: Settings → Rules → Rulesets → New ruleset →
New tag ruleset, named "macOS release tags":

- **Enforcement status:** Active.
- **Target tags:** Include by pattern, `macos-v*`.
- **Bypass list:** Repository admin (you), so you can still push a release tag.
- **Rules:** Restrict creations, Restrict updates and Restrict deletions.

Anyone else who can push to the repository is then refused when pushing, moving or deleting a `macos-v*` tag. This
ruleset and the two environments' required reviewers are the security boundary. The workflow's own checks (the
commit is on `main`, a Beta runs from `main`) only catch mistakes, such as a tag on the wrong commit: they run from
the tagged or dispatched commit, which could change them.

Then, in the terminal you run the next steps in, define this helper. It asks for a value once, or reads it from a
file, and stores it in both environments, without the value appearing on a command line or in the shell's history
(it works in zsh, the Mac's shell, and in bash):

```sh
kite_secret() {
  local value
  if [ -t 0 ]; then
    printf '%s: ' "$1"
    IFS= read -rs value
    echo
  else
    value="$(cat)"
  fi
  for environment in macos-release macos-beta; do
    printf '%s' "$value" | gh secret set "$1" --env "$environment" -R midego1/kite || return 1
  done
}
```

### 2. The Developer ID Application certificate

1. In Xcode → Settings → Accounts, choose the team, then Manage Certificates → + → **Developer ID Application**.
   (Or make a certificate signing request with Keychain Access → Certificate Assistant → Request a Certificate From a
   Certificate Authority, saved to disk, and upload it at developer.apple.com → Certificates → + → Developer ID
   Application; then open the downloaded certificate so it lands in the login keychain.)
2. In Keychain Access → login → My Certificates, select "Developer ID Application: … (TEAMID)" with its private key
   under it, then File → Export Items as `DeveloperID.p12`, with a long random password.
3. Store both, and the team ID, without them passing through the clipboard or the shell history:

   ```sh
   base64 -i DeveloperID.p12 | kite_secret MACOS_DEVELOPER_ID_P12
   kite_secret MACOS_DEVELOPER_ID_P12_PASSWORD   # asks for the value
   kite_secret APPLE_TEAM_ID                     # asks for the value
   rm DeveloperID.p12
   ```

   The certificate and its key stay in your login keychain; that is the copy to keep.

### 3. The notarisation key

1. In App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys, choose +, name it
   "Kite notarisation" and give it the **Developer** role. Download the `AuthKey_<ID>.p8` file: Apple offers it only
   once.
2. Store it with its key ID and the issuer ID shown on that page:

   ```sh
   kite_secret APPLE_API_KEY_P8 < AuthKey_XXXXXXXXXX.p8
   kite_secret APPLE_API_KEY_ID      # asks for the value
   kite_secret APPLE_API_ISSUER_ID   # asks for the value
   ```

3. Keep the `.p8` file in a password manager, or delete it: a lost key is revoked and replaced on the same page.

### 4. Try it before the first release

Run the workflow by hand on `main` (Actions → macOS release → Run workflow, kind `trial`), approve it, and wait for
the artifact. Without a tag it builds whatever version `main` has. Then, on any Mac:

```sh
spctl --assess --type open --context context:primary-signature --verbose=4 Kite-*.dmg   # "accepted, source=Notarized Developer ID"
xcrun stapler validate Kite-*.dmg
```

Mount the image, drag Kite to Applications and open it: no warning should appear.

### 5. The Sparkle signing key

Sparkle's tools come with the release `bundle.sh` downloads. On your Mac, in a checkout of the repository, export
the private key into a folder of its own outside the checkout, never into the repository's files, so it cannot be
committed by accident (`apps/macos/.gitignore` ignores the name `sparkle-private-key` as well, as a second guard):

```sh
cd apps/macos
scripts/bundle.sh                                      # once, to download Sparkle (or any earlier bundle did)
tools="$PWD/target/sparkle/2.11.0/bin"
"$tools/generate_keys"                                 # makes the key in your login keychain, prints the public key
keydir="$(mktemp -d)"                                  # a private folder outside the checkout
"$tools/generate_keys" -x "$keydir/sparkle-private-key"
kite_secret SPARKLE_ED_PRIVATE_KEY < "$keydir/sparkle-private-key"
rm -rf "$keydir"
```

The key in your login keychain is the copy to keep (back it up with the keychain, or export it again with `-x` into a
password manager). Then open a pull request that puts the public key (`generate_keys -p` prints it again) into
`SUPublicEDKey` in `apps/macos/resources/Info.plist`. Only builds from after that merge can update themselves, so the
first release after it is the first one people get updates from; earlier downloads are replaced by hand once.

### 6. The R2 bucket for the feed

In the Cloudflare dashboard of the account that holds `midego.net`:

1. **R2 → Create bucket**, named `kite-macos-updates`, location automatic.
2. In the bucket's **Settings → Custom Domains → Connect Domain**, enter `kite-updates.midego.net`. Leave the public
   `r2.dev` address off: the feed is reached only through the custom domain, whose address is in every app.
3. **R2 → Manage API tokens → Create API token**, named "Kite macOS updates", permission **Object Read & Write**,
   applied to the bucket `kite-macos-updates` only, no expiry (or one you note down). Store what it shows once:

   ```sh
   kite_secret R2_ACCESS_KEY_ID       # asks for the value
   kite_secret R2_SECRET_ACCESS_KEY   # asks for the value
   kite_secret R2_ENDPOINT            # https://<account id>.r2.cloudflarestorage.com
   printf kite-macos-updates | kite_secret R2_BUCKET
   ```

The feed is uploaded with `Cache-Control: no-cache` and each archive with an hour's cache, which Cloudflare's cache in
front of the custom domain honours by default; no cache rule is needed.

## Making a release

1. In a pull request, set the new version in `apps/macos/Cargo.toml` (`[workspace.package]`) and move the entries
   under "Unreleased" in `apps/macos/CHANGELOG.md` under that version.
2. Once it is merged, tag the merge commit and push the tag:

   ```sh
   git tag macos-v0.2.0 <merge commit>
   git push origin macos-v0.2.0
   ```

3. Approve the waiting job in the run (Review deployments). The job refuses a tag that does not name the version in
   `Cargo.toml`, or whose version has no section with entries in the changelog.
4. Once steps 5 and 6 are done, the run publishes the update; its summary names the archive. Installed apps are
   offered it at their next check, or at once with Check for Updates.
5. The GitHub release "Kite for macOS 0.2.0" follows with the disk image and the notes; link to it for downloads. A
   rerun leaves a release that exists as it is (edit it on GitHub if needed).

## Betas

Every merge to `main` that changes the Mac app starts a Beta run in `macos-beta`, which waits for your approval (step
1) and publishes the Beta once it finishes. It carries the same version as the last release with a higher
build number, which Sparkle shows as "Kite 0.2.0 (1234)". Anyone who wants Betas installs the current release and
turns on Kite → Get Beta Updates; turning it off again waits for the next Stable release with a higher build number,
it never goes back to an older version. The feed keeps the newest ten updates of each channel, and
`publish-update.sh` deletes the archives of the ones it drops. A Beta that breaks something is replaced by merging a
fix, which publishes the next Beta.

## When something leaks or expires

- **The certificate (the `.p12` file, or the secret holding it):** treat its private key as stolen. A Developer ID
  certificate cannot be revoked from the Certificates page: ask Apple to revoke it through Apple Developer Support
  (developer.apple.com/contact), naming the certificate ("Developer ID Application: … (TEAMID)" and its serial number,
  shown in Keychain Access → Get Info) and when it leaked. Then make a new certificate (step 2) and set both secrets
  again. Once Apple revokes it, assume every release signed with it no longer installs or opens, notarised or not:
  make a new release with the new certificate, replace the downloads that pointed at the old one, and tell the people
  who use Kite to download it again. That release needs a version of its own: the tag `macos-v<version>` of the
  current one exists already, and Sparkle offers only a build whose number is higher than the installed one's. So
  merge a pull request that raises the version in `apps/macos/Cargo.toml` and adds its section to
  `apps/macos/CHANGELOG.md` (its merge commit raises the build number, the commit count), then tag that version
  ("Making a release"). Where you can, publish it as an update before the revocation takes effect, so installed apps
  update while they still open.
- **Only the `.p12` password:** without the file it opens nothing. Export the certificate again with a new password
  (step 2) and set both secrets.
- **The API key:** revoke it in App Store Connect and make a new one (step 3).
- **The R2 token:** roll or delete it in R2 → Manage API tokens and set the two secrets again (step 6). It can only
  write the update bucket.
- **The Sparkle private key:** whoever holds it can sign an update the apps accept, but must also serve it from the
  feed's address and sign it with your Developer ID, so first make sure the bucket and the domain are yours alone
  (roll the R2 token). Never publish the private key's file, even briefly. An installed app checks the feed and every
  archive with the one public key it carries, and a feed carries one signature, so one feed cannot serve apps on the
  old key and apps on the new one. The move therefore uses a second feed:
  1. Make the new key pair (step 5) without replacing the secret yet, and merge a pull request that puts the new
     public key in `SUPublicEDKey` and a new feed address in `SUFeedURL` (`apps/macos/resources/Info.plist`), for
     example `https://kite-updates.midego.net/macos/appcast-2.xml`, with a new version as for a certificate above.
     Reject the Beta that merge starts (Review deployments): it would fail at publishing anyway, because the secret's
     key does not belong to that app.
  2. Build and notarise that version (a run by hand, step 4) and publish it by hand into the **old** feed, signed with
     the **old** key: the archive with `sign_update`, the item added with `scripts/appcast.mjs`, the feed signed with
     `sign_update` and uploaded as `publish-update.sh` does. Add it without a channel, so Beta installations take it
     too. Installed apps accept it because the old key signed both,
     and accept the new key inside it because the app is signed with the same Developer ID (Sparkle refuses a change
     of key that is not). Once updated they read only the new feed.
  3. Set `SPARKLE_ED_PRIVATE_KEY` to the new key in both environments (`kite_secret`, step 1), then tag that version
     as usual: its run makes the disk image and
     starts the new feed with it. From then on every release is published as usual into the new feed, which
     `publish-update.sh` takes from the app's `SUFeedURL` and signs with the new key (it refuses a key that does not
     belong to the app it publishes, so the tag must come after the secret).
  4. Leave the old feed as it is, signed with the old key and offering that one update, for as long as the bucket
     exists: an installation that was not running, or had automatic checks off, still finds it at its next check
     and moves over then. Do not publish to the old feed again. An installation that cannot update any more (one
     too old to open, or with updates turned off) is moved by downloading the current disk image from the GitHub
     release. If the old key leaked, its holder could still sign for the old feed, which is why the bucket and the
     domain must be yours alone first.
- A Developer ID certificate lasts five years. The release job fails at signing once it has expired, with codesign
  naming the certificate.

## Checks on a pull request that changes this

The scripts have no secrets to try on a pull request, so they are checked as far as they can be without them: the ad
hoc signature and the dry-run disk image on the macOS VM, `apps/macos/scripts/appcast.test.mjs` (the feed and the key
checks), `release-notes.test.mjs` and `on-main.test.mjs` (the check that a commit is on `main`, against a throwaway
repository) in the scripts job, and `shellcheck` and `actionlint` locally. A change to `notarize.sh` or the release
job is tried for real with a run by hand on `main` after it merges (step 4), `publish-update.sh` with the first Beta
after it merges, and the GitHub release job with the next tag.
