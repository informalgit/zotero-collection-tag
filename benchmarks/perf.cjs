// Compare the exact v1.2.1 source with the optimized branch source.
// node benchmarks/perf.cjs /path/to/baseline-collectionTag.js /path/to/upstream/item.js
// Baseline: git show c54a0a6:content/collectionTag.js > /tmp/collectionTag-v1.2.1.js
// Upstream snapshot: zotero/zotero@8d0b6eaea9346da6b3cd0b55e81f18b9ce62f1bc
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");

if (!process.argv[2] || !process.argv[3]) {
	throw Error("Pass baseline collectionTag.js and pinned upstream Zotero item.js paths");
}
const baseline = fs.readFileSync(process.argv[2], "utf8");
const optimized = fs.readFileSync(path.join(__dirname, "../content/collectionTag.js"), "utf8");
const upstream = fs.readFileSync(process.argv[3], "utf8");
const begin = upstream.indexOf("Zotero.Item.prototype.setTags =");
const end = upstream.indexOf("/**\n * Replace an existing tag", begin);
assert.ok(begin >= 0 && end > begin, "Unexpected upstream item.js source");
const setters = upstream.slice(begin, end);

function fixture(source, n, match, newTagCount, existingTagCount, hot) {
	const count = {
		getCalls: 0, objectsFetched: 0, fullLoads: 0, dataTypeQueries: 0,
		bulkLoadCalls: 0, tagCopies: 0, setTagsCalls: 0, addTagCalls: 0,
		saves: 0, transactions: 0
	};
	const prefs = new Map();
	const items = new Map();
	const tags = new Set(Array.from({ length: newTagCount }, (_, i) => "new-" + i));
	for (let i = 0; i < existingTagCount; i++) tags.add("old-" + i);
	const collections = new Map([
		[1, { id: 1, key: "A", libraryID: 1, parentID: 0 }],
		[2, { id: 2, key: "B", libraryID: 1, parentID: 0 }]
	]);
	const Zotero = {
		Item: function () {},
		Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) },
		Collections: { get: id => collections.get(id) },
		Libraries: { get: () => ({ editable: true }), userLibraryID: 1 },
		Items: {
			get: id => items.get(id),
			async getAsync(ids) {
				count.getCalls++;
				if (Array.isArray(ids)) {
					count.objectsFetched += ids.length;
					return ids.map(id => items.get(id)).filter(Boolean);
				}
				count.objectsFetched++;
				return items.get(ids);
			},
			async loadDataTypes(objects, types) {
				count.bulkLoadCalls++;
				for (const item of objects) {
					for (const type of types) {
						if (!item._loaded[type]) count.dataTypeQueries++;
						item._loaded[type] = true;
					}
				}
			}
		},
		Tags: {
			getID: name => tags.has(name),
			cleanData: data => ({ tag: data.tag.trim().normalize("NFC"), type: data.type ? parseInt(data.type) : 0 }),
			create: async name => tags.add(name)
		},
		DB: { executeTransaction: async fn => { count.transactions++; return fn(); } },
		debug() {},
		logError(error) { throw error; }
	};
	new Function("Zotero", setters)(Zotero);
	for (let i = 0; i < n; i++) {
		const collectionID = i < match ? 1 : 2;
		const item = new Zotero.Item();
		Object.assign(item, {
			id: i + 1,
			libraryID: 1,
			deleted: false,
			_loaded: { collections: !!hot, tags: !!hot },
			_tags: Array.from({ length: existingTagCount }, (_, j) => ({
				tag: "old-" + j, type: j % 2 ? 1 : 0
			})),
			isTopLevelItem: () => true,
			getCollections: () => [collectionID],
			getTags() {
				count.tagCopies++;
				return JSON.parse(JSON.stringify(this._tags));
			},
			_requireData() {},
			_getLatestField() { return this._tags; },
			_markFieldChange(field, value) { this._tags = value; },
			async loadAllData() {
				count.fullLoads++;
				count.dataTypeQueries += 9;
				this._loaded.collections = true;
				this._loaded.tags = true;
			},
			async save() { count.saves++; }
		});
		const setTags = item.setTags;
		item.setTags = function (value) {
			count.setTagsCalls++;
			return setTags.call(this, value);
		};
		const addTag = item.addTag;
		item.addTag = function (...args) {
			count.addTagCalls++;
			return addTag.apply(this, args);
		};
		items.set(item.id, item);
	}
	new Function("Zotero", "setTimeout", "clearTimeout", source)(
		Zotero, callback => { callback(); return 1; }, () => {}
	);
	const ct = Zotero.CollectionTag;
	const benchRules = [{ libraryID: 1, collectionKey: "A", tags: Array.from({ length: newTagCount }, (_, i) => "new-" + i) }];
	if (typeof ct._applyRules === "function") ct._applyRules(benchRules);
	else ct.saveRules(benchRules);
	for (let i = 0; i < n; i++) ct.enqueue(i + 1, i < match ? 1 : 2);
	return { ct, count, items };
}

(async () => {
	for (const cfg of [
		[10000, 100, 3, 12, true],
		[10000, 10000, 3, 12, true],
		[1000, 1000, 100, 100, true],
		[1000, 1000, 3, 12, false]
	]) {
		const results = [];
		for (const source of [baseline, optimized]) {
			const f = fixture(source, ...cfg);
			const start = performance.now();
			const result = await f.ct.flush();
			const ms = performance.now() - start;
			results.push({
				metrics: { ms, ...f.count, updated: result.updated, failed: result.failed },
				items: [...f.items.values()].map(item => item._tags)
			});
		}
		assert.deepEqual(results[0].items, results[1].items, "Final tag arrays differ");
		assert.equal(results[0].metrics.updated, results[1].metrics.updated);
		assert.equal(results[0].metrics.failed, 0);
		assert.equal(results[1].metrics.failed, 0);
		console.log(JSON.stringify({
			cfg, baseline: results[0].metrics, optimized: results[1].metrics,
			allTagArraysEqual: true
		}));
	}
})().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
