const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext, runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/collectionTag.js"), "utf8");
const bootstrapSource = readFileSync(join(__dirname, "../bootstrap.js"), "utf8");

function fixture() {
	const collection = { id: 1, key: "COLLECT1", libraryID: 1 };
	const unrelatedCollection = { id: 2, key: "COLLECT2", libraryID: 1 };
	const collections = new Map([[1, collection], [2, unrelatedCollection]]);
	const items = new Map();
	const itemTags = new Map();
	let storedTags = new Set(["unrelated"]);
	const cachedTags = new Set(storedTags);
	let rebuilds = 0;
	const metrics = { getAsyncCalls: 0, bulkLoads: 0, loadedTypes: [], fullLoads: 0, setTagsCalls: 0, addTagCalls: 0 };
	const prefs = new Map();
	const Zotero = {
		Collections: {
			get: id => collections.get(id),
			getIDFromLibraryAndKey: (libraryID, key) => [...collections.values()].find(c => c.libraryID === libraryID && c.key === key)?.id || false
		},
		Libraries: { get: () => ({ editable: true }) },
		Items: {
			get: id => items.get(id),
			async getAsync(ids) {
				metrics.getAsyncCalls++;
				if (Array.isArray(ids)) return ids.map(id => items.get(id)).filter(Boolean);
				return items.get(ids);
			},
			async loadDataTypes(objects, types) {
				metrics.bulkLoads++;
				metrics.loadedTypes.push([...types]);
				for (const obj of objects) for (const type of types) obj._loaded[type] = true;
			}
		},
		Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) },
		Tags: {
			getID: name => cachedTags.has(name),
			async create(name) {
				if (!cachedTags.has(name)) {
					cachedTags.add(name);
					storedTags.add(name);
				}
			},
			async init() {
				rebuilds++;
				cachedTags.clear();
				for (const name of storedTags) cachedTags.add(name);
			}
		},
		DB: {
			async executeTransaction(run, { onRollback } = {}) {
				const originalTags = new Set(storedTags);
				const originalItems = new Map(itemTags);
				try {
					return await run();
				}
				catch (error) {
					storedTags = originalTags;
					itemTags.clear();
					for (const [id, tags] of originalItems) itemTags.set(id, tags);
					await onRollback?.();
					throw error;
				}
			}
		},
		logError() {},
		debug() {}
	};
	runInNewContext(source, { Zotero, setTimeout });
	const plugin = Zotero.CollectionTag;

	function item(id, tags = []) {
		itemTags.set(id, tags);
		let currentTags = tags;
		const obj = {
			id,
			libraryID: 1,
			_loaded: { collections: false, tags: false },
			isTopLevelItem: () => true,
			getCollections() { assert.ok(this._loaded.collections, "collections must be loaded"); return [collection.id]; },
			getTags() { assert.ok(this._loaded.tags, "tags must be loaded"); return JSON.parse(JSON.stringify(currentTags)); },
			setTags(tags) { metrics.setTagsCalls++; currentTags = JSON.parse(JSON.stringify(tags)); },
			addTag(name, type) {
				metrics.addTagCalls++;
				currentTags = [...currentTags, { tag: name.normalize("NFC"), type }];
			},
			async loadAllData() { metrics.fullLoads++; await this.reload(); },
			async loadDataType(type) { this._loaded[type] = true; },
			_clearChanged() {},
			async reload() { currentTags = itemTags.get(id); },
			async save() {
				for (const { tag } of currentTags) {
					await Zotero.Tags.create(tag);
					assert.ok(storedTags.has(tag), "tag ID must point to a persisted tag");
				}
				itemTags.set(id, currentTags);
			}
		};
		items.set(id, obj);
		plugin.enqueue(id, collection.id);
		return obj;
	}

	return {
		Zotero,
		plugin,
		item,
		collections,
		itemTags,
		cachedTags,
		get rebuilds() { return rebuilds; },
		metrics,
		setRule(tag) {
			plugin._applyRules([{ libraryID: 1, collectionKey: collection.key, tags: [tag] }]);
		}
	};
}

