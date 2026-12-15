export type McpConsentDetails = {
	/** `app` for a native mail app signing in to Kite (JMAP), `mcp` for an MCP client. */
	resource: "mcp" | "app";
	/** `nativeApp` when it returns to a private-use address (`net.example.app:/…`), named by `redirectHost`. */
	client: { name: string; redirectHost: string; nativeApp: boolean };
	scopes: string[];
	checked: string[];
	/** Scopes that cannot be unticked: reading, for an app. */
	required: string[];
	mailboxes: { id: string; address: string }[];
};

/**
 * What loading the request gave: the screen, a message to show, or a message with the client's URL that tells it
 * why, which the user follows by hand.
 */
export type McpConsentLoad =
	| { kind: "details"; details: McpConsentDetails }
	| { kind: "error"; message: string }
	| { kind: "redirect"; url: string; message: string; host: string };
