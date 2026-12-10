/* Collection Tag — 设置面板
 *
 * 面板 DOM 全部在这里用 HTML 元素动态构建（面板容器本身是 XUL vbox）。
 * 规则行：多分类选择（完整路径，群组库带库名，只列可写库）
 *        + "包含子分类"复选框
 *        + 标签多选（可多选已有、可输入新增）
 * 保存：多分类展开为兼容的单分类规则；校验失败在出错行内显示错误。
 */

(function () {
	const XHTML = "http://www.w3.org/1999/xhtml";
	const ROOT_ID = "collection-tag-prefpane";
	const CT = Zotero.CollectionTag;

	let root = null;
	let rowsEl = null;
	let dirtyBadge = null;
	let discardBtn = null;
	let applyBtn = null;
	let statusEl = null;

	let collectionsByRef = new Map();
	let pathLabelCache = null;
	let editableLibraries = [];
	let suggestions = [];   // 库中 type 0 标签 ∪ 所有规则行已配置的标签名
	let suggestionsLoaded = false;
	let suggestionsPromise = null;
	let suggestionsLoadToken = 0;
	let rows = [];
	let dirty = false;
	let leaveConfirmed = false;
	let flashTimer = null;
	let rootObserver = null;
	let guards = null;
	let initGeneration = 0;
	let loadedRules = "";
	let syncBtn = null;
	let busy = false;

	function h(tag, props, children) {
		const el = document.createElementNS(XHTML, tag);
		if (props) {
			for (const [k, v] of Object.entries(props)) {
				if (v === undefined || v === null || v === false) continue;
				if (k == "class") el.className = v;
				else if (k == "text") el.textContent = v;
				else if (k.startsWith("on") && typeof v == "function") el.addEventListener(k.slice(2), v);
				else el.setAttribute(k, v === true ? "" : v);
			}
		}
		for (const c of [].concat(children || [])) {
			if (c === null || c === undefined || c === false) continue;
			el.appendChild(typeof c == "string" ? document.createTextNode(c) : c);
		}
		return el;
	}

	/* ---------- 数据 ---------- */

	function pathLabel(col, library) {
		const cached = pathLabelCache.get(col.id);
		if (cached !== undefined) return cached;
		const chain = [];
		let current = col;
		let guard = 0;
		while (current && !pathLabelCache.has(current.id) && guard++ < 100) {
			chain.push(current);
			current = current.parentID ? Zotero.Collections.get(current.parentID) : null;
		}
		let prefix = current ? (pathLabelCache.get(current.id) || "") : "";
		while (chain.length) {
			const entry = chain.pop();
			prefix = prefix ? prefix + " › " + entry.name : entry.name;
			pathLabelCache.set(entry.id, prefix);
		}
		const label = pathLabelCache.get(col.id) || col.name;
		return library.isGroup ? "[" + library.name + "] " + label : label;
	}

	async function loadData() {
		collectionsByRef = new Map();
		pathLabelCache = new Map();
		editableLibraries = [];
		suggestions = [];
		suggestionsLoaded = false;
		suggestionsPromise = null;
		suggestionsLoadToken++;
		const libraries = Zotero.Libraries.getAll() || [];
		for (const library of libraries) {
			if (!library.editable) continue;
			editableLibraries.push(library);
			let cols = [];
			try {
				// recursive=true：必须包含子分类，否则嵌套分类无法被选中
				cols = Zotero.Collections.getByLibrary(library.id, true, false) || [];
			}
			catch (e) {
				Zotero.logError(e);
			}
			for (const col of cols) {
				const entry = {
					id: col.id,
					key: col.key,
					name: col.name,
					parentID: col.parentID || 0,
					libraryID: library.id,
					label: pathLabel(col, library)
				};
				collectionsByRef.set(library.id + "/" + col.key, entry);
			}
		}
		// Path labels are now materialized in the collection index; release the
		// temporary ancestor cache instead of retaining another O(collections) map.
		pathLabelCache.clear();
		pathLabelCache = null;
	}

	// Load the full tag vocabulary only when the user opens a tag picker.
	// This keeps settings-pane startup independent of library tag count.
	async function ensureSuggestions() {
		if (suggestionsLoaded) return;
		if (suggestionsPromise) return suggestionsPromise;
		const token = suggestionsLoadToken;
		suggestionsPromise = (async () => {
			const names = new Set();
			for (const library of editableLibraries) {
				try {
					const tags = await Zotero.Tags.getAll(library.id, [0]);
					for (const t of tags) names.add(t.tag);
				}
				catch (e) {
					Zotero.logError(e);
				}
			}
			for (const rule of CT.getRules()) {
				for (const name of rule.tags) names.add(name);
			}
			if (token === suggestionsLoadToken) {
				suggestions = [...names].sort((a, b) => a.localeCompare(b));
				suggestionsLoaded = true;
			}
		})().finally(() => {
			if (token === suggestionsLoadToken) suggestionsPromise = null;
		});
		return suggestionsPromise;
	}

	function newEmptyRow() {
		return { collections: [], tags: [], error: "" };
	}

	function collectionRefKey(c) {
		return c.libraryID + "/" + c.collectionKey;
	}

	function rowsFromRules() {
		const rules = CT.getRules();
		loadedRules = JSON.stringify(rules);
		// 只按标签集合合并展示；每个分类独立保留子分类选项。
		const groups = new Map();
		for (const rule of rules) {
			const key = JSON.stringify([...rule.tags].sort());
			if (!groups.has(key)) {
				groups.set(key, { collections: [], tags: [...rule.tags], error: "" });
			}
			groups.get(key).collections.push({ libraryID: rule.libraryID, collectionKey: rule.collectionKey,
				includeSubcollections: !!rule.includeSubcollections });
		}
		const result = [...groups.values()];
		if (!result.length) result.push(newEmptyRow());
		return result;
	}

	/* ---------- 渲染 ---------- */

	function setDirty(value) {
		dirty = !!value;
		if (!dirty) leaveConfirmed = false;
		dirtyBadge.hidden = !dirty;
		discardBtn.disabled = !dirty;
	}

	function setStatus(text) {
		if (flashTimer) {
			clearTimeout(flashTimer);
			flashTimer = null;
		}
		statusEl.textContent = text;
	}

	function flash(text) {
		setStatus(text);
		flashTimer = setTimeout(() => {
			statusEl.textContent = "";
			flashTimer = null;
		}, 2500);
	}

	function renderChips(row) {
		row._chips.textContent = "";
		for (const tag of row.tags) {
			row._chips.appendChild(h("span", { class: "ct-chip" }, [
				h("span", { text: tag }),
				h("button", {
					type: "button",
					class: "ct-chip-x",
					title: "移除",
					text: "×",
					onclick: () => {
						if (busy) return;
						row.tags = row.tags.filter(t => t !== tag);
						row.error = "";
						renderChips(row);
						updateRowError(row);
						setDirty(true);
					}
				})
			]));
		}
	}

	function renderSuggestions(row, query) {
		if (!suggestionsLoaded) {
			row._list.textContent = "正在加载标签…";
			row._list.hidden = false;
			if (!row._suggestionPending) {
				row._suggestionPending = true;
				ensureSuggestions().then(() => {
					if (row._list.isConnected && document.activeElement === row._input) {
						renderSuggestions(row, row._input.value);
					}
				}).catch(e => {
					Zotero.logError(e);
					if (row._list.isConnected) row._list.hidden = true;
				}).finally(() => { row._suggestionPending = false; });
			}
			return;
		}
		const q = String(query || "").trim().toLowerCase();
		const matches = [];
		for (const name of suggestions) {
			if (!q || name.toLowerCase().includes(q)) {
				matches.push(name);
				if (matches.length === 50) break;
			}
		}
		row._list.textContent = "";
		if (!matches.length) {
			row._list.hidden = true;
			return;
		}
		for (const name of matches) {
			const selected = row.tags.includes(name);
			row._list.appendChild(h("div", {
				class: "ct-option" + (selected ? " ct-option-selected" : ""),
				text: name,
				onmousedown: (e) => {
					// mousedown + preventDefault：避免输入框先失焦导致下拉关闭
					e.preventDefault();
					if (busy) return;
					row.tags = selected
						? row.tags.filter(t => t !== name)
						: [...row.tags, name];
					row.error = "";
					renderChips(row);
					updateRowError(row);
					renderSuggestions(row, row._input.value);
					setDirty(true);
				}
			}));
		}
		row._list.hidden = false;
	}

	function updateRowError(row) {
		if (!row._errorEl) return;
		row._errorEl.textContent = row.error || "";
		row._errorEl.hidden = !row.error;
	}

	/* 保留 Zotero 原生树形弹出菜单，但已选分类由独立 chips 展示，
	 * 不依赖嵌套 XUL menuitem 的 selectedItem/label 状态。 */
	function renderCollectionDropdown(row) {
		const menulist = document.createXULElement("menulist");
		menulist.setAttribute("class", "ct-menulist");
		menulist.setAttribute("label", "添加分类…");
		const popup = document.createXULElement("menupopup");
		menulist.appendChild(popup);
		const chips = h("div", { class: "ct-chips ct-collection-chips" });
		const selectedKey = c => collectionRefKey({ libraryID: c.libraryID, collectionKey: c.key });

		function renderSelected() {
			chips.textContent = "";
			if (!row.collections.length) chips.appendChild(h("span", { class: "ct-empty", text: "未选择分类" }));
			for (const ref of row.collections) {
				const found = collectionsByRef.get(collectionRefKey(ref));
				const label = found ? found.label : "⚠ 不可用的分类（" + ref.collectionKey + "）";
				const sub = h("input", { type: "checkbox" });
				sub.checked = !!ref.includeSubcollections;
				sub.addEventListener("change", () => {
					if (busy) { sub.checked = !!ref.includeSubcollections; return; }
					ref.includeSubcollections = sub.checked;
					setDirty(true);
				});
				chips.appendChild(h("div", { class: "ct-collection-entry" }, [
					h("span", { class: "ct-collection-name", title: label, text: label }),
					h("label", { class: "ct-sub", title: "仅对此分类启用子分类继承" }, [sub, "包含子分类"]),
					h("button", { type: "button", class: "ct-chip-x", title: "移除分类", text: "×",
						onclick: () => {
							if (busy) return;
							row.collections = row.collections.filter(c => collectionRefKey(c) !== collectionRefKey(ref));
							row.error = "";
							renderSelected();
							updateRowError(row);
							setDirty(true);
						} })
				]));
			}
			menulist.setAttribute("label", "添加分类…");
		}

		function onPicked(event, collection) {
			if (busy) return;
			const key = selectedKey(collection);
			if (!row.collections.some(c => collectionRefKey(c) === key)) {
				row.collections.push({ libraryID: collection.libraryID, collectionKey: collection.key, includeSubcollections: false });
				row.error = "";
				renderSelected();
				updateRowError(row);
				setDirty(true);
			}
			// 原生 menulist 在 command 后也可能改变 label；独立 chips 不受影响。
			setTimeout(() => menulist.setAttribute("label", "添加分类…"), 0);
		}

		function buildItems() {
			popup.textContent = "";
			for (const library of editableLibraries) {
				if (editableLibraries.length > 1) {
					const header = document.createXULElement("menuitem");
					header.setAttribute("label", library.name);
					header.setAttribute("disabled", "true");
					popup.appendChild(header);
				}
				for (const col of Zotero.Collections.getByLibrary(library.id) || []) {
					Zotero.Utilities.Internal.createMenuForTarget(col, popup, null, onPicked, null);
				}
			}
			if (!popup.childNodes.length) {
				const empty = document.createXULElement("menuitem");
				empty.setAttribute("label", "没有分类");
				empty.setAttribute("disabled", "true");
				popup.appendChild(empty);
			}
		}
		let built = false;
		popup.addEventListener("popupshowing", () => {
			if (built) return;
			built = true;
			buildItems();
		});
		renderSelected();
		return h("div", { class: "ct-dd" }, [chips, menulist]);
	}

	function renderRow(row) {
		const select = renderCollectionDropdown(row);


		const chips = h("div", { class: "ct-chips" });
		const input = h("input", { class: "ct-tag-input", type: "text", placeholder: "添加标签…" });
		const list = h("div", { class: "ct-suggest", hidden: true });

		input.addEventListener("input", () => renderSuggestions(row, input.value));
		input.addEventListener("focus", () => {
			if (row._blurTimer) {
				clearTimeout(row._blurTimer);
				row._blurTimer = null;
			}
			renderSuggestions(row, input.value);
		});
		input.addEventListener("blur", () => {
			row._blurTimer = setTimeout(() => {
				list.hidden = true;
				row._blurTimer = null;
			}, 150);
		});
		input.addEventListener("keydown", (e) => {
			if (e.key == "Enter") {
				e.preventDefault();
				if (busy) return;
				const value = input.value.trim();
				// 大小写敏感：与条目上的去重规则保持一致
				if (value && !row.tags.includes(value)) {
					row.tags = [...row.tags, value];
					row.error = "";
					renderChips(row);
					updateRowError(row);
					setDirty(true);
				}
				input.value = "";
				renderSuggestions(row, "");
			}
			else if (e.key == "Escape") {
				list.hidden = true;
			}
		});

		const removeBtn = h("button", {
			type: "button",
			class: "ct-remove",
			text: "删除",
			onclick: () => {
				if (busy) return;
				rows = rows.filter(r => r !== row);
				renderRows();
				setDirty(true);
			}
		});

		const errorEl = h("div", { class: "ct-error", hidden: true });

		row._chips = chips;
		row._input = input;
		row._list = list;
		row._errorEl = errorEl;
		row._blurTimer = null;

		renderChips(row);
		updateRowError(row);

		return h("div", { class: "ct-row" }, [
			h("div", { class: "ct-row-main" }, [
				select,
				h("div", { class: "ct-tags" }, [chips, input, list]),
				removeBtn
			]),
			errorEl
		]);
	}

	function renderRows() {
		rowsEl.textContent = "";
		if (!rows.length) {
			rowsEl.appendChild(h("div", { class: "ct-empty", text: "还没有规则。点「添加规则」开始。" }));
			return;
		}
		for (const row of rows) rowsEl.appendChild(renderRow(row));
	}

	/* ---------- 保存 / 放弃 / 补打 ---------- */

	async function save() {
		if (busy) return;
		let ok = true;
		const seen = new Set();
		for (const row of rows) {
			const errors = [];
			if (!row.collections.length) errors.push("请选择至少一个分类");
			if (!row.tags.length) errors.push("请至少添加一个标签");
			for (const c of row.collections) {
				const key = collectionRefKey(c);
				if (!(Number(c.libraryID) > 0) || !c.collectionKey) errors.push("分类信息缺失");
				if (seen.has(key)) errors.push("同一分类只能出现在一条规则中");
				seen.add(key);
			}
			row.error = [...new Set(errors)].join("；");
			if (errors.length) ok = false;
		}
		for (const row of rows) updateRowError(row);
		if (!ok) {
			flash("有错误，未保存");
			return;
		}
		busy = true;
		try {
			await CT.saveConfiguredRules(rows.flatMap(r => r.collections.map(c => ({
				libraryID: c.libraryID,
				collectionKey: c.collectionKey,
				includeSubcollections: !!c.includeSubcollections,
				tags: [...r.tags]
			}))), loadedRules);
			rows = rowsFromRules();
			renderRows();
			setDirty(false);
			flash(CT.syncEnabled() ? "已保存，等待 Zotero 数据同步" : "已保存");
		}
		catch (e) {
			Zotero.logError(e);
			setStatus("保存失败：" + e.message);
		}
		finally { busy = false; }
	}

	function updateSyncButton() {
		if (syncBtn) syncBtn.textContent = CT.syncEnabled() ? "关闭配置同步" : "启用配置同步";
	}

	async function toggleSync() {
		if (busy) return;
		if (dirty) { flash("请先保存或放弃改动"); return; }
		busy = true;
		syncBtn.disabled = true;
		try {
			if (CT.syncEnabled()) {
				if (!window.confirm("关闭本设备的配置同步？云端配置笔记和本地规则会保留。")) return;
				await CT.disableSync();
			}
			else {
				if (!window.confirm("请先完成 Zotero 数据同步。启用后个人库中会保存专用配置笔记；若已有云端配置，将以其为准并备份本地规则。仅在首台设备确认没有云端配置后创建。继续？")) return;
				await CT.enableSync(() => window.confirm("本设备尚未找到配置笔记。确认这是首台设备，且已完成 Zotero 同步？若其他设备已启用，请取消并先同步。"));
			}
			rows = rowsFromRules();
			renderRows();
			setDirty(false);
			updateSyncButton();
			flash(CT.syncEnabled() ? "已启用；请运行 Zotero 数据同步" : "本设备已关闭配置同步");
		}
		catch (e) { Zotero.logError(e); setStatus("同步操作失败：" + e.message); }
		finally { busy = false; syncBtn.disabled = false; }
	}

	function discard() {
		if (busy) return;
		if (dirty && !window.confirm("放弃未保存的改动？")) return;
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
	}

	async function applyExisting() {
		if (busy) return;
		if (dirty) {
			flash("请先保存或放弃改动");
			return;
		}
		const confirmed = window.confirm(
			"按当前规则为已有条目补打标签（只增加标签，不删除，也不移除已有标签）。" +
			"条目较多时可能需要一些时间，期间请勿关闭 Zotero。继续吗？"
		);
		if (!confirmed) return;
		busy = true;
		applyBtn.disabled = true;
		setStatus("正在补打标签…");
		try {
			const r = await CT.applyToExisting((done, total) => {
				setStatus("正在补打标签 " + done + "/" + total + "…");
			});
			const parts = [];
			if (r.updated) parts.push(r.updated + " 个条目已更新");
			if (r.failed) parts.push(r.failed + " 个条目失败（详见错误控制台）");
			if (r.scanFailed) parts.push(r.scanFailed + " 个库或分类扫描失败（详见错误控制台）");
			flash(parts.length
				? (r.scanFailed ? "补打部分完成：" : "补打完成：") + parts.join("，")
				: "现有条目的标签都已齐全，无需补打");
		}
		catch (e) {
			Zotero.logError(e);
			flash("补打失败，详见错误控制台");
		}
		finally {
			applyBtn.disabled = false;
			busy = false;
		}
	}

	/* ---------- 未保存改动保护 ---------- */

	function confirmLeave() {
		return window.confirm("有未保存的改动，确定离开吗？");
	}

	function removeGuards() {
		if (!guards) return;
		guards();
		guards = null;
	}

	function installGuards() {
		removeGuards();
		const nav = document.getElementById("prefs-navigation");
		let onSelect = null;
		if (nav && CT.paneID) {
			// 点击导航项只触发 richlistbox 的 select → Zotero_Preferences._handleNavigationSelect()，
			// 不经过 navigateToPane，所以必须在捕获阶段抢在它自己的监听器之前拦截。
			onSelect = (e) => {
				if (e.target !== nav || !dirty) return;
				if (nav.value === CT.paneID) {
					// 回到本面板（含还原选中产生的 select），重置"已确认离开"状态
					leaveConfirmed = false;
					return;
				}
				if (leaveConfirmed) return;
				if (confirmLeave()) {
					leaveConfirmed = true;
					return;
				}
				e.stopImmediatePropagation();
				nav.value = CT.paneID;   // 还原选中
			};
			document.addEventListener("select", onSelect, true);
		}
		// 关闭整个设置窗口：尽力而为，拦不住就靠顶部的未保存标记兜底
		const onBeforeUnload = (e) => {
			if (!dirty) return;
			e.preventDefault();
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		guards = () => {
			if (onSelect) document.removeEventListener("select", onSelect, true);
			window.removeEventListener("beforeunload", onBeforeUnload);
		};
	}

	/* ---------- 初始化 ---------- */

	async function init(paneRoot) {
		const generation = ++initGeneration;
		if (rootObserver) {
			rootObserver.disconnect();
			rootObserver = null;
		}
		removeGuards();
		root = paneRoot;
		root.textContent = "";

		dirtyBadge = h("span", { class: "ct-dirty", hidden: true, text: "有未保存的改动" });
		discardBtn = h("button", { type: "button", text: "放弃改动", onclick: discard, disabled: true });
		statusEl = h("span", { class: "ct-status" });
		rowsEl = h("div", { class: "ct-rows" });

		const addBtn = h("button", {
			type: "button",
			text: "添加规则",
			disabled: true,
			onclick: () => {
				if (busy) return;
				rows.push(newEmptyRow());
				renderRows();
				setDirty(true);
			}
		});
		applyBtn = h("button", {
			type: "button",
			text: "应用到现有条目",
			title: "按当前规则为已有条目补打标签（只增加标签）",
			disabled: true,
			onclick: applyExisting
		});
		const saveBtn = h("button", { type: "button", text: "保存", onclick: save, disabled: true });
		syncBtn = h("button", { type: "button", onclick: toggleSync, disabled: true });
		updateSyncButton();

		const parts = [
			h("div", { class: "ct-head" }, [
				h("div", { class: "ct-title", text: "Collection Tag" }),
				dirtyBadge
			]),
			h("div", { class: "ct-desc", text: "条目被加入下列分类时，自动打上对应的标签。" })
		];
		if (CT._corruptBackup) {
			parts.push(h("div", {
				class: "ct-error",
				text: "规则配置读取失败，已按空规则处理；原始内容已备份到 collectionTag.rules.corrupt"
			}));
		}
		parts.push(rowsEl);
		parts.push(h("div", { class: "ct-actions" }, [
			addBtn,
			applyBtn,
			syncBtn,
			h("span", { class: "ct-spacer" }),
			statusEl,
			discardBtn,
			saveBtn
		]));
		root.appendChild(h("div", { class: "ct-pane" }, parts));

		try {
			await CT.refreshSync().catch(e => { Zotero.logError(e); setStatus("同步配置读取失败：" + e.message); });
			await loadData();
		}
		catch (e) {
			Zotero.logError(e);
		}
		if (generation !== initGeneration || root !== paneRoot) return;
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
		installGuards();
		addBtn.disabled = false;
		applyBtn.disabled = false;
		saveBtn.disabled = false;
		syncBtn.disabled = false;
		// 有远端更新时不覆盖未保存的草稿；下次保存会检测版本冲突。
		const onRulesChanged = () => {
			if (generation !== initGeneration || !root.isConnected) return;
			if (busy || dirty) { setStatus("配置已变化；如保存提示冲突，请放弃改动后重试"); return; }
			rows = rowsFromRules();
			renderRows();
			setDirty(false);
			setStatus("已接收同步配置");
		};
		CT.onRulesChanged = onRulesChanged;
	}

	function waitForRoot() {
		const existing = document.getElementById(ROOT_ID);
		if (existing) {
			init(existing);
			return;
		}
		rootObserver = new MutationObserver(() => {
			const el = document.getElementById(ROOT_ID);
			if (el) {
				rootObserver.disconnect();
				rootObserver = null;
				init(el);
			}
		});
		rootObserver.observe(document, { childList: true, subtree: true });
	}

	waitForRoot();
})();
