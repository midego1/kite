# Glossary

Decisions for the interface translations, so one word stays one word everywhere. Add a line when you settle a new term. How the catalogs work is in [Translations](../../docs/translations.md).

The Arabic has not been reviewed by a native speaker yet; treat it as a first draft. Until a language has been reviewed, Automatic never picks it: it is used only by someone who chooses العربية in the Language setting. After a review, set `automatic: true` for it in `INTERFACE_LANGUAGES` (`src/lib/i18n/language-utils.ts`) and update this note and [Translations](../../docs/translations.md).

## Product names

These are names, written in Latin letters in every language and never translated: **Kite**, **Screener**, **Drive**, **Money Watch**, **Gmail**, **iCloud**, **Cloudflare**, **R2**.

## Terms

| English | Nederlands | العربية | 日本語 | Note |
| --- | --- | --- | --- | --- |
| Inbox | Inbox | البريد الوارد | 受信トレイ | The ordinary Dutch word, so not "Postvak IN". |
| Mailbox | Mailbox | صندوق البريد | メールボックス |  |
| Message | Bericht | رسالة | メッセージ | One email in a list or thread. Email and mail in general stay メール in Japanese. |
| All (the first mailbox tab) | Alle | الكل | すべて | Key `mailboxes\ | All`; its accessible name is "All mailboxes". |
| Lines per email | Regels per e-mail | عدد الأسطر لكل رسالة | メールごとの行数 | The glass design's name for the density setting. |
| Connected account | Gekoppeld account | حساب مرتبط | 接続済みアカウント | The sidebar's "Connected accounts" section lists them as views of the Inbox. |
| Starred | Met ster | المميّزة بنجمة | スター付き |  |
| Snooze, Snoozed | Uitstellen, Uitgesteld | تأجيل، المؤجّلة | スヌーズ、スヌーズ中 | A real verb rather than the anglicism. |
| Sent | Verzonden | المُرسَلة | 送信済み |  |
| Draft, Drafts | Concept, Concepten | مسودة، المسودات | 下書き |  |
| Archive (verb) | Archiveren | أرشفة | アーカイブ | Key `Archive`. |
| Archive (place) | Archief | الأرشيف | アーカイブ | Key `folder\|Archive`. |
| Archive (file type) | Archiefbestand | ملف مضغوط | アーカイブファイル | Key `file\|Archive`. All attachment type labels have the `file\|` prefix. |
| Archived | Gearchiveerd | المؤرشفة | アーカイブ済み |  |
| Spam | Spam | البريد العشوائي | 迷惑メール |  |
| Trash | Prullenbak | سلة المهملات | ゴミ箱 |  |
| For you | Voor jou | لك | あなた向け | Informal, as all Dutch text is: *je*, never *u*. |
| Reply, Reply all | Beantwoorden, Allen beantwoorden | رد، الرد على الكل | 返信、全員に返信 |  |
| Forward | Doorsturen | إعادة توجيه | 転送 |  |
| Attachment | Bijlage | مرفق | 添付ファイル |  |
| Composer | Schrijfvenster | نافذة الكتابة | 作成画面 |  |
| Unsubscribe | Uitschrijven | إلغاء الاشتراك | 配信停止 | Not "Afmelden", which is Sign out. |
| Mailing list | Mailinglijst | قائمة بريدية | メーリングリスト | The reader notice for mail with List-Id or List-Unsubscribe. |
| Booking, Bookings | Afspraken | الحجز، الحجوزات | 予約 | One Dutch word for the module and its pages. |
| Mark as read, Mark as unread | Markeer als gelezen, Markeer als ongelezen | تعليم كمقروءة، تعليم كغير مقروءة | 既読にする、未読にする | The same words on every mark action. |
| Good night | Goedenacht | مساء الخير | こんばんは | A greeting on arrival; the usual Arabic phrase is a goodbye. |
| Calendar | Agenda | التقويم | カレンダー |  |
| Money (phone tab, short for Money Watch) | Geld | المال | お金 | Its accessible name stays Money Watch. |
| Sender, Recipient | Afzender, Ontvanger | مرسل، مستلم | 送信者、宛先 |  |
| Phishing | Phishing | تصيد | フィッシング |  |
| Not phishing | Geen phishing | ليست تصيدًا | フィッシングではない | The button that marks a flagged message as genuine and trusts its sender. |
| AI | AI | الذكاء الاصطناعي | AI |  |
| SPF, DKIM, DMARC | SPF, DKIM, DMARC | SPF، DKIM، DMARC | SPF、DKIM、DMARC | The authentication standards' own acronyms, kept in Latin letters in every language. |
| Unverified sender | Niet-geverifieerde afzender | مُرسِل غير موثّق | 未確認の送信者 | The reader's sender authentication warning and its thread badge. |

## Arabic counts

A number with a noun depends on the number in Arabic, so anything with a count either uses a plural message with all six forms or a neutral label such as `المحدد: {count}` or `حذف المسودات ({count})؟`.