test("canonically equivalent names preserve an existing automatic tag", async () => {
	const f = fixture();
	const tags = [{ tag: "caf\u00e9", type: 1 }];
	f.item(1, tags);
	f.setRule("cafe\u0301");
	assert.equal((await f.plugin.flush()).updated, 0);
	assert.deepEqual(f.itemTags.get(1), tags);
});

test("a queued item moved to Trash is skipped even if still in the collection", async () => {
	const f = fixture();
	f.setRule("automatic");
	f.item(1).deleted = true;
	assert.equal((await f.plugin.flush()).updated, 0);
	assert.deepEqual(f.itemTags.get(1), []);
});

test("a rolled-back chunk leaves tag IDs intact and can be retried", async () => {
	const f = fixture();
	f.setRule("new tag");
	const first = f.item(1);
	const second = f.item(2);
	const save = second.save;
	second.save = async () => { throw new Error("injected save failure"); };

	const rolledBack = await f.plugin.flush();
	assert.equal(rolledBack.failed, 2);
	assert.equal(f.rebuilds, 0);
	assert.ok(f.cachedTags.has("unrelated"));
	assert.ok(f.cachedTags.has("new tag"));
	assert.deepEqual(first.getTags(), []);
	assert.deepEqual(second.getTags(), []);

	second.save = save;
	f.plugin.enqueue(1, 1);
	f.plugin.enqueue(2, 1);
	const retry = await f.plugin.flush();
	assert.equal(retry.updated, 2);
	assert.equal(retry.failed, 0);
	assert.equal(f.itemTags.get(1)[0].tag, "new tag");
	assert.equal(f.itemTags.get(2)[0].tag, "new tag");
});


test("batch preparation skips unmatched events and bulk-loads only required data types", async () => {
	const f = fixture();
	f.setRule("automatic");
	f.item(1);
	f.item(2);
	f.plugin.enqueue(3, 2); // no rule applies to this collection
	const result = await f.plugin.flush();
	assert.equal(result.updated, 2);
	assert.equal(f.metrics.getAsyncCalls, 1, "matched items are fetched as one batch");
	assert.equal(f.metrics.bulkLoads, 1, "required data is loaded once for the batch");
	assert.deepEqual(f.metrics.loadedTypes, [["collections", "tags"]]);
	assert.equal(f.metrics.fullLoads, 0, "loadAllData must never be used");
});

test("multiple new tags are applied with one setTags call and never overwrite existing tag types", async () => {
	const f = fixture();
	f.setRule("first");
	f.plugin._applyRules([{ libraryID: 1, collectionKey: "COLLECT1", tags: ["first", "second", "third"] }]);
	const original = [{ tag: "protected", type: 1 }, { tag: "first", type: 1 }];
	const obj = f.item(10, original);
	const result = await f.plugin.flush();
	assert.equal(result.updated, 1);
	assert.equal(f.metrics.setTagsCalls, 1);
	assert.equal(f.metrics.addTagCalls, 0);
	assert.deepEqual(f.itemTags.get(10), [
		{ tag: "protected", type: 1 }, { tag: "first", type: 1 },
		{ tag: "second", type: 0 }, { tag: "third", type: 0 }
	]);
});


test("backfill scans only rule-bound collections and opted-in descendants", async () => {
	const f = fixture();
	const parent = f.collections.get(1);
	const sibling = f.collections.get(2);
	const child = { id: 3, key: "CHILD", libraryID: 1, parentID: 1 };
	f.collections.set(child.id, child);
	parent.getDescendents = () => [{ id: child.id }];
	const parentItem = f.item(20);
	const childItem = f.item(21);
	const siblingItem = f.item(22);
	parentItem.getCollections = () => [parent.id];
	childItem.getCollections = () => [child.id];
	siblingItem.getCollections = () => [sibling.id];
	parent.getChildItems = () => [parentItem];
	child.getChildItems = () => [childItem];
	sibling.getChildItems = () => { throw new Error("unconfigured sibling must not be scanned"); };
	f.plugin._queue.clear();
	f.plugin._applyRules([{ libraryID: 1, collectionKey: "COLLECT1", includeSubcollections: true, tags: ["automatic"] }]);
	const result = await f.plugin.applyToExisting();
	assert.equal(result.updated, 2);
	assert.equal(result.failed, 0);
	assert.deepEqual(f.itemTags.get(20), [{ tag: "automatic", type: 0 }]);
	assert.deepEqual(f.itemTags.get(21), [{ tag: "automatic", type: 0 }]);
	assert.deepEqual(f.itemTags.get(22), []);
});

