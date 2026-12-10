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
