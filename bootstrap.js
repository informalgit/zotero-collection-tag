/* Collection Tag — bootstrapped addon for Zotero */

let shutdownRequested = false;

function install() {}

function shutdownInstance(ct) {
	if (!ct) return Promise.resolve();
	ct.shutdown();
	if (Zotero.CollectionTag === ct) delete Zotero.CollectionTag;
	return typeof ct.waitForIdle === "function" ? ct.waitForIdle() : Promise.resolve();
}

async function startup({ id, version, rootURI }) {
	shutdownRequested = false;
	await Zotero.initializationPromise;
	if (shutdownRequested) return;
	Services.scriptloader.loadSubScriptWithOptions(rootURI + "content/collectionTag.js", {
		target: globalThis,
		allowUnsafeURL: true
	});
	const ct = Zotero.CollectionTag;
	if (!ct) return;
	try {
		ct.init({ id, version, rootURI });
		await ct.registerPane();
		// register() 期间可能已关闭；此时要用局部引用注销晚注册的面板
		if (shutdownRequested) await shutdownInstance(ct);
	}
	catch (e) {
		Zotero.logError(e);
		await shutdownInstance(ct);
	}
}

async function shutdown() {
	shutdownRequested = true;
	if (Zotero.CollectionTag) await shutdownInstance(Zotero.CollectionTag);
}

// 卸载不等于删除用户配置；重新安装后仍应能恢复规则
function uninstall() {}

function onMainWindowLoad() {}

function onMainWindowUnload() {}
