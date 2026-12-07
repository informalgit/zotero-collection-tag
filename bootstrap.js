/* Collection Tag — bootstrapped addon for Zotero */

function install() {}

async function startup({ id, version, rootURI }) {
	await Zotero.initializationPromise;
	Services.scriptloader.loadSubScript(rootURI + "content/collectionTag.js", globalThis);
	try {
		Zotero.CollectionTag.init({ id, version, rootURI });
		await Zotero.CollectionTag.registerPane();
	}
	catch (e) {
		Zotero.logError(e);
		Zotero.CollectionTag.shutdown();
		delete Zotero.CollectionTag;
	}
}

function shutdown() {
	if (Zotero.CollectionTag) {
		Zotero.CollectionTag.shutdown();
		delete Zotero.CollectionTag;
	}
}

function uninstall() {
	Zotero.Prefs.clear("collectionTag.rules");
	Zotero.Prefs.clear("collectionTag.rules.corrupt");
}

function onMainWindowLoad() {}

function onMainWindowUnload() {}
