/* Collection Tag — bootstrapped addon for Zotero */

let shutdownRequested = false;

function install() {}

function shutdownInstance(ct) {
	ct.shutdown();
	if (Zotero.CollectionTag === ct) delete Zotero.CollectionTag;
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
	try {
		ct.init({ id, version, rootURI });
		await ct.registerPane();
		// register() 期间可能已关闭；此时要用局部引用注销晚注册的面板
		if (shutdownRequested) shutdownInstance(ct);
	}
	catch (e) {
		Zotero.logError(e);
		shutdownInstance(ct);
	}
}

function shutdown() {
	shutdownRequested = true;
	if (Zotero.CollectionTag) shutdownInstance(Zotero.CollectionTag);
}

// 卸载不等于删除用户配置；重新安装后仍应能恢复规则
function uninstall() {}

function onMainWindowLoad() {}

function onMainWindowUnload() {}
