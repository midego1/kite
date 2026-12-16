# Releasing the Mac app

How Kite for macOS is signed, notarised, shipped and updated, which secrets that takes, where each comes from, and the steps
the owner of the Apple Developer account runs. The plan behind it is `docs/macos-app/PLAN.md`, section 5.2; the app
itself is `apps/macos/README.md`.

No key, certificate or password is ever in this repository, in a log or in an artifact. They live as secrets of the
GitHub environment `macos-release` and reach only the workflow steps that use them, as files in the runner's
temporary folder that the job removes at its end.

## What runs where

- **Every pull request** (`.github/workflows/macos.yml`) builds `Kite.app`, signs it ad hoc with the hardened runtime
  (`apps/macos/scripts/bundle.sh`, which calls `scripts/sign.sh`), and makes the disk image as a dry run
  (`scripts/dmg.sh`): unsigned, mounted read-only, the app inside checked with `codesign`. No secret is used.
- **A `macos-v*` tag, or a run by hand** (`.github/workflows/macos-release.yml`) runs in the environment
  `macos-release`. It builds the app from scratch (no cache), signs it with the Developer ID certificate
  (`scripts/sign.sh <identity>`), notarises and staples it (`scripts/notarize.sh dist/Kite.app`), then makes the disk
  image, signs, notarises and staples that too. The disk image is kept as the run's artifact `kite-macos`. Before
  anything is built the job checks that the commit is on `main` (`apps/macos/scripts/on-main.sh`, which fetches `main`
  itself and compares full ref names, so a tag or branch named `origin/main` cannot stand in for it), whatever the
  environment's rules say, so a tag put by mistake on a commit that `main` does not contain is refused.
  That check only catches mistakes: the workflow and the script come from the tagged or dispatched commit, so a
  malicious commit can change or delete them. What keeps a release in the right hands is the tag ruleset and the
  environment's required reviewers (step 1). A tag's build is then published as the Stable update
  (`scripts/publish-update.sh`, below); a run by hand never publishes.
- **Without the secrets** the release job's first step names the missing ones in a notice and the run's summary, and
  every other step is skipped. The run stays green, so `main` never shows a failure for secrets that are not set yet.
  Without the update secrets, or without the public key in the app's `Info.plist`, only the publishing step is
  skipped, with a notice: the disk image is still the release.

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
- **Everything is signed.** Each archive (`Kite-<version>-<build>-<digest>.zip`, the notarised and stapled app; the
  digest is the start of its SHA-256, so an archive is never replaced, even when a build is published again) carries an
  EdDSA signature in the feed, and the feed carries one of its own (`SURequireSignedFeed`). The app checks both with
  the public key in its `Info.plist` (`SUPublicEDKey`) and refuses anything else, on top of the Developer ID signature
  and notarisation it checks anyway. Without a public key in the `Info.plist` the updater does not start and both
  menu items do nothing (the command palette leaves them out), which is what every build before step 5 below gets.
- **Publishing** (`scripts/publish-update.sh`) refuses an app without a notarisation ticket and a private key that
  does not belong to the app's public key, zips the app, signs the archive and checks that signature with the public
  key, reads the current feed from R2, adds the update with `scripts/appcast.mjs`, signs the feed, and uploads the
  archive and then the feed. The feed is replaced only if nobody changed it in between (its ETag), so two releases at
  once cannot drop each other's update; the second one fails and is simply run again.

## The secrets

All of them are secrets of the environment `macos-release` (Settings → Environments → macos-release → Environment
secrets), not of the repository, so only a job in that environment can read them.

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

### 1. Make the environment

In the repository's Settings → Environments → New environment, name it `macos-release`, then:

- **Required reviewers:** yourself. A release then waits for your approval before the job starts.
- **Deployment branches and tags:** Selected branches and tags, with the tag rule `macos-v*` and the branch `main`.
  A run from any other branch is refused before it can read a secret.

Then protect the tags themselves, so that only you can make a release: Settings → Rules → Rulesets → New ruleset →
New tag ruleset, named "macOS release tags":

- **Enforcement status:** Active.
- **Target tags:** Include by pattern, `macos-v*`.
- **Bypass list:** Repository admin (you), so you can still push a release tag.
- **Rules:** Restrict creations, Restrict updates and Restrict deletions.

