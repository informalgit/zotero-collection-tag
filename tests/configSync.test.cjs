const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/collectionTag.js"), "utf8");

function device(notes, libraryID = 1, groupLibraryID = 9) {
	const metrics = { searches: 0, noteLoads: 0, applyCalls: 0, selectedItems: [], focused: 0 };
	const timers = [];
	let nextTimerID = 1;
	class Note {
		constructor() {
			this.key = "CONFIG01";
			this.id = 100;
			this.deleted = false;
			this.libraryID = libraryID;
			this.tags = [];
		}
		isNote() { return true; }
		isTopLevelItem() { return true; }
		async loadAllData() { metrics.noteLoads++; }
		getNote() { return this.html; }
		setNote(html) { this.html = html; }
		addTag(tag) { this.tags.push(tag); }
		async saveTx() { notes.set(this.id, this); }
	}
	class Search {
		constructor() { this.conditions = []; }
		addCondition(field, op, val) { this.conditions.push({ field, op, val }); }
		async search() {
			metrics.searches++;
			const noteCond = this.conditions.find(c => c.field === "note" && c.op === "contains");
			return [...notes.values()]
				.filter(note => !noteCond || String(note.html || "").includes(noteCond.val))
				.map(note => note.id);
		}
	}
	const Zotero = {
		Libraries: { userLibraryID: libraryID },
		Groups: {
			getGroupIDFromLibraryID: id => { if (id !== groupLibraryID) throw Error("unknown group"); return 123; },
			getLibraryIDFromGroupID: id => id === 123 ? groupLibraryID : false
		},
		Search, Item: Note,
		Items: {
			getAsync: async id => notes.get(id),
			get: id => notes.get(id),
			getLibraryAndKeyFromID: id => {
				const note = notes.get(id);
				return note ? { libraryID: note.libraryID, key: note.key } : false;
			}
		},
		getActiveZoteroPane: () => ({
			async selectItem(id, opts) { metrics.selectedItems.push({ id, opts }); return true; }
		}),
		getMainWindow: () => ({ focus() { metrics.focused++; } }),
		logError() {}
	};
	const setTimer = (fn, delay) => { const id = nextTimerID++; timers.push({ id, fn, delay, active: true }); return id; };
	const clearTimer = id => { const timer = timers.find(t => t.id === id); if (timer) timer.active = false; };
	runInNewContext(source, { Zotero, setTimeout: setTimer, clearTimeout: clearTimer });
	return {
		ct: Zotero.CollectionTag, metrics, timers,
		resetMetrics() {
			metrics.searches = 0;
			metrics.noteLoads = 0;
			metrics.applyCalls = 0;
			metrics.selectedItems.length = 0;
			metrics.focused = 0;
		},
		async runTimers() {
			for (const timer of timers.filter(t => t.active)) { timer.active = false; timer.fn(); }
			await Zotero.CollectionTag._syncChain;
		}
	};
}

const rules = (libraryID, key = "COLLECT1", tags = ["拓扑", "QAH"]) =>
	[{ libraryID, collectionKey: key, includeSubcollections: true, tags }];
const plain = x => JSON.parse(JSON.stringify(x));

test("fresh library starts cleanly without a note and first save creates a tagless readable JSON note", async () => {
	const notes = new Map(), a = device(notes, 1, 9), b = device(notes, 2, 42);
	await a.ct.refreshSync();
	assert.deepEqual(plain(a.ct.getRules()), []);
	assert.equal(a.ct.getConfigInfo().exists, false);

	const expected = [...rules(1), ...rules(9, "COLLECT2")];
	await a.ct.saveConfiguredRules(expected, JSON.stringify(a.ct.getRules()));
	assert.equal(notes.size, 1);
	assert.equal(a.ct.getConfigInfo().exists, true);
	// 不新增任何标签污染标签列表，且正文为人类可读的 JSON（含明文中文，而非 %E6%8B%93 乱码）
	assert.deepEqual(notes.get(100).tags, []);
	assert.ok(notes.get(100).html.includes('"拓扑"'));
	assert.ok(!notes.get(100).html.includes("%7B"));

	await b.ct.refreshSync();
	assert.deepEqual(plain(b.ct.getRules()), [...rules(2), ...rules(42, "COLLECT2")]);
	assert.deepEqual(plain(a.ct.getRules()), expected);
});

