//! Invented words for synthetic mail, copied from the Swift spike's `Corpus.swift` in the same order, because the
//! generator picks from them by index. Nothing here is a real person, company or address.

use crate::random::SeededRandom;

pub const FIRST_NAMES: &[&str] = &[
	"Anna", "Bram", "Chloé", "Daan", "Elif", "Femke", "Gijs", "Hannah", "Ilse", "Jonas", "Karim", "Lotte", "Mila",
	"Noah", "Olga", "Pieter", "Quinn", "Rosa", "Sven", "Tess", "Umar", "Vera", "Wout", "Yara", "Zoë", "Amir", "Björn",
	"Carmen", "Dmitri", "Esther", "Farah", "Greta", "Hugo", "Ines", "Jasper", "Kenji", "Lena", "Mateo", "Nina", "Otto",
];
pub const LAST_NAMES: &[&str] = &[
	"Bakker",
	"Jansen",
	"de Boer",
	"Visser",
	"Smit",
	"Meijer",
	"Mulder",
	"Bos",
	"Vos",
	"Peters",
	"Hendriks",
	"Dekker",
	"Brouwer",
	"de Wit",
	"Dijkstra",
	"Kok",
	"Okafor",
	"Lindqvist",
	"Moreau",
	"Rossi",
	"Novak",
	"Tanaka",
	"Haddad",
	"Fischer",
	"García",
	"Kowalski",
	"Nguyen",
	"Svensson",
	"Andersen",
	"Costa",
];
pub const DOMAINS: &[&str] = &[
	"example.com",
	"example.org",
	"example.net",
	"mail.example.com",
	"studio.example.org",
	"labs.example.net",
	"acme.example.com",
	"northwind.example.org",
	"harbor.example.net",
];
pub const TOPICS: &[&str] = &[
	"planning the kite launch",
	"the quarterly report",
	"design review on Thursday",
	"budget for next year",
	"meeting notes from Monday",
	"the shipment to Rotterdam",
	"hiring a second engineer",
	"the refund request",
	"our offsite in Utrecht",
	"contract renewal",
	"the onboarding checklist",
	"pricing for small teams",
	"the migration to the new database",
	"feedback on the prototype",
	"travel plans for March",
	"the invoice from April",
	"the security review",
	"dinner on Friday",
	"the press release draft",
	"moving the standup",
];
pub const SUPPORT_SUBJECTS: &[&str] = &[
	"Cannot sign in after password reset",
	"Refund for a double charge",
	"Invoice address is wrong",
	"Mail not arriving at our domain",
	"How do I add a shared mailbox?",
	"DNS records for sending",
	"Export my data",
	"Attachment will not open",
	"Two-factor codes rejected",
	"Question about pricing",
];
pub const BRANDS: &[&str] = &[
	"Northwind Weekly",
	"Lumen Bank",
	"Parcel Express",
	"Fjord Air",
	"Atlas Cloud",
	"Kestrel Labs",
	"Harbor Books",
	"Tidewater News",
	"Cobalt Fitness",
	"Meridian Travel",
];
pub const HEADLINES: &[&str] = &[
	"Five things we shipped this month",
	"Your statement is ready",
	"Spring sale: up to 40% off",
	"What changed in our terms",
	"Your trip is coming up",
	"The week in product",
	"New in your workspace",
	"Tips for a calmer inbox",
	"Your yearly summary",
	"An invitation to our meetup",
];
pub const SHOPS: &[&str] =
	&["Harbor Books", "Cobalt Fitness", "Parcel Express", "Atlas Cloud", "Kestrel Labs", "Lumen Bank"];
pub const NOTIFICATIONS: &[&str] = &[
	"Your package has shipped",
	"New sign-in from Safari on macOS",
	"Your monthly backup finished",
	"Someone shared a document with you",
	"Reminder: design review tomorrow",
	"Your subscription renews in 7 days",
	"Build passed on main",
	"Your verification code",
	"Calendar: invitation accepted",
	"Payment received",
];
pub const SENTENCES: &[&str] = &[
	"Thanks for the quick reply yesterday.",
	"I went through the numbers again and they look right to me.",
	"Could you send me the latest version before the meeting?",
	"We agreed to move the deadline by one week.",
	"The invoice is attached; let me know if anything is missing.",
	"I think the kite design works well on the small screen.",
	"Can we keep the meeting notes in the shared folder from now on?",
	"The shipment left the warehouse this morning.",
	"Our budget covers the first two quarters, not the third.",
	"I will be out of office on Friday afternoon.",
	"The refund should appear on your statement within five working days.",
	"Please check the attached contract and sign the last page.",
	"We need a decision on the pricing before the launch.",
	"The design review moved to Thursday at ten.",
	"Here is a short summary of what we discussed.",
	"I added two questions at the end of the document.",
	"Let me know which time works best for you next week.",
	"The quarterly report is almost done; only the charts are left.",
	"We saw the same problem on the staging server.",
	"I booked the room in Utrecht for the offsite.",
	"Could you forward this to the rest of the team?",
	"Sorry for the late answer, it has been a busy week.",
	"The new onboarding checklist is much shorter.",
	"We tested the migration on a copy of the database first.",
	"Happy to jump on a call if that is easier.",
	"The security review found nothing urgent.",
	"I would keep the old version running until Monday.",
	"Dinner at seven works for us.",
	"The press release goes out on Tuesday morning.",
	"Thanks again, this was really helpful.",
];

pub fn paragraphs(random: &mut SeededRandom, topic: &str, count: i64) -> String {
	let mut result: Vec<String> = vec!["Hi,".into(), format!("About {topic}:")];
	for _ in 0..count {
		let sentences = random.int(2, 4);
		let mut paragraph: Vec<&str> = Vec::with_capacity(4);
		for _ in 0..sentences {
			paragraph.push(random.pick(SENTENCES));
		}
		result.push(paragraph.join(" "));
	}
	result.push("Best,".into());
	result.join("\n\n")
}
