# Kite voor macOS: het plan (Rust + GPUI)

Status: **goedgekeurd op 15 december 2026** (alle adviezen; de besluiten staan in sectie 6). Er is nog niets gebouwd behalve twee wegwerp-spikes. Hiermee bouwen we versie 1. **Sectie 7 (Agenda en Drive in v1)** is later op 15 december toegevoegd, op verzoek van Michiel, en dezelfde dag goedgekeurd: de besluiten 16 tot en met 22 staan in 6.1.

Achtergrond: [RESEARCH.md](RESEARCH.md) (onderzoek van 7 december: Mailflare's Mac-app, de Kite-API, wat er aan de serverkant ontbreekt). Dat onderzoek adviseerde Swift. Na de A/B-test van beide spikes koos Michiel Rust + GPUI, voorlopig tot het beslismoment aan het eind van fase 2 (besluit 1). Dit plan gaat daarvan uit. Wat in het onderzoek over de server staat, is op `e99e26da` opnieuw nagelopen en klopt nog. Sectie 2 noemt de details.

De regels waar alles hieronder op terug te voeren is:

1. **Snelheid boven alles.** Elke interactie heeft een budget, en CI meet het op elke PR (sectie 4).
2. **Ons eigen glas-ontwerp**, hetzelfde als de glas-componenten van de web-app (`src/app/glass.css`, `src/components/glass/kit/`, `docs/kite-inbox/DESIGN.md`).
3. **Sneller dan Mailflare's Mac-app**, die traag opstartte (130 opeenvolgende queries, issue #10), nieuwe mail ophaalt door te pollen (issue #7) en een SwiftUI-lijst met handmatige windowing heeft.

---

## 0. In het kort

- **Stack:** Rust, met GPUI (de UI-laag van Zed) vastgezet op een Zed-releasetag. Wat GPUI niet kan, doen we met de systeemonderdelen via `objc2`: HTML-mail (WKWebView), Keychain, meldingen, Dock-badge, Sparkle, Delen en Quick Look.
- **Data:** de UI leest alleen uit een lokale SQLite-database (WAL + FTS5), net als in de spike. Een sync-engine op de achtergrond praat met Kite over **JMAP**. Acties gaan eerst lokaal en dan via een outbox naar de server.
- **Server:** Kite heeft JMAP, maar mist vier dingen voor een snelle native client: aanmelden voor apps, een wijzigingslog (`Email/changes`), realtime met een app-token en zoeken via FTS5 in JMAP. Dat zijn vier kleine tot middelgrote Kite-PR's (sectie 2.6). Voor Agenda en Drive komen er drie bij: app-scopes voor beide modules, een wijzigingslog voor de agenda en een revisie voor Drive (B8 tot en met B10, sectie 7.2).
- **v1:** één Kite-account met al zijn mailboxen. Lezen, triëren, zoeken, schrijven en offline werken, met een commandopalet (⌘K), in licht en donker glas, getekend, genotariseerd en bijgewerkt via Sparkle. Ook **Agenda** (dag, week, maand, afspraken maken en wijzigen, offline lezen) en **Drive** (bladeren, Quick Look, uploaden, ordenen, delen), als tweede spoor naast de mailfasen (sectie 7). `macos-v1.0.0` wacht op beide (besluit 16). Lanes, AI, Screener, notities en snooze komen in v1.x.
- **Plaats:** `apps/macos/` in deze repo, met een gedeelde Rust-kern in `apps/macos/crates/kite-core` die ook op Linux bouwt en test.
- **Tijd:** ruwweg **12 tot 17 weken** tot v1 voor mail alleen, met de serverwerk-PR's parallel (sectie 5.4). Met Agenda en Drive als tweede spoor ongeveer **14 tot 21 weken**, als drie sporen parallel lopen en de reviews bijblijven, en anders tot 21 tot 30 weken (sectie 7.7).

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
| **B2. Wijzigingslog en `/changes`** | Een interne tabel `mail_changes` (volgnummer, mailbox, type, id, thread), gevuld door triggers op `messages`, `folders`, `mailboxes` en `mailbox_access`. Opgeruimd na 30 dagen door de dagelijkse cron. `Email/changes`, `Mailbox/changes`, `Thread/changes` en `Identity/changes`. Een state is een volgnummer plus een install-epoch, zodat een restore een volledige sync afdwingt. Niet in de backups (`INTERNAL_TABLES`). Over te nemen uit upstream Mailflare #154, met vermelding in `NOTICE`. Gebouwd (migratie 0120): ook triggers op `message_attachments` (een bijlage komt na zijn bericht binnen), en een update van `messages` wordt alleen gelogd voor de kolommen waar een Email-object uit bestaat (B5 moet `snoozed_until` daar toevoegen). Een state is `<epoch>-<volgnummer>-<vingerafdruk>`: het nieuwste volgnummer van de eigen mailboxen, dus mail van een ander verandert hem niet, en een hash van welke mailboxen het account leest, zodat een share erbij of eraf `cannotCalculateChanges` geeft (een nieuwe mailbox niet: die komt als `created`). Het opruimen houdt per mailbox bij tot waar het verwijderd heeft (`mail_change_floors`), zodat een stil account zijn state houdt. `Identity/changes` vergelijkt een hash van de lijst. Een pagina leest hoogstens mailboxen × `maxChanges` rijen, hoe ver de state ook achterloopt. Een verplaatsing (andere mailbox, thread of zichtbaarheid: concept, Screener) schrijft `destroyed` op de oude plek en `created` op de nieuwe, zodat `Thread/changes` per pagina uit het log weet waar berichten waren; daarvoor is er een index op (thread, volgnummer). De triggers kosten 20 tot 70 µs per schrijfactie (`scripts/bench/mail-change-triggers.mjs`) | Fase 3. In de planning met drie sporen (7.7) komt B2 pas in week 8 tot 11. Dan gaat de app in fase 4 over op `/changes`, en gebruikt fase 3 de revisie-terugval (2.3) | M |
| **B3. Realtime voor app-tokens** | `/api/realtime` accepteert een app-token als Bearer (de Origin-controle laat Bearer nu al door). De JMAP-EventSource krijgt zijn events van de hub, in plaats van elke 30 s de database te pollen. Gebouwd: de hub kijkt elke 15 s zolang een app of stream verbonden is, sluit een ingetrokken token binnen die tijd, en stuurt de events van een module alleen met de leesscope van die module. `module_changed` zelf wordt verstuurd door B9 en B10 | Fase 3 | S |
| **B4. Zoeken in JMAP via FTS5** | De `text`- en `body`-filters van `Email/query` gebruiken nu `LIKE`. Die moeten via `messages_fts` lopen (`buildSearchConditions`), zodat zoeken buiten het offline-venster snel is | Fase 2 | S |
| B5. Een Kite-capability in JMAP | Extra Email-eigenschappen: `kite:authWarning` (uit `deriveSenderAuthWarning`), `kite:attachmentRisk`, `kite:snoozedUntil` (ook instelbaar), een kleur per mailbox, het aantal notities. Een eigen filter voor Screener-mail. Dit komt onder de capability `urn:kite:app` die B8 invoert, zodat Kite één eigen JMAP-capability heeft. Gebouwd (migratie 0121): de sessie noemt ze onder `mail`, alleen een verzoek met `urn:kite:app` in `using` krijgt ze en alleen op naam. Screener-mail staat in het wijzigingslog onder een eigen sleutel per mailbox, zodat states met en zonder de capability nooit mengen; notities en labelkleuren loggen via triggers. Snooze instellen vraagt `mail:organize` en volledige toegang. De spoof-controle leest de contacten bij het lezen, net als het web, dus een gewijzigd contact staat niet in het log | Gebouwd tijdens fase 3 en 4. De waarschuwingen komen in v1 als B5 gemerged is voor fase 5 begint; is hij later, dan gaan ze naar v1.1 (besluit 7) en wacht v1 er niet op. Snooze, Screener en notities zijn v1.x | M |
| B6. Uitgesteld versturen in JMAP | `sendAt` in de toekomst en `undoStatus: pending`, op de bestaande wachtrij van Kite | Niet nodig voor v1 (de app houdt het zelf vast). Pas voor iOS of clients van derden | S |
| B7. Push als de app dicht is (APNs-relay) | | Alleen voor iOS | L |
| **B8. App-scopes voor Agenda en Drive** | `calendar:read`, `calendar:write`, `drive:read` en `drive:write` op de app-resource van B1. De Agenda- en Drive-routes nemen een app-token aan via één guard, `APP_TOKEN_ROUTES` krijgt een scope per methode, en de JMAP-capability `urn:kite:app` zegt welke modules aan staan. Details in 7.2 | Agenda en Drive (7.7) | M |
| **B9. Wijzigingen in de agenda, plus "alleen deze"** | Een wijzigingslog `calendar_changes` via triggers, `GET /api/calendar/changes`, ids van de client bij maken en splitsen (idempotent), één keer van een reeks wijzigen of verwijderen, en het realtime-event `module_changed` (7.2). Gebouwd: een state is `<epoch>-<volgnummer>`, en zonder `since` geeft de route alleen de huidige state (eerst die lezen, dan het venster ophalen). `PATCH` en `DELETE` antwoorden `{ ok, changed, removed }`, in de vorm van `changes`. Het opruimen verhoogt `pruned_seq` in dezelfde batch, en een restore geeft de epoch een nieuwe waarde | Agenda offline schrijven, "Alleen deze" en live | M tot L |
| **B10. Drive-revisie** | Een revisieteller per gebruiker (eigenaar, shares op oude en nieuwe keten en subboom), 304 op lijsten, `limit` tot 500 en `module_changed` (7.2). Gebouwd: `drive_revisions` met een epoch in `drive_revision_state` die een restore vernieuwt. De ETag hasht ook de querystring en het volgende verlopen van een link (een link die verloopt verandert de lijst zonder schrijven). Naam- en adreswijzigingen komen via het lifecycle-event `user.identity_changed` bij Drive. Voor migratie 0119 hasht de lijst zijn eigen antwoord. Elke schrijfactie en zijn verhoging zitten in één batch, een restore vernieuwt de epoch ook aan het eind, de tag bevat het uur, en alleen een app-token krijgt een ETag (het web blijft zoals het was) | Drive live en goedkoop revalideren | S tot M |

Besluit 22: B3 komt naar voren, direct na B8, voor Agenda en Drive.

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

Ook in v1 (sectie 7; v1.0 wacht erop, besluit 16):

- **Agenda** (sectie 7): dag, week en maand plus Komend, afspraken en reeksen maken, wijzigen en verwijderen (ook door te slepen, en "alleen deze" met B9), uitnodigingen naar deelnemers, lokale herinneringen en offline lezen.
- **Drive** (sectie 7): Mijn Drive, Recent, Gedeeld met mij en Prullenbak, Quick Look, downloaden, uploaden (hervatbaar, ook door te slepen vanuit Finder), nieuwe map, hernoemen, verplaatsen, prullenbak, delen en publieke links, en Bewaren in Drive vanuit een bijlage.

**Expliciet niet in v1** (de meeste komen in v1.x):

- Lanes (Naast elkaar). Die werkten al in de spike: v1.1.
- Snooze, Screener en conversatie-notities (hebben B5 nodig): v1.x. Afzender- en phishing-waarschuwingen komen in v1 als B5 op tijd is, anders in v1.1 (besluit 7).
- AI: samenvattingen, Write with Kite, For you, vertalen: v1.x, alleen via de assistent van de server, zonder AI-sleutels in de app.
- Meer dan één server of gebruiker tegelijk: v1.x (het schema houdt er al rekening mee).
- Direct Gmail, Outlook of IMAP: nooit. Kite's gekoppelde accounts doen dat al op de server.
- Money Watch, Booking, sjablonen, import en andere modules. Van Agenda en Drive blijven een paar onderdelen in de browser (7.5): de abonnementsfeed, uitnodigingen beantwoorden via de assistent, gekoppelde mappen (WebDAV), "Alle bijlagen" en de Drive-instellingen.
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

De budgetten voor Agenda en Drive staan in 7.6.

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
│  │                         bijlagerisico, auth-flow (zonder UI), agenda (sync, herhalingen),
│  │                         drive (cache, uploads en downloads)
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
| **2a. Schil** | Aanmelden (B1), de sync-schil (een taak per domein, de outbox met `kind`), de rail met de vaste groep Agenda en Drive, en een host voor module-weergaven (7.7). **Server: B8, daarna B3 (besluit 22)** | (deel van fase 2) | De app meldt zich aan en toont de rail |
| **2b. Lezen** | JMAP-client, eerste sync en de revisie-terugval, lijst en lezer en mappen, lokaal zoeken met de fix uit 4.3, `KiteTextField`, gelezen markeren, het commandopalet (⌘K) op het actieregister. **Beslismoment** | L (2a en 2b samen) | Michiel leest zijn mail er dagelijks in. Zoeken ≤ 30 ms p95. Anders: heroverwegen (1.3) |
| **Agenda en Drive** (tweede spoor, 7.7) | Na 2a, naast 2b tot en met 4: A1 Agenda lezen, D1 Drive bladeren, A2 Agenda schrijven, D2 Drive schrijven, S1 Bewaren in Drive (in het mailspoor, na fase 4). **Server: B9, B10 en de web-PR** | 4 × M + S | Michiel plant zijn week en beheert zijn bestanden in de app. De budgetten van 7.6 zijn groen |
| **3. Triëren en live** | Outbox, alle acties, ongedaan maken, realtime (B3), `/changes` (B2; in de planning met drie sporen pas in fase 4, 7.7), meldingen, Dock-badge, offline. CI-laag 3 (de bench-Mac). **Server: B5 begint** (loopt door in fase 4) | M | Michiel triëert de hele dag zonder het web. Nieuwe mail ≤ 2 s |
| **4. Schrijven** | De composer in een WKWebView, concepten, bijlagen, identiteiten, versturen met ongedaan maken, teruggekaatste adressen | M tot L | Een week lang al zijn mail vanuit de app versturen |
| **5. v1** | Donker glas, Sparkle, tekenen en notariseren, release-workflow, VoiceOver-ronde (ook Agenda en Drive), alle budgetten groen op de bench-Mac, twee weken dogfooden | M (een week langer met Agenda en Drive) | `macos-v1.0.0`, met Agenda en Drive (besluit 16) |
| **v1.x** | Lanes, bewegende lucht, Nederlands, snooze, Screener en notities (op B5; de waarschuwingen al in v1 als B5 op tijd is), samenvattingen via de server, meer accounts, Spotlight, Handoff. Voor Agenda en Drive: van de app naar Finder slepen, een gewijzigd bestand terugzetten, bestanden offline bewaren, uitnodigingen beantwoorden (met de assistent) | doorlopend | |
| Later | iOS: eerst `gpui_ios` beoordelen, anders SwiftUI op dezelfde `kite-core` via UniFFI. Push via een relay (B7) | | |

Totaal tot v1: ongeveer **12 tot 17 weken** (de som van fase 1 tot en met 5) voor mail alleen. Serverwerk: B1 (M), B2 (M), B3 (S) en B4 (S), samen 6 tot 8 weken, parallel aan fase 1 tot en met 3, plus B5 (M, 2 tot 3 weken) tijdens fase 3 en 4: in totaal 8 tot 11 weken. B5 houdt v1 niet op: is hij niet gemerged voor fase 5 begint, dan schuiven de waarschuwingen naar v1.1.

Agenda en Drive lopen als tweede spoor mee. Met drie sporen tegelijk (mail-app, Agenda en Drive, server en web) en reviews die bijblijven komt v1 op **14 tot 21 weken**; na elkaar is het ergste geval 21 tot 30 weken, en 28 tot 40 als ook het extra serverwerk na elkaar moet. 7.7 rekent het uit. Hun server- en webwerk (B8, B9, B10 en de web-PR voor besluit 20) is 7 tot 10 weken. B3 telt al mee hierboven en komt alleen eerder (besluit 22).

---

## 6. Besluiten

Michiel keurde het plan goed op **15 december 2026**, met elk advies zoals voorgesteld ("Ja, alle adviezen"), en voegde het commandopalet aan v1 toe (besluit 15). Later die dag keurde hij ook de adviezen voor Agenda en Drive goed (besluiten 16 tot en met 22, weer "Ja, alle adviezen"). Dit zijn de besluiten, allemaal van die datum.

### 6.1 Goedgekeurd op 15 december 2026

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
| 16 | Wacht `macos-v1.0.0` op Agenda en Drive? | **Ja.** Ze horen bij v1 (3.1), en Beta krijgt elke stap zodra hij klaar is (7.7). Er komt dus geen losse v1.0 met alleen mail; wie Beta draait, heeft elk onderdeel zodra het er is |
| 17 | Drive: bladeren met een cache, of een volledige sync-map in Finder (File Provider)? | **Bladeren met een cache in v1** (7.3). Een File Provider-extensie (Kite in de zijbalk van Finder, bestanden die vanzelf synchroniseren) is een aparte appex met sandbox, een wijzigingslog op de server en conflictafhandeling, ongeveer L op de app en M op de server, en Drive's spec sluit synchronisatieclients nu uit. Zo nodig in v1.x, als eigen plan |
| 18 | Agenda-delta's: een wijzigingslog op de server (B9), of altijd het hele venster opnieuw ophalen? | **B9.** Het venster opnieuw ophalen werkt vanaf dag één en blijft de terugval, maar het kost bij elke wijziging honderden kilobytes, en zonder ids van de client kan de outbox een afspraak niet veilig opnieuw versturen. Dan zou offline schrijven niet kunnen. "Alleen deze" zit ook in B9: zonder B9 biedt de app bij een reeks alleen "Deze en volgende" en "Alle" |
| 19 | Wat web-only blijft: openen in de browser, of een ingebouwde WKWebView? | **In de browser** (7.5). Een ingebouwde webview heeft geen sessie. Een app-token omruilen voor een sessiecookie zou van een token met alleen `mail:read` een volledige sessie maken, en dat is een nieuw aanvalsoppervlak voor weinig winst |
| 20 | In welke tijdzone tekent de app een herhalende afspraak? | **In de tijdzone van de afspraak zelf**, zoals de feed en de MCP-tools (`tool-occurrences.ts`) al doen, zodat een wekelijkse afspraak zijn lokale tijd houdt over een zomertijdwissel heen. Het webraster gebruikte de tijdzone van de kijker; de web-PR (7.7) heeft dat rechtgezet, zodat web en app hetzelfde tonen |
| 21 | Herinneringen voor afspraken? | **Ja, lokaal in de app**, standaard 10 minuten van tevoren, in te stellen en uit te zetten. De server kent geen alarmen. Herinneringen op de server (ook voor het web en de telefoon) zijn een eigen, latere Kite-PR |
| 22 | B3 (realtime met een app-token) naar voren halen? | **Ja, direct na B8** in plaats van in fase 3. Het is klein (S), en zonder B3 zien Agenda en Drive een wijziging van een ander apparaat pas bij de volgende 60-secondenronde. De mail profiteert er ook van |

Nog open: het beslismoment van besluit 1, aan het eind van fase 2.

---

## 7. Agenda en Drive in de Mac-app

Toegevoegd op 15 december 2026. Michiel wil de Mac-app af en compleet, "vooral calendar en drive". Daarom gaan Agenda en Drive van "Expliciet niet in v1" naar v1 (3.1). Andere modules (Money Watch, Booking, sjablonen, import) blijven buiten v1. Dit hoofdstuk zegt wat de server al heeft, wat erbij moet (B8 tot en met B10), hoe de app synchroniseert en eruitziet, en in welke volgorde het komt. De keuzes die daarbij hoorden, zijn besluiten 16 tot en met 22 (6.1).

### 7.1 Wat de server nu heeft

Nagelopen op `main` op `ed862a39` (met #603 gemerged).

| | Agenda | Drive |
|---|---|---|
| **Data** | Eén tabel, `calendar_events`. Eén agenda per gebruiker, met een kleur per afspraak. Agenda's delen kan niet. Herhaling is Kite's eigen regel (`repeat`: none, daily, weekly, monthly of weekdays, plus `repeat_days`, `repeat_until` en `excluded_occurrences`), geen RRULE. Een losse keer heeft het id `<reeks>@<epoch-ms>`. "Deze en volgende" splitst een reeks in twee rijen. Een hele dag is lokale middernacht tot middernacht, zonder vlag | `drive_items` (map of bestand, `parent_id`, `trashed_at`, `updated_at`), `drive_shares` (bekijken of bewerken, geldt voor de hele submap) en `drive_links` (publieke links). Namen zijn niet uniek binnen een map. Een map in de prullenbak zet alleen `trashed_at` op de map zelf, en definitief verwijderen haalt de rij echt weg |
| **Routes** | 4 routebestanden. `GET /api/calendar/events?start=&end=` (geen paginering, een reeks komt altijd in zijn geheel mee), `POST`, en `PATCH`/`DELETE /api/calendar/events/[id]` (die antwoorden alleen `{ ok: true }`). Daarnaast de abonnementsfeed (`/api/calendar/feed`, alleen met een sessie) | 24 routebestanden. Lijsten via `GET /api/drive/items?view=my|shared|recent|trash&parent=&q=&cursor=`, 100 per pagina, altijd gesorteerd op `updated_at`. Uploaden in delen: 32 MiB via de Worker of 64 MiB direct naar de store (presigned), hervatbaar tot 3 dagen, maximaal 20 tegelijk. Downloaden met Range, en vanaf 8 MiB als bijlage een 302 naar een presigned URL. Verder delen, publieke links en bulkacties (maximaal 100: prullenbak, herstellen, verwijderen, verplaatsen). Kopiëren en miniaturen bestaan niet. Zoeken gaat alleen op naam en alleen in je eigen bestanden |
| **Aanmelden** | `authorizeCalendarRequest`: een sessie of een API-sleutel met `calendar:read` of `calendar:write`. Uitnodigingen versturen vraagt ook `send` voor die mailbox | `requireDriveUser`: alleen een sessie. Geen API-sleutels, geen scopes |
| **Delta** | Geen. `updated_at` staat in seconden, zonder index, en verwijderen is hard | Geen. Een map in de prullenbak verandert de rijen eronder niet, en verwijderen is hard |
| **Realtime** | Niets, alleen de webhooks `calendar.event.*` | Niets |
| **Web** | Dag, week, maand, de lijst "Komend" (90 dagen), slepen en vergroten. In het palet: Agenda openen, Ga naar datum en Nieuwe afspraak. Geen eigen toetsen | Een lijst, geen raster. Voorbeelden van afbeeldingen, video, audio, PDF en tekst. Slepen naar een map, en Bewaren in Drive vanuit een bijlage. Geen toetsen, en in het palet alleen "Drive openen" |

**App-tokens:** een `kite_at_`-token krijgt nu 401 op beide modules, omdat `getCurrentUser` het als sessietoken leest. `APP_OAUTH_SCOPES` kent alleen `mail:read`, `mail:organize` en `mail:send`. `tests/route-auth.test.mjs` laat app-tokens alleen toe op routes die niets veranderen (`APP_TOKEN_ROUTES`, nu alleen `/api/remote-images`).

### 7.2 Serverwerk: B8, B9 en B10

Drie normale Kite-PR's, met tests, docs en een `changelog.d`-fragment, net als B1 tot en met B7 (2.6).

**B8. App-scopes voor Agenda en Drive** (M, 2 tot 3 weken, nodig voor de eerste Agenda- en Drive-fase)

- **Vier nieuwe app-scopes** in `APP_OAUTH_SCOPES`: `calendar:read`, `calendar:write`, `drive:read` en `drive:write`. De Agenda-namen zijn dezelfde als die van de API-sleutels.
  - Op het toestemmingsscherm (`app-scope-utils.ts`) staan ze als "Agenda bekijken", "Agenda bewerken", "Bestanden bekijken" en "Bestanden toevoegen, wijzigen en delen, ook met publieke links". `drive:write` kan een bestand openbaar maken, en dat moet het scherm zeggen.
  - **Schrijven houdt lezen in**, zoals de grants in `calendar/manifest.ts` al doen. Een request met `calendar:write` zonder `calendar:read` (of `drive:write` zonder `drive:read`) krijgt `invalid_scope`, net als een request zonder `mail:read` (#603). Op het toestemmingsscherm vinkt "bewerken" ook "bekijken" aan, en "bekijken" uitvinken zet "bewerken" uit.
  - Kite voor Mac vraagt alle zeven scopes, en de toestemming toont ze aangevinkt. Wie Agenda of Drive uitvinkt, ziet die module in de app niet.
- **Eén guard voor sessie of app-token.** `requireSessionOrAppUser` in `src/lib/api/auth.ts` wordt de enige plek die een `kite_at_`-token leest, ook voor schrijfroutes. `authorizeCalendarRequest` en `requireDriveUser` roepen hem aan en lezen het token niet zelf. Zo blijft de lijst van bestanden die `authenticateAppToken` mogen aanroepen in `tests/route-auth.test.mjs` zoals hij is. Zijn commentaar ("alleen op routes die niets veranderen") vervalt.
  - Alleen een `kite_at_`-token slaat de origin-controle over: een browser stuurt die header nooit vanzelf mee. Een cookie-sessie houdt de controle zoals nu.
  - API-sleutels en de sessie blijven precies werken zoals nu.
- **Elke aanroep noemt zijn scope letterlijk.** Agenda doet dat al (`authorizeCalendarRequest(env, request, "calendar:write")`). Drive krijgt hetzelfde: `requireDriveUser(request, { scope: "drive:write" })`, met de scope in elke route en niet afgeleid van de methode. Verder:
  - Een afspraak met deelnemers stuurt uitnodigingen, dus dan moet het token ook `mail:send` hebben, zoals `calendarKeyCanSendInvitations` nu `send` vraagt. Die functie krijgt dan het app-principal mee, met zijn scopes, en niet `null`: `null` betekent nu "een sessie" en mag alles. Een app-token dekt elke mailbox die de gebruiker kan openen.
  - Alleen met een sessie blijven: de abonnementsfeed, de Drive-admin-routes (`/api/drive/settings/**`) en de gekoppelde mappen (`/api/drive/mounts/**`). Die zijn in v1 web-only (7.5).
- **Routetest per methode.** `APP_TOKEN_ROUTES` wordt een kaart van routebestand naar een scope per methode, bijvoorbeeld `{ GET: "calendar:read", POST: "calendar:write" }`.
  - De test knipt elk bestand op bij elke `export const <METHODE>` en elke `export (async) function <METHODE>`. `/api/remote-images` gebruikt de tweede vorm.
  - Hij eist dat elke geëxporteerde methode in de kaart staat, en dat haar eigen blok de guard aanroept met precies die scope als letterlijke tekst (`requireSessionOrAppUser`, `authorizeCalendarRequest` of `requireDriveUser`).
  - Een bestand dat een van die guards met een app-scope aanroept maar niet in de kaart staat, laat de test falen. `/api/remote-images` blijft `{ GET: "mail:read" }`.
- **Welke modules aan staan.** Voor een app-token zet de JMAP-sessie de Kite-capability `urn:kite:app`, met `modules: ["calendar", "drive"]`: de modules die voor deze gebruiker aan staan en waarvoor de grant een scope heeft.
  - Dit is de enige Kite-capability in JMAP. B5 voegt zijn Email-eigenschappen hieraan toe en maakt geen tweede.
  - De app leest de capability bij het aanmelden en bij elke sessie-refresh.
  - `withModule` antwoordt met dezelfde 404 als een verdwenen item. Krijgt de app een 404 op een lijstroute (`/api/calendar/events`, `/api/drive/items` zonder map), dan leest hij daarom eerst de JMAP-sessie opnieuw. Staat de module er niet meer in, dan verbergt hij haar. Anders behandelt hij de 404 als "niet gevonden". Zo hoeft de server niet aan iedereen te vertellen dat een module uit staat.
- **Geen publieke Drive-API.** Drive's spec noemt "a public Drive API" als non-goal (`docs/specs/drive-storage.md` §1), en dat blijft zo. B8 voegt geen `/api/v1/drive`, geen API-sleutel-scope en geen OpenAPI toe. Alleen Kite's eigen app komt erbij, via de app-resource. De routes blijven intern en mogen veranderen, omdat server en app in dezelfde repo en dezelfde PR meegaan (5.1). B8 zet een zin met deze uitleg in de spec.
- **Tests:**
  - `tests/route-auth.test.mjs`.
  - `tests/app-oauth.test.mjs`: de scopes, "schrijven zonder lezen" en de JMAP-capability.
  - De Agenda-routes met een app-token: lezen, schrijven, en uitnodigen zonder `mail:send` geeft 403.
  - De Drive-routes met een app-token: lezen, schrijven, een admin-route geeft 401, en een cookie zonder geldige origin blijft 403.
  - `e2e/123-app-oauth.spec.ts`: `scopes_supported` en de toestemmingsregels.
  - Docs: `docs/app-sign-in.md`, `docs/api.md` en de spec.

**B9. Wijzigingen in de agenda, plus "alleen deze"** (M tot L, 3 tot 4 weken, nodig om offline te schrijven, voor live bijwerken en voor "Alleen deze")

- **Een wijzigingslog.** Een interne tabel `calendar_changes` (volgnummer, gebruiker, afspraak, soort), gevuld door triggers op `calendar_events` (insert, update, delete).
  - Zo komen ook de schrijvers buiten de Agenda-routes in het log: Booking, de herinneringen van Money Watch, uitnodigingen die de assistent aanneemt, de MCP-tools en het vastzetten van de tijdzone.
  - De dagelijkse cron ruimt rijen ouder dan 30 dagen op.
  - De tabel staat in `INTERNAL_TABLES`, niet in de backups.
  - Hetzelfde patroon als B2, maar per gebruiker in plaats van per mailbox.
- **`GET /api/calendar/changes?since=<state>`** antwoordt `{ state, changed, removed, hasMore }`, met hele rijen in `changed` en ids in `removed`.
  - Een state is een volgnummer plus een install-epoch.
  - Is een state te oud of hoort hij bij een andere epoch (een restore), dan komt er 410 met `cannotCalculateChanges`. Dan doet de app een volledige sync.
- **Idempotent schrijven:**
  - **Maken.** `POST` neemt een `id` van de client aan: `evt_` plus 21 tot 36 tekens uit `A-Za-z0-9_-`, dus nooit een `@`, want daarop splitst `parseCalendarOccurrenceId` een losse keer. Een ander formaat geeft 400.
    - Bestaat het id al voor deze gebruiker, dan antwoordt de server met de bestaande rij en `replayed: true`, en stuurt hij geen tweede uitnodiging.
    - Bestaat het voor een andere gebruiker, dan komt er 409 `ID_TAKEN` en wordt er niets geschreven. De app maakt dan een nieuw id.
  - **Splitsen.** Een split (`effectiveFrom`) neemt een `newId` aan voor de nieuwe reeks, met dezelfde regels.
  - **Het client-id eerst.** Een `PATCH` met een `id` of `newId` kijkt eerst of dat id al bestaat voor deze gebruiker. Zo ja, dan antwoordt de server met het eerdere resultaat, vóór elke andere controle. Dat is nodig, want na een gelukte split heeft de oude reeks `repeatUntil = effectiveFrom`, en dan zou een replay op de bestaande controle 404 krijgen ("Occurrence not found" of "No future occurrences remain").
  - **Eén batch.** De twee schrijfacties van een split of een losse keer (de nieuwe rij en de oude reeks) gaan in één batch. Een replay ziet dus nooit een half gelukte split. Nu zijn het twee losse statements.
  - **Verwijderen.** Een kale 404 zegt niets over de afspraak zelf: `withModule` antwoordt dezelfde 404 als Agenda uit staat, en de modulestand staat per isolate 30 seconden in een cache, dus een JMAP-sessie die Agenda nog noemt kan van een andere isolate komen dan de 404. Een `DELETE` uit de outbox verdwijnt daarom alleen op een antwoord over de afspraak zelf:
    - B9 geeft de 404's van de route een code: `EVENT_NOT_FOUND` (de afspraak bestaat niet of niet meer voor deze gebruiker) en `OCCURRENCE_GONE` (de keer of het afgekapte deel is er al niet meer). De module-guard antwoordt eerder en zonder code, dus een 404 met zo'n code komt altijd van de route. Die telt als gelukt.
    - Een 404 zonder code (Agenda uit, of een server van vóór B9) laat de wijziging in de outbox staan. De app leest dan de JMAP-sessie opnieuw: staat Agenda niet meer in `urn:kite:app`, dan verbergt hij de module; staat hij er nog in, dan probeert hij het later opnieuw.
  - **Antwoorden.** `PATCH` en `DELETE` antwoorden voortaan met de rijen die ze schreven of verwijderden, naast `ok: true`, zodat het web blijft werken.
  - **Uitnodigingen na een crash.** Uitnodigingen gaan weg ná het schrijven. Mislukt het versturen of valt de server daartussen weg, dan stuurt een replay ze niet alsnog, omdat de rij al bestaat. Dat accepteren we voor v1: per deelnemer bijhouden wat er verstuurd is, kost een tabel en eigen herhaallogica voor een zeldzaam geval. Bij een antwoord met `replayed: true` voor een afspraak met deelnemers toont de app "Uitnodigingen zijn misschien niet verstuurd", met de knop **Opnieuw sturen** (een `PATCH` die de uitnodiging opnieuw verstuurt).
- **"Alleen deze" (een losse keer van een reeks).** Nu kan een `PATCH` of `DELETE` met een occurrence-id alleen "deze en volgende": de reeks wordt daar afgekapt. `excluded_occurrences` wordt alleen gezet door `moveOccurrenceToPast`, en dat neemt alleen tijden in het verleden aan. B9 maakt daar één algemene bewerking van:
  - `PATCH /api/calendar/events/<reeks>@<tijd>` met `scope: "occurrence"` en een `newId`. De server zet de tijd in `excluded_occurrences` en schrijft de gewijzigde keer als losse rij met `newId`, in één batch, in het verleden of in de toekomst. `moveOccurrenceToPast` wordt daarvan een geval, en blijft voor het web werken.
  - `DELETE` met `scope: "occurrence"` zet alleen de tijd in `excluded_occurrences`.
  - Opnieuw afspelen is veilig. Staat de tijd al in `excluded_occurrences` en bestaat `newId` al voor deze gebruiker, dan antwoordt de server met die rij in plaats van 409 "Occurrence already moved". Bij een `DELETE` antwoordt hij gewoon `ok`.
  - Uitnodigingen voor zo'n keer gaan als update van de losse rij naar de deelnemers, zoals bij `moveOccurrenceToPast` nu.
  - Dit onderdeel is ongeveer een week van B9.
  - Het web biedt "Alleen deze" niet aan in dit plan. Dat zou een eigen web-PR worden, buiten deze schatting.
- **Realtime.** De hub krijgt het event `{ type: "module_changed", moduleId: "calendar" }`.
  - Het wordt verstuurd vanuit `emitCalendarWrites` (`src/lib/calendar/webhook-events.ts`). Dat dekt de routes, de effecten en het ongedaan maken van de assistent, de herinneringen en de tools.
  - Daarnaast vanuit de twee schrijvers die `emitCalendarWrites` nu overslaan: `src/lib/booking/create.ts` en `src/lib/calendar/time-zone.ts`.
  - Een test zoekt elke plek die naar `calendar_events` schrijft en eist dat die plek een van beide aanroept, zodat een nieuwe schrijver het event niet vergeet.
  - Het web kan het event ook gebruiken: dan ziet de webagenda een wijziging van een ander apparaat zonder te herladen.

**B10. Drive-revisie** (S tot M, 1 tot 2 weken, voor live bijwerken en goedkoop revalideren)

- **Een revisieteller per gebruiker** (`drive_revisions`, intern). Na elke schrijfactie verhoogt de Drive-code de teller van iedereen wiens weergave kan veranderen:
  - de eigenaar;
  - iedereen met een share op de **oude keten**: het item en zijn voorouders vóór de wijziging;
  - bij verplaatsen ook iedereen met een share op de **nieuwe keten**;
  - iedereen met een share op de **subboom** (de `descendantIds`-CTE in `access.ts`). Een map naar de prullenbak sturen, terugzetten of verwijderen verandert "Gedeeld met mij" van iedereen met een share op iets eronder (`withoutTrashedAncestors`);
  - bij een ingetrokken of gewijzigde share ook de gebruiker die hem verloor of kreeg.
- **Eén functie voor elke schrijver.** Dat zijn twee queries met de bestaande CTE's, in één functie. Elke schrijver loopt erdoor: de routes, uploads (ook starten en afbreken, want een reservering telt mee voor het gebruik), het opruimen van de prullenbak, Bewaren in Drive en de bonnetjes van Money Watch. Triggers kunnen dit niet, want SQLite staat geen CTE toe in een trigger. Een test zoekt elke plek die naar `drive_items` of `drive_shares` schrijft, zoals bij B9.
- **304 op lijsten.** `GET /api/drive/items` geeft een zwakke ETag en antwoordt 304 op `If-None-Match` als er niets veranderd is.
  - De ETag is een hash van de revisie van de gebruiker plus `usage.used` en `usage.limit`, uit dezelfde quota-query die de lijst nu al doet. Zo dekt hij ook een quota die de admin wijzigt (`/api/drive/settings/quotas`).
  - `ownerName` in de rijen is de naam van de eigenaar, of zijn e-mailadres als hij geen naam heeft (`dto.ts`). Daarom verhoogt een andere naam of een ander e-mailadres de teller van iedereen met een share op een item van die gebruiker.
  - Ook krijgt de route een `limit` tot 500, zodat een grote map in een paar requests binnen is.
- **Realtime.** `module_changed` met `moduleId: "drive"`, voor elke gebruiker van wie de teller omhoog ging.
- **Geen wijzigingslog voor Drive**, omdat de app Drive niet spiegelt (7.3). Hij revalideert alleen wat hij laat zien, en daar is een teller genoeg voor.
- **Grootte:** S tot M in plaats van S, door de ketens en de subboom, de naamwijziging en de test op schrijvers.

Live bijwerken van beide modules hangt ook af van **B3** (realtime met een app-token). Daarom komt B3 direct na B8 in plaats van in fase 3 (besluit 22). Tot B3 er is, revalideert de app:
- als het venster focus krijgt;
- als de module geopend wordt;
- elke 60 s zolang de module zichtbaar is.

### 7.3 Lokaal opslaan en synchroniseren (`kite-core`)

Dezelfde regel als bij mail (2.1): de UI leest alleen de lokale database. De tabellen staan in dezelfde accountdatabase, en de sync-engine krijgt per module een eigen taak.

**Agenda: een volledige kopie van een venster**

- **Tabellen:** `calendar_event` (de serverrij plus `local_state`), `calendar_fts` (titel, locatie en beschrijving, contentless FTS5 zoals `message_fts`), en een rij `calendar` in `sync_state`.
- **Eerste sync:** één request, `GET /api/calendar/events` van een jaar terug tot twee jaar vooruit. Reeksen komen sowieso helemaal mee. Bij een normale agenda is dat een paar duizend rijen en minder dan 1 MB.
- **Delta's:**
  - Met B9: `changes?since=`.
  - Zonder B9, of na `cannotCalculateChanges`: het venster opnieuw ophalen en per id een hash van de hele rij vergelijken. Niet `updated_at`: die staat in seconden, dus twee wijzigingen in dezelfde seconde zouden gemist worden. Wat ontbreekt, is verwijderd.
  - Wanneer: na `module_changed` (vanaf B3), bij het wekken, als het netwerk terugkomt en als de Agenda geopend wordt. Zonder socket elke 60 s zolang de Agenda zichtbaar is, en anders elke 15 minuten, voor de herinneringen (besluit 21).
- **Buiten het venster:** bladert iemand naar een maand buiten het venster, dan haalt de app die maand op en bewaart hij die rijen gewoon, met het opgehaalde bereik erbij in `sync_state`.
- **Herhalingen** worden in `kite-core` uitgerekend (`calendar::expand`), alleen voor het bereik op het scherm, en nooit opgeslagen.
  - Het is een port van `src/lib/calendar/tool-occurrences.ts`, in de tijdzone van de afspraak zelf (besluit 20), met `chrono-tz` (de IANA-database zit in de binary).
  - Een script (`apps/macos/scripts/gen-calendar-fixtures.mjs`) laat de TypeScript-code een fixture-bestand maken met reeksen rond zomertijdwissels, maanddag 29 tot 31, `excluded_occurrences` en `repeat_until`. De Rust-test en `tests/mac-app-checks.test.mjs` leggen de uitkomsten naast elkaar, zoals bij `tokens.rs`.
- **Schrijven:** optimistisch, in één transactie, en dan via de outbox (`calendar.create`, `calendar.update`, `calendar.occurrence` voor "alleen deze", `calendar.delete`, met de client-ids uit B9). Het is dezelfde outbox als voor mail (7.7).
  - Per afspraak wint de laatste schrijver.
  - Heeft de server de afspraak ondertussen verwijderd, dan verdwijnt hij lokaal en vervallen de wachtende acties, met een toast "Deze afspraak is ondertussen verwijderd".
  - Uitnodigingen gaan pas weg als de server de actie verwerkt. Offline zegt de editor: "Uitnodigingen gaan weg zodra je online bent."
  - Na een replay met `replayed: true` voor een afspraak met deelnemers toont de app "Uitnodigingen zijn misschien niet verstuurd", met **Opnieuw sturen** (7.2).
  - Zolang B9 er niet is, kan een create niet veilig opnieuw verstuurd worden en is er geen "alleen deze". Tot dan schrijft de app alleen online en vraagt hij bij een reeks alleen "Deze en volgende" of "Alle".

**Drive: bladeren met een cache, geen spiegel**

Drive's spec sluit synchronisatieclients voor de desktop uit (`docs/specs/drive-storage.md` §1). De app is daarom een snelle browser met een cache (besluit 17).

- **Tabellen:**
  - `drive_item`: de rijen uit de lijsten (id, map, eigenaar, rol, naam, grootte, type, gedeeld, prullenbak, gewijzigd).
  - `drive_listing`: per map of weergave de revisie, wanneer hij opgehaald is en of hij volledig is.
  - `drive_file`: gecachte inhoud (item, ETag, pad, bytes, laatst geopend).
  - `drive_transfer`: uploads en downloads (upload-id, bronpad, fingerprint, klare delen, status).
- **Een map openen:** meteen uit de cache tekenen en tegelijk revalideren met `If-None-Match` (B10), dus een 304 kost bijna niets. Zonder B10 haalt de app de map altijd opnieuw op. `module_changed` voor Drive revalideert de zichtbare map.
- **Inhoud:**
  - Gedownload als iemand het bestand opent, naar `~/Library/Caches/Kite/<account>/drive/`, met LRU tot 2 GB (instelbaar).
  - De ETag van de server (`id-updatedAt-size`) zegt of de cache nog klopt.
  - Openen gaat met Quick Look, of met "Openen met" in de standaardapp. Dat opent een kopie: een gewijzigd bestand terugzetten komt in v1.x.
- **Uploaden:** een eigen transfer-engine in `kite-core`.
  - Elk deel wordt uit het bestand gestreamd, dus een deel staat nooit in zijn geheel in het geheugen. Er lopen twee delen tegelijk.
  - De directe modus (presigned) wordt gebruikt als de server `direct` antwoordt.
  - Na een herstart hervat de app via `drive_transfer`, binnen het venster van 3 dagen van de server. De fingerprint is `mtime:size`, zoals op het web.
  - **Een verloren antwoord op "voltooien".** De server ruimt de upload op voordat hij antwoordt, dus een tweede `complete` of een deel voor dezelfde upload krijgt 404. Een nieuwe upload van hetzelfde bestand zou dan een tweede bestand maken. Krijgt de app een 404 voor een upload-id uit `drive_transfer`, dan leest hij daarom eerst `GET /api/drive/items/<id>` (het upload-id is het id van het Drive-item):
    - Antwoordt dat 200 met een bestand (`kind` `file`) van dezelfde grootte, dan is de upload gelukt. De app markeert de overdracht één keer als klaar.
    - Is het item weg, dan begint de app pas daarna een nieuwe upload.
  - Bestanden van Finder worden niet aangeraakt: de app leest ze alleen.
- **Downloaden:** met Range, zodat een download hervat. Bij een 302 naar een presigned URL volgt de app hem **zonder** `Authorization`-header, want de store is een andere host.
- **Schrijven (online):** nieuwe map, hernoemen, verplaatsen en prullenbak gaan optimistisch. De rij verandert in de cache in hetzelfde frame en het request gaat meteen weg (niet via de blijvende outbox). Weigert de server, dan zet de app de rij terug, met een toast en de reden.
- **Offline:** bladeren door wat in de cache staat (alleen lezen) en gecachte bestanden openen. Schrijfacties (nieuwe map, hernoemen, verplaatsen, prullenbak, delen) hebben een verbinding nodig en staan offline uit, met de uitleg erbij. Uploads wachten en beginnen zodra er netwerk is. De reden: Drive heeft geen idempotente ids en namen zijn niet uniek, dus een herhaalde "nieuwe map" maakt er twee.
- **Zoeken:** op naam, meteen in de cache, en de server vult aan (`q=`, net als op het web alleen in je eigen bestanden).

### 7.4 De UI in GPUI

**De rail.** Onder de mailmappen staat een vaste groep **Agenda** en **Drive**, net als de vastgezette groep op het web, maar alleen als de module aan staat (7.2, B8). Een keuze vervangt lijst en lezer door de module, in hetzelfde venster met dezelfde lucht en panelen. Sneltoetsen: `⌘1` Mail, `⌘2` Agenda, `⌘3` Drive, plus de reeksen `g c` (Agenda) en `g f` (Drive). Die twee staan sinds de web-PR ook op het web (7.7). Elke actie hieronder staat in het actieregister (fase 1), dus ook in het palet, de menubalk en het `?`-overzicht, en alleen in de context waar hij past (`calendar`, `drive`).

**Agenda**

| Onderdeel | Hoe |
|---|---|
| Weergaven | Week (standaard), Dag en Maand op het middelste paneel. Het rechterpaneel toont de gekozen afspraak, of "Komend" (90 dagen) als er niets gekozen is. Een eigen GPUI-element tekent het raster: uurlijnen, een strook voor hele dagen, blokken in de kleur van de afspraak (de labelkleuren uit `tokens.rs`), een lijn voor nu, en overlappende blokken naast elkaar in kolommen, zodat geen afspraak een andere verbergt. De indeling is een pure functie in `kite-core`, met tests |
| Maken en wijzigen | Klikken in een leeg vak maakt snel een afspraak (alleen een titel). Slepen maakt, verplaatst of verlengt een afspraak. Bij een reeks vraagt de app: "Alleen deze" (pas met B9), "Deze en volgende" of "Alle" |
| Editor | Een `float`-paneel met titel, datum en tijd (een eigen datum- en tijdkiezer in `kite-glass`), hele dag, herhaling (Kite's vijf regels, dagen en einddatum), tijdzone, locatie, beschrijving (een meerregelige variant van `KiteTextField`), kleur, deelnemers en de mailbox die de uitnodigingen stuurt. Deelnemers gebruiken het adresveld van de composer (fase 4); daarvoor zijn het gewone adressen |
| Herinneringen | Lokale meldingen, standaard 10 minuten van tevoren, in te stellen en uit te zetten (besluit 21). De server kent geen alarmen, dus ze gelden alleen op deze Mac |
| Toetsen | `t` vandaag. `j`/`k` en `←`/`→` vorige of volgende periode. `d`, `w`, `m` dag, week, maand. `c` en `⌘N` nieuwe afspraak (in de Agenda, anders een nieuw bericht). `↩` open de gekozen afspraak. `⌫` verwijderen, met de vraag bij een reeks. `/` zoeken in afspraken. `⌘Z` ongedaan maken |
| Palet | Agenda openen, Ga naar vandaag, Ga naar datum…, Nieuwe afspraak, Dag, Week, Maand, Zoeken in afspraken, en voor de gekozen afspraak Bewerken, Verwijderen, Kleur en Openen in de browser |

**Drive**

| Onderdeel | Hoe |
|---|---|
| Weergaven | Mijn Drive, Recent, Gedeeld met mij en Prullenbak, zoals op het web. Een lijst (`uniform_list`, dezelfde rij-kit als mail) met de kolommen Naam, Eigenaar, Gewijzigd en Grootte. De app sorteert lokaal, omdat de server alleen op `updated_at` sorteert. Een kruimelpad in de werkbalk. Geen rasterweergave, net als op het web |
| Voorbeeld | Quick Look (`QLPreviewPanel` via `kite-mac`) voor alles wat macOS kan tonen. Dat is meer dan het web: ook Office, Keynote en code. Het rechterpaneel toont de details van het gekozen item |
| Slepen | Bestanden van Finder op het venster uploaden ze (de `ExternalPaths`-drop van GPUI). Een rij op een map verplaatst hem. Van de app naar Finder slepen vraagt `NSFilePromiseProvider` in `kite-mac` en komt in v1.x. In v1 zijn er "Downloaden naar…" (`NSSavePanel`) en "Toon in Finder" voor bestanden in de cache |
| Overdrachten | Een kleine lijst achter een voortgangsring in de werkbalk, met pauzeren en annuleren. Uploads lopen door als je naar Mail gaat |
| Delen | Een native dialoog: personen (bekijken of bewerken) met de kandidaten uit `GET /items/[id]/shares`, een publieke link met vervaldatum en wachtwoord, Link kopiëren (`NSPasteboard`) en Intrekken |
| Toetsen | Zoals in Finder: `spatie` Quick Look, `⌘↓`, `⌘O` of dubbelklik openen, `⌘↑` een map omhoog, `↩` hernoemen, `⌘⌫` naar de prullenbak, `⇧⌘N` nieuwe map, `⇧⌘U` uploaden, `/` zoeken |
| Palet | Drive openen, Nieuwe map, Uploaden…, Zoeken in Drive, en voor de selectie Delen…, Link kopiëren, Verplaatsen naar…, Naar prullenbak, Herstellen, Downloaden naar… en Openen in de browser |
| Bewaren in Drive vanuit mail | In het bijlagemenu van de lezer: "Bewaren in Drive…" opent een mapkiezer en roept `POST /api/drive/attachments/<id>/save` aan. Het id komt uit de JMAP-blob-id (`att~<id>`). Een bijlage met een risicowaarschuwing vraagt eerst "Ik begrijp het risico", net als op het web |

Toegankelijkheid gaat via de kit, met een VoiceOver-checklist per fase (1.3). Het raster van de agenda leest per afspraak "titel, dag, van, tot".

### 7.5 Wat in de browser blijft

Wat native te veel kost of zelden gebruikt wordt, opent met **Openen in de browser** op de goede plek (`/calendar?date=…`, `/drive/f/<id>`, …). Daar is de gebruiker al aangemeld. We gebruiken geen ingebouwde WKWebView (besluit 19): die heeft geen sessie, en een app-token omruilen voor een sessie zou een `mail:read`-token tot een volledige sessie maken.

| Web-only in v1 | Waarom |
|---|---|
| Booking (boekingspagina's en afspraken) | Een eigen module met publieke pagina's, die je zelden vanaf de Mac beheert |
| Abonneren op de agenda (de feedlink) | Eenmalig, en alleen met een sessie |
| Uitnodigingen in mail beantwoorden | Dat loopt via de suggesties van de assistent op de server (AI is v1.x, 3.1). In v1 tonen we de ICS-bijlage met "Openen in Kite" |
| Gekoppelde mappen (WebDAV) en "Alle bijlagen" in Drive | Zelden gebruikt. Bijlagen staan in de app al bij hun mail |
| Drive-instellingen en quota (admin) | Admin is web-only |

### 7.6 Snelheidsbudgetten

Dezelfde meetmethode als 4.2. De headless benchmark krijgt een seed met 5.000 afspraken (waarvan 500 reeksen) en 10.000 Drive-items.

| Interactie | Gemeten van → tot | Budget (p95) |
|---|---|---|
| Agenda of Drive openen | `⌘2`, `⌘3` of klik → frame met de week of de map | ≤ 100 ms (net als weergave wisselen) |
| Periode verspringen | `j`/`k`/`←`/`→`/`t` → frame met de nieuwe week of maand | ≤ 16 ms (twee frames bij 120 Hz) |
| Herhalingen uitrekenen | 5.000 afspraken, 500 reeksen, een maandraster van 6 weken (headless) | ≤ 2 ms |
| Afspraak maken of verplaatsen | loslaten of `↩` → blok op zijn plek | ≤ 8,3 ms (één frame) |
| Editor openen | `↩` of dubbelklik → klaar om te typen | ≤ 50 ms |
| Map openen uit de cache | `⌘↓` → frame met de rijen | ≤ 50 ms |
| Drive-actie (hernoemen, verplaatsen, prullenbak) | toets of loslaten → rij veranderd op het scherm | ≤ 8,3 ms (één frame), zoals een mailactie |
| Map van 10.000 items sorteren | klik op een kolom → frame | ≤ 16 ms (sorteren zelf ≤ 5 ms headless) |
| Scrollen in Drive | | zoals mail (4.1) |
| Quick Look van een bestand in de cache | `spatie` → paneel zichtbaar | ≤ 100 ms |
| Agenda-delta toepassen | 200 gewijzigde afspraken in de database plus de UI bijgewerkt | ≤ 20 ms, nooit op de UI-thread |
| Wijziging van een ander apparaat | server slaat op → zichtbaar (app open, met B3 en B9 of B10) | ≤ 2 s |
| Uploaden | geheugen tijdens een upload van 10 GB | ≤ 64 MB, los van de grootte van een deel |

**Grootte van de app:** `chrono-tz` voegt ongeveer 1 MB toe. Verder komen er geen zware crates bij, want Quick Look, meldingen en de bestandspanelen zijn systeemonderdelen.

### 7.7 Volgorde, grootte en planning

Fase 2 splitsen we in **2a** (aanmelden, de sync-schil en de rail) en **2b** (JMAP-sync, lijst, lezer, lokaal zoeken, `KiteTextField`, palet). Na 2a loopt Agenda en Drive als **tweede spoor** naast de mailfasen. Dat spoor hangt af van de schil en de gedeelde onderdelen, niet van de mail zelf.

| Stap | Wat | Hangt af van | Grootte |
|---|---|---|---|
| **B8** | App-scopes voor Agenda en Drive (7.2) | B1 en #603 (beide gemerged) | M (2 tot 3 weken) |
| **B3** | Realtime met een app-token, naar voren gehaald (besluit 22) | B1 | S (1 week) |
| **B9** | Agenda-wijzigingen, idempotent schrijven, "alleen deze", `module_changed` | B8 | M tot L (3 tot 4 weken) |
| **B10** | Drive-revisie, 304 en `limit` | B8 | S tot M (1 tot 2 weken) |
| **Web-PR** | Het webraster tekent reeksen in de tijdzone van de afspraak (besluit 20), plus `g c` en `g f` op het web. Gebouwd: `calendarTimeZone` geeft de opgeslagen zone van de reeks (een reeks zonder of met een onbekende zone blijft in die van de kijker, zoals de feed doet), bewerken en slepen houden die zone, en een nieuwe afspraak krijgt die van de kijker. Een test vergelijkt het raster met `expandToolEvents` voor elke soort herhaling vanuit vier zones. `g c` en `g f` zijn de `shortcut` van `calendar.open` en `drive.open`, en staan dus in het palet en het `?`-overzicht zolang de module aan staat | – | S (1 week) |
| **A1. Agenda lezen** | Tabellen en sync, `calendar::expand` met fixtures, dag, week, maand en Komend, toetsen en palet | 2a. Tijdens het bouwen een API-sleutel met `calendar:read` (dat werkt nu al, zoals besluit 3 voor mail); B8 voordat het naar Beta gaat | M (2 tot 3 weken) |
| **D1. Drive bladeren** | Cache, lijsten, de vier weergaven, Quick Look, downloaden, zoeken | 2a, B8 (Drive kent geen API-sleutels) | M (2 tot 3 weken) |
| **A2. Agenda schrijven** | Editor, datum- en tijdkiezer, slepen, reeksen met "alleen deze", outbox, uitnodigingen, herinneringen | A1, `KiteTextField` (2b), outbox (2a); "alleen deze" en offline schrijven pas met B9 | M (2 tot 3 weken) |
| **D2. Drive schrijven** | Upload-engine met hervatten, nieuwe map, hernoemen, verplaatsen, prullenbak, delen en links | D1; live met B10 | M (2 tot 3 weken) |
| **S1. Bewaren in Drive** | Het bijlagemenu van de lezer | lezer (2b), D1 | S (1 week) |

**Wat er parallel loopt.** Drie sporen tegelijk, elk door één agent in een eigen worktree, zoals nu met Orca:

1. **Mail-app:** 2a, 2b, 3, 4, en daarna S1, omdat dat in de lezer zit.
2. **Agenda en Drive (app):** A1, D1, A2, D2, na elkaar.
3. **Server en web**, in deze volgorde:
   - B8, B3 en B9 eerst;
   - dan B2: fase 3 gebruikt tot dan de revisie-terugval (2.3), dus B2 houdt niets op;
   - dan B10 en de web-PR;
   - en B5 als er tijd over is. Zonder B5 schuiven de waarschuwingen naar v1.1 (besluit 7).

Michiel reviewt elke PR zelf, en dat is de echte grens. De planning hieronder gaat ervan uit dat elke PR binnen twee werkdagen zijn onafhankelijke review krijgt. Lukt dat niet, dan geldt de seriële schatting verderop.

| Weken vanaf nu (fase 1 is klaar) | Mail-app | Agenda en Drive (app) | Server en web |
|---|---|---|---|
| 0 tot 2 | 2a | (de port van `calendar::expand` met fixtures in `kite-core`, die niets van de schil nodig heeft) | B8 |
| 2 tot 5 | 2b | A1 | B8 klaar, B3, B9 begint |
| 5 tot 8 | 3 | D1 | B9 |
| 8 tot 11 | 4 | A2 | B2, B10 |
| 11 tot 14 | S1, nawerk | D2 | Web-PR, B5 |
| Daarna 3 tot 4 weken, klaar in week 12 tot 18 | 5 (v1), zodra beide app-sporen klaar zijn | 5 | |

Dit zijn de middelste schattingen. Het spoor Agenda en Drive is het kritieke pad: het eindigt 9 tot 14 weken vanaf nu, de mail 8 tot 13. Fase 5 duurt 3 tot 4 weken, een week langer dan voor mail alleen, omdat Agenda en Drive mee getest en gedogfood worden.

**Totaal:**
- **Parallel**, met drie sporen en reviews op tijd: v1 komt 12 tot 18 weken vanaf nu. Gerekend vanaf het begin van fase 1, zoals de 12 tot 17 weken van 5.4, is dat **14 tot 21 weken**: 2 tot 4 weken meer dan mail alleen.
- **Serieel**, als ergste geval met één spoor tegelijk: de mail-app (12 tot 17 weken) plus Agenda en Drive (4 × M + S, 9 tot 13 weken) is **21 tot 30 weken**, met het serverwerk nog parallel.
- Moet ook het extra server- en webwerk na elkaar (B8, B9, B10 en de web-PR: 7 tot 10 weken), dan wordt het **28 tot 40 weken**.

Elke stap gaat naar het Beta-kanaal zodra hij klaar is.

**Wat dit spoor van de schil (2a) nodig heeft.** Dit stemmen we af met wie fase 2 bouwt, via Michiel:

- **Rail:** een vaste groep onder de mailmappen, met een item per module en een teller.
- **Host:** een host die lijst en lezer door een andere weergave kan vervangen. Die weergave krijgt het rechterpaneel en de werkbalk.
- **Sync:**
  - Eén sync-runtime per account (één async runtime op de achtergrondthread van het account), met een taak per domein (mail, agenda, drive).
  - Alle taken gebruiken hetzelfde token uit de Keychain en een gedeelde limiet van 4 gelijktijdige requests.
  - Een taak kan zichzelf laten starten door een realtime-event, door focus, door het wekken en door een timer.
- **Outbox:** één tabel voor alle domeinen. Een rij heeft:
  - `kind` (`mail.*`, `calendar.create`, `calendar.update`, `calendar.occurrence`, `calendar.delete`);
  - `entity_id` (bericht- of afspraak-id) en `client_id` (het id dat de server bij een replay herkent);
  - `seq`: strikt oplopend per `entity_id`;
  - `payload` (JSON), `step`, `attempts` en `last_error`.

  Rijen van één entiteit gaan op volgorde. Verschillende entiteiten blokkeren elkaar niet, en een entiteit met een fout houdt de rest niet op.
- **401 en 404:** één plek in de schil.
  - Een 401 ververst het token één keer. Blijft het 401, dan gaat het account naar "opnieuw aanmelden": alle taken pauzeren en de outbox blijft staan.
  - Een 403 met `insufficient_scope` verbergt een module alleen als de ontbrekende scope van die module zelf is (`calendar:*` of `drive:*`). Een uitnodiging die geweigerd wordt omdat `mail:send` ontbreekt, verbergt de Agenda niet: dan zegt de editor dat deze app geen mail mag versturen, en bewaart hij de afspraak zonder uitnodigingen.
  - Een 404 op een lijstroute van een module leest eerst de JMAP-sessie opnieuw (7.2).
- **Lokale schema-migraties:** de schil bezit de genummerde lijst in `kite-core` en de tabellen `account`, `sync_state` en `outbox`. Agenda en Drive voegen hun tabellen toe als eigen migraties in dezelfde lijst, in hun eigen PR's.
- **Actieregister:** het register met een context per weergave (`mail`, `calendar`, `drive`).
- **JMAP-sessie:** bewaard in `account`, met de capability `urn:kite:app` van B8.
- **Acceptatie:** in debugbuilds loopt een voorbeeldmodule ("Voorbeeld", met één tabel, één outbox-soort en één weergave) door de hele keten zonder mailcode te raken. Die keten is rail, host, sync-taak, outbox met replay op volgorde, en 401 naar "opnieuw aanmelden". Een test in `kite-core` doet hetzelfde headless.
