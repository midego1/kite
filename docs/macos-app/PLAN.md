# Kite voor macOS: het plan (Rust + GPUI)

Status: **goedgekeurd op 15 december 2026** (alle adviezen; de besluiten staan in sectie 6). Er is nog niets gebouwd behalve twee wegwerp-spikes. Hiermee bouwen we versie 1.

Achtergrond: [RESEARCH.md](RESEARCH.md) (onderzoek van 7 december: Mailflare's Mac-app, de Kite-API, wat er aan de serverkant ontbreekt). Dat onderzoek adviseerde Swift. Na de A/B-test van beide spikes koos Michiel Rust + GPUI, voorlopig tot het beslismoment aan het eind van fase 2 (besluit 1). Dit plan gaat daarvan uit. Wat in het onderzoek over de server staat, is op `e99e26da` opnieuw nagelopen en klopt nog. Sectie 2 noemt de details.

De regels waar alles hieronder op terug te voeren is:

1. **Snelheid boven alles.** Elke interactie heeft een budget, en CI meet het op elke PR (sectie 4).
2. **Ons eigen glas-ontwerp**, hetzelfde als de glas-componenten van de web-app (`src/app/glass.css`, `src/components/glass/kit/`, `docs/kite-inbox/DESIGN.md`).
3. **Sneller dan Mailflare's Mac-app**, die traag opstartte (130 opeenvolgende queries, issue #10), nieuwe mail ophaalt door te pollen (issue #7) en een SwiftUI-lijst met handmatige windowing heeft.

---

## 0. In het kort

- **Stack:** Rust, met GPUI (de UI-laag van Zed) vastgezet op een Zed-releasetag. Wat GPUI niet kan, doen we met de systeemonderdelen via `objc2`: HTML-mail (WKWebView), Keychain, meldingen, Dock-badge, Sparkle, Delen en Quick Look.
- **Data:** de UI leest alleen uit een lokale SQLite-database (WAL + FTS5), net als in de spike. Een sync-engine op de achtergrond praat met Kite over **JMAP**. Acties gaan eerst lokaal en dan via een outbox naar de server.
- **Server:** Kite heeft JMAP, maar mist vier dingen voor een snelle native client: aanmelden voor apps, een wijzigingslog (`Email/changes`), realtime met een app-token en zoeken via FTS5 in JMAP. Dat zijn vier kleine tot middelgrote Kite-PR's (sectie 2.6).
- **v1:** één Kite-account met al zijn mailboxen. Lezen, triëren, zoeken, schrijven en offline werken, met een commandopalet (⌘K), in licht en donker glas, getekend, genotariseerd en bijgewerkt via Sparkle. Lanes, AI, Screener, notities en snooze komen in v1.x.
- **Plaats:** `apps/macos/` in deze repo, met een gedeelde Rust-kern in `apps/macos/crates/kite-core` die ook op Linux bouwt en test.
- **Tijd:** ruwweg **12 tot 17 weken** tot v1, met de serverwerk-PR's parallel (sectie 5.4).

### De metingen waarop de keuze rust

Gemeten door Michiel op een M5 Pro met een 120 Hz-scherm, op dezelfde synthetische mail (50.000 berichten):

| Interactie | GPUI (`spike/macos-gpui-fps`, `bf7c1770`) | Swift (`spike/macos-swift`, PR #530) | Budget (p95) |
|---|---|---|---|
| Scrollen | 120 fps, ergste frame 17,8 ms, 0,3 % haperingen | niet vergeleken | ≥ 97 % van de schermfrequentie, ergste frame ≤ 25 ms, ≤ 1 % haperingen |
| Opstarten tot eerste rijen (warm) | p50 174 ms (shaders tijdens het opstarten gecompileerd) | p50 244 ms | ≤ 150 ms |
| Gesprek openen, getekend | p50 18,6 ms | 10 ms | ≤ 50 ms |
| Zoeken, per toetsaanslag | p50 33 ms, p95 88 ms (de snelle query zelf: 2 ms headless) | 19 ms | ≤ 30 ms |
| Weergave wisselen | p50 16 ms | 34 ms | ≤ 100 ms |

Wat dit betekent voor het plan:

- Scrollen, opstarten en weergave wisselen zijn de sterke punten van GPUI.
- **Zoeken haalt het budget nog niet.** De query kost 2 ms, dus de rest zit in het opnieuw opbouwen en tekenen van de lijst. Dat is het eerste performance-werk in fase 2 (sectie 4.3). De GPUI-klok stopt pas als het frame getekend is, de Swift-klok al als de data vervangen is, dus 33 tegen 19 ms is iets gunstiger voor GPUI dan het lijkt.
- **Opstarten:** 174 ms is gemeten met `runtime-shaders`. Met shaders die bij de build al gecompileerd zijn (de releasebuild) verwachten we onder 150 ms te komen. Dat meten we in fase 1.
- Gesprek openen is ruim binnen budget, ook al is Swift sneller.

---

## 1. Techniek

### 1.1 Rust + GPUI, vastgezet op een Zed-tag

- GPUI komt uit de Zed-repo, als git-dependency op een **releasetag van Zed**, nooit op `main`. Nu is dat `v1.31.0` = `d62d34e7670e83f6972ce583a54530bab66e8d9e` (7 december 2026), met de crates `gpui` en `gpui_platform` (feature `font-kit`). Dit is dezelfde rev als de spike.
- **Rust-toolchain** vast in `rust-toolchain.toml`: de versie waarmee Zed die tag bouwt (nu 1.100.1). Die gaat alleen omhoog samen met een GPUI-bump.
- **`Cargo.lock` staat in git.** Geen `cargo update` zonder reden.
- Op de crates.io-versies van `gpui` wachten we niet. Die lopen achter op Zed en `gpui_platform` gaat mee in dezelfde tag.

**Bijhouden, met een vaste route:**

1. Een geplande GitHub-workflow (wekelijks) kijkt of Zed een nieuwe stabiele tag heeft en opent dan een issue "GPUI-bump naar vX.Y".
2. We bumpen **op ons moment**, ongeveer eens per maand of als we een fix nodig hebben. Nooit vlak voor een release.
3. Een bump is één eigen PR: `chore(macos): GPUI naar Zed vX.Y`. Hij past de rev, de toolchain en onze code aan. CI draait de volledige benchmark en vergelijkt met `main` (sectie 4.4). Een bump die een budget breekt, gaat niet erin.
4. Hebben we een patch op GPUI nodig, dan komt die in een fork `midego1/zed` op een branch vanaf de tag (`kite/v1.31.0`), is hij zo klein mogelijk en sturen we hem upstream. De fork is een noodventiel en geen werkwijze.
5. Onze code raakt GPUI zoveel mogelijk via onze eigen glas-kit (`kite-glass`, sectie 3.4). Een API-wijziging in GPUI raakt dan vooral de kit en niet elk scherm.

### 1.2 Wat native blijft (via `objc2`)

Alle glue zit in **één crate, `kite-mac`**. De rest van de app ziet alleen een Rust-trait (`Platform`) met een nep-implementatie voor tests op Linux.

| Onderdeel | Hoe | Opmerking |
|---|---|---|
| HTML-mail lezen | `WKWebView` in het GPUI-venster via `gpui::NativeView` (al werkend in de spike met `--features webview`) | Een pool van twee vooraf opgewarmde webviews. JavaScript uit, een niet-persistente data store, een CSP plus een `WKContentRuleList` die alle externe content blokkeert. "Afbeeldingen laden" gaat alleen via Kite's eigen `/api/remote-images`. Platte-tekstmail tekenen we native in GPUI, zonder webview |
| Schrijven (composer) | Ook een `WKWebView`, met een kleine contentEditable-editor die we zelf meeleveren | Zo krijgen we IME, spellingcontrole, autocorrectie, dicteren en Services gratis, en dat zijn precies de dingen die GPUI niet heeft. Kopteksten (Aan, Cc, Onderwerp) zijn GPUI-velden (sectie 3.5) |
| Aanmelden | `ASWebAuthenticationSession` (objc2-authentication-services) | Een browser-login met PKCE, dus wachtwoord, TOTP en passkeys werken zonder dat de app een wachtwoord ziet |
| Geheimen | Keychain via de crate `security-framework` | Tokens per server en gebruiker |
| Meldingen | `UNUserNotificationCenter` (objc2-user-notifications) | Met de acties Archiveren en Gelezen. Werkt alleen in een getekende `.app` |
| Dock-badge | `NSApp.dockTile.setBadgeLabel` | Ongelezen in Inbox, over alle mailboxen |
| Updates | Sparkle 2 (`Sparkle.framework` in de bundle, `SPUStandardUpdaterController` via `msg_send!`) | EdDSA-getekende appcast |
| Delen, Quick Look | `NSSharingServicePicker`, `QLPreviewPanel` | Bijlagen bekijken, mail delen als `.eml` |
| Bestanden | `NSOpenPanel`/`NSSavePanel`, slepen via `NSPasteboard` | Bijlagen toevoegen en opslaan |
| Netwerkstatus, slaap | `NWPathMonitor`, `NSWorkspace`-meldingen voor slapen en wekken | Direct opnieuw synchroniseren na het wekken of als het netwerk terugkomt |

Menu's en sneltoetsen zijn native in GPUI zelf, dus daar is geen glue voor nodig.

### 1.3 Risico's van GPUI vóór 1.0, en wat we eraan doen

| Risico | Wat we doen |
|---|---|
| **De API verandert.** Het platform is in 2026 opgesplitst (`gpui_platform`, `gpui_macos`) en `NativeView` en AccessKit zijn erbij gekomen | Vastzetten op een tag, bumpen op ons moment in een eigen PR met een benchmark (1.1). Al onze schermen gaan via de `kite-glass`-kit, dus een wijziging raakt één laag |
| **Zed's prioriteiten zijn niet de onze.** Iets waar wij op leunen (`NativeView`, de frame-limiter, toetsafhandeling) kan veranderen of breken | Een rooktest in CI per bump, die de webview, de toetsen en het scrollen controleert. Een fork met een patch-queue als noodventiel. Fixes sturen we upstream |
| **Geen tekstvelden.** Geen `NSTextField` of `NSTextView` | De composer-body is een WKWebView (1.2). Voor eenregelige velden (zoeken, Aan, Onderwerp) bouwen we één `KiteTextField` op GPUI's `EntityInputHandler`, het patroon uit GPUI's `input`-voorbeeld, met IME (marked text), selectie, plakken en ongedaan maken. Dat is één keer werk (M), met een eigen toetsenbord- en IME-testlijst. Als alternatief bekijken we de `Input` van `gpui-component`, maar alleen als die op onze tag bouwt |
| **Toegankelijkheid moet met de hand.** AccessKit is er, maar elk element heeft rollen en labels nodig | Rollen en labels zitten één keer in de kit (rij, knop, lijst, veld, melding). Per fase een VoiceOver-checklist. De rij heeft een gesproken leesmarkering, zoals op het web |
| **Geen achtergrondvervaging of Liquid Glass in het venster** | Achter onze panelen ligt alleen onze eigen lucht. We vervagen die lucht dus één keer (klein, op de CPU, bij elke luchtstap) en tekenen het vervaagde stuk onder elk paneel. Dat ziet eruit als echt glas en kost bijna niets (3.3) |
| **Frame-limiter.** GPUI tekent standaard maar 30 fps in een venster dat geen focus heeft of in Low Power Mode, en 60 fps bij hitte. Daardoor gaf de eerste meting 30 fps | Ons eigen beleid, ingesteld in `WindowOptions`: de volle schermfrequentie als het venster focus heeft en tijdens scrollen, maximaal 60 fps zonder focus en in Low Power Mode. GPUI tekent alleen bij een wijziging, dus stil staan kost niets. Elke scrollmeting legt vast of het venster focus had, of Low Power Mode aan stond en hoe warm de Mac was |
| **Weinig documentatie, de code van Zed is de handleiding** | `docs/macos-app/gpui-notes.md` met wat we leren (patronen, valkuilen, wat er per bump veranderde) |
| **Bouwtijd en grootte.** De eerste build kloont Zed (ongeveer 1 GB, 5 tot 10 minuten) | CI cachet `~/.cargo/git`, `~/.cargo/registry` en `target/` per lockfile, plus sccache. Releasebuilds met thin LTO |
| **Licenties** | GPUI is Apache-2.0 en past bij Kite's AGPL-3.0. `cargo-deny` in CI controleert de licentie van elke crate, en weigert GPL-only crates uit Zed die we per ongeluk meetrekken |
| **De keuze is voorlopig** (besluit 1) | Er is een hard beslismoment aan het eind van fase 2 (5.4): haalt zoeken dan nog steeds geen 30 ms p95, of werkt de composer in de WKWebView niet goed, dan heroverwegen we. De Rust-kern (store, sync, zoeken) blijft dan bruikbaar onder een Swift-UI (via UniFFI, zoals Mailflare het doet) |

### 1.4 Metal-toolchain op buildmachines

- GPUI compileert zijn Metal-shaders **bij de build**. Daar is de Metal-toolchain voor nodig, en Xcode 26 levert die niet meer standaard mee.
- **Elke buildmachine en CI-runner** krijgt `xcodebuild -downloadComponent MetalToolchain`, en CI cachet die stap. Een releasebuild zonder vooraf gecompileerde shaders kan niet: het buildscript controleert dat.
- `--features runtime-shaders` is er alleen voor een ontwikkel-Mac zonder toolchain. Het maakt het opstarten trager, dus het telt nooit mee voor een meting of release. De opstartmeting in de spike (174 ms) gebruikte het nog.
- Xcode zelf hebben we nodig voor de SDK, de Metal-toolchain, `codesign`, `notarytool` en `stapler`, niet als IDE. Ontwikkelen kan gewoon met `cargo`.

---

## 2. Sync: hoe de app bij blijft met de Kite-server

### 2.1 Het principe: local-first

- **De UI leest alleen de lokale database.** Nooit een netwerkantwoord op het pad van een klik naar een frame.
- **Een sync-engine (per account, op een eigen thread met async I/O)** schrijft op de achtergrond in de database. De UI hertekent op basis van wijzigingen in de database (de engine stuurt "deze ids zijn veranderd" naar de UI).
- **Acties** (gelezen, ster, archiveren, verplaatsen, verwijderen, spam) worden in **één transactie** lokaal toegepast en in de `outbox` gezet. De rij verandert in hetzelfde frame en de server volgt later.

### 2.2 De lokale store (SQLite + FTS5, zoals de spike)

- `rusqlite` met bundled SQLite (FTS5 ingebouwd), WAL, `synchronous=NORMAL`, 64 MB page cache, 256 MB mmap. Dit zijn de pragma's van de spike.
- Eén database per account, in `~/Library/Application Support/Kite/<account>/mail.sqlite`. Bijlagen staan in `~/Library/Caches/Kite/` en mogen weggegooid worden.
- Tabellen: hetzelfde als de spike, aangevuld voor sync:
  - `account`: server, gebruiker, JMAP-account-id, capabilities.
  - `sync_state`: JMAP-states per type, cursors voor het aanvullen.
  - `mailbox` (Kite-mailbox = adres, met kleur), `folder` (rol of eigen map).
  - `message`: alleen de kolommen voor de lijst, plus de Kite-vlaggen.
  - `conversation`: de gematerialiseerde lijstrij met ongelezen en totaal, voor de leesmarkering in achtsten.
  - `body`: apart, zodat `message` klein en warm blijft.
  - `attachment`: alleen metadata.
  - `message_fts`: contentless FTS5, `unicode61 remove_diacritics 2`, `prefix='2 3'`.
  - `outbox`: acties met poging, stap en fout.
- Migraties van het schema zitten in de app, genummerd en getest. Is een migratie onmogelijk, dan gooien we de cache weg en synchroniseren opnieuw, want de server is de bron.

### 2.3 Eerste sync, delta's en live

1. **Aanmelden** (sectie 2.5), dan **één JMAP-request** met `Mailbox/get`, `Identity/get` en per rol en map een `Email/query` plus een back-referenced `Email/get` met alleen de lijstvelden. Dat is maximaal 32 calls per request. Er wordt **nooit map voor map** gelopen, wat precies de fout van Mailflare was.
2. **Zodra de eerste pagina binnen is, tekent de Inbox.** Daarna:
   - de inhoud (bodies) van het eerste scherm van elke Inbox;
   - de rest van het offline-venster op lage prioriteit, 50 per request (standaard de laatste 90 dagen of de nieuwste 5.000 per mailbox, wat het grootst is; besluit 9);
   - gepauzeerd op batterij onder 20 % en in Low Power Mode.
3. **Delta's:** `Email/changes`, `Mailbox/changes` en `Thread/changes` vanaf de opgeslagen state, plus een `Email/get` van wat er veranderd is. Dat is één request.
   - Dit kan pas als Kite een wijzigingslog heeft (B2). **Tot dan** gebruiken we wat er al is: de JMAP-state is per mailbox een revisieteller (`jmap_mailbox_revisions`, migratie 0042). De app ziet welke mailbox veranderd is, vraagt daarvan het nieuwste venster opnieuw op en vergelijkt. Dat is trager, maar werkt vanaf dag één. Als de server `cannotCalculateChanges` antwoordt, valt de app altijd hierop terug.
4. **Live:** een WebSocket naar `/api/realtime`. Het event `revision` (of `new_message`) start stap 3. **Geen polling zolang de socket open is.** Polling (elke 60 s) is er alleen als de socket dicht is, plus een sync bij het wekken en als het netwerk terugkomt. Doel: nieuwe mail binnen 2 s op het scherm.
5. **Inhoud vooruit lezen:** eerst het open gesprek, dan de buren in de lijst (vorige en volgende), dan de rest.
6. **Zoeken buiten het venster** gaat naar de server, en de resultaten worden opgeslagen als gewone samenvattingen (2.4).

### 2.4 Offline, conflicten en versturen

**Offline**
- Lezen werkt over het hele offline-venster.
- Acties en verzonden mail staan in de `outbox`, die na een herstart blijft bestaan en opnieuw afgespeeld wordt zodra er netwerk is.
- De titelbalk laat rustig zien dat de app offline is en hoeveel er wacht.

**Conflicten.** Kite heeft **mappen, geen labels**: een bericht staat in precies één map of status. Dat maakt het eenvoudig:

| Wijziging | Regel |
|---|---|
| Gelezen, ster (`$seen`, `$flagged`) | Patches per veld, die je veilig opnieuw kunt sturen. Zolang er een lokale actie wacht, wint lokaal. Na de bevestiging wint de server (de laatste schrijver wint per veld) |
| Archiveren, verplaatsen, prullenbak, spam | Eén `mailboxIds`-patch per bericht, in volgorde. Heeft de server het bericht ondertussen ergens anders neergezet, dan wint de laatste actie die bij de server binnenkomt. Na het afspelen haalt de sync de echte toestand op |
| Bericht op de server verwijderd | Lokaal ook weg. Wachtende acties erop vervallen stil |
| Lokaal verwijderd, nog niet bevestigd | Een sync haalt het nooit terug |
| Ongedaan maken (⌘Z of de toast) | Staat de actie nog in de outbox, dan valt hij weg. Is hij al verstuurd, dan wordt de omgekeerde actie aangeboden. Acties die elkaar opheffen (gelezen, dan ongelezen) worden samengevoegd |

**Versturen**
- Concepten worden opgeslagen met `Email/set` in Drafts (al aanwezig) en een paar seconden na de laatste toetsaanslag gesynchroniseerd.
- **Ongedaan maken van versturen doet de app zelf.** Het bericht blijft in de outbox gedurende de `undoSendSeconds` van de gebruiker, en pas dan roept de app `EmailSubmission/set` aan. Daarvoor is geen serverwijziging nodig. Wordt de app in die tijd gesloten, dan gaat het bij de volgende start alsnog weg, en dat zeggen we in de UI.
- Versturen gebeurt in stappen die vastgelegd worden (concept opgeslagen, ingediend, bevestigd). Na een verloren antwoord gaat de app verder vanaf de laatste stap, en verstuurt dus nooit twee keer.
- Kite's lijst met teruggekaatste adressen werkt al via JMAP (`invalidRecipients`). De app toont die net als de web-composer.
- Versturen vanaf een gekoppeld account (send-as) mag nu alleen vanuit de web-composer (`connectedAccounts: true`). Besloten is dat app-tokens met `mail:send` het ook mogen (besluit 8); B1 regelt dat.

### 2.5 Aanmelden

- De app vraagt om "het adres van je Kite", haalt `/.well-known/oauth-authorization-server`, `/.well-known/jmap` en `/api/version` op, controleert de **capabilities** (geen versienummer, want een deploy kan voor zijn migraties uit lopen), registreert zichzelf als OAuth-client (dynamische registratie bestaat al) en opent de login in `ASWebAuthenticationSession`.
- Het token komt in de Keychain. Een account verwijderen trekt de grant op de server in.
- Mist de server iets, dan zegt de app dat in gewone woorden ("Deze Kite moet eerst bijgewerkt worden") en valt waar het kan terug.

### 2.6 Server-endpoints: wat er is en wat erbij moet

**Wat er al is en wat de app gebruikt:**

| Endpoint | Waarvoor | Opmerking |
|---|---|---|
| `/.well-known/jmap`, `/jmap/*` | Mailboxen, berichten, threads, concepten, identiteiten, versturen, blobs | Limieten: 32 calls en 10 MB per request, 200 objecten per `get`, 250 ids per query, 4 gelijktijdige requests. Mail met status Screener zit er niet in (goed voor v1). Geen snooze |
| `/.well-known/oauth-authorization-server`, `/api/oauth/register`, `authorize`, `token`, `revoke`, `grants` | OAuth 2.1 met PKCE, dynamische registratie, refresh-rotatie | **Alleen gekoppeld aan de resource `/mcp`.** Redirects: https of http op loopback. Een loopback-redirect (RFC 8252 §7.3) werkt dus al, maar het token dat de app zo krijgt geldt alleen voor `/mcp`, niet voor `/jmap` |
| `/api/realtime` | WebSocket naar de Durable Object per gebruiker. Events `revision`, `new_message`, `agent_suggestion`, `message_summary`, `module_notice` | Leest het token **alleen uit de `ep_session`-cookie** |
| `/api/remote-images` | Externe afbeeldingen via Kite, zodat het IP van de lezer verborgen blijft | Alleen met een sessie |
| `/api/v1/messages?q=…&mode=hybrid` | Zoeken op de server, ook op betekenis | Een API-sleutel met scope `read` |
| `/api/version` | Welke build de server draait | |
| De web-routes (`/api/messages/**`, `/api/send`, …) | | Alleen met een sessie. Ze accepteren wel `Authorization: Bearer <sessietoken>` zonder CSRF-controle, maar de login geeft dat token alleen als httpOnly-cookie. Er is geen app-token |

**Wat erbij moet, als normale Kite-PR's** (met tests, docs en een `changelog.d`-fragment):

| PR | Wat | Nodig voor | Grootte |
|---|---|---|---|
| **B1. Aanmelden voor apps** | Een tweede OAuth-resource "app" naast `/mcp`, die geldt voor `/jmap`, `/api/realtime`, `/api/remote-images` en een korte lijst REST-routes. App-scopes (`mail:read`, `mail:organize`, `mail:send`). Een private-use redirectschema in reverse-DNS-vorm (`net.midego.kite:/oauth`), zodat `ASWebAuthenticationSession` werkt. Een guard `requireSessionOrAppUser` plus een uitbreiding van `tests/route-auth.test.mjs`. "Apps en apparaten" in Instellingen, met laatst gebruikt en Intrekken. Intrekken bij een wachtwoordwijziging gebeurt al (`endAccessStatements` trekt OAuth-grants in). Send-as voor app-tokens met `mail:send`: `getAuthorizedSenderAddress` accepteert een adres van een gekoppeld account ook voor zo'n token, en blijft het weigeren voor API-sleutels, MCP en gewone JMAP (besluit 8) | Fase 2 | M |
| **B2. Wijzigingslog en `/changes`** | Een interne tabel `mail_changes` (volgnummer, mailbox, type, id, thread), gevuld door triggers op `messages`, `folders`, `mailboxes` en `mailbox_access`. Opgeruimd na 30 dagen door de dagelijkse cron. `Email/changes`, `Mailbox/changes`, `Thread/changes` en `Identity/changes`. Een state is een volgnummer plus een install-epoch, zodat een restore een volledige sync afdwingt. Niet in de backups (`INTERNAL_TABLES`). Over te nemen uit upstream Mailflare #154, met vermelding in `NOTICE` | Fase 3. Tot dan de revisie-terugval (2.3) | M |
| **B3. Realtime voor app-tokens** | `/api/realtime` accepteert een app-token als Bearer (de Origin-controle laat Bearer nu al door). De JMAP-EventSource krijgt zijn events van de hub, in plaats van elke 30 s de database te pollen | Fase 3 | S |
| **B4. Zoeken in JMAP via FTS5** | De `text`- en `body`-filters van `Email/query` gebruiken nu `LIKE`. Die moeten via `messages_fts` lopen (`buildSearchConditions`), zodat zoeken buiten het offline-venster snel is | Fase 2 | S |
| B5. Een Kite-capability in JMAP | Extra Email-eigenschappen: `kite:authWarning` (uit `deriveSenderAuthWarning`), `kite:attachmentRisk`, `kite:snoozedUntil` (ook instelbaar), een kleur per mailbox, het aantal notities. Een eigen filter voor Screener-mail | Gebouwd tijdens fase 3 en 4. De waarschuwingen komen in v1 als B5 gemerged is voor fase 5 begint; is hij later, dan gaan ze naar v1.1 (besluit 7) en wacht v1 er niet op. Snooze, Screener en notities zijn v1.x | M |
| B6. Uitgesteld versturen in JMAP | `sendAt` in de toekomst en `undoStatus: pending`, op de bestaande wachtrij van Kite | Niet nodig voor v1 (de app houdt het zelf vast). Pas voor iOS of clients van derden | S |
| B7. Push als de app dicht is (APNs-relay) | | Alleen voor iOS | L |

Het risico op bijlagen: JMAP-blobdownloads slaan de risicocontrole van het web over. De app past dezelfde regels **lokaal** toe. De lijsten in `src/lib/email/attachment-risk.ts` zijn puur en worden naar Rust overgezet, met een test die de twee lijsten naast elkaar legt.

---

## 3. Scope van v1 en het ontwerp

### 3.1 v1: de kleinste versie die Michiel elke dag gebruikt

**Erin:**

- **Account:** één Kite-server en één gebruiker, met al zijn mailboxen. De weergave "Alle mailboxen" en per mailbox.
- **Mappen:** Inbox, Met ster, Verzonden, Concepten, Archief, Spam, Prullenbak en eigen mappen.
- **Lijst:** de lijstweergave (rail, lijst, lezer), gesprekken met de leesmarkering in achtsten, de mailbox-tag op elke rij, en drie dichtheden.
- **Lezen:**
  - HTML in de WKWebView. Externe afbeeldingen geblokkeerd, met een knop "Afbeeldingen laden".
  - Platte tekst native.
  - Eerdere berichten ingeklapt.
  - Bijlagen met Quick Look en Opslaan, met de risicowaarschuwing.
- **Triëren:** archiveren, verwijderen, gelezen of ongelezen, ster, verplaatsen en spam. Alles optimistisch, met een toast en ⌘Z.
- **Toetsen:** de enkele toetsen van het web (`j`/`k`, `e`, `#`, `!`, `s`, `⇧I`/`⇧U`, `r`/`a`/`f`, `c`, `/`, `g`-reeksen, `?`) plus de Mac-combinaties in de menubalk.
- **Commandopalet (⌘K):** elke actie van de app is erin te vinden en te doorzoeken, met zijn toets erbij. Het toont ook wat bij het open bericht en de geselecteerde rijen hoort, net als op het web. Palet, menubalk, toetsen en het `?`-overzicht lezen allemaal uit één actieregister (`kite-core`), zodat geen actie ergens ontbreekt of twee keer gebouwd wordt.
- **Zoeken:**
  - lokaal via FTS5, met de operatoren `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `is:starred`, `before:`, `after:` en "zinnen";
  - de server vult aan na 250 ms zonder typen.
- **Schrijven:**
  - nieuw, antwoorden, allen antwoorden en doorsturen;
  - eenvoudige opmaak: vet, cursief, links, lijsten, citaat;
  - bijlagen toevoegen en concepten synchroniseren;
  - kiezen uit welk adres je verstuurt (identiteiten);
  - ongedaan maken van versturen.
- **Systeem:** meldingen met Archiveren en Gelezen, de Dock-badge en offline lezen plus de outbox.
- **Uiterlijk:** licht en donker glas (volgt het systeem), Fira Sans en een stilstaande lucht.
- **Distributie:** getekend, genotariseerd, met Sparkle-updates en een DMG.

**Expliciet niet in v1** (de meeste komen in v1.x):

- Lanes (Naast elkaar). Die werkten al in de spike: v1.1.
- Snooze, Screener en conversatie-notities (hebben B5 nodig): v1.x. Afzender- en phishing-waarschuwingen komen in v1 als B5 op tijd is, anders in v1.1 (besluit 7).
- AI: samenvattingen, Write with Kite, For you, vertalen: v1.x, alleen via de assistent van de server, zonder AI-sleutels in de app.
- Meer dan één server of gebruiker tegelijk: v1.x (het schema houdt er al rekening mee).
- Direct Gmail, Outlook of IMAP: nooit. Kite's gekoppelde accounts doen dat al op de server.
- Agenda, Drive, Money Watch en andere modules.
- Een bewegende pixellucht (v1.1), Spotlight, Handoff, App Intents, een menubalk-item, Nederlands in de UI (v1.1) en sjablonen.
- iOS, de App Store en push als de app dicht is.

### 3.2 Hoe het glas-ontwerp naar GPUI gaat

De bron is dezelfde als op het web: de tokens in `src/app/glass.css` (licht en nacht), de regels in `docs/kite-inbox/DESIGN.md` en de onderdelen in `src/components/glass/kit/`. We kopiëren geen CSS. We vertalen de tokens naar één Rust-module.

| Ontwerp (web) | In GPUI |
|---|---|
| **Tokens** (`--glass-*`, oklch, licht en nacht) | Een gegenereerd `tokens.rs`. Een klein script leest `glass.css` en schrijft de waarden, zodat web en app nooit uit elkaar lopen. Een test in CI faalt als `tokens.rs` verouderd is |
| **Lucht** (verloop `--sky-1..7`, twee velden, pixelwolken van 5px-cellen met Bayer-8×8) | Een eigen GPUI-element. In v1 het verloop plus de stilstaande wolken, berekend uit dezelfde ruis als `pixel-sky-utils.ts` (overgezet, met een test die enkele cellen naast de TS-versie legt). In v1.1 beweegt hij, met 2 stappen per seconde zoals op het web, en staat hij stil zonder focus, in Low Power Mode en met Verminder beweging |
| **Panelen op een diepte** (`far` rail 0,64, `middle` lijst 0,72, `near` lezer 0,9, `clear` 0,1, `float` 0,96; vervaging 28 px) | Een `GlassSheet`-element. De achtergrond is een vervaagde uitsnede van **onze eigen lucht**: bij elke luchtstap wordt de luchtbuffer (klein, één pixel per cel) één keer op de CPU vervaagd en als afbeelding onder elk paneel getekend, met daarover de tint van het token. Zo krijgen we echt bevroren glas zonder dat GPUI backdrop blur hoeft te kunnen. `float` (0,96) en `near` (0,9) hebben bijna geen vervaging nodig |
| **Rand en schaduw** (1px `--edge`, `--lit` aan de bovenkant, schaduw `0 22px 44px -22px`) | GPUI's `border`, een binnenlijn van 1 px en `shadow` (box-shadow met offset, blur en spread) |
| **Rondingen en tussenruimte** (paneel 18 px, besturing 10 px, tussenruimte 12 px) | `rounded`, `gap` en `p` in de kit |
| **Lettertype** Fira Sans 400/500/700 plus Condensed 500/700, tabelcijfers | Meegeleverd in de bundle (OFL), geladen via GPUI's tekstsysteem. Condensed alleen voor aantallen, tags en toetsen. Menu's en systeemdialogen blijven in het systeemlettertype |
| **Leesmarkering** (een schijf gevuld in achtsten) | Een `canvas`-pad, dezelfde regel als `glass-row-utils.ts` (overgezet met dezelfde testgevallen) |
| **Mailbox-kleur** (`color-mix` naar zwart of wit) | Dezelfde mix in Rust. De contrasttest (4,5:1 voor tekst, 3:1 voor markeringen) draait ook op de Rust-tokens |
| **Minder transparantie, meer contrast, donker** | We lezen `NSWorkspace` en het uiterlijk van `NSApp` uit (via `kite-mac`) en schakelen naar de vaste vullingen van het web (rail 0,92, lijst 0,96, lezer 0,98) |
| **Glas-kit** (GlassButton, IconButton, SearchField, Segmented, Toolbar, ListRow, Tag/Swatch, Notice, Card, EmptyState, Bone, Key) | Dezelfde lijst als GPUI-componenten in de crate `kite-glass`, met dezelfde namen en hetzelfde gedrag. Een voorbeeldvenster (`cargo run --example kit`) toont elk onderdeel in licht en donker, zoals `/dev/glass-kit` op het web |

De regel uit de kit geldt ook hier: geen vervaagde panelen in elkaar, geen vervaging buiten de tokens en geen eindeloze animaties (de lucht pauzeert).

### 3.3 Waarom dit sneller wordt dan Mailflare

| Mailflare (macOS 1.8) | Kite |
|---|---|
| Een opstart-sync van 130 opeenvolgende queries, ongeveer 2,5 minuten (issue #10) | Eén JMAP-request voor alle rollen en mappen. Daarna alleen delta's |
| Nieuwe mail door te pollen (20 s tot 15 min, issue #7) | Gepusht over de WebSocket. Pollen alleen als de socket dicht is |
| Een SwiftUI-`ScrollView` met handmatige windowing | GPUI's `uniform_list` op de GPU: 120 fps gemeten, ergste frame 17,8 ms |
| Geen meetbare budgetten | Budgetten per interactie, gemeten in CI op elke PR |
| Twee repo's die uit elkaar lopen (issue #13) | Eén repo: server en app wijzigen in dezelfde PR |

---

## 4. Snelheidsbudgetten en hoe CI ze meet

### 4.1 De budgetten

Gemeten op een Apple-silicon Mac met 120 Hz, op **100.000 berichten**. Dezelfde definities als de spike (zie de README van de spike), aangevuld met wat de echte app erbij krijgt.

| Interactie | Gemeten van → tot | Budget (p95, tenzij anders) |
|---|---|---|
| Opstarten (warm) | proces aangemaakt → frame met de eerste rijen | ≤ 150 ms |
| Opstarten (koud, na `purge`) | idem | ≤ 400 ms |
| Scrollen | frames tijdens scrollen | ≥ 97 % van de schermfrequentie (p50), ergste frame ≤ 25 ms, haperingen ≤ 1 % (p50) |
| Framekosten | bouwen, layout en tekenen per frame, op de CPU | ≤ 4 ms (de helft van een 120 Hz-frame) |
| Gesprek openen (data) | selectie → berichten en bodies gelezen | ≤ 16 ms |
| Gesprek openen (getekend) | selectie → frame met de lezer (native) of `didFinishNavigation` (webview) | ≤ 50 ms |
| Zoeken per toetsaanslag | toets → query, lijst vervangen, frame getekend | ≤ 30 ms |
| Weergave of map wisselen | toets of klik → frame met de nieuwe rijen | ≤ 100 ms |
| Actie (archiveren, ster, …) | toets → rij veranderd op het scherm | ≤ 8,3 ms (één frame bij 120 Hz) |
| Composer openen | `c` of `r` → venster klaar om te typen | ≤ 100 ms |
| Commandopalet openen | ⌘K → frame met het palet en de eerste resultaten | ≤ 8,3 ms (één frame bij 120 Hz) |
| Commandopalet filteren | toets → frame met de gefilterde lijst | ≤ 8,3 ms (één frame bij 120 Hz) |
| Nieuwe mail op het scherm | server slaat op → rij zichtbaar (app open, netwerk aan) | ≤ 2 s |
| Delta toepassen | 200 gewijzigde berichten in de database plus de UI bijgewerkt | ≤ 50 ms, nooit op de UI-thread |
| In rust | CPU zonder interactie en zonder nieuwe mail | ≈ 0 % (geen frames) |
| Geheugen | na een uur gebruik, 100.000 berichten | ≤ 300 MB (informatief) |

### 4.2 Zo meten we (overgenomen uit de spike)

- **Elke meting gaat naar drie plekken:** een regel op stdout, `timings.csv` in hetzelfde formaat als de spikes, en een HUD (alleen in debug- en benchmarkbuilds).
- **Opstarten** loopt vanaf de procesbegintijd van de kernel (`proc_pidinfo`) tot de paint-hook achter de lijst.
- **"Getekend"** is een paint-hook als laatste element van het venster.
- **Scrollen** gebruikt één `on_next_frame` per verversing (`CAMetalDisplayLink`) en een scripted scroll van 3.000 pt/s gedurende 5 s.
- **Elke scrollregel** legt vast of het venster focus had, of Low Power Mode aan stond en hoe warm de Mac was.
- **Deterministische data:** een seed-programma maakt 100.000 berichten met dezelfde generator als de spikes (`kite-seed`, de fingerprint blijft gelijk).
- **Headless benchmark** (`kite-bench-core`): opstarten van de database, gesprek-data, de zoekquery en delta toepassen. Draait zonder venster, ook op Linux.

### 4.3 Zoeken onder de 30 ms krijgen (eerste werk in fase 2)

De query zelf kost 2 ms, de keten 33 ms (p50). De verdachten, in volgorde:

1. De lijst wordt bij elke toets opnieuw opgebouwd. Oplossing: het lijstmodel behouden, alleen de ids vervangen en het scherm niet resetten.
2. De rij-pagina's worden op de UI-thread gelezen. Oplossing: de eerste 60 resultaatrijen in de zoekthread meenemen.
3. De tekst van nieuwe rijen moet opnieuw opgebouwd worden. Oplossing: gevormde regels cachen per bericht-id.
4. Een query van een eerdere toets loopt nog door. Oplossing: per toets annuleren en alleen het laatste resultaat tekenen.

Eerst meten met Instruments (Time Profiler), dan verbeteren. Exitcriterium: 30 ms p95 op 100.000 berichten.

### 4.4 CI op elke PR

GitHub's macOS-runners zijn VM's: geen echte GPU, 60 Hz, een virtueel scherm en wisselende snelheid. In `RESULTS.md` op de branch `bench/macos-spikes` liepen de scripted runs daar vast en lagen de waarden ver uiteen. Daarom drie lagen:

| Laag | Waar | Wat | Faalt de PR? |
|---|---|---|---|
| **1. Kern** | Linux (`ubuntu-latest` of Boat) | `cargo fmt`, `clippy -D warnings`, tests van `kite-core` en `kite-glass` (logica), `cargo-deny`, de check dat `tokens.rs` actueel is, en de headless benchmark op 100.000 berichten met harde budgetten voor de queries | Ja |
| **2. Build en rooktest** | `macos-26` (gehost), met de Metal-toolchain en een cache | Een releasebuild met vooraf gecompileerde shaders, de app-tests, een gebundelde en ad-hoc getekende `.app`, en een scripted run op 3.000 berichten (vensters, webview, toetsen, geen crash). Daarnaast de benchmark van **deze PR tegen `main` in dezelfde job**, dus op dezelfde VM, met een tabel in de step summary. Faalt bij een regressie van meer dan 25 % | Ja, bij een crash, een build-fout of een regressie |
| **3. Budgetten op echte hardware** | Een self-hosted Apple-silicon Mac mini (label `kite-mac-bench`), met een 120 Hz-scherm of een HDMI-dummy die 120 Hz ondersteunt | De volledige `bench.sh` (warm, koud, webview) op 100.000 berichten tegen de budgetten in 4.1. De tabel komt als PR-commentaar | Ja: dit is de vereiste check "macOS budgets" |

- Laag 3 draait alleen voor PR's van vertrouwde auteurs, net als de Boat-regel in `ci.yml` (een self-hosted runner voert geen code van onbekenden uit). Voor andere PR's draait hij na een label van een maintainer.
- **Framekosten** (de CPU-tijd per frame) zijn onafhankelijk van het scherm. Die meten we in laag 2 en 3, zodat ook een 60 Hz-runner een 120 Hz-probleem ziet.
- CI start alleen als de paden kloppen. PR's die alleen `apps/macos/**` raken, slaan de web-jobs over, en PR's die alleen web raken slaan de Mac-jobs over. Wel moet de verplichte "E2E"-gate in `ci.yml` slagen als er niets aan het web veranderd is (nu telt een overgeslagen job als mislukt). Dat is een kleine wijziging aan de gate in de eerste app-PR.

---

## 5. Repo, build en roadmap

### 5.1 Waar het staat

In **deze repo** (`midego1/kite`), niet in een aparte. Een serverwijziging en de app-wijziging die erop leunt gaan dan in dezelfde PR, de API kan niet stil uit elkaar lopen en de tokens worden gegenereerd uit dezelfde `glass.css`.

```
apps/macos/
├─ Cargo.toml              workspace (edition 2024), Cargo.lock in git
├─ rust-toolchain.toml     dezelfde Rust als de GPUI-tag
├─ deny.toml               licenties en advisories (cargo-deny)
├─ crates/
│  ├─ kite-core/           geen UI, bouwt en test op Linux:
│  │                         store (rusqlite, schema, migraties, FTS5), sync (JMAP-client,
│  │                         realtime, outbox), zoeken (parser van de web-grammatica → FTS5),
│  │                         bijlagerisico, auth-flow (zonder UI)
│  ├─ kite-glass/          GPUI-kit: tokens.rs (gegenereerd), GlassSheet, lucht, rij,
│  │                         knoppen, KiteTextField, toegankelijkheid
│  ├─ kite-mac/            alle objc2-glue achter de trait `Platform` (WKWebView, Keychain,
│  │                         meldingen, Dock, Sparkle, Quick Look, Delen, ASWebAuthenticationSession)
│  └─ kite-bench/          seed, headless benchmark, rapport (de spike-tools)
├─ app/                    de binary: vensters, schermen, toetsen, menu's
├─ resources/              Info.plist, entitlements, iconen, Fira Sans, composer-editor (HTML/JS)
├─ scripts/                bundle.sh, sign.sh, notarize.sh, bench.sh, gen-tokens.mjs
└─ CHANGELOG.md            eigen releasenotes van de app
```

- **Eigen versies:** `macos-v0.1.0`, enzovoort. Een app-release is een tag, niet de webrelease, en volgt niet het `VERSION`-bestand van de web-app.
- **App-PR's** krijgen het label `macos-app`. `release:check` behandelt een PR die alleen `apps/macos/**` raakt alsof hij geen web-fragment nodig heeft. Dat is een kleine aanpassing in `scripts/release-check-utils.mjs` in de eerste app-PR. Releasenotes staan in `apps/macos/CHANGELOG.md`.
- Niets onder `apps/` komt in de web-build of de Worker (dat stond al in de spike-PR, `docs/releasing.md`).

### 5.2 Bouwen, tekenen, notariseren, verspreiden

1. **Build:** `cargo build --release` voor `aarch64-apple-darwin`, met de shaders bij de build gecompileerd. Daarna maakt `scripts/bundle.sh` de `.app`: Info.plist, iconen, lettertypes, de composer-editor en `Sparkle.framework` in `Contents/Frameworks`.
2. **Tekenen:** een Developer ID Application-certificaat, hardened runtime, en entitlements voor alleen een netwerkclient en bestanden die de gebruiker kiest. Sparkle's XPC-diensten worden apart getekend. In eerste instantie geen sandbox, want Sparkle en WKWebView werken zonder minder gedoe. Sandboxing komt terug bij een eventuele App Store-versie.
3. **Notariseren:** `notarytool submit --wait` met een App Store Connect API-sleutel, daarna `stapler staple`.
4. **Verspreiden:** een DMG voor de eerste installatie en een zip plus een EdDSA-getekende Sparkle-appcast voor updates (met delta-updates). De bestanden komen op GitHub Releases, de appcast op een vast adres (R2 of Pages achter een eigen domein). Later een Homebrew-cask.
5. **Release-workflow:** de tag `macos-v*` draait op `macos-26`: bouwen, tekenen, notariseren, appcast bijwerken, release publiceren. Secrets: het Developer ID-certificaat (p12 plus wachtwoord), de notary-API-sleutel en de privésleutel van Sparkle. Alleen in een protected environment "macos-release" met handmatige goedkeuring.
6. **Kanalen:** Beta (elke merge naar `main` die de app raakt, een eigen appcast) en Stable (tags). Michiel draait Beta.

### 5.3 Wat de app niet doet

- Geen telemetrie en geen crashrapporten naar buiten in v1, alleen lokale logs en een knop "Logbestand openen". Dat past bij `docs/privacy.md`.
- Geen AI-sleutels in de app.
- Geen licentie of betaalmuur. De app is gratis en AGPL-3.0, net als Kite.

### 5.4 Roadmap

Grootte: S ≈ 1 week, M ≈ 2 tot 3 weken, L ≈ 4 weken. Uitgaande van één ontwikkelaar met agents. Het serverwerk loopt parallel.

| Fase | Wat | Grootte | Klaar als |
|---|---|---|---|
| **0. Spikes** (klaar) | GPUI- en Swift-spike, A/B op Michiels Mac, plan goedgekeurd op 15-12-2026 | – | Stack gekozen (GPUI, voorlopig tot het beslismoment in fase 2) |
| **1. Fundament** | `apps/macos`-workspace, `kite-core`-store en schema uit de spike, `kite-glass` met tokens-generator en de eerste kit-onderdelen, `kite-mac` met WKWebView en Keychain, CI-lagen 1 en 2, bundle plus ad-hoc tekenen, opstartmeting met vooraf gecompileerde shaders, het actieregister (elke actie met naam, toets en context, één bron voor toetsen, menu's en palet). **Server: B1 en B4** | M | De lege app start in ≤ 150 ms. CI is groen |
| **2. Lezen** | Aanmelden (B1), JMAP-client, eerste sync en de revisie-terugval, lijst en lezer en mappen, lokaal zoeken met de fix uit 4.3, `KiteTextField`, gelezen markeren, het commandopalet (⌘K) op het actieregister. **Beslismoment** | L | Michiel leest zijn mail er dagelijks in. Zoeken ≤ 30 ms p95. Anders: heroverwegen (1.3) |
| **3. Triëren en live** | Outbox, alle acties, ongedaan maken, realtime (B3), `/changes` (B2), meldingen, Dock-badge, offline. CI-laag 3 (de bench-Mac). **Server: B5 begint** (loopt door in fase 4) | M | Michiel triëert de hele dag zonder het web. Nieuwe mail ≤ 2 s |
| **4. Schrijven** | De composer in een WKWebView, concepten, bijlagen, identiteiten, versturen met ongedaan maken, teruggekaatste adressen | M tot L | Een week lang al zijn mail vanuit de app versturen |
| **5. v1** | Donker glas, Sparkle, tekenen en notariseren, release-workflow, VoiceOver-ronde, alle budgetten groen op de bench-Mac, twee weken dogfooden | M | `macos-v1.0.0` |
| **v1.x** | Lanes, bewegende lucht, Nederlands, snooze, Screener en notities (op B5; de waarschuwingen al in v1 als B5 op tijd is), samenvattingen via de server, meer accounts, Spotlight, Handoff | doorlopend | |
| Later | iOS: eerst `gpui_ios` beoordelen, anders SwiftUI op dezelfde `kite-core` via UniFFI. Push via een relay (B7) | | |

Totaal tot v1: ongeveer **12 tot 17 weken** (de som van fase 1 tot en met 5). Serverwerk: B1 (M), B2 (M), B3 (S) en B4 (S), samen 6 tot 8 weken, parallel aan fase 1 tot en met 3, plus B5 (M, 2 tot 3 weken) tijdens fase 3 en 4: in totaal 8 tot 11 weken. B5 houdt v1 niet op: is hij niet gemerged voor fase 5 begint, dan schuiven de waarschuwingen naar v1.1.

---

## 6. Besluiten

Michiel keurde het plan goed op **15 december 2026**, met elk advies zoals voorgesteld ("Ja, alle adviezen"), en voegde het commandopalet aan v1 toe (besluit 15). Dit zijn de besluiten, allemaal van die datum.

| # | Vraag | Besluit (15-12-2026) |
|---|---|---|
| 1 | Rust + GPUI definitief, of voorlopig? | **Voorlopig, met een beslismoment aan het eind van fase 2.** Haalt zoeken dan 30 ms p95 niet, of typt de composer niet goed, dan heroverwegen we. Wordt het toch Swift, dan blijft de Rust-kern bruikbaar (1.3) |
| 2 | Sync over JMAP of een eigen Kite-sync-API? | **JMAP met een wijzigingslog** (B2). Wat JMAP mist, komt in een kleine Kite-capability (B5) |
| 3 | Aanmelden: browser-OAuth of een wachtwoord in de app? | **Browser-OAuth met PKCE** via `ASWebAuthenticationSession` en een private-use redirect (B1). Tot B1 er is, gebruikt de ontwikkeling een API-sleutel met scope `jmap`; een loopback-redirect is geen tussenstap, want tokens van de huidige OAuth-server gelden alleen voor `/mcp` |
| 4 | Deze repo of een aparte repo? | **Deze repo**, onder `apps/macos/`, met CI per pad (5.1) |
| 5 | Minimale macOS-versie, en Intel? | **macOS 14 Sonoma of nieuwer, alleen Apple silicon.** Testen op 15 en 26 |
| 6 | De composer: WKWebView-editor of een eigen GPUI-editor? | **Een WKWebView voor de body in v1.** Een native GPUI-editor alleen als het budget "composer openen ≤ 100 ms" niet gehaald wordt |
| 7 | Afzender- en phishing-waarschuwingen al in v1? | **Ja, als B5 gemerged is voor fase 5 begint**, anders in v1.1; v1 wacht er niet op. Zonder B5 toont v1 alleen de bijlagewaarschuwing (lokaal) |
| 8 | Versturen vanaf gekoppelde accounts (send-as) vanuit de app? | **Ja, voor app-tokens met `mail:send`.** Voor API-sleutels, MCP en gewone JMAP blijft het geweigerd. B1 neemt dit mee |
| 9 | Hoeveel mail offline? | **De laatste 90 dagen of de nieuwste 5.000 per mailbox**, wat het grootst is, met bodies. Bijlagen op verzoek. Instelbaar |
| 10 | Een Mac mini als bench-runner voor CI-laag 3? | **Ja:** een Mac mini M4 (ongeveer € 700) met een 120 Hz-dummy, self-hosted, alleen voor vertrouwde PR's |
| 11 | Distributie: direct of App Store? | **Direct** (Developer ID, genotariseerd, Sparkle). De App Store pas als de vraag rond AGPL en Apple's voorwaarden beantwoord is. Een Apple Developer-account op naam van de organisatie vóór fase 5 |
| 12 | Bundle-id en naam? | **`net.midego.kite`, naam "Kite"**, vast vanaf de eerste getekende build |
| 13 | Lanes in v1? | **Nee, in v1.1.** De lijstweergave eerst |
| 14 | Eigen versienummers en releasenotes voor de app? | **Ja:** `macos-vX.Y.Z` en `apps/macos/CHANGELOG.md`, los van de webrelease, met een Beta-kanaal dat Michiel draait |
| 15 | Het commandopalet in v1? (toegevoegd door Michiel) | **Ja, in v1**, niet in v1.x: ⌘K, elke actie bereikbaar en doorzoekbaar, met zijn toets erbij. Het actieregister in fase 1, het palet in fase 2 |

Nog open: alleen het beslismoment van besluit 1, aan het eind van fase 2.
