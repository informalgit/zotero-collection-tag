/* Collection Tag — bootstrapped addon for Zotero 10 */

function install() {}

async function startup({ id, version, rootURI }) {
	await Zotero.initializationPromise;
	// 加载到本插件自己的作用域（Zotero / Services / setTimeout 等都已在其中）
	Services.scriptloader.loadSubScript(rootURI + "content/collectionTag.js", globalThis);
	Zotero.CollectionTag.init({ id, version, rootURI });
	await Zotero.CollectionTag.registerPane();
}

function shutdown() {
	if (Zotero.CollectionTag) {
		Zotero.CollectionTag.shutdown();
		delete Zotero.CollectionTag;
	}
}

function uninstall() {}

function onMainWindowLoad() {}

function onMainWindowUnload() {}
