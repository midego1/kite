/** One MX record as it is shown and confirmed: what Cloudflare answered, unchanged. */
export type MxRecordView = { content: string; priority: number };

/**
 * Permission to delete another mail service's MX records: the records the person saw, which must still be exactly the
 * ones there, or `true` for a caller that asked for it whatever they are (the API's `replaceMxRecords`, first setup).
 */
export type MxReplacement = boolean | MxRecordView[];