Anyone else who can push to the repository is then refused when pushing, moving or deleting a `macos-v*` tag. This
ruleset and the environment's required reviewers are the security boundary. The workflow's own check that the commit
is on `main` only catches mistakes, such as a tag on the wrong commit: it runs from the tagged commit, which could
change it.

### 2. The Developer ID Application certificate

1. In Xcode → Settings → Accounts, choose the team, then Manage Certificates → + → **Developer ID Application**.
   (Or make a certificate signing request with Keychain Access → Certificate Assistant → Request a Certificate From a
   Certificate Authority, saved to disk, and upload it at developer.apple.com → Certificates → + → Developer ID
   Application; then open the downloaded certificate so it lands in the login keychain.)
2. In Keychain Access → login → My Certificates, select "Developer ID Application: … (TEAMID)" with its private key
   under it, then File → Export Items as `DeveloperID.p12`, with a long random password.
3. Store both, and the team ID, without them passing through the clipboard or the shell history:

   ```sh
   base64 -i DeveloperID.p12 | gh secret set MACOS_DEVELOPER_ID_P12 --env macos-release -R midego1/kite
   gh secret set MACOS_DEVELOPER_ID_P12_PASSWORD --env macos-release -R midego1/kite   # asks for the value
   gh secret set APPLE_TEAM_ID --env macos-release -R midego1/kite                     # asks for the value
   rm DeveloperID.p12
   ```

   The certificate and its key stay in your login keychain; that is the copy to keep.

### 3. The notarisation key

1. In App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys, choose +, name it
   "Kite notarisation" and give it the **Developer** role. Download the `AuthKey_<ID>.p8` file: Apple offers it only
   once.
2. Store it with its key ID and the issuer ID shown on that page:

   ```sh
   gh secret set APPLE_API_KEY_P8 --env macos-release -R midego1/kite < AuthKey_XXXXXXXXXX.p8
   gh secret set APPLE_API_KEY_ID --env macos-release -R midego1/kite      # asks for the value
   gh secret set APPLE_API_ISSUER_ID --env macos-release -R midego1/kite   # asks for the value
   ```

3. Keep the `.p8` file in a password manager, or delete it: a lost key is revoked and replaced on the same page.

### 4. Try it before the first release

Run the workflow by hand on `main` (Actions → macOS release → Run workflow), approve it, and wait for the artifact.
Without a tag it builds whatever version `main` has. Then, on any Mac:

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
gh secret set SPARKLE_ED_PRIVATE_KEY --env macos-release -R midego1/kite < "$keydir/sparkle-private-key"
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
   gh secret set R2_ACCESS_KEY_ID --env macos-release -R midego1/kite       # asks for the value
   gh secret set R2_SECRET_ACCESS_KEY --env macos-release -R midego1/kite   # asks for the value
   gh secret set R2_ENDPOINT --env macos-release -R midego1/kite            # https://<account id>.r2.cloudflarestorage.com
   gh secret set R2_BUCKET --env macos-release -R midego1/kite --body kite-macos-updates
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
   `Cargo.toml`.
4. Once steps 5 and 6 are done, the run ends by publishing the update; its summary names the archive. Installed apps
   are offered it at their next check, or at once with Check for Updates.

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
  2. Build and notarise that version (a run by hand, step 4) and publish it by hand into the **old** feed, signed with
     the **old** key: the archive with `sign_update`, the item added with `scripts/appcast.mjs`, the feed signed with
     `sign_update` and uploaded as `publish-update.sh` does. Installed apps accept it because the old key signed both,
     and accept the new key inside it because the app is signed with the same Developer ID (Sparkle refuses a change
     of key that is not). Once updated they read only the new feed.
  3. Set `SPARKLE_ED_PRIVATE_KEY` to the new key, then tag that version as usual: its run makes the disk image and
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

The scripts have no secrets to try on a pull request, so they are checked as far as they can be without them: the
ad hoc signature and the dry-run disk image on the macOS VM, `apps/macos/scripts/appcast.test.mjs` (the feed and the
key checks), `release-notes.test.mjs` and `on-main.test.mjs` (the check that a commit is on `main`, against a
throwaway repository) in the scripts job, and `shellcheck` and `actionlint` locally. A change to `notarize.sh` or the
release job is tried for real with a run by hand on `main` after it merges (step 4); `publish-update.sh` only with the
next tag.
