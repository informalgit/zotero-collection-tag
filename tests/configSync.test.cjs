const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const source = readFileSync(join(__dirname, "../content/collectionTag.js"), "utf8");
function device(notes, libraryID = 1, groupLibraryID = 9) {
	const prefs = new Map();
	const metrics = { searches: 0, noteLoads: 0, prefWrites: 0, reloads: 0 };
	const timers = [];
	let nextTimerID = 1;
	class Note {
		constructor() { this.key = "CONFIG01"; this.id = 100; this.deleted = false; this.libraryID = libraryID; }
		isNote() { return true; }
		isTopLevelItem() { return true; }
		async loadAllData() { metrics.noteLoads++; }
		getNote() { return this.html; }
		setNote(html) { this.html = html; }
		addTag(tag) { this.tag = tag; }
		async saveTx() { notes.set(this.id, this); }
	}
	class Search {
		addCondition() {}
		async search() {
			metrics.searches++;
			return [...notes.values()].filter(note => note.tag === "Collection Tag · Configuration").map(note => note.id);
		}
	}
	const Zotero = {
		Prefs: { get: k => prefs.get(k), set: (k,v) => { metrics.prefWrites++; prefs.set(k,v); } },
		Libraries: { userLibraryID: libraryID },
		Groups: {
			getGroupIDFromLibraryID: id => { if (id !== groupLibraryID) throw Error("unknown group"); return 123; },
			getLibraryIDFromGroupID: id => id === 123 ? groupLibraryID : false
		},
		Search, Item: Note,
		Tags: { getID: () => 9 },
		Items: {
			getAsync: async id => notes.get(id),
			get: id => notes.get(id),
			getLibraryAndKeyFromID: id => {
				const note = notes.get(id);
				return note ? { libraryID: note.libraryID, key: note.key } : false;
			}
		},
		logError() {}
	};
	const setTimer = (fn, delay) => { const id = nextTimerID++; timers.push({ id, fn, delay, active: true }); return id; };
	const clearTimer = id => { const timer = timers.find(t => t.id === id); if (timer) timer.active = false; };
	runInNewContext(source, { Zotero, setTimeout: setTimer, clearTimeout: clearTimer });
	return {
		ct: Zotero.CollectionTag, prefs, metrics, timers,
		resetMetrics() { for (const key of Object.keys(metrics)) metrics[key] = 0; },
		async runTimers() { for (const timer of timers.filter(t => t.active)) { timer.active = false; timer.fn(); } await Zotero.CollectionTag._syncChain; }
	};
}
const rules = (libraryID, key = "COLLECT1", tags = ["拓扑", "QAH"]) =>
	[{ libraryID, collectionKey: key, includeSubcollections: true, tags }];
