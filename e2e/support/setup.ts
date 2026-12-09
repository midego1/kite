import { sql } from "./drive";

/**
 * `/setup` renders the first-run flow only while no admin exists. Demotes the admins for the page load only (the
 * page's own requests are routed to fixtures), then restores exactly those accounts.
 */
export async function withoutAdmins<T>(run: () => Promise<T>): Promise<T> {
	sql(
		"CREATE TABLE e2e_setup_admins AS SELECT id FROM users WHERE role = 'admin'; UPDATE users SET role = 'user' WHERE id IN (SELECT id FROM e2e_setup_admins);",
	);
	try {
		return await run();
	} finally {
		sql("UPDATE users SET role = 'admin' WHERE id IN (SELECT id FROM e2e_setup_admins); DROP TABLE e2e_setup_admins;");
	}
}
