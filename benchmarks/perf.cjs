// Reproduce the CPU/API-count experiment; no Zotero database is used.
// node benchmarks/perf.cjs /path/to/upstream/item.js
// Upstream snapshot: zotero/zotero@8d0b6eaea9346da6b3cd0b55e81f18b9ce62f1bc
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const src = fs.readFileSync(path.join(__dirname,"../content/collectionTag.js"),"utf8");
if (!process.argv[2]) throw Error("Pass the pinned upstream Zotero item.js path");
const upstream = fs.readFileSync(process.argv[2],"utf8");
const begin = upstream.indexOf("Zotero.Item.prototype.setTags =");
const end = upstream.indexOf("/**\n * Replace an existing tag",begin);
assert.ok(begin >= 0 && end > begin, "Unexpected upstream source");
const setters = upstream.slice(begin,end);
function change(s,a,b) { assert.ok(s.includes(a)); return s.replace(a,b); }
// Research prototype ONLY. Early rule filtering and cache-only loading need
// concurrent-change and real-client validation before any production use.
let candidate=change(src,"const item = await Zotero.Items.getAsync(itemID);",`const wanted = new Set();
for (const cid of collectionIDs) {
 const collection = Zotero.Collections.get(cid);
 if (collection) this.collectTags(collection,wanted);
}
if (!wanted.size) return null;
const item = await Zotero.Items.getAsync(itemID);`);
candidate=change(candidate,"await item.loadAllData();","await Zotero.Items.loadDataTypes([item], ['collections', 'tags']);");
candidate=change(candidate,"for (const name of tags) item.addTag(name, 0);","item.setTags([...item.getTags(), ...tags.map(tag => ({tag,type:0}))]);");
function fixture(source,n,match,k,existing,hot) {
 const count={get:0,loadAll:0,dataLoads:0,tagCopies:0,setTags:0,save:0,transactions:0};
 const prefs=new Map(),items=new Map(),tags=new Set(Array.from({length:k},(_,i)=>"new-"+i));
 const cols=new Map([[1,{id:1,key:"A",libraryID:1}],[2,{id:2,key:"B",libraryID:1}]]);
 const Zotero={
  Item:function(){},Prefs:{get:k=>prefs.get(k),set:(k,v)=>prefs.set(k,v)},
  Collections:{get:i=>cols.get(i)},Libraries:{get:()=>({editable:true}),userLibraryID:1},
  Items:{getAsync:async i=>{count.get++;return items.get(i)},loadDataTypes:async (items,types)=>{
   for(const item of items)for(const t of types)if(!item.loaded.has(t)){count.dataLoads++;item.loaded.add(t)}
  }},
  Tags:{getID:n=>tags.has(n),cleanData:t=>({tag:t.tag.trim().normalize("NFC"),...(t.type?{type:t.type}:{})}),create:async n=>tags.add(n)},
  DB:{executeTransaction:async fn=>{count.transactions++;return fn()}},debug(){},logError(e){throw e}
 };
 new Function("Zotero",setters)(Zotero);
 for(let i=0;i<n;i++){
  const col=i<match?1:2,obj=new Zotero.Item();
  Object.assign(obj,{id:i+1,libraryID:1,deleted:false,loaded:new Set(hot?["collections","tags"]:[]),
   _tags:Array.from({length:existing},(_,j)=>({tag:"old-"+j,...(j%2?{type:1}:{})})),
   isTopLevelItem:()=>true,getCollections:()=>[col],
   getTags(){count.tagCopies++;return JSON.parse(JSON.stringify(this._tags))},
   _requireData(){},_getLatestField(){return this._tags},_markFieldChange(k,v){this._tags=v},
   async loadAllData(){count.loadAll++;count.dataLoads+=9},async save(){count.save++}
  });
  const st=obj.setTags;obj.setTags=function(t){count.setTags++;return st.call(this,t)};
  items.set(i+1,obj);
 }
 new Function("Zotero","setTimeout",source)(Zotero,cb=>{cb();return 1});
 const ct=Zotero.CollectionTag;
 ct.saveRules([{libraryID:1,collectionKey:"A",tags:[...tags]}]);
 for(let i=0;i<n;i++)ct.enqueue(i+1,i<match?1:2);
 return {ct,count,items};
}
(async()=>{
 for(const cfg of [[10000,100,3,12,true],[10000,10000,3,12,true],[1000,1000,100,100,true],[1000,1000,3,12,false]]){
  const results=[];
  for(const s of [src,candidate]){
   const f=fixture(s,...cfg),t=performance.now(),r=await f.ct.flush();
   const ms=performance.now()-t;
   results.push({metrics:{ms,...f.count,updated:r.updated,failed:r.failed},items:[...f.items.values()].map(i=>i._tags)});
  }
  assert.deepEqual(results[0].items,results[1].items);
  assert.equal(results[0].metrics.updated,results[1].metrics.updated);
  assert.equal(results[0].metrics.failed,0);assert.equal(results[1].metrics.failed,0);
  console.log(JSON.stringify({cfg,baseline:results[0].metrics,prototype:results[1].metrics,allTagsEqual:true}));
 }
})().catch(e=>{console.error(e);process.exitCode=1});