const plain = x => JSON.parse(JSON.stringify(x));
test("existing rules migrate and group IDs map across devices", async () => {
	const notes = new Map(), a = device(notes,1,9), b = device(notes,2,42);
	const expected = [...rules(1), ...rules(9,"COLLECT2")];
	a.ct.saveRules(expected);
	await a.ct.enableSync(() => true);
	await b.ct.enableSync(() => { throw Error("must not create a second note"); });
	assert.equal(notes.size,1);
	assert.deepEqual(plain(b.ct.getRules()), [...rules(2), ...rules(42,"COLLECT2")]);
	assert.deepEqual(plain(a.ct.getRules()), expected);
});
test("multiple collections, changes and deletions propagate", async () => {
	const notes = new Map(), a = device(notes), b = device(notes);
	a.ct.saveRules(rules(1));
	await a.ct.enableSync(() => true);
	await b.ct.enableSync(() => false);
	const next = [...rules(1), ...rules(1,"COLLECT2")];
	await a.ct.saveConfiguredRules(next,JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	assert.deepEqual(plain(b.ct.getRules()), next);
	await a.ct.saveConfiguredRules([],JSON.stringify(a.ct.getRules()));
	await b.ct.refreshSync();
	assert.deepEqual(plain(b.ct.getRules()), []);
});
test("stale edits cannot overwrite a downloaded config", async () => {
	const notes = new Map(), a = device(notes), b = device(notes);
	a.ct.saveRules(rules(1));
	await a.ct.enableSync(() => true);
	await b.ct.enableSync(() => false);
	const stale = JSON.stringify(b.ct.getRules());
	await a.ct.saveConfiguredRules(rules(1,"COLLECT1",["new"]),JSON.stringify(a.ct.getRules()));
	await assert.rejects(b.ct.saveConfiguredRules(rules(1,"COLLECT1",["stale"]),stale),/其他设备/);
	assert.deepEqual(plain(b.ct.getRules()),rules(1,"COLLECT1",["new"]));
});
test("unknown group blocks overwrites and preserves remote rules", async () => {
	const notes = new Map(), a = device(notes), b = device(notes,2,null);
	a.ct.saveRules([...rules(1), ...rules(9,"COLLECT2")]);
	await a.ct.enableSync(() => true);
	await b.ct.enableSync(() => false);
	const before = notes.get(100).html;
	await assert.rejects(b.ct.saveConfiguredRules([],JSON.stringify(b.ct.getRules())),/群组库/);
	assert.equal(notes.get(100).html,before);
});
test("missing or corrupt notes preserve cached rules", async () => {
	const notes = new Map(), a = device(notes);
	a.ct.saveRules(rules(1));
	await a.ct.enableSync(() => true);
	notes.get(100).html = "<p>bad</p>";
	await assert.rejects(a.ct.refreshSync(),/配置笔记/);
	assert.deepEqual(plain(a.ct.getRules()),rules(1));
	notes.clear();
	await assert.rejects(a.ct.saveConfiguredRules([],JSON.stringify(a.ct.getRules())),/未找到/);
	assert.deepEqual(plain(a.ct.getRules()),rules(1));
});
test("disabling sync leaves remote config and local rules", async () => {
	const notes = new Map(), a = device(notes);
	a.ct.saveRules(rules(1));
	await a.ct.enableSync(() => true);
	await a.ct.disableSync();
	await a.ct.saveConfiguredRules([],JSON.stringify(a.ct.getRules()));
	assert.equal(notes.size,1);
	const b = device(notes);
	await b.ct.enableSync(() => false);
	assert.deepEqual(plain(b.ct.getRules()),rules(1));
});
test("declining first-device creation preserves local data", async () => {
	const notes = new Map(), a = device(notes);
	a.ct.saveRules(rules(1));
	await assert.rejects(a.ct.enableSync(() => false),/未启用/);
	assert.equal(notes.size,0);
	assert.equal(a.ct.syncEnabled(),false);
	assert.deepEqual(plain(a.ct.getRules()),rules(1));
});


test("unchanged remote payload does not rewrite prefs or rebuild rule indexes", async () => {
	const notes = new Map(), f = device(notes);
	f.ct.saveRules(rules(1));
	await f.ct.enableSync(() => true);
	f.resetMetrics();
	const originalReload = f.ct.reloadRules.bind(f.ct);
	f.ct.reloadRules = (...args) => { f.metrics.reloads++; return originalReload(...args); };
	await f.ct.refreshSync();
	assert.equal(f.metrics.searches, 1);
	assert.equal(f.metrics.noteLoads, 1);
	assert.equal(f.metrics.prefWrites, 0);
	assert.equal(f.metrics.reloads, 0);
});

test("config-note notifier bursts are coalesced and unrelated notes are ignored", async () => {
	const notes = new Map(), f = device(notes);
	f.ct.saveRules(rules(1));
	await f.ct.enableSync(() => true);
	f.resetMetrics();
	const unrelated = new (notes.get(100).constructor)();
	unrelated.id = 101; unrelated.key = "UNRELATED"; unrelated.libraryID = 1;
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
 f.ct.saveRules(rules(1)); await f.ct.enableSync(() => true);
 f.resetMetrics();
 const duplicate = new (notes.get(100).constructor)();
 duplicate.id=101; duplicate.key="DUPLICATE"; duplicate.tag="Collection Tag · Configuration";
 notes.set(101,duplicate);
 f.ct.notify("add","item",[101],{});
 assert.equal(f.timers.filter(t=>t.active).length,1);
 await f.runTimers();
 assert.equal(f.metrics.searches,1);
 await assert.rejects(f.ct.refreshSync(),/多条配置笔记/);
});
test("config marker change schedules refresh even for a different note", async () => {
 const notes=new Map(), f=device(notes);
 f.ct.saveRules(rules(1)); await f.ct.enableSync(()=>true);
 f.ct.notify("add","item-tag",["101-9"],{"101-9":{tag:"Collection Tag · Configuration"}});
 assert.equal(f.timers.filter(t=>t.active).length,1);
});
