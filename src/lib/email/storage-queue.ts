import { runLearnRestMessage } from "@/lib/spam/learn-later";
import { isLearnRestMessage } from "@/lib/spam/learn-later-utils";
import { processAttachmentJob } from "./attachment-storage-jobs";
import { isAttachmentStorageJobMessage } from "./attachment-storage-jobs-utils";
import { runDeleteObjectsMessage } from "./object-deletes";
import { isDeleteObjectsMessage } from "./object-deletes-utils";

/**
 * Runs an outbound queue message about the stored files of mail: an attachment storage job, or what an outage left to do
 * (files to delete, the rest of a spam report). False for any other message. `final` says that the queue will not try
 * this delivery again.
 */
export async function processMailStorageMessage(
	env: CloudflareEnv,
	body: unknown,
	delivery: { final: boolean },
): Promise<boolean> {
	if (isAttachmentStorageJobMessage(body)) await processAttachmentJob(env, body);
	else if (isDeleteObjectsMessage(body)) await runDeleteObjectsMessage(env, body, delivery);
	else if (isLearnRestMessage(body)) await runLearnRestMessage(env, body);
	else return false;
	return true;
}