test("large imports bound each object preparation batch", async () => {
 const f=fixture(); f.setRule("auto");
 for(let i=1;i<=251;i++) f.item(i);
 const result=await f.plugin.flush();
 assert.equal(result.updated,251);
 assert.equal(f.metrics.getAsyncCalls,3);
 assert.equal(f.metrics.fullLoads,0);
});
test("permission change during preparation prevents writing", async () => {
 const f=fixture(); f.setRule("auto"); f.item(1);
 const prepare=f.plugin.prepareBatch.bind(f.plugin);
 f.plugin.prepareBatch=async (...args)=>{
  const writes=await prepare(...args);
  // Simulate library becoming read-only before the write transaction.
  f.Zotero.Libraries.get=()=>({editable:false});
  return writes;
 };
	assert.equal((await f.plugin.flush()).updated,0);
	assert.deepEqual(f.itemTags.get(1),[]);
});

test("flush returns safe summary object on waitForSync error so applyToExisting exits without crashing or looping", async () => {
	const f = fixture();
	f.setRule("auto");
	const col = f.collections.get(1);
	const it = f.item(1);
	col.getChildItems = async () => [it];
	f.plugin._queue.clear();
	f.plugin.waitForSync = async () => { throw new Error("sync note broken"); };
	const res = await f.plugin.applyToExisting();
	assert.equal(res.updated, 0);
	assert.equal(res.failed, 1);
});

test("writeChunk batches new tag creation into one transaction and caps retries on unresolvable tags", async () => {
	const f = fixture();
	let txCount = 0;
	const origTx = f.Zotero.DB.executeTransaction;
	f.Zotero.DB.executeTransaction = async (...args) => { txCount++; return origTx(...args); };
	f.plugin._applyRules([{ libraryID: 1, collectionKey: "COLLECT1", tags: ["t1", "t2", "t3"] }]);
	f.item(1);
	const r1 = await f.plugin.flush();
	assert.equal(r1.updated, 1);
	// 1 scan tx + 1 batched create tx + 1 write tx = 3
	assert.equal(txCount, 3);

	f.Zotero.Tags.create = async () => {};
	f.plugin._applyRules([{ libraryID: 1, collectionKey: "COLLECT1", tags: ["never-created"] }]);
	f.item(2);
	const r2 = await f.plugin.flush();
	assert.equal(r2.updated, 0);
	assert.equal(r2.failed, 1);
});

test("collectTags guards against parent-child collection cycles", () => {
	const f = fixture();
	f.collections.set(10, { id: 10, key: "CYC1", libraryID: 1, parentID: 11 });
	f.collections.set(11, { id: 11, key: "CYC2", libraryID: 1, parentID: 10 });
	f.plugin._applyRules([{ libraryID: 1, collectionKey: "CYC1", includeSubcollections: true, tags: ["cyc"] }]);
	assert.deepEqual([...f.plugin.collectTags(f.collections.get(10), new Set())], ["cyc"]);
});

