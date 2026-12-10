// Paste into Zotero Tools > Developer > Run JavaScript with Collection Tag installed.
// Opt-in instrumentation only. No library writes or scheduled/background jobs.
(() => {
 const ct=Zotero.CollectionTag;
 if(!ct) throw new Error("Collection Tag is not running");
 if(ct.__perfProfile) throw new Error("Profiler already running; call Zotero.CollectionTag.__perfProfile.stop()");
 const names=["notify","scheduleSyncRefresh","prepareBatch","prepareItem","loadRequiredData","hasApplicableRules","tagsFor","collectTags","writeChunk","flush","findConfigNote","acceptSyncNote","reloadRules","saveRules","applyToExisting"];
 const clock=()=>typeof performance!=="undefined"?performance.now():Date.now();
 const began=clock(),stats=Object.create(null),wrappers=[];
 for(const name of names){
  const original=ct[name];if(typeof original!=="function")continue;
  const stat=stats[name]={calls:0,completed:0,errors:0,totalMs:0,maxMs:0};
  function wrapped(...args){
   stat.calls++;const start=clock();
   const done=(failed)=>{const ms=clock()-start;stat.completed++;if(failed)stat.errors++;stat.totalMs+=ms;stat.maxMs=Math.max(stat.maxMs,ms)};
   try{
    const result=original.apply(this,args);
    if(result&&typeof result.then==="function"){result.then(()=>done(false),()=>done(true));}
    else done(false);
    return result;
   }catch(e){done(true);throw e;}
  }
  ct[name]=wrapped;wrappers.push({name,original,wrapped});
 }
 const report=()=>({version:ct.version,wallMs:clock()-began,metrics:Object.fromEntries(Object.entries(stats).map(([name,s])=>[name,{...s,meanMs:s.completed?s.totalMs/s.completed:0}]))});
 const handle={report,stop(){for(const {name,original,wrapped} of wrappers)if(ct[name]===wrapped)ct[name]=original;if(ct.__perfProfile===handle)delete ct.__perfProfile;return report()}};
 ct.__perfProfile=handle;
 return "Collection Tag profiling enabled. After workload: JSON.stringify(Zotero.CollectionTag.__perfProfile.stop(), null, 2)";
})()
