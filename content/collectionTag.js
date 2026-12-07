/* Collection Tag — 核心逻辑
 *
 * 规则存本地 pref（不跨设备）：collectionTag.rules
 *   { "version": 1, "rules": [ { libraryID, collectionKey, includeSubcollections, tags: [] } ] }
 *
 * 触发：Zotero.Notifier 的 collection-item / add 事件，id 为 "<collectionID>-<itemID>"。
 * 处理：延后 500ms 合并一批事件，写入前重新校验条目仍属于该分类，一次事务写完。
 */

(function () {
	const PREF_RULES = "collectionTag.rules";
	const RULES_VERSION = 1;
	const DEBOUNCE_MS = 500;

	function normalizeRule(r) {
		if (!r || typeof r.collectionKey !== "string" || !r.collectionKey) return null;
		const tags = Array.isArray(r.tags)
			? r.tags.map(t => String(t).trim()).filter(t => t)
			: [];
		return {
			libraryID: Number(r.libraryID) || 0,
			collectionKey: r.collectionKey,
			includeSubcollections: !!r.includeSubcollections,
			// 同一行内按大小写敏感去重
			tags: [...new Set(tags)]
		};
	}

	var CT = {
		id: null,
		version: null,
		rootURI: null,

		_rules: [],
		_byKey: new Map(),      // "<libraryID>/<collectionKey>" -> rule[]
		_queue: new Map(),      // itemID -> Set(collectionID)
		_timer: null,
		_observerID: null,
		_shuttingDown: false,

		init({ id, version, rootURI }) {
			this.id = id;
			this.version = version;
			this.rootURI = rootURI;
			this.reloadRules();
			this._observer = {
				notify: (event, type, ids, extraData) => this.notify(event, type, ids, extraData)
			};
			this._observerID = Zotero.Notifier.registerObserver(
				this._observer, ["collection-item"], "collection-tag"
			);
		},

		shutdown() {
			this._shuttingDown = true;
			if (this._timer) {
				clearTimeout(this._timer);
				this._timer = null;
			}
			this._queue.clear();
			if (this._observerID) {
				Zotero.Notifier.unregisterObserver(this._observerID);
				this._observerID = null;
			}
		},

		async registerPane() {
			this.paneID = await Zotero.PreferencePanes.register({
				pluginID: this.id,
				src: this.rootURI + "content/preferences.xhtml",
				scripts: [this.rootURI + "content/preferences.js"],
				stylesheets: [this.rootURI + "content/preferences.css"],
				label: "Collection Tag"
			});
		},

		/* ---------- 规则存取 ---------- */

		reloadRules() {
			let rules = [];
			try {
				const raw = Zotero.Prefs.get(PREF_RULES);
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed && Array.isArray(parsed.rules)) {
						rules = parsed.rules.map(normalizeRule).filter(Boolean);
					}
				}
			}
			catch (e) {
				Zotero.logError(e);
			}
			this._rules = rules;
			this._byKey = new Map();
			for (const rule of rules) {
				const k = rule.libraryID + "/" + rule.collectionKey;
				if (!this._byKey.has(k)) this._byKey.set(k, []);
				this._byKey.get(k).push(rule);
			}
		},

		getRules() {
			return JSON.parse(JSON.stringify(this._rules));
		},

		saveRules(rules) {
			const normalized = (rules || []).map(normalizeRule).filter(Boolean);
			const payload = { version: RULES_VERSION, rules: normalized };
			Zotero.Prefs.set(PREF_RULES, JSON.stringify(payload));
			this.reloadRules();
		},

		/* ---------- 触发 ---------- */

		notify(event, type, ids, extraData) {
			if (this._shuttingDown) return;
			// 只关心"加入分类"；移出分类不做任何事
			if (type !== "collection-item" || event !== "add") return;
			for (const id of ids) {
				const [collectionID, itemID] = String(id).split("-").map(Number);
				if (!collectionID || !itemID) continue;
				if (!this._queue.has(itemID)) this._queue.set(itemID, new Set());
				this._queue.get(itemID).add(collectionID);
			}
			if (!this._timer) {
				// 延后执行，避免阻塞 Notifier.commit 链；同时把一批事件合并成一次事务
				this._timer = setTimeout(() => {
					this._timer = null;
					this.flush();
				}, DEBOUNCE_MS);
			}
		},

		async flush() {
			const batch = this._queue;
			this._queue = new Map();
			if (!batch.size || this._shuttingDown) return;

			const writes = [];
			let failed = 0;

			for (const [itemID, collectionIDs] of batch) {
				if (this._shuttingDown) return;
				try {
					const write = await this.prepareItem(itemID, collectionIDs);
					if (write) writes.push(write);
				}
				catch (e) {
					failed++;
					Zotero.logError(e);
				}
			}

			if (writes.length) {
				try {
					await Zotero.DB.executeTransaction(async () => {
						for (const { item, tags } of writes) {
							for (const name of tags) item.addTag(name, 0);
							await item.save();
						}
					});
				}
				catch (e) {
					failed += writes.length;
					Zotero.logError(e);
				}
			}

			if (failed) {
				this.reportFailure(failed + " 个条目打标签失败，详见错误控制台");
			}
		},

		/* 返回 { item, tags } 或 null（无需写入 / 不该写入） */
		async prepareItem(itemID, collectionIDs) {
			const item = await Zotero.Items.getAsync(itemID);
			if (!item) return null;
			// 附件、笔记不应出现在分类里，但同步或脚本可能产生这种事件
			if (!item.isTopLevelItem()) return null;

			const library = Zotero.Libraries.get(item.libraryID);
			if (!library || !library.editable) return null;

			await item.loadAllData();

			// 延后期间条目可能已被移出分类，写入前重新校验
			const memberOf = new Set(item.getCollections());
			const stillIn = [...collectionIDs].filter(cid => memberOf.has(cid));
			if (!stillIn.length) return null;

			const wanted = new Set();
			for (const cid of stillIn) {
				const collection = Zotero.Collections.get(cid);
				if (collection) this.collectTags(collection, wanted);
			}
			if (!wanted.size) return null;

			// 大小写敏感；已存在的标签完全跳过，绝不调用 addTag
			// （addTag 在同名不同 type 时会覆盖已有标签的 type）
			const existing = new Set(item.getTags().map(t => t.tag));
			const tags = [...wanted].filter(name => !existing.has(name));
			if (!tags.length) return null;

			return { item, tags };
		},

		/* 沿祖先链收集标签：条目直接加入的分类命中所有绑定它的规则；
		 * 祖先分类只命中勾选了"包含子分类"的规则 */
		collectTags(collection, out) {
			let col = collection;
			let isSelf = true;
			let guard = 0;
			while (col && guard++ < 100) {
				const rules = this._byKey.get(col.libraryID + "/" + col.key);
				if (rules) {
					for (const rule of rules) {
						if (!isSelf && !rule.includeSubcollections) continue;
						for (const name of rule.tags) out.add(name);
					}
				}
				if (!col.parentID) break;
				col = Zotero.Collections.get(col.parentID);
				isSelf = false;
			}
		},

		/* Zotero 10 主窗口没有状态栏，也没有通用的瞬时提示 API，
		 * 所以失败只写调试日志（异常本身已由各处 Zotero.logError 记录），不弹窗。 */
		reportFailure(text) {
			Zotero.debug("[Collection Tag] " + text);
		}
	};

	Zotero.CollectionTag = CT;
})();
