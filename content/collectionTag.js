/* Collection Tag — 核心逻辑
 *
 * 本地缓存：collectionTag.rules；可选通过个人库专用笔记同步。
 *   { "version": 1, "rules": [ { libraryID, collectionKey, includeSubcollections, tags: [] } ] }
 *
 * 触发：Zotero.Notifier 的 collection-item / add 事件，id 为 "<collectionID>-<itemID>"。
 * 处理：延后 500ms 合并一批事件，串行写入；每 100 条一个事务，写入前重新校验。
 */

(function () {
	const PREF_RULES = "collectionTag.rules";
	const PREF_CORRUPT = "collectionTag.rules.corrupt";
	const RULES_VERSION = 1;
	const PREF_SYNC = "collectionTag.syncEnabled";
	const PREF_SYNC_BACKUP = "collectionTag.rules.beforeSync";
	const SYNC_TAG = "Collection Tag · Configuration";
	const SYNC_MARKER = "COLLECTION_TAG_CONFIG_V1:";
	const SYNC_VERSION = 1;

	// groupID 是跨设备稳定的 ID；libraryID 是每个本地数据库分配的 ID。
	function stableLibrary(libraryID) {
		if (libraryID === Zotero.Libraries.userLibraryID) return "user";
		return "group:" + Zotero.Groups.getGroupIDFromLibraryID(libraryID);
	}

	function localLibrary(ref) {
		if (ref === "user") return Zotero.Libraries.userLibraryID;
		if (/^group:[1-9]\d*$/.test(ref)) return Zotero.Groups.getLibraryIDFromGroupID(Number(ref.slice(6))) || null;
		return null;
	}

	function encodeRules(rules) {
		return { version: SYNC_VERSION, rules: rules.map(r => ({
			library: stableLibrary(r.libraryID), collectionKey: r.collectionKey,
			includeSubcollections: r.includeSubcollections, tags: [...r.tags]
		})) };
	}

	function decodePayload(payload) {
		if (!payload || payload.version !== SYNC_VERSION || !Array.isArray(payload.rules)) {
			throw new Error("不支持或损坏的同步配置");
		}
		const seen = new Set();
		const rules = [];
		let unresolved = 0;
		for (const r of payload.rules) {
			if (!r || typeof r.library !== "string" ||
				!(r.library === "user" || /^group:[1-9]\d*$/.test(r.library)) ||
				typeof r.collectionKey !== "string" || !r.collectionKey ||
				!Array.isArray(r.tags) || r.tags.some(t => typeof t !== "string") ||
				typeof r.includeSubcollections !== "boolean") throw new Error("同步规则格式无效");
			const key = r.library + "/" + r.collectionKey;
			if (seen.has(key)) throw new Error("同步规则中有重复分类");
			seen.add(key);
			const libraryID = localLibrary(r.library);
			if (!libraryID) { unresolved++; continue; }
			const rule = normalizeRule({ ...r, libraryID });
			if (!rule || !rule.tags.length) throw new Error("同步规则缺少有效标签");
			rules.push(rule);
		}
		return { rules, unresolved };
	}

	function noteHTML(payload) {
		return "<p>Collection Tag — Configuration (do not edit or delete)</p><p>" +
			SYNC_MARKER + encodeURIComponent(JSON.stringify(payload)) + "</p>";
	}

	function parseNote(html) {
		const match = html.match(/COLLECTION_TAG_CONFIG_V1:([^<\s]+)/);
		if (!match) throw new Error("配置笔记内容缺失或已被编辑");
		return JSON.parse(decodeURIComponent(match[1]));
	}
	const DEBOUNCE_MS = 500;
	const SINGLE_EVENT_MS = 20;
	const PREPARE_CHUNK_SIZE = 100;
	const CHUNK_SIZE = 100;

	function normalizeRule(r) {
		if (!r || typeof r.collectionKey !== "string" || !r.collectionKey) return null;
		if (!(Number(r.libraryID) > 0)) return null;
		const tags = Array.isArray(r.tags)
			? r.tags.map(t => String(t).trim().normalize("NFC")).filter(Boolean)
			: [];
		return {
			libraryID: Number(r.libraryID),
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
		paneID: null,

		_rules: [],
		_byKey: new Map(),      // "<libraryID>/<collectionKey>" -> rule[]
		_queue: new Map(),      // itemID -> Set(collectionID)
		_timer: null,
		_observerID: null,
		_shuttingDown: false,
		_flushing: Promise.resolve(),
		_corruptBackup: null,
		_syncChain: Promise.resolve(),
		_syncNoteKey: null,
		_syncUnresolved: 0,
		_syncTimer: null,
		onRulesChanged: null,

		init({ id, version, rootURI }) {
			this.id = id;
			this.version = version;
			this.rootURI = rootURI;
			this.reloadRules();
			this._observer = {
				notify: (event, type, ids, extraData) => this.notify(event, type, ids, extraData)
			};
			this._observerID = Zotero.Notifier.registerObserver(
				this._observer, ["collection-item", "item", "item-tag", "group"], "collection-tag"
			);
			this.refreshSync().catch(e => Zotero.logError(e));
		},

		shutdown() {
			this._shuttingDown = true;
			this.onRulesChanged = null;
			if (this._timer) {
				clearTimeout(this._timer);
				this._timer = null;
			}
			this._queue.clear();
			if (this._syncTimer !== null) {
				clearTimeout(this._syncTimer);
				this._syncTimer = null;
			}
			if (this._observerID) {
				Zotero.Notifier.unregisterObserver(this._observerID);
				this._observerID = null;
			}
			if (this.paneID && typeof Zotero.PreferencePanes.unregister == "function") {
				try {
					Zotero.PreferencePanes.unregister(this.paneID);
				}
				catch (e) {
					Zotero.logError(e);
				}
				this.paneID = null;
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
			let rules = null;
			try {
				const raw = Zotero.Prefs.get(PREF_RULES);
				if (!raw) rules = [];
				else {
					const parsed = JSON.parse(raw);
					if (parsed && Array.isArray(parsed.rules)) {
						const normalized = parsed.rules.map(normalizeRule);
						if (normalized.some(rule => !rule)) {
							throw new Error("Collection Tag: invalid rule");
						}
						rules = normalized;
					}
				}
			}
			catch (e) {
				Zotero.logError(e);
			}
			if (Array.isArray(rules)) {
				this._corruptBackup = null;
			}
			else {
				// 配置损坏：先把原文挪到备份 pref，防止下次保存时永久丢失
				let raw = null;
				try {
					raw = Zotero.Prefs.get(PREF_RULES);
					if (raw) Zotero.Prefs.set(PREF_CORRUPT, raw);
				}
				catch (e) {
					Zotero.logError(e);
				}
				this._corruptBackup = raw;
				rules = [];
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
			// 写入失败要抛给面板显示，不能静默让用户以为已保存
			Zotero.Prefs.set(PREF_RULES, JSON.stringify(payload));
			this.reloadRules();
		},

		/* ---------- 配置同步 ---------- */

		syncEnabled() {
			return Zotero.Prefs.get(PREF_SYNC) === true;
		},

		serializeSync(fn) {
			const run = this._syncChain.then(() => {
				if (this._shuttingDown) throw new Error("插件已关闭");
				return fn();
			});
			this._syncChain = run.catch(() => {});
			return run;
		},

		async findConfigNote() {
			const search = new Zotero.Search();
			search.libraryID = Zotero.Libraries.userLibraryID;
			search.addCondition("itemType", "is", "note");
			search.addCondition("tag", "is", SYNC_TAG);
			const ids = await search.search();
			const notes = [];
			for (const id of ids) {
				const note = await Zotero.Items.getAsync(id);
				if (!note || note.deleted || !note.isNote() || !note.isTopLevelItem()) continue;
				notes.push(note);
			}
			if (notes.length > 1) throw new Error("发现多条配置笔记，请先解决 Zotero 同步冲突");
			const note = notes[0] || null;
			if (note) {
				// The sync payload is stored in the note body; loading unrelated item data is unnecessary.
				if (typeof Zotero.Items.loadDataTypes === "function") {
					await Zotero.Items.loadDataTypes([note], ["note"]);
				}
				else if (typeof note.loadDataType === "function") {
					await note.loadDataType("note");
				}
				else {
					await note.loadAllData();
				}
			}
			return note;
		},

		acceptSyncNote(note) {
			if (!note) throw new Error("未找到配置笔记，请先完成 Zotero 同步或从回收站恢复");
			const payload = parseNote(note.getNote());
			const { rules, unresolved } = decodePayload(payload);
			const before = JSON.stringify(this._rules);
			const next = JSON.stringify(rules);
			// Avoid preference writes and index rebuilds when a notifier fires but the
			// remote payload is unchanged. A valid remote payload also clears the UI warning.
			if (before !== next || this._corruptBackup !== null) this.saveRules(rules);
			else this._corruptBackup = null;
			this._syncNoteKey = note.key;
			this._syncUnresolved = unresolved;
			if (before !== JSON.stringify(this._rules)) {
				try { this.onRulesChanged?.(); } catch (e) { Zotero.logError(e); }
			}
		},

		scheduleSyncRefresh() {
			if (this._shuttingDown || !this.syncEnabled() || this._syncTimer !== null) return;
			// Coalesce bursts of Zotero item/group notifications into one config lookup.
			this._syncTimer = setTimeout(() => {
				this._syncTimer = null;
				if (!this._shuttingDown && this.syncEnabled()) {
					this.refreshSync().catch(e => Zotero.logError(e));
				}
			}, 100);
		},

		refreshSync() {
			if (this._syncTimer !== null) {
				clearTimeout(this._syncTimer);
				this._syncTimer = null;
			}
			if (!this.syncEnabled()) return Promise.resolve();
			return this.serializeSync(async () => {
				if (!this.syncEnabled()) return;
				this.acceptSyncNote(await this.findConfigNote());
			});
		},

		enableSync(confirmCreate) {
			return this.serializeSync(async () => {
				if (this.syncEnabled()) return;
				const current = this.getRules();
				let note = await this.findConfigNote();
				if (!note) {
					if (!confirmCreate()) throw new Error("未启用：请先同步已有配置");
					note = new Zotero.Item("note");
					note.libraryID = Zotero.Libraries.userLibraryID;
					note.setNote(noteHTML(encodeRules(current)));
					note.addTag(SYNC_TAG, 0);
					await note.saveTx();
					// 再检查是否存在并发创建的第二条笔记。
					note = await this.findConfigNote();
				}
				// 先校验再覆盖；旧配置仍保存在本地备份 pref 中。
				decodePayload(parseNote(note.getNote()));
				Zotero.Prefs.set(PREF_SYNC_BACKUP, JSON.stringify({ version: RULES_VERSION, rules: current }));
				this.acceptSyncNote(note);
				Zotero.Prefs.set(PREF_SYNC, true);
			});
		},

		disableSync() {
			return this.serializeSync(async () => {
				Zotero.Prefs.set(PREF_SYNC, false);
				this._syncNoteKey = null;
				this._syncUnresolved = 0;
			});
		},

		saveConfiguredRules(rules, expected) {
			return this.serializeSync(async () => {
				const normalized = rules.map(normalizeRule);
				if (normalized.some(r => !r || !r.tags.length)) throw new Error("规则无效");
				if (!this.syncEnabled()) {
					if (expected !== JSON.stringify(this.getRules())) throw new Error("配置已变化，请重新打开面板");
					this.saveRules(normalized);
					return;
				}
				const note = await this.findConfigNote();
				this.acceptSyncNote(note);
				if (this._syncUnresolved) throw new Error("部分群组库尚未同步，暂不能覆盖云端规则");
				if (expected !== JSON.stringify(this.getRules())) throw new Error("其他设备已修改配置，请放弃改动并重新编辑");
				const oldNote = note.getNote();
				const nextNote = noteHTML(encodeRules(normalized));
				if (this._shuttingDown) throw new Error("插件已关闭");
				if (oldNote !== nextNote) {
					note.setNote(nextNote);
					try { await note.saveTx(); }
					catch (e) {
						// 保存失败时恢复缓存中的旧内容，不把未保存的配置当成已同步。
						await note.reload(["primaryData", "note"], true).catch(() => {});
						throw e;
					}
				}
				this.saveRules(normalized);
			});
		},

		/* ---------- 触发 ---------- */

		notify(event, type, ids, extraData) {
			if (this._shuttingDown) return;
			if ((type === "item" || type === "item-tag" || type === "group") && this.syncEnabled()) {
				if (type === "item-tag") {
					// Marker addition/removal can introduce a second config note or invalidate the current one.
					const markerID = Zotero.Tags.getID(SYNC_TAG);
					if ((ids || []).some(id => {
						const data = extraData?.[id];
						return data?.tag === SYNC_TAG || (markerID && Number(String(id).split("-")[1]) === markerID);
					})) this.scheduleSyncRefresh();
					return;
				}
				// Group changes can resolve previously unavailable group-library rules.
				let relevant = type === "group";
				if (!relevant) {
					const userLibraryID = Zotero.Libraries.userLibraryID;
					relevant = (ids || []).some(id => {
						const ref = Zotero.Items.getLibraryAndKeyFromID?.(id);
						// Once identified, only the dedicated config note can change the payload.
						if (this._syncNoteKey && ref?.libraryID === userLibraryID && ref.key === this._syncNoteKey) return true;
						if (ref && ref.libraryID !== userLibraryID) return false;
						const item = Zotero.Items.get(id);
						if (item) {
							if (item.libraryID !== userLibraryID) return false;
							if (!item.isNote() || !item.isTopLevelItem()) return false;
							if (!this._syncNoteKey || item.key === this._syncNoteKey) return true;
							// Unknown/unloaded tag state must not hide a newly synced duplicate.
							if (typeof item.hasTag !== "function") return event === "add";
							try { return item.hasTag(SYNC_TAG); } catch (_) { return true; }
						}
						// Before the first successful lookup, or when a deleted object has
						// left the cache, retain the conservative deletion refresh.
						return (event === "delete" && !ref) || event === "add";
					});
				}
				if (relevant) this.scheduleSyncRefresh();
				return;
			}
			// 只关心"加入分类"；移出分类不做任何事
			if (type !== "collection-item" || event !== "add") return;
			for (const id of ids) {
				const [collectionID, itemID] = String(id).split("-").map(Number);
				if (!collectionID || !itemID) continue;
				this.enqueue(itemID, collectionID);
			}
			if (!this._timer && this._queue.size) {
				// Single-item latency is bounded separately; bulk notifications retain coalescing.
				this._timer = setTimeout(() => {
					this._timer = null;
					this.flush();
				}, this._queue.size === 1 ? SINGLE_EVENT_MS : DEBOUNCE_MS);
			}
		},

		enqueue(itemID, collectionID) {
			if (!this._queue.has(itemID)) this._queue.set(itemID, new Set());
			this._queue.get(itemID).add(collectionID);
		},

		/* Wait until both the serialized sync chain and any debounced refresh are drained. */
		async waitForSync() {
			while (!this._shuttingDown) {
				if (this._syncTimer !== null) {
					await this.refreshSync();
					continue;
				}
				const pending = this._syncChain;
				await pending;
				if (pending === this._syncChain && this._syncTimer === null) return;
			}
		},

		/* 串行化：上一个 flush 没跑完时，新事件只排队，不再开一条写入链 */
		flush(onProgress) {
			const run = this._flushing.then(async () => {
				// Do not evaluate a batch against rules while a config refresh is pending.
				await this.waitForSync();
				return this._runFlush(onProgress);
			});
			this._flushing = run.catch(e => Zotero.logError(e));
			return this._flushing;
		},

		async _runFlush(onProgress) {
			const batch = this._queue;
			this._queue = new Map();
			const result = { updated: 0, failed: 0, total: batch.size };
			if (!batch.size || this._shuttingDown) return result;

			// Keep peak temporary data bounded, even when importing a very large library.
			const writes = [];
			let pending = new Map();
			for (const [itemID, collectionIDs] of batch) {
				if (this._shuttingDown) return result;
				pending.set(itemID, collectionIDs);
				if (pending.size >= PREPARE_CHUNK_SIZE) {
					writes.push(...await this.prepareBatch(pending, result));
					pending = new Map();
				}
			}
			if (pending.size) writes.push(...await this.prepareBatch(pending, result));
			if (this._shuttingDown) return result;

			for (let i = 0; i < writes.length && !this._shuttingDown; i += CHUNK_SIZE) {
				const chunk = writes.slice(i, i + CHUNK_SIZE);
				try {
					result.updated += await this.writeChunk(chunk);
				}
				catch (e) {
					// 分块后失败只影响这一块，不会让整批回滚
					result.failed += chunk.length;
					Zotero.logError(e);
				}
				if (onProgress) {
					try {
						onProgress(Math.min(i + CHUNK_SIZE, writes.length), writes.length);
					}
					catch (e) {
						Zotero.logError(e);
					}
				}
				// 让出执行权，Zotero 自己的数据库操作有机会插队
				await new Promise(resolve => setTimeout(resolve, 0));
			}

			if (result.failed) {
				this.notifyUser(result.failed + " 个条目打标签失败，详见错误控制台");
			}
			return result;
		},

		async writeChunk(chunk) {
			while (!this._shuttingDown) {
				const missingTags = new Set();
				const changedItems = [];
				const saved = await Zotero.DB.executeTransaction(async () => {
					const updates = chunk.map(write => ({
						...write,
						tags: this.tagsFor(write.item, write.collectionIDs)
					}));
					for (const { tags } of updates) {
						for (const name of tags) {
							if (!Zotero.Tags.getID(name)) missingTags.add(name);
						}
					}
					if (missingTags.size) return 0;

					let updated = 0;
					for (const { item, collectionIDs, tags: planned } of updates) {
						if (this._shuttingDown) break;
						// Recheck membership/rules inside the transaction; only write names
						// whose tag definitions were verified before any item was changed.
						const plannedSet = new Set(planned);
						const existingTags = item.getTags();
						const tags = this.tagsFor(item, collectionIDs, existingTags).filter(name => plannedSet.has(name));
						if (!tags.length) continue;
						changedItems.push(item);
						// One immutable tag-array update replaces N addTag() calls. Existing
						// tag objects/types are retained exactly; only absent names are added.
						item.setTags([
							...existingTags,
							...tags.map(tag => ({ tag, type: 0 }))
						]);
						await item.save();
						updated++;
					}
					return updated;
				}, {
					onRollback: async () => {
						for (const item of changedItems) {
							try {
								// 清除待保存的标签，并从数据库恢复已回滚条目的缓存。
								item._clearChanged("tags");
								await item.reload(["primaryData", "tags"], true);
							}
							catch (e) {
								Zotero.logError(e);
							}
						}
					}
				});
				if (!missingTags.size) return saved;

				// 先提交新标签的定义。条目写入回滚时，Zotero 缓存里的标签 ID 仍然有效。
				for (const name of missingTags) {
					if (this._shuttingDown) return 0;
					await Zotero.DB.executeTransaction(() => Zotero.Tags.create(name));
				}
			}
			return 0;
		},

		/* 是否存在可能命中规则的事件分类；无需读取文献对象即可判定。 */
		hasApplicableRules(collectionIDs) {
			const wanted = new Set();
			for (const cid of collectionIDs) {
				const collection = Zotero.Collections.get(cid);
				if (collection && !collection.deleted) this.collectTags(collection, wanted);
			}
			return wanted.size > 0;
		},

		/* 仅加载打标签真正需要的 collections/tags 数据类型。 */
		async loadRequiredData(items) {
			if (!items.length) return new Map();
			try {
				if (typeof Zotero.Items.loadDataTypes === "function") {
					await Zotero.Items.loadDataTypes(items, ["collections", "tags"]);
				}
				else {
					for (const item of items) {
						await item.loadDataType("collections");
						await item.loadDataType("tags");
					}
				}
				return new Map();
			}
			catch (bulkError) {
				// A library-specific bulk-load failure must not discard otherwise valid
				// items. Retry only still-unloaded types per object and report true failures.
				const failures = new Map();
				for (const item of items) {
					try {
						if (!item._loaded?.collections) await item.loadDataType("collections");
						if (!item._loaded?.tags) await item.loadDataType("tags");
					}
					catch (e) {
						failures.set(item.id, e);
						Zotero.logError(e);
					}
				}
				if (!failures.size) Zotero.debug("Collection Tag: recovered from a bulk data-load failure", 2);
				return failures;
			}
		},

		/* Prepare a complete event batch with one object fetch and at most two
		 * data-type queries per library, rather than full-loading every item. */
		async prepareBatch(batch, result) {
			const candidates = [];
			for (const [itemID, collectionIDs] of batch) {
				if (this._shuttingDown) return [];
				if (this.hasApplicableRules(collectionIDs)) candidates.push({ itemID, collectionIDs });
			}
			if (!candidates.length) return [];

			try {
				// getAsync populates Zotero's object cache; subsequent get() calls are O(1).
				await Zotero.Items.getAsync(candidates.map(x => x.itemID));
			}
			catch (e) {
				// Preserve per-item error isolation if Zotero's batched primary-data load fails.
				const writes = [];
				for (const candidate of candidates) {
					if (this._shuttingDown) break;
					try {
						const write = await this.prepareItem(candidate.itemID, candidate.collectionIDs);
						if (write) writes.push(write);
					}
					catch (itemError) {
						result.failed++;
						Zotero.logError(itemError);
					}
				}
				return writes;
			}

			let eligibleCount = 0;
			for (const candidate of candidates) {
				const item = Zotero.Items.get(candidate.itemID);
				if (!item) continue;
				try {
					// Attachments and notes are not valid collection-tag targets.
					if (!item.isTopLevelItem()) continue;
					const library = Zotero.Libraries.get(item.libraryID);
					if (!library || !library.editable) continue;
					candidate.item = item;
					candidates[eligibleCount++] = candidate;
				}
				catch (e) {
					result.failed++;
					Zotero.logError(e);
				}
			}
			candidates.length = eligibleCount;
			if (!candidates.length) return [];

			const failures = await this.loadRequiredData(candidates.map(x => x.item));
			let writeCount = 0;
			for (const entry of candidates) {
				if (failures.has(entry.itemID)) {
					result.failed++;
					continue;
				}
				try {
					// This is only an early filter; writeChunk rechecks inside its transaction.
					if (this.tagsFor(entry.item, entry.collectionIDs).length) {
						candidates[writeCount++] = { item: entry.item, collectionIDs: entry.collectionIDs };
					}
				}
				catch (e) {
					result.failed++;
					Zotero.logError(e);
				}
			}
			candidates.length = writeCount;
			return candidates;
		},

		/* 单条兼容入口；批处理正常路径使用 prepareBatch。 */
		async prepareItem(itemID, collectionIDs) {
			if (!this.hasApplicableRules(collectionIDs)) return null;
			const item = await Zotero.Items.getAsync(itemID);
			if (!item) return null;
			if (!item.isTopLevelItem()) return null;
			const library = Zotero.Libraries.get(item.libraryID);
			if (!library || !library.editable) return null;
			const failures = await this.loadRequiredData([item]);
			if (failures.has(itemID)) throw failures.get(itemID);
			return this.tagsFor(item, collectionIDs).length ? { item, collectionIDs } : null;
		},

		/* 同步计算：条目当前仍属于 collectionIDs 中的分类时，沿祖先链收集要补的标签 */
		tagsFor(item, collectionIDs, existingTags) {
			if (item.deleted || !item.isTopLevelItem()) return [];
			if (!Zotero.Libraries.get(item.libraryID)?.editable) return [];
			const memberOf = new Set(item.getCollections());
			const wanted = new Set();
			for (const cid of collectionIDs) {
				if (!memberOf.has(cid)) continue;
				const collection = Zotero.Collections.get(cid);
				if (collection && !collection.deleted) this.collectTags(collection, wanted);
			}
			if (!wanted.size) return [];
			// 大小写敏感；已存在的标签完全跳过，绝不调用 addTag
			// （addTag 在同名不同 type 时会覆盖已有标签的 type）
			const existing = new Set((existingTags || item.getTags()).map(t => t.tag));
			return [...wanted].filter(name => !existing.has(name));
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
			return out;
		},

		/* 把现有规则补打到已有条目：只走上面的同一套判定，只增不删。
		 * 不逐库全表扫描，只遍历"条目直接放进来就会得到标签"的分类。 */
		async applyToExisting(onProgress) {
			if (this._shuttingDown) return { updated: 0, failed: 0, scanFailed: 0 };
			let scanFailed = 0;
			const libraryIDs = [...new Set(this._rules.map(r => r.libraryID))];
			for (const libraryID of libraryIDs) {
				const library = Zotero.Libraries.get(libraryID);
				if (!library || !library.editable) continue;
				// Resolve only configured collection keys. Expand descendants only for
				// rules that explicitly opt in; de-duplicate overlapping rule subtrees.
				const targetCollectionIDs = new Set();
				for (const rule of this._rules) {
					if (rule.libraryID !== libraryID) continue;
					try {
						const collectionID = Zotero.Collections.getIDFromLibraryAndKey(libraryID, rule.collectionKey);
						const collection = collectionID && Zotero.Collections.get(collectionID);
						if (!collection || collection.deleted) continue;
						targetCollectionIDs.add(collection.id);
						if (rule.includeSubcollections) {
							for (const child of collection.getDescendents(false, "collection", false)) {
								targetCollectionIDs.add(child.id);
							}
						}
					}
					catch (e) {
						scanFailed++;
						Zotero.logError(e);
					}
				}
				for (const collectionID of targetCollectionIDs) {
					if (this._shuttingDown) break;
					const collection = Zotero.Collections.get(collectionID);
					if (!collection) continue;
					try {
						for (const item of await collection.getChildItems(false, false) || []) {
							this.enqueue(item.id, collection.id);
						}
					}
					catch (e) {
						scanFailed++;
						Zotero.logError(e);
					}
				}
			}
			const result = { updated: 0, failed: 0, scanFailed };
			while (this._queue.size && !this._shuttingDown) {
				const r = await this.flush(onProgress);
				result.updated += r.updated;
				result.failed += r.failed;
			}
			return result;
		},

		notifyUser(text) {
			try {
				// Zotero 的非模态提示窗；没有该 API 时退回日志
				if (typeof Zotero.ProgressWindow != "function") throw new Error("no ProgressWindow");
				const win = new Zotero.ProgressWindow();
				win.changeHeadline("Collection Tag");
				const line = new win.ItemProgress("", text);
				line.setProgress(100);
				line.show();
				win.show();
				win.startCloseTimer(5000);
			}
			catch (e) {
				Zotero.debug("[Collection Tag] " + text);
			}
		}
	};

	Zotero.CollectionTag = CT;
})();
