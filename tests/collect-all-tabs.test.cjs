const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
	`${__dirname}/../conversation-collector.user.js`,
	"utf8",
);

function sliceBetween(startMarker, endMarker) {
	const start = source.indexOf(startMarker);
	assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
	const end = source.indexOf(endMarker, start);
	assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
	return source.slice(start, end);
}

const HELPER_SOURCE = [
	sliceBetween("\tfunction mergeCollectedItems(", "\tfunction upsert("),
	sliceBetween("\tfunction buildMarkdown(", "\tfunction buildJson("),
	sliceBetween("\tfunction exportFilename(", "\t// ===========================================================================\n\t// ICONS"),
	sliceBetween("\tlet collectingAllTabs = false;", "\t// ===========================================================================\n\t// COPY ALL"),
].join("\n");

function createSharedGM() {
	const store = new Map();
	const listeners = new Map();
	const clipboard = [];
	const downloads = [];

	function makeTabEnv({ tabId, platform, url, extractedItem, redact = false }) {
		const toasts = [];
		const env = {
			KEY_SYNC_REQ: "cc_sync_req_v1",
			KEY_SYNC_RESP_PREFIX: "cc_tab_resp_v1_",
			TAB_ID: tabId,
			PLATFORM: platform,
			PLATFORM_NAME: { zendesk: "Zendesk", livechat: "LiveChat" },
			COLLECT_ALL_WAIT_MS: 20,
			SYNC_RESP_TTL_MS: 30_000,
			location: new URL(url),
			setTimeout,
			clearTimeout,
			Date,
			Math,
			Set,
			Array,
			mask: (text) => String(text || "").replace(/alice@example\.com/g, "[email]"),
			getItems: () => {
				const items = store.get("cc_items_v2");
				return Array.isArray(items) ? items : [];
			},
			setItems: (items) => {
				store.set("cc_items_v2", items);
			},
			getUi: () => ({ redact }),
			render: () => {},
			toast: (message, kind) => toasts.push({ message, kind }),
			copyText: async (text) => {
				clipboard.push(text);
				return true;
			},
			download: (filename, content, type) => {
				downloads.push({ filename, content, type });
			},
			extractCurrentConversation: () =>
				extractedItem
					? { ok: true, reason: null, item: extractedItem }
					: { ok: false, reason: "no-context", item: null },
			GM_getValue: (key, fallback = null) =>
				store.has(key) ? store.get(key) : fallback,
			GM_setValue: (key, value) => {
				const prev = store.get(key);
				store.set(key, value);
				const keyListeners = listeners.get(key) || [];
				for (const entry of keyListeners) {
					entry.cb(key, prev, value, entry.tabId !== tabId);
				}
			},
			GM_deleteValue: (key) => {
				store.delete(key);
			},
			GM_listValues: () => [...store.keys()],
		};

		const context = vm.createContext(env);
		vm.runInContext(HELPER_SOURCE, context);

		const reqListeners = listeners.get("cc_sync_req_v1") || [];
		reqListeners.push({
			tabId,
			cb: (_name, _old, next, remote) => {
				if (remote && next) {
					context.respondToCollectRequest(next);
				}
			},
		});
		listeners.set("cc_sync_req_v1", reqListeners);

		return { context, toasts };
	}

	return { store, clipboard, downloads, makeTabEnv };
}

