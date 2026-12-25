/* Collection Tag — 核心逻辑
 *
 * 配置存储：全部保存在 Zotero 个人库的专用独立笔记中，随 Zotero 自动跨设备同步。
 *   笔记格式：<p>{自定义文件名}</p><p>COLLECTION_TAG_CONFIG_V1:{encoded JSON}</p>
 *   JSON 结构：{ "version": 1, "rules": [ { library, collectionKey, includeSubcollections, tags: [] } ] }
 *
 * 触发：Zotero.Notifier 的 collection-item / add 事件，id 为 "<collectionID>-<itemID>"。
 * 处理：延后 500ms 合并一批事件，串行写入；每 100 条一个事务，写入前重新校验。
 */

(function () {
	const DEFAULT_CONFIG_TITLE = "Collection Tag — Configuration (do not edit or delete)";
	const SYNC_MARKER = "COLLECTION_TAG_CONFIG_V1:";
	const SYNC_VERSION = 1;

	function escapeHTML(str) {
		return String(str)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;");
	}

	function unescapeHTML(str) {
		return String(str)
			.replace(/&quot;/g, "\"")
			.replace(/&#39;/g, "'")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&");
	}

	function normalizeConfigTitle(raw) {
		return String(raw ?? "").replace(/[\r\n]+/g, " ").trim().normalize("NFC");
	}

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
			throw new Error("不支持或损坏的配置笔记");
		}
		const seen = new Set();
		const rules = [];
		let unresolved = 0;
		for (const r of payload.rules) {
			if (!r || typeof r.library !== "string" ||
				!(r.library === "user" || /^group:[1-9]\d*$/.test(r.library)) ||
				typeof r.collectionKey !== "string" || !r.collectionKey ||
				!Array.isArray(r.tags) || r.tags.some(t => typeof t !== "string") ||
				typeof r.includeSubcollections !== "boolean") throw new Error("配置规则格式无效");
			const key = r.library + "/" + r.collectionKey;
			if (seen.has(key)) throw new Error("配置规则中有重复分类");
			seen.add(key);
			const libraryID = localLibrary(r.library);
			if (!libraryID) { unresolved++; continue; }
			const rule = normalizeRule({ ...r, libraryID });
			if (!rule || !rule.tags.length) throw new Error("配置规则缺少有效标签");
			rules.push(rule);
		}
		return { rules, unresolved };
	}

	function noteHTML(payload, title) {
		const heading = normalizeConfigTitle(title) || DEFAULT_CONFIG_TITLE;
		const json = JSON.stringify(payload, null, 2);
		return "<p>" + escapeHTML(heading) + "</p><pre>" +
			SYNC_MARKER + "\n" + escapeHTML(json) + "</pre>";
	}

	function unwrapNoteContainer(html) {
		let s = String(html || "").trim();
		for (let i = 0; i < 3; i++) {
			const next = s.replace(
				/^<div\b[^>]*(?:data-schema-version|class=["'][^"']*zotero-note[^"']*["'])[^>]*>([\s\S]*)<\/div>$/i,
				"$1"
			).trim();
			if (next === s) break;
			s = next;
		}
		return s;
	}

	function parseNoteTitle(html) {
		if (typeof html !== "string") return DEFAULT_CONFIG_TITLE;
		const inner = unwrapNoteContainer(html);
		const match = inner.match(/<(?:p|div|h[1-6])[^>]*>([\s\S]*?)<\/(?:p|div|h[1-6])>/i);
		if (match && !match[1].includes(SYNC_MARKER)) {
			const text = unescapeHTML(match[1].replace(/<[^>]+>/g, "")).trim();
			if (text) return text;
		}
		return DEFAULT_CONFIG_TITLE;
	}

	function parseNote(html) {
		const raw = String(html || "");
		const idx = raw.indexOf(SYNC_MARKER);
		if (idx === -1) throw new Error("配置笔记内容缺失或已被编辑");
		const after = raw.slice(idx + SYNC_MARKER.length);
		// 新版可读 JSON（兼容 Zotero 笔记编辑器插入的 <code>/<br>/实体转义）
		const plain = unescapeHTML(
			after
				.replace(/<br\s*\/?>/gi, "\n")
				.replace(/<\/(?:p|div|pre|code)>/gi, "\n")
				.replace(/<[^>]+>/g, "")
		).trim();
		if (plain.startsWith("{")) {
			let depth = 0;
			let inString = false;
			let escaped = false;
			for (let i = 0; i < plain.length; i++) {
				const ch = plain[i];
				if (inString) {
					if (escaped) escaped = false;
					else if (ch === "\\") escaped = true;
					else if (ch === "\"") inString = false;
				}
				else if (ch === "\"") {
					inString = true;
				}
				else if (ch === "{") {
					depth++;
				}
				else if (ch === "}") {
					depth--;
					if (depth === 0) return JSON.parse(plain.slice(0, i + 1));
				}
			}
			throw new Error("配置笔记 JSON 格式损坏");
		}
		// 兼容旧版 v1.3.0 的 encodeURIComponent 格式
		const legacy = after.match(/^([^<\s]+)/);
		if (!legacy) throw new Error("配置笔记内容缺失或已被编辑");
		return JSON.parse(decodeURIComponent(legacy[1]));
	}
	const DEBOUNCE_MS = 500;
	const SINGLE_EVENT_MS = 20;
	const PREPARE_CHUNK_SIZE = 100;
	const CHUNK_SIZE = 100;
	const MAX_TAG_RETRIES = 2;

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
		_observer: null,
		_observerID: null,
		_shuttingDown: false,
		_flushing: Promise.resolve(),
		_syncChain: Promise.resolve(),
		_syncNoteKey: null,
		_syncNoteID: null,
		_configTitle: DEFAULT_CONFIG_TITLE,
		_syncUnresolved: 0,
		_syncTimer: null,
		onRulesChanged: null,

		init({ id, version, rootURI }) {
			this._shuttingDown = false;
			this.id = id;
			this.version = version;
			this.rootURI = rootURI;
			this._applyRules([]);
			this._syncNoteKey = null;
			this._syncNoteID = null;
			this._configTitle = DEFAULT_CONFIG_TITLE;
			this._syncUnresolved = 0;
			this._observer = {
				notify: (event, type, ids, extraData) => this.notify(event, type, ids, extraData)
			};
			this._observerID = Zotero.Notifier.registerObserver(
				this._observer, ["collection-item", "item", "group"], "collection-tag"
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
			this._observer = null;
			if (this.paneID && typeof Zotero.PreferencePanes.unregister === "function") {
				try {
					Zotero.PreferencePanes.unregister(this.paneID);
				}
				catch (e) {
					Zotero.logError(e);
				}
				this.paneID = null;
			}
		},

		waitForIdle() {
			return Promise.all([
				this._flushing.catch(() => {}),
				this._syncChain.catch(() => {})
			]);
		},

		async registerPane() {
			this.paneID = await Zotero.PreferencePanes.register({
				pluginID: this.id,
				src: this.rootURI + "content/preferences.xhtml",
				scripts: [this.rootURI + "content/preferences.js"],
				stylesheets: [this.rootURI + "content/preferences.css"],
				label: "Collection Tag",
				image: this.rootURI + "content/icons/icon48.png"
			});
		},

		/* ---------- 内存规则索引（唯一正本在 Zotero 配置笔记） ---------- */

		_applyRules(rules) {
			const normalized = (rules || []).map(normalizeRule).filter(Boolean);
			this._rules = normalized;
			this._byKey = new Map();
			for (const rule of normalized) {
				const k = rule.libraryID + "/" + rule.collectionKey;
				if (!this._byKey.has(k)) this._byKey.set(k, []);
				this._byKey.get(k).push(rule);
			}
		},

		getRules() {
			return JSON.parse(JSON.stringify(this._rules));
		},

		getConfigInfo() {
			return {
				title: this._configTitle || DEFAULT_CONFIG_TITLE,
				defaultTitle: DEFAULT_CONFIG_TITLE,
				noteKey: this._syncNoteKey || null,
				noteID: this._syncNoteID || null,
				exists: !!(this._syncNoteKey || this._syncNoteID)
			};
		},

		/* ---------- Zotero 配置笔记存取与同步 ---------- */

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
			search.addCondition("note", "contains", SYNC_MARKER);
			const ids = await search.search();
			const candidates = [];
			for (const id of ids) {
				const note = await Zotero.Items.getAsync(id);
				if (!note || note.deleted || !note.isNote() || !note.isTopLevelItem()) continue;
				candidates.push(note);
			}
			if (!candidates.length) return null;
			// 仅加载正文用于校验和解析，避免无谓的全量数据加载。
			if (typeof Zotero.Items.loadDataTypes === "function") {
				await Zotero.Items.loadDataTypes(candidates, ["note"]);
			}
			else {
				for (const note of candidates) {
					if (typeof note.loadDataType === "function") await note.loadDataType("note");
					else await note.loadAllData();
				}
			}
			const notes = candidates.filter(note => String(note.getNote() || "").includes(SYNC_MARKER));
			if (notes.length > 1) throw new Error("发现多条配置笔记，请先解决 Zotero 同步冲突");
			return notes[0] || null;
		},

		async _createConfigNote(payload, title) {
			const note = new Zotero.Item("note");
			note.libraryID = Zotero.Libraries.userLibraryID;
			note.setNote(noteHTML(payload, title));
			await note.saveTx();
			// 再查一次以发现并发创建的重复笔记并取得规范 ID/key。
			const canonical = await this.findConfigNote();
			if (!canonical) throw new Error("创建配置笔记失败");
			return canonical;
		},

		acceptSyncNote(note) {
			if (!note) {
				if (this._syncNoteKey) {
					this._syncNoteID = null;
					throw new Error("未找到配置笔记，请先完成 Zotero 同步或从回收站恢复");
				}
				this._applyRules([]);
				this._configTitle = DEFAULT_CONFIG_TITLE;
				this._syncNoteKey = null;
				this._syncNoteID = null;
				this._syncUnresolved = 0;
				return;
			}
			const html = note.getNote();
			const payload = parseNote(html);
			const title = parseNoteTitle(html);
			const { rules, unresolved } = decodePayload(payload);
			const beforeRules = JSON.stringify(this._rules);
			const beforeTitle = this._configTitle;
			const beforeKey = this._syncNoteKey;
			const nextRules = JSON.stringify(rules);
			if (beforeRules !== nextRules) this._applyRules(rules);
			this._configTitle = title;
			this._syncNoteKey = note.key;
			this._syncNoteID = note.id;
			this._syncUnresolved = unresolved;
			if (beforeRules !== JSON.stringify(this._rules) || beforeTitle !== title || beforeKey !== note.key) {
				try { this.onRulesChanged?.(); } catch (e) { Zotero.logError(e); }
			}
		},

		scheduleSyncRefresh() {
			if (this._shuttingDown || this._syncTimer !== null) return;
			// Coalesce bursts of Zotero item/group notifications into one config lookup.
			this._syncTimer = setTimeout(() => {
				this._syncTimer = null;
				if (!this._shuttingDown) {
					this.refreshSync().catch(e => Zotero.logError(e));
				}
			}, 100);
		},

		refreshSync() {
			if (this._syncTimer !== null) {
				clearTimeout(this._syncTimer);
				this._syncTimer = null;
			}
			return this.serializeSync(async () => {
				this.acceptSyncNote(await this.findConfigNote());
			});
		},

		saveConfiguredRules(rules, expected) {
			return this.serializeSync(async () => {
				const normalized = rules.map(normalizeRule);
				if (normalized.some(r => !r || !r.tags.length)) throw new Error("规则无效");
				let note = await this.findConfigNote();
				if (!note) {
					if (this._syncNoteKey) throw new Error("未找到配置笔记，请先完成 Zotero 同步或从回收站恢复");
					if (expected !== JSON.stringify(this.getRules())) throw new Error("其他设备已修改配置，请放弃改动并重新编辑");
					if (this._shuttingDown) throw new Error("插件已关闭");
					note = await this._createConfigNote(encodeRules(normalized), this._configTitle);
					this.acceptSyncNote(note);
					return;
				}
				this.acceptSyncNote(note);
				if (this._syncUnresolved) throw new Error("部分群组库尚未同步，暂不能覆盖云端规则");
				if (expected !== JSON.stringify(this.getRules())) throw new Error("其他设备已修改配置，请放弃改动并重新编辑");
				const oldNote = note.getNote();
				const nextNote = noteHTML(encodeRules(normalized), this._configTitle);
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
				this._applyRules(normalized);
			});
		},

		saveConfigTitle(newTitle) {
			return this.serializeSync(async () => {
				const title = normalizeConfigTitle(newTitle);
				if (!title) throw new Error("配置文件名不能为空");
				let note = await this.findConfigNote();
				if (!note) {
					if (this._syncNoteKey) throw new Error("未找到配置笔记，请先完成 Zotero 同步或从回收站恢复");
					if (this._shuttingDown) throw new Error("插件已关闭");
					note = await this._createConfigNote({ version: SYNC_VERSION, rules: [] }, title);
					this.acceptSyncNote(note);
					return title;
				}
				const rawPayload = parseNote(note.getNote());
				this.acceptSyncNote(note);
				const oldNote = note.getNote();
				const nextNote = noteHTML(rawPayload, title);
				if (this._shuttingDown) throw new Error("插件已关闭");
				if (oldNote !== nextNote) {
					note.setNote(nextNote);
					try { await note.saveTx(); }
					catch (e) {
						await note.reload(["primaryData", "note"], true).catch(() => {});
						throw e;
					}
				}
				this._configTitle = title;
				this._syncNoteKey = note.key;
				this._syncNoteID = note.id;
				return title;
			});
		},

		async showConfigNoteInLibrary() {
			const note = await this.findConfigNote();
			if (!note) throw new Error("尚未创建配置笔记，请先保存规则或配置文件名");
			this._syncNoteKey = note.key;
			this._syncNoteID = note.id;
			const pane = Zotero.getActiveZoteroPane?.();
			if (!pane || typeof pane.selectItem !== "function") {
				throw new Error("未找到可用的 Zotero 主窗口");
			}
			const selected = await pane.selectItem(note.id, { inLibraryRoot: true });
			if (selected === false) throw new Error("未能在文库中定位到配置笔记");
			(pane.document?.defaultView || Zotero.getMainWindow?.())?.focus();
			return note.id;
		},

		/* ---------- 触发 ---------- */

		notify(event, type, ids, extraData) {
			if (this._shuttingDown) return;
			if (type === "item" || type === "group") {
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
							// 仅当其他独立笔记正文含配置标记（或尚未加载正文的新增笔记）时复查，避免普通笔记引发无效查询。
							try {
								const body = typeof item.getNote === "function" ? item.getNote() : "";
								if (typeof body === "string" && body.length) return body.includes(SYNC_MARKER);
							}
							catch (_) {
								return event === "add" || event === "modify";
							}
							return event === "add";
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
			this._flushing = run.catch(e => {
				Zotero.logError(e);
				return { updated: 0, failed: 0, total: 0, error: e };
			});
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
			for (let attempt = 0; attempt <= MAX_TAG_RETRIES && !this._shuttingDown; attempt++) {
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
				if (attempt === MAX_TAG_RETRIES) {
					throw new Error("Collection Tag: unable to resolve tag IDs: " + [...missingTags].join(", "));
				}

				// 单事务批量预提交所有新标签定义，避免逐个标签反复开事务，且条目写入回滚时标签 ID 仍有效。
				await Zotero.DB.executeTransaction(async () => {
					for (const name of missingTags) {
						await Zotero.Tags.create(name);
					}
				});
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
			const seen = new Set();
			while (col && !seen.has(col.id)) {
				seen.add(col.id);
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
			if (this._timer) {
				clearTimeout(this._timer);
				this._timer = null;
			}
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
				if (r && r.error) {
					result.failed += this._queue.size;
					this._queue.clear();
					break;
				}
				if (r) {
					result.updated += r.updated || 0;
					result.failed += r.failed || 0;
				}
			}
			return result;
		},

		notifyUser(text) {
			try {
				// Zotero 的非模态提示窗；没有该 API 时退回日志
				if (typeof Zotero.ProgressWindow !== "function") throw new Error("no ProgressWindow");
				const win = new Zotero.ProgressWindow();
				win.changeHeadline("Collection Tag");
				const line = new win.ItemProgress("", text);
				line.setProgress(100);
				line.show();
				win.show();
				win.startCloseTimer(5000);
			}
			catch (e) {
				Zotero.logError(e);
				Zotero.debug("[Collection Tag] " + text);
			}
		}
	};

	Zotero.CollectionTag = CT;
})();
