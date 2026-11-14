const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(
	`${__dirname}/../conversation-collector.user.js`,
	"utf8",
);

function functionSource(name, nextName) {
	return source.slice(
		source.indexOf(`\tfunction ${name}(`),
		source.indexOf(`\tfunction ${nextName}(`),
	);
}

function createCollector(url, reactionId = null) {
	let items = [];
	const context = vm.createContext({
		location: new URL(url),
		URLSearchParams,
		document: {
			querySelector: () => reactionId && ({ getAttribute: () => reactionId }),
		},
		simpleHash: (value) => value,
		getItems: () => items,
		setItems: (value) => { items = value; },
		toast: () => {},
	});
	vm.runInContext(
		functionSource("getLiveChatId", "getLiveChatTitle") +
		functionSource("upsert", "collectConversation"),
		context,
	);
	return { context, getItems: () => items };
}

test("extracts IDs from Text.com and classic LiveChat routes", () => {
	for (const path of [
		"/app/inbox/chats/archive/CHAT_A",
		"/app/inbox/chats/archives/CHAT_A",
		"/app/inbox/chats/CHAT_A",
		"/app/archives/CHAT_A",
		"/app/archive/CHAT_A",
		"/tickets/123/CHAT_A",
		"/chats/123",
	]) {
		const { context } = createCollector(`https://app.text.com${path}`);
		assert.equal(context.getLiveChatId(), path === "/chats/123" ? "123" : "CHAT_A");
	}
});

test("SPA navigation saves separate chats and updates the same chat", () => {
	const { context, getItems } = createCollector(
		"https://app.text.com/app/inbox/chats/archive/CHAT_A",
		"TKSTALE_message-reaction",
	);
	function save(text) {
		const id = context.getLiveChatId();
		context.upsert({ key: `livechat-${id}`, id, text });
	}
	save("First chat");
	context.location = new URL("https://app.text.com/app/inbox/chats/archive/CHAT_B");
	save("Second chat");
	assert.equal(getItems().length, 2);
	assert.equal(getItems()[0].id, "CHAT_A");
	assert.equal(getItems()[1].id, "CHAT_B");
	save("Updated second chat");
	assert.equal(getItems().length, 2);
	assert.equal(getItems()[1].text, "Updated second chat");
});

test("archive container does not shadow query chat IDs", () => {
	for (const key of ["chat", "id", "chat_id"]) {
		const { context } = createCollector(
			`https://app.text.com/app/inbox/chats/archive?${key}=CHAT_A`,
		);
		assert.equal(context.getLiveChatId(), "CHAT_A");
	}
});

test("fallback distinguishes URLs with different queries or fragments", () => {
	const ids = ["?conversation=A", "?conversation=B", "#A", "#B"].map((suffix) => {
		const { context } = createCollector(`https://app.text.com/inbox${suffix}`);
		return context.getLiveChatId();
	});
	assert.equal(new Set(ids).size, 4);
});