test("bootstrap shutdown awaits in-flight flush and cleans up Zotero.CollectionTag", async () => {
	let releaseSave, unblockSave;
	const saveStarted = new Promise(r => { releaseSave = r; });
	const saveBlocker = new Promise(r => { unblockSave = r; });
	let unregisteredPane = null;
	let unregisteredObs = null;
	const itemObj = {
		id: 1, libraryID: 1, _loaded: { collections: true, tags: true },
		isTopLevelItem: () => true, getCollections: () => [1], getTags: () => [],
		setTags() {}, _clearChanged() {}, reload: async () => {},
		async save() { releaseSave(); await saveBlocker; }
	};
	const configPayload = encodeURIComponent(JSON.stringify({
		version: 1,
		rules: [{ library: "user", collectionKey: "C1", includeSubcollections: false, tags: ["t1"] }]
	}));
	const configNote = {
		id: 99, key: "CFG99", libraryID: 1, deleted: false,
		isNote: () => true, isTopLevelItem: () => true,
		getNote: () => "<p>Collection Tag — Configuration (do not edit or delete)</p><p>COLLECTION_TAG_CONFIG_V1:" + configPayload + "</p>"
	};
	class Search {
		addCondition() {}
		async search() { return [99]; }
	}
	const Zotero = {
		initializationPromise: Promise.resolve(),
		Search,
		Collections: { get: () => ({ id: 1, key: "C1", libraryID: 1, parentID: false }) },
		Libraries: { userLibraryID: 1, get: () => ({ id: 1, editable: true }) },
		Items: {
			get: id => id === 99 ? configNote : itemObj,
			getAsync: async id => Array.isArray(id) ? [itemObj] : (id === 99 ? configNote : itemObj),
			loadDataTypes: async () => {}
		},
		Tags: { getID: () => 1, create: async () => {} },
		DB: { executeTransaction: async fn => fn() },
		Notifier: { registerObserver: () => "obs-1", unregisterObserver: id => { unregisteredObs = id; } },
		PreferencePanes: { register: async () => "pane-1", unregister: id => { unregisteredPane = id; } },
		logError() {},
		debug() {}
	};
	const ctx = createContext({
		Zotero,
		Services: { scriptloader: { loadSubScriptWithOptions: () => runInContext(source, ctx) } },
		setTimeout,
		clearTimeout
	});
	ctx.globalThis = ctx;
	runInContext(bootstrapSource, ctx);

	await ctx.startup({ id: "collection-tag@local", version: "1.3.0", rootURI: "jar:test!/" });
	await Zotero.CollectionTag.waitForIdle();
	Zotero.CollectionTag.enqueue(1, 1);
	const flushP = Zotero.CollectionTag.flush();
	await saveStarted;

	let stopped = false;
	const stopP = ctx.shutdown().then(() => { stopped = true; });
	await Promise.resolve();
	assert.equal(stopped, false);
	unblockSave();
	await Promise.all([flushP, stopP]);

	assert.equal(Zotero.CollectionTag, undefined);
	assert.equal(unregisteredObs, "obs-1");
	assert.equal(unregisteredPane, "pane-1");
});

test("showConfigNoteInLibrary focuses the window owning the active ZoteroPane in multi-window Zotero 11", async () => {
	const focused = [];
	const configNote = {
		id: 99,
		key: "CFG99",
		deleted: false,
		isNote: () => true,
		isTopLevelItem: () => true,
		getNote: () => '<p>Config</p><pre>COLLECTION_TAG_CONFIG_V1:\n{"version":1,"rules":[]}</pre>'
	};
	class Search {
		addCondition() {}
		async search() { return [99]; }
	}
	const mainWin = { focus: () => focused.push("mainWin") };
	const secondaryWin = { focus: () => focused.push("secondaryWin") };
	const selectedCalls = [];
	const Zotero = {
		Search,
		Libraries: { userLibraryID: 1 },
		Items: {
			getAsync: async id => id === 99 ? configNote : null,
			loadDataTypes: async () => {}
		},
		getMainWindow: () => mainWin,
		getActiveZoteroPane: () => ({
			document: { defaultView: secondaryWin },
			selectItem: async (id, opts) => {
				selectedCalls.push({ id, opts });
				return true;
			}
		}),
		logError() {},
		debug() {}
	};
	const ctx = createContext({ Zotero, setTimeout, clearTimeout });
	ctx.globalThis = ctx;
	runInContext(source, ctx);

	const id = await Zotero.CollectionTag.showConfigNoteInLibrary();
	assert.equal(id, 99);
	assert.equal(selectedCalls.length, 1);
	assert.equal(selectedCalls[0].id, 99);
	assert.equal(selectedCalls[0].opts.inLibraryRoot, true);
	assert.deepEqual(focused, ["secondaryWin"]);
});
