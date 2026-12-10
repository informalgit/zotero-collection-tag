const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const source = readFileSync(join(__dirname, "../content/preferences.js"), "utf8");
function fixture(rules) {
	const start = source.indexOf("\tfunction newEmptyRow()");
	const end = source.indexOf("\t/* ---------- 渲染", start);
	const flat = source.match(/rows\.flatMap\(r => r\.collections\.map\(c => \(\{[\s\S]*?\}\)\)\)/)[0];
	return new Function("CT", "let loadedRules;" + source.slice(start,end) +
		"const rows=rowsFromRules();return {rows,flatten:()=>"+flat+"};")({getRules:()=>rules});
}
test("same tags group regardless of individual subcollection settings", () => {
	const f = fixture([
		{libraryID:1,collectionKey:"A",includeSubcollections:true,tags:["QAH","TI"]},
		{libraryID:1,collectionKey:"B",includeSubcollections:false,tags:["TI","QAH"]},
		{libraryID:1,collectionKey:"C",includeSubcollections:false,tags:["OHE"]}
	]);
	assert.equal(f.rows.length,2);
	assert.deepEqual(f.flatten().map(r=>r.includeSubcollections),[true,false,false]);
	f.rows[0].collections[0].includeSubcollections=false;
	assert.deepEqual(f.flatten().map(r=>r.includeSubcollections),[false,false,false]);
	f.rows[0].collections[1].includeSubcollections=true;
	assert.deepEqual(f.flatten().map(r=>r.includeSubcollections),[false,true,false]);
});


test("settings initialization defers tag vocabulary loading until the picker is opened", async () => {
	const pathStart = source.indexOf("\tfunction pathLabel(");
	const loadEnd = source.indexOf("\n\tfunction newEmptyRow()", pathStart);
	const code = source.slice(pathStart, loadEnd);
	let resolveTags;
	let tagQueries = 0;
	const library = { id: 1, name: "My Library", editable: true, isGroup: false };
	const Zotero = {
		Libraries: { getAll: () => [library] },
		Collections: {
			getByLibrary: () => [],
			get: () => null
		},
		Tags: {
			getAll: async () => {
				tagQueries++;
				await new Promise(resolve => { resolveTags = resolve; });
				return [{ tag: "existing" }];
			}
		},
		logError(error) { throw error; }
	};
	const CT = { getRules: () => [{ tags: ["configured"] }] };
	const api = new Function("Zotero", "CT", \`
		let collections = [];
		let collectionsByRef = new Map();
		let pathLabelCache = new Map();
		let editableLibraries = [];
		let suggestions = [];
		let suggestionsLoaded = false;
		let suggestionsPromise = null;
		let suggestionsLoadToken = 0;
		\${code}
		return {
			loadData, ensureSuggestions,
			get suggestions() { return suggestions; },
			get suggestionsLoaded() { return suggestionsLoaded; }
		};
	\`)(Zotero, CT);

	await api.loadData();
	assert.equal(tagQueries, 0, "opening the pane must not load every library tag");
	assert.equal(api.suggestionsLoaded, false);
	const first = api.ensureSuggestions();
	const second = api.ensureSuggestions();
	assert.equal(tagQueries, 1, "concurrent picker requests share one vocabulary load");
	resolveTags();
	await Promise.all([first, second]);
	assert.equal(api.suggestionsLoaded, true);
	assert.deepEqual(api.suggestions, ["configured", "existing"]);
});

test("memoized collection paths preserve group-library labels", () => {
	const pathStart = source.indexOf("\tfunction pathLabel(");
	const pathEnd = source.indexOf("\n\tasync function loadData", pathStart);
	const code = source.slice(pathStart, pathEnd);
	const collectionMap = new Map([
		[1, { id: 1, name: "Root", parentID: 0 }],
		[2, { id: 2, name: "Child", parentID: 1 }],
		[3, { id: 3, name: "Sibling", parentID: 1 }]
	]);
	let lookups = 0;
	const Zotero = { Collections: { get: id => { lookups++; return collectionMap.get(id); } } };
	const pathLabel = new Function("Zotero", \`
		const pathLabelCache = new Map();
		\${code}
		return pathLabel;
	\`)(Zotero);
	const library = { isGroup: true, name: "Research Group" };
	assert.equal(pathLabel(collectionMap.get(2), library), "[Research Group] Root › Child");
	assert.equal(pathLabel(collectionMap.get(3), library), "[Research Group] Root › Sibling");
	assert.equal(lookups, 2, "each sibling reuses the already-computed parent path");
});
