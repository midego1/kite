// Refreshes e2e/timings.json from Playwright JSON reports, for example the
// `test-results/slice-K/playwright-results.json` files in each CI "e2e-evidence-shard-N" artifact:
//   npm run e2e:timings -- shard-*/test-results/slice-*/playwright-results.json
// Pass the reports of several runs (about five): a test gets its median, so one slow runner does not count.
// Failed and retried attempts are left out, unless a test has no timing yet and only ever passed on a retry.
// Entries for tests that are not in the given reports are kept, so a partial refresh never loses data; entries for
// tests the checked-out suite no longer lists are dropped.
import fs from "node:fs/promises";
import { listTests } from "./e2e-list.mjs";
import { mergeTimings } from "./e2e-shard-utils.mjs";

const files = process.argv.slice(2);
if (!files.length) throw new Error("Pass one or more playwright-results.json files");
const reports = await Promise.all(files.map(async (file) => JSON.parse(await fs.readFile(file, "utf8"))));
const existing = JSON.parse(await fs.readFile("e2e/timings.json", "utf8").catch(() => "{}"));
const listed = (await listTests()).map((test) => test.key);
const timings = mergeTimings(existing, reports, listed);
await fs.writeFile("e2e/timings.json", `${JSON.stringify(timings, null, "\t")}\n`);
const dropped = Object.keys(existing).filter((key) => !(key in timings)).length;
console.log(`e2e/timings.json: ${Object.keys(timings).length} tests, ${dropped} no longer in the suite dropped`);
