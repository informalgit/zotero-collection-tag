const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/collectionTag.js"), "utf8");

function fixture() {
	const collection = { id: 1, key: "COLLECT1", libraryID: 1 };
	const items = new Map();
	const itemTags = new Map();
	let storedTags = new Set(["unrelated"]);
	const cachedTags = new Set(storedTags);
	let rebuilds = 0;
	const prefs = new Map();
	const Zotero = {
		Collections: { get: () => collection },
		Libraries: { get: () => ({ editable: true }) },
		Items: { getAsync: async id => items.get(id) },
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
			isTopLevelItem: () => true,
			getCollections: () => [collection.id],
			getTags: () => currentTags,
			addTag(name, type) {
				currentTags = [...currentTags, { tag: name.normalize("NFC"), type }];
			},
			async loadAllData() { await this.reload(); },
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
		plugin,
		item,
		itemTags,
		cachedTags,
		get rebuilds() { return rebuilds; },
		setRule(tag) {
			plugin.saveRules([{ libraryID: 1, collectionKey: collection.key, tags: [tag] }]);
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
