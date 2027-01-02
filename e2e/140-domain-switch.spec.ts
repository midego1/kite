import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { SwitchOffImpact } from "../src/lib/domains/switch-types";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, buildMime, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { readOptions } from "./support/select";

// Admin → Domains, the on/off switch of each domain. The domain is a real one of this server, added without DNS, so
// nothing reaches Cloudflare. tests/domain-switch.test.mjs holds the server's side in more detail.
const toggle = (page: Page, hostname: string) =>
	page.getByRole("switch", { name: `Send and receive mail for ${hostname}` });
const row = (page: Page, hostname: string) =>
	page.locator("div.group", { has: page.getByRole("button", { name: `Actions for ${hostname}` }) });
const question = (page: Page, hostname: string) =>
	page
		.getByRole("alertdialog", { name: `Switch ${hostname} off?` })
		.or(page.getByRole("dialog", { name: `Switch ${hostname} off?` }));

type DemoDomain = { id: string; mailboxId: string; hostname: string; address: string };

async function addDomain(api: APIRequestContext): Promise<DemoDomain> {
	const hostname = `${uniqueToken("switch")}.example.test`.toLowerCase();
	const created = await api.post("/api/domains", { data: { hostname, skipDns: true } });
	expect(created.ok(), await created.text()).toBe(true);
	const { domains } = (await (await api.get("/api/domains")).json()) as { domains: { id: string; hostname: string }[] };
	const { id } = domains.find((domain) => domain.hostname === hostname)!;
	const mailbox = await api.post("/api/mailboxes", {
		data: { domainId: id, localPart: "desk", displayName: "Desk", type: "shared" },
	});
	expect(mailbox.ok(), await mailbox.text()).toBe(true);
	const { id: mailboxId } = (await mailbox.json()) as { id: string };
	return { id, mailboxId, hostname, address: `desk@${hostname}` };
}

async function removeDomain(api: APIRequestContext, domain: DemoDomain) {
	await api.delete(`/api/mailboxes/${domain.mailboxId}`);
	await api.delete(`/api/domains/${domain.id}`);
	await api.dispose();
}

async function openDomains(page: Page, hostname: string) {
	await page.goto("/domains");
	await expect(toggle(page, hostname)).toBeVisible();
	await waitForStartupScreen(page);
}

/** What Cloudflare is told when this address gets mail: the handler's answer, and whether the message is stored. */
async function offerMail(api: APIRequestContext, to: string, subject: string) {
	const mail = { from: "sam@outside.test", to, subject, text: "Hello" };
	const response = await api.post(`/cdn-cgi/handler/email?${new URLSearchParams({ from: mail.from, to })}`, {
		data: buildMime(mail),
		headers: { "Content-Type": "message/rfc822" },
	});
	return response.text();
}

test("a domain is switched off after a question and on again without one", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const domain = await addDomain(api);
	const control = toggle(page, domain.hostname);
	try {
		await test.step("declined, it stays on and the switch keeps the focus", async () => {
			await openDomains(page, domain.hostname);
			await expect(control).toBeChecked();
			await control.focus();
			await page.keyboard.press("Space");
			await expect(question(page, domain.hostname)).toContainText(`Nobody can send from ${domain.hostname}`);
			await expect(question(page, domain.hostname)).not.toContainText("password");
			await page.keyboard.press("Escape");
			await expect(question(page, domain.hostname)).toHaveCount(0);
			await expect(control).toBeChecked();
			await expect(control).toBeFocused();
		});

		await test.step("confirmed, the row says so, also after a reload", async () => {
			await page.keyboard.press("Space");
			await question(page, domain.hostname).getByRole("button", { name: "Switch off" }).click();
			await expect(control).not.toBeChecked();
			await expect(control).toBeFocused();
			await expect(control).toHaveAccessibleDescription(/Switched off: it sends and receives no mail/);
			await expect(row(page, domain.hostname).getByText("off", { exact: true })).toBeVisible();
			await page.reload();
			await expect(control).not.toBeChecked();
			await expect(toggle(page, DOMAIN)).toBeChecked();
		});

		await test.step("it neither sends nor receives, and the composer says why", async () => {
			const refused = await api.post("/api/send", {
				data: { mailboxId: domain.mailboxId, from: domain.address, to: "sam@outside.test", subject: "Hi", text: "Hi" },
			});
			expect(refused.status()).toBe(403);
			expect(((await refused.json()) as { error: string }).error).toContain(`${domain.hostname} is switched off.`);
			expect(await offerMail(api, domain.address, uniqueToken("refused"))).toContain(
				"This domain does not accept mail",
			);

			await page.goto("/inbox?inbox=classic");
			await waitForStartupScreen(page);
			await page.getByRole("button", { name: "New email" }).first().click();
			const from = page.getByRole("combobox", { name: "From" });
			await expect(from).toBeVisible();
			const label = `${domain.address} (domain switched off)`;
			expect((await readOptions(from)).map((option) => option.label)).toContain(label);
			await from.click();
			await expect(page.getByRole("option", { name: label })).toHaveAttribute("aria-disabled", "true");
			await page.keyboard.press("Escape");
		});

		await test.step("Activity names both changes", async () => {
			await openDomains(page, domain.hostname);
			await control.click();
			await expect(control).toBeChecked();
			await expect(page.getByRole("dialog")).toHaveCount(0);
			await expect(row(page, domain.hostname).getByText("off", { exact: true })).toHaveCount(0);
			await page.goto("/activity");
			await expect(page.getByText(`Switched ${domain.hostname} off`).first()).toBeVisible();
			await expect(page.getByText(`Switched ${domain.hostname} on`).first()).toBeVisible();
		});
	} finally {
		await removeDomain(api, domain);
	}
});

