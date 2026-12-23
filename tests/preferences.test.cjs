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
	const api = new Function("Zotero", "CT", `
		let collections = [];
		let collectionsByRef = new Map();
		let pathLabelCache = new Map();
		let editableLibraries = [];
		let suggestions = [];
		let suggestionsLoaded = false;
		let suggestionsPromise = null;
		let suggestionsLoadToken = 0;
		${code}
		return {
			loadData, ensureSuggestions,
			get suggestions() { return suggestions; },
			get suggestionsLoaded() { return suggestionsLoaded; }
		};
	`)(Zotero, CT);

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
	const pathLabel = new Function("Zotero", `
		const pathLabelCache = new Map();
		${code}
		return pathLabel;
	`)(Zotero);
	const library = { isGroup: true, name: "Research Group" };
	assert.equal(pathLabel(collectionMap.get(2), library), "[Research Group] Root › Child");
	assert.equal(pathLabel(collectionMap.get(3), library), "[Research Group] Root › Sibling");
	assert.equal(lookups, 2, "each sibling reuses the already-computed parent path");
});

// Minimal DOM harness: exercise the real pane builder and its event callbacks
// without introducing a browser/DOM dependency into the lightweight plugin.
class PaneNode {
	constructor(tag, text = "") {
		this.tag = tag;
		this.value = "";
		this.className = "";
		this.childNodes = [];
		this.attrs = {};
		this.events = {};
		this.text = text;
	}
	get children() { return this.childNodes; }
	get textContent() { return this.text + this.childNodes.map(node => node.textContent).join(""); }
	set textContent(value) { this.text = value; this.childNodes = []; }
	get isConnected() { return true; }
	appendChild(node) { this.childNodes.push(node); node.parentNode = this; return node; }
	removeChild(node) { this.childNodes = this.childNodes.filter(child => child !== node); node.parentNode = null; }
	setAttribute(name, value) {
		this.attrs[name] = value;
		if (name === "class") this.className = value;
		if (name === "disabled" || name === "hidden") this[name] = true;
	}
	addEventListener(name, handler) { this.events[name] = handler; }
	fire(name, event = {}) {
		return this.events[name]?.({ preventDefault() {}, ...event });
	}
	findAll(match) { return [ ...(match(this) ? [this] : []), ...this.childNodes.flatMap(node => node.findAll(match)) ]; }
	byClass(name) { return this.findAll(node => node.className.split(" ").includes(name)); }
	byText(text) { return this.findAll(node => node.tag === "button" && node.textContent === text)[0]; }
}

test("compact preference layout preserves real controls, grouped count, rule editing and distinct save actions", async () => {
	const pane = new PaneNode("vbox");
	const document = {
		createElementNS: (_, tag) => new PaneNode(tag),
		createXULElement: tag => new PaneNode(tag),
		createTextNode: text => new PaneNode("#text", text),
		getElementById: () => null
	};
	const window = { addEventListener() {}, removeEventListener() {}, confirm: () => true };
	const library = { id: 1, name: "My Library", editable: true, isGroup: false };
	const a = { id: 1, key: "A", name: "QAH", libraryID: 1 };
	const b = { id: 2, key: "B", name: "Altermagnet", libraryID: 1 };
	let rules = [{ libraryID: 1, collectionKey: "A", includeSubcollections: true, tags: ["QAH"] }];
	let title = "Collection Tag";
	let savedRules, savedName, applied = 0, menuBuilds = 0;
	const CT = {
		refreshSync: async () => {},
		getRules: () => rules,
		getConfigInfo: () => ({ title, exists: true }),
		saveConfiguredRules: async (next, previous) => {
			assert.equal(previous, JSON.stringify(rules));
			savedRules = rules = next;
		},
		saveConfigTitle: async name => { savedName = title = name; },
		applyToExisting: async () => { applied++; return { updated: 1 }; }
	};
	const Zotero = {
		CollectionTag: CT,
		Libraries: { getAll: () => [library] },
		Collections: { getByLibrary: () => [a, b] },
		Tags: { getAll: async () => [] },
		Utilities: { Internal: { createMenuForTarget(col, popup, _, callback) {
			menuBuilds++;
			const item = new PaneNode("menuitem");
			item.addEventListener("command", event => callback(event, col));
			popup.appendChild(item);
		} } },
		logError(error) { throw error; }
	};
	const entry = source.replace(/\n\twaitForRoot\(\);\n\}\)\(\);\s*$/, "\n\treturn init;\n})();")
		.replace("(function () {", "return (function () {");
	const init = new Function("Zotero", "document", "window", "setTimeout", "clearTimeout", entry)(
		Zotero, document, window, () => 1, () => {}
	);
	await init(pane);
	assert.deepEqual(pane.byClass("ct-table-head")[0].children.map(node => node.textContent),
		["触发分类", "自动添加标签", "操作"]);
	assert.equal(pane.byClass("ct-row-count")[0].textContent, "1 组");
	assert.equal(pane.byClass("ct-dirty")[0].hidden, true);
	assert.equal(pane.byClass("ct-cell-label").length, 2);
	assert.equal(menuBuilds, 0, "native tree stays lazy");
	pane.byText("＋ 添加规则").fire("click");
	assert.equal(pane.byClass("ct-row-count")[0].textContent, "2 组");
	assert.equal(pane.byClass("ct-dirty")[0].hidden, false);
	const added = pane.byClass("ct-row")[1];
	const popup = added.byClass("ct-menulist")[0].children[0];
	popup.fire("popupshowing");
	popup.fire("popupshowing");
	assert.equal(menuBuilds, 2, "native menu is populated only once");
	popup.children[1].fire("command");
	const checkbox = added.findAll(node => node.attrs.type === "checkbox")[0];
	assert.equal(checkbox.checked, false);
	checkbox.checked = true;
	checkbox.fire("change");
	const tagInput = added.byClass("ct-tag-input")[0];
	tagInput.value = "AM";
	tagInput.fire("keydown", { key: "Enter" });
	await pane.byText("保存规则").fire("click");
	assert.deepEqual(savedRules, [
		{ libraryID: 1, collectionKey: "A", includeSubcollections: true, tags: ["QAH"] },
		{ libraryID: 1, collectionKey: "B", includeSubcollections: true, tags: ["AM"] }
	]);
	assert.equal(pane.byClass("ct-dirty")[0].hidden, true);
	assert.equal(pane.byClass("ct-row-count")[0].textContent, "2 组");
	assert.equal(savedName, undefined);
	pane.byClass("ct-config-input")[0].value = "My configuration";
	await pane.byText("保存名称").fire("click");
	assert.equal(savedName, "My configuration");
	await pane.byText("应用到现有条目").fire("click");
	assert.equal(applied, 1);
	pane.byClass("ct-remove")[1].fire("click");
	assert.equal(pane.byClass("ct-row-count")[0].textContent, "1 组");
	assert.equal(pane.byClass("ct-dirty")[0].hidden, false);
	pane.byText("放弃改动").fire("click");
	assert.equal(pane.byClass("ct-row-count")[0].textContent, "2 组");
	assert.equal(pane.byClass("ct-dirty")[0].hidden, true);
});