test("multiple collections, changes and deletions propagate", async () => {
	const notes = new Map(), a = device(notes), b = device(notes);
	await a.ct.saveConfiguredRules(rules(1), JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	const next = [...rules(1), ...rules(1, "COLLECT2")];
	await a.ct.saveConfiguredRules(next, JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	assert.deepEqual(plain(b.ct.getRules()), next);
	await a.ct.saveConfiguredRules([], JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	assert.deepEqual(plain(b.ct.getRules()), []);
});

test("stale edits cannot overwrite a downloaded config", async () => {
	const notes = new Map(), a = device(notes), b = device(notes);
	await a.ct.saveConfiguredRules(rules(1), JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	const stale = JSON.stringify(b.ct.getRules());
	await a.ct.saveConfiguredRules(rules(1, "COLLECT1", ["new"]), JSON.stringify(a.ct.getRules()));
	await assert.rejects(b.ct.saveConfiguredRules(rules(1, "COLLECT1", ["stale"]), stale), /其他设备/);
	assert.deepEqual(plain(b.ct.getRules()), rules(1, "COLLECT1", ["new"]));
});

test("unknown group blocks rule overwrites and preserves remote rules", async () => {
	const notes = new Map(), a = device(notes), b = device(notes, 2, null);
	await a.ct.saveConfiguredRules([...rules(1), ...rules(9, "COLLECT2")], JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	const before = notes.get(100).html;
	await assert.rejects(b.ct.saveConfiguredRules([], JSON.stringify(b.ct.getRules())), /群组库/);
	assert.equal(notes.get(100).html, before);
});

test("missing or corrupt notes preserve in-memory rules and block accidental overwrite", async () => {
	const notes = new Map(), a = device(notes);
	await a.ct.saveConfiguredRules(rules(1), JSON.stringify(a.ct.getRules()));
	notes.get(100).html = "<p>Title</p><pre>COLLECTION_TAG_CONFIG_V1:\n{broken</pre>";
	await assert.rejects(a.ct.refreshSync(), /配置笔记/);
	assert.deepEqual(plain(a.ct.getRules()), rules(1));
	notes.clear();
	await assert.rejects(a.ct.saveConfiguredRules([], JSON.stringify(a.ct.getRules())), /未找到/);
	assert.deepEqual(plain(a.ct.getRules()), rules(1));
});

test("saveConfigTitle creates, renames, escapes HTML, preserves rules with special chars, and syncs title across devices", async () => {
	const notes = new Map(), a = device(notes, 1, 9), b = device(notes, 2, 42);
	await assert.rejects(a.ct.saveConfigTitle("   "), /不能为空/);

	await a.ct.saveConfigTitle("我的配置 <A&B>");
	assert.equal(notes.size, 1);
	assert.deepEqual(notes.get(100).tags, []);
	assert.equal(a.ct.getConfigInfo().title, "我的配置 <A&B>");
	assert.ok(notes.get(100).html.startsWith("<p>我的配置 &lt;A&amp;B&gt;</p>"));

	// 标签里包含特殊符号（}、<、&）也能正确转义与往返解析
	const specialRules = rules(1, "COLLECT1", ["a}b", "<x&y>", "拓扑"]);
	await a.ct.saveConfiguredRules(specialRules, JSON.stringify(a.ct.getRules()));
	assert.equal(a.ct.getConfigInfo().title, "我的配置 <A&B>");

	await b.ct.refreshSync();
	assert.equal(b.ct.getConfigInfo().title, "我的配置 <A&B>");
	assert.deepEqual(plain(b.ct.getRules()), rules(2, "COLLECT1", ["a}b", "<x&y>", "拓扑"]));

	await b.ct.saveConfigTitle("Zotero 自动标签配置");
	await a.ct.refreshSync();
	assert.equal(a.ct.getConfigInfo().title, "Zotero 自动标签配置");
	assert.deepEqual(plain(a.ct.getRules()), specialRules);
});

test("parses Zotero data-schema-version wrapper and legacy URL-encoded v1.3.0 notes", async () => {
	const notes = new Map(), a = device(notes);
	// 1) Zotero 笔记编辑器自动包裹 <div data-schema-version="9"> 和 <pre><code><br>
	const wrappedNote = {
		id: 100, key: "WRAP01", libraryID: 1, deleted: false,
		isNote: () => true, isTopLevelItem: () => true,
		async loadAllData() {},
		getNote() { return this.html; },
		setNote(h) { this.html = h; },
		html: '<div data-schema-version="9"><p>自定义标题 &amp; 备份</p><pre><code>COLLECTION_TAG_CONFIG_V1:<br>{"version":1,"rules":[{"library":"user","collectionKey":"C1","includeSubcollections":false,"tags":["量子"]}]}</code></pre></div>'
	};
	notes.set(100, wrappedNote);
	await a.ct.refreshSync();
	assert.equal(a.ct.getConfigInfo().title, "自定义标题 & 备份");
	assert.deepEqual(plain(a.ct.getRules()), [{ libraryID: 1, collectionKey: "C1", includeSubcollections: false, tags: ["量子"] }]);

	// 2) 旧版 v1.3.0 URL 编码格式向后兼容
	const legacyPayload = encodeURIComponent(JSON.stringify({
		version: 1,
		rules: [{ library: "user", collectionKey: "OLD1", includeSubcollections: true, tags: ["旧版"] }]
	}));
	wrappedNote.html = "<p>Legacy Title</p><p>COLLECTION_TAG_CONFIG_V1:" + legacyPayload + "</p>";
	await a.ct.refreshSync();
	assert.equal(a.ct.getConfigInfo().title, "Legacy Title");
	assert.deepEqual(plain(a.ct.getRules()), [{ libraryID: 1, collectionKey: "OLD1", includeSubcollections: true, tags: ["旧版"] }]);
});

test("showConfigNoteInLibrary selects config note in library root and focuses main window", async () => {
	const notes = new Map(), a = device(notes);
	await assert.rejects(a.ct.showConfigNoteInLibrary(), /尚未创建/);

	await a.ct.saveConfigTitle("标签规则配置");
	const noteID = await a.ct.showConfigNoteInLibrary();
	assert.equal(noteID, 100);
	assert.deepEqual(plain(a.metrics.selectedItems), [{ id: 100, opts: { inLibraryRoot: true } }]);
	assert.equal(a.metrics.focused, 1);
});

test("unchanged remote payload does not rebuild rule indexes", async () => {
	const notes = new Map(), f = device(notes);
	await f.ct.saveConfiguredRules(rules(1), JSON.stringify(f.ct.getRules()));
	f.resetMetrics();
	const originalApply = f.ct._applyRules.bind(f.ct);
	f.ct._applyRules = (...args) => { f.metrics.applyCalls++; return originalApply(...args); };
	await f.ct.refreshSync();
	assert.equal(f.metrics.searches, 1);
	assert.equal(f.metrics.noteLoads, 1);
	assert.equal(f.metrics.applyCalls, 0);
});

test("config-note notifier bursts are coalesced and unrelated notes are ignored", async () => {
	const notes = new Map(), f = device(notes);
	await f.ct.saveConfiguredRules(rules(1), JSON.stringify(f.ct.getRules()));
	f.resetMetrics();
	const unrelated = new (notes.get(100).constructor)();
	unrelated.id = 101; unrelated.key = "UNRELATED"; unrelated.libraryID = 1;
	unrelated.html = "<p>Ordinary research note</p>";
	notes.set(101, unrelated);
	f.ct.notify("modify", "item", [101], {});
	assert.equal(f.timers.filter(t => t.active).length, 0);
	for (let i = 0; i < 20; i++) f.ct.notify("modify", "item", [100], {});
	assert.equal(f.timers.filter(t => t.active).length, 1);
	await f.runTimers();
	assert.equal(f.metrics.searches, 1);
});

test("a second config note triggers duplicate detection instead of being ignored", async () => {
	const notes = new Map(), f = device(notes);
	await f.ct.saveConfiguredRules(rules(1), JSON.stringify(f.ct.getRules()));
	f.resetMetrics();
	const duplicate = new (notes.get(100).constructor)();
	duplicate.id = 101; duplicate.key = "DUPLICATE";
	duplicate.html = notes.get(100).html;
	notes.set(101, duplicate);
	f.ct.notify("add", "item", [101], {});
	assert.equal(f.timers.filter(t => t.active).length, 1);
	await f.runTimers();
	assert.equal(f.metrics.searches, 1);
	await assert.rejects(f.ct.refreshSync(), /多条配置笔记/);
});