test("collects and copies all open ticket and chat tabs, deduplicates, preserves prior saved items, and cleans temp keys", async () => {
	const gm = createSharedGM();

	gm.store.set("cc_items_v2", [
		{
			key: "zendesk-100",
			type: "zendesk",
			id: "100",
			label: "Ticket #100",
			title: "Earlier saved ticket",
			url: "https://acme.zendesk.com/agent/tickets/100",
			collectedAt: "2026-12-06T00:00:00.000Z",
			mode: "full",
			text: "Old conversation",
		},
	]);

	// Stale temp response from an aborted previous run.
	gm.store.set("cc_tab_resp_v1_stale_tab0", {
		requestId: "stale",
		respondedAt: Date.now() - 60_000,
	});

	const initiator = gm.makeTabEnv({
		tabId: "tab-1",
		platform: "zendesk",
		url: "https://acme.zendesk.com/agent/tickets/201",
		redact: true,
		extractedItem: {
			key: "zendesk-201",
			type: "zendesk",
			id: "201",
			label: "Ticket #201",
			title: "Billing question",
			url: "https://acme.zendesk.com/agent/tickets/201",
			collectedAt: "2026-12-06T07:00:00.000Z",
			mode: "full",
			text: "Customer email alice@example.com",
		},
	});

	gm.makeTabEnv({
		tabId: "tab-2",
		platform: "livechat",
		url: "https://app.text.com/app/inbox/chats/CHAT_9",
		extractedItem: {
			key: "livechat-CHAT_9",
			type: "livechat",
			id: "CHAT_9",
			label: "Chat CHAT_9",
			title: "Jane Doe",
			url: "https://app.text.com/app/inbox/chats/CHAT_9",
			collectedAt: "2026-12-06T07:00:01.000Z",
			mode: "full",
			text: "Live chat transcript",
		},
	});

	// Duplicate tab showing the same ticket as initiator.
	gm.makeTabEnv({
		tabId: "tab-3",
		platform: "zendesk",
		url: "https://acme.zendesk.com/agent/tickets/201",
		extractedItem: {
			key: "zendesk-201",
			type: "zendesk",
			id: "201",
			label: "Ticket #201",
			title: "Billing question",
			url: "https://acme.zendesk.com/agent/tickets/201",
			collectedAt: "2026-12-06T07:00:02.000Z",
			mode: "full",
			text: "Customer email alice@example.com",
		},
	});

	// Tab on list view with no active conversation.
	gm.makeTabEnv({
		tabId: "tab-4",
		platform: "zendesk",
		url: "https://acme.zendesk.com/agent/filters",
		extractedItem: null,
	});

	await initiator.context.collectAndCopyAllOpenTabs();

	// Clipboard contains only the 2 unique open conversations, with masking applied.
	assert.equal(gm.clipboard.length, 1);
	const copied = gm.clipboard[0];
	assert.match(copied, /2 item\(s\), emails and phone numbers masked/);
	assert.match(copied, /Ticket #201/);
	assert.match(copied, /Chat CHAT_9/);
	assert.match(copied, /\[email\]/);
	assert.doesNotMatch(copied, /alice@example\.com/);
	assert.doesNotMatch(copied, /Ticket #100/);

	// Saved list retains prior saved item and adds the 2 newly collected items.
	const saved = gm.store.get("cc_items_v2");
	assert.deepEqual(
		Array.from(saved, (item) => item.key),
		["zendesk-100", "zendesk-201", "livechat-CHAT_9"],
	);

	// Toast reports open tab count.
	assert.deepEqual(initiator.toasts.at(-1), {
		message: "Copied 2 open tab(s)",
		kind: "success",
	});

	// Temporary response keys (both current and stale) are cleaned up.
	const remainingTempKeys = [...gm.store.keys()].filter((key) =>
		key.startsWith("cc_tab_resp_v1_"),
	);
	assert.deepEqual(remainingTempKeys, []);
});

test("reports an error and does not touch clipboard when no open tab has a conversation", async () => {
	const gm = createSharedGM();

	const initiator = gm.makeTabEnv({
		tabId: "tab-a",
		platform: "zendesk",
		url: "https://acme.zendesk.com/agent/dashboard",
		extractedItem: null,
	});

	gm.makeTabEnv({
		tabId: "tab-b",
		platform: "livechat",
		url: "https://app.text.com/app/inbox",
		extractedItem: null,
	});

	await initiator.context.collectAndCopyAllOpenTabs();

	assert.equal(gm.clipboard.length, 0);
	assert.deepEqual(initiator.toasts.at(-1), {
		message: "No open tickets or chats found.",
		kind: "error",
	});
});

test("downloads all open tabs with timestamp and item count filename without touching clipboard", async () => {
	const gm = createSharedGM();

	const initiator = gm.makeTabEnv({
		tabId: "tab-d1",
		platform: "zendesk",
		url: "https://acme.zendesk.com/agent/tickets/301",
		redact: false,
		extractedItem: {
			key: "zendesk-301",
			type: "zendesk",
			id: "301",
			label: "Ticket #301",
			title: "Refund request",
			url: "https://acme.zendesk.com/agent/tickets/301",
			collectedAt: "2026-12-06T08:00:00.000Z",
			mode: "full",
			text: "Ticket body",
		},
	});

	gm.makeTabEnv({
		tabId: "tab-d2",
		platform: "livechat",
		url: "https://app.text.com/app/inbox/chats/CHAT_12",
		extractedItem: {
			key: "livechat-CHAT_12",
			type: "livechat",
			id: "CHAT_12",
			label: "Chat CHAT_12",
			title: "Bob",
			url: "https://app.text.com/app/inbox/chats/CHAT_12",
			collectedAt: "2026-12-06T08:00:01.000Z",
			mode: "full",
			text: "Chat body",
		},
	});

	await initiator.context.collectAllOpenTabs("download");

	assert.equal(gm.clipboard.length, 0);
	assert.equal(gm.downloads.length, 1);
	assert.match(gm.downloads[0].filename, /^\d{4}-\d{2}-\d{2}-\d{4}-2ticket\.md$/);
	assert.equal(
		initiator.context.exportFilename(7, "md", new Date(2026, 11, 6, 19, 22)),
		"2026-12-06-1922-7ticket.md",
	);
	assert.equal(gm.downloads[0].type, "text/markdown;charset=utf-8");
	assert.match(gm.downloads[0].content, /Ticket #301/);
	assert.match(gm.downloads[0].content, /Chat CHAT_12/);
	assert.deepEqual(initiator.toasts.at(-1), {
		message: "Downloaded 2 open tab(s)",
		kind: "success",
	});
});