const IMPACT: SwitchOffImpact = {
	sendsSystemMail: true,
	onlySystemSender: true,
	waitingMessages: 2,
	recoveryAddresses: 1,
	receivingProvider: "cloudflare",
};

test("the question warns when Kite's own mail depends on the domain", async ({ page }) => {
	await page.route("**/api/domains/*/switch", (route) => route.fulfill({ json: IMPACT }));
	await openDomains(page, DOMAIN);
	await toggle(page, DOMAIN).click();
	const dialog = question(page, DOMAIN);
	await expect(dialog).toContainText(`${DOMAIN} is the only domain that sends Kite's own mail`);
	await expect(dialog).toContainText("needs an administrator to set a new one");
	await expect(dialog).toContainText("1 person has a recovery address");
	await expect(dialog).toContainText("2 scheduled or waiting messages");
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(toggle(page, DOMAIN)).toBeChecked();
});

test("before the database update the switch says what is needed and nothing is asked", async ({ page }) => {
	const error =
		"Kite's database needs an update first. Apply the pending updates from the admin overview, then try again.";
	const changes: string[] = [];
	await page.route("**/api/domains/*/switch", (route) =>
		route.fulfill({ status: 409, json: { error, code: "MIGRATION_PENDING" } }),
	);
	page.on("request", (request) => void (request.method() === "PATCH" && changes.push(request.url())));
	await openDomains(page, DOMAIN);
	await toggle(page, DOMAIN).click();
	await expect(row(page, DOMAIN).getByRole("alert")).toHaveText(error);
	await expect(question(page, DOMAIN)).toHaveCount(0);
	await expect(toggle(page, DOMAIN)).toBeChecked();
	expect(changes).toEqual([]);
});

test("only who manages domains may switch one, and not from another site", async ({ playwright }) => {
	const api = await apiContext(STORAGE_STATE);
	const domain = await addDomain(api);
	try {
		const url = `/api/domains/${domain.id}`;
		const foreign = await api.patch(url, { data: { enabled: false }, headers: { Origin: "https://elsewhere.test" } });
		expect(foreign.status()).toBe(403);
		const { baseURL } = test.info().project.use;
		const nobody = await playwright.request.newContext({
			baseURL,
			extraHTTPHeaders: { Origin: new URL(baseURL!).origin },
			// Without this the context has the signed-in account's cookies.
			storageState: { cookies: [], origins: [] },
		});
		expect((await nobody.patch(url, { data: { enabled: false } })).status()).toBe(401);
		expect((await nobody.get(`${url}/switch`)).status()).toBe(401);
		await nobody.dispose();
		const read = (await (await api.get(url)).json()) as { domain: { disabledAt: string | null } };
		expect(read.domain.disabledAt).toBeNull();
	} finally {
		await removeDomain(api, domain);
	}
});

for (const width of [360, 768, 800, 1280])
	test(`the switch, the name and the menu fit beside each other at ${width} px`, async ({ page }) => {
		const api = await apiContext(STORAGE_STATE);
		const domain = await addDomain(api);
		try {
			await page.setViewportSize({ width, height: 800 });
			await openDomains(page, domain.hostname);
			await toggle(page, domain.hostname).click();
			await question(page, domain.hostname).getByRole("button", { name: "Switch off" }).click();
			await expect(toggle(page, domain.hostname)).not.toBeChecked();
			const boxes = await Promise.all(
				[
					row(page, domain.hostname).getByText(domain.hostname, { exact: true }),
					toggle(page, domain.hostname),
					page.getByRole("button", { name: `Actions for ${domain.hostname}` }),
				].map(async (part) => (await part.boundingBox())!),
			);
			for (const [index, a] of boxes.entries())
				for (const b of boxes.slice(index + 1))
					expect(
						a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
						JSON.stringify([a, b]),
					).toBe(true);
			expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
		} finally {
			await removeDomain(api, domain);
		}
	});
