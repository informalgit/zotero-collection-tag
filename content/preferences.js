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
	let rowCountEl = null;
	let dirtyBadge = null;
	let discardBtn = null;
	let applyBtn = null;
	let statusEl = null;
	let configNameInput = null;
	let saveConfigNameBtn = null;
	let showInLibBtn = null;
	let configHintEl = null;
	let loadedConfigTitle = "";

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
	let unloadHandler = null;
	let activeOnRulesChanged = null;
	let initGeneration = 0;
	let loadedRules = "";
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

	function updateRowCount() {
		rowCountEl.textContent = rows.length + " 组";
	}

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
					title: "移除标签",
					"aria-label": "移除标签 " + tag,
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

	function normalizeTagName(raw) {
		return String(raw || "").trim().normalize("NFC");
	}

	function clearRowTimer(row) {
		if (row && row._blurTimer) {
			clearTimeout(row._blurTimer);
			row._blurTimer = null;
		}
	}

	function disposeRow(row) {
		clearRowTimer(row);
		if (row && row._el && row._el.parentNode) {
			row._el.parentNode.removeChild(row._el);
		}
	}

	function disposeAllRows() {
		for (const row of rows) clearRowTimer(row);
	}

	function updateActiveOption(row) {
		if (!row._list) return;
		const children = row._list.children;
		for (let i = 0; i < children.length; i++) {
			children[i].classList.toggle("ct-option-active", i === row._activeIdx);
		}
		if (row._activeIdx >= 0 && children[row._activeIdx]) {
			children[row._activeIdx].scrollIntoView({ block: "nearest" });
		}
	}

	function addTagToRow(row, rawValue) {
		const value = normalizeTagName(rawValue);
		if (!value) return false;
		// 大小写敏感：与条目上的去重规则保持一致
		if (!row.tags.includes(value)) {
			row.tags = [...row.tags, value];
			row.error = "";
			renderChips(row);
			updateRowError(row);
			return true;
		}
		return false;
	}

	function renderSuggestions(row, query) {
		if (!suggestionsLoaded) {
			row._list.textContent = "正在加载标签…";
			row._list.hidden = false;
			row._matches = [];
			row._activeIdx = -1;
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
		row._matches = matches;
		if (typeof row._activeIdx !== "number" || row._activeIdx >= matches.length) row._activeIdx = -1;
		row._list.textContent = "";
		if (!matches.length) {
			row._list.hidden = true;
			return;
		}
		for (let idx = 0; idx < matches.length; idx++) {
			const name = matches[idx];
			const selected = row.tags.includes(name);
			const active = idx === row._activeIdx;
			row._list.appendChild(h("div", {
				class: "ct-option"
					+ (selected ? " ct-option-selected" : "")
					+ (active ? " ct-option-active" : ""),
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
		menulist.setAttribute("aria-label", "添加触发分类");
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
				const sub = h("input", { type: "checkbox", "aria-label": "包含 " + label + " 的子分类" });
				sub.checked = !!ref.includeSubcollections;
				sub.addEventListener("change", () => {
					if (busy) { sub.checked = !!ref.includeSubcollections; return; }
					ref.includeSubcollections = sub.checked;
					setDirty(true);
				});
				chips.appendChild(h("div", { class: "ct-collection-entry" }, [
					h("span", { class: "ct-collection-name", title: label, text: label }),
					h("label", { class: "ct-sub", title: "仅对此分类启用子分类继承" }, [sub, "包含子分类"]),
					h("button", { type: "button", class: "ct-chip-x", title: "移除分类", "aria-label": "移除分类 " + label, text: "×",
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
		return h("div", { class: "ct-dd" }, [
			h("div", { class: "ct-cell-label", text: "触发分类" }),
			chips, menulist
		]);
	}

	function renderRow(row) {
		const select = renderCollectionDropdown(row);

		const chips = h("div", { class: "ct-chips" });
		const input = h("input", {
			class: "ct-tag-input", type: "text",
			placeholder: "添加标签…", "aria-label": "自动添加的标签"
		});
		const list = h("div", { class: "ct-suggest", hidden: true });

		input.addEventListener("input", () => {
			row._activeIdx = -1;
			renderSuggestions(row, input.value);
			if (normalizeTagName(input.value)) setDirty(true);
		});
		input.addEventListener("focus", () => {
			clearRowTimer(row);
			renderSuggestions(row, input.value);
		});
		input.addEventListener("blur", () => {
			row._blurTimer = setTimeout(() => {
				list.hidden = true;
				row._activeIdx = -1;
				row._blurTimer = null;
			}, 150);
		});
		input.addEventListener("keydown", (e) => {
			if (e.key === "ArrowDown") {
				if (list.hidden) renderSuggestions(row, input.value);
				if (row._matches && row._matches.length) {
					e.preventDefault();
					row._activeIdx = (row._activeIdx + 1) % row._matches.length;
					updateActiveOption(row);
				}
			}
			else if (e.key === "ArrowUp") {
				if (!list.hidden && row._matches && row._matches.length) {
					e.preventDefault();
					row._activeIdx = row._activeIdx <= 0 ? row._matches.length - 1 : row._activeIdx - 1;
					updateActiveOption(row);
				}
			}
			else if (e.key === "Enter") {
				e.preventDefault();
				if (busy) return;
				if (!list.hidden && row._activeIdx >= 0 && row._matches && row._activeIdx < row._matches.length) {
					const picked = row._matches[row._activeIdx];
					const selected = row.tags.includes(picked);
					row.tags = selected
						? row.tags.filter(t => t !== picked)
						: [...row.tags, picked];
					row.error = "";
					renderChips(row);
					updateRowError(row);
					setDirty(true);
				}
				else if (addTagToRow(row, input.value)) {
					setDirty(true);
				}
				input.value = "";
				row._activeIdx = -1;
				renderSuggestions(row, "");
			}
			else if (e.key === "Escape") {
				list.hidden = true;
				row._activeIdx = -1;
			}
		});

		const removeBtn = h("button", {
			type: "button",
			class: "ct-remove",
			text: "删除",
			title: "删除此规则组",
			"aria-label": "删除此规则组",
			onclick: () => {
				if (busy) return;
				rows = rows.filter(r => r !== row);
				disposeRow(row);
				if (!rows.length) {
					rowsEl.textContent = "";
					rowsEl.appendChild(h("div", { class: "ct-empty", text: "还没有规则。点「添加规则」开始。" }));
				}
				updateRowCount();
				setDirty(true);
			}
		});

		const errorEl = h("div", { class: "ct-error", role: "alert", hidden: true });
		const el = h("div", { class: "ct-row" }, [
			h("div", { class: "ct-row-main" }, [
				select,
				h("div", { class: "ct-tags" }, [
					h("div", { class: "ct-cell-label", text: "自动添加标签" }),
					chips, input, list
				]),
				removeBtn
			]),
			errorEl
		]);

		row._el = el;
		row._chips = chips;
		row._input = input;
		row._list = list;
		row._errorEl = errorEl;
		row._blurTimer = null;
		row._activeIdx = -1;
		row._matches = [];

		renderChips(row);
		updateRowError(row);

		return el;
	}

	function renderRows() {
		disposeAllRows();
		rowsEl.textContent = "";
		updateRowCount();
		if (!rows.length) {
			rowsEl.appendChild(h("div", { class: "ct-empty", text: "还没有规则。点「添加规则」开始。" }));
			return;
		}
		for (const row of rows) rowsEl.appendChild(renderRow(row));
	}

	function appendEmptyRow() {
		const hadRows = rows.length > 0;
		const row = newEmptyRow();
		rows.push(row);
		if (!hadRows) rowsEl.textContent = "";
		rowsEl.appendChild(renderRow(row));
		updateRowCount();
		setDirty(true);
	}

	function commitPendingTagInputs() {
		for (const row of rows) {
			if (!row._input) continue;
			const pending = normalizeTagName(row._input.value);
			if (pending) {
				addTagToRow(row, pending);
				row._input.value = "";
			}
		}
	}

	/* ---------- 保存 / 放弃 / 补打 ---------- */

	async function save() {
		if (busy) return;
		commitPendingTagInputs();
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
			disposeAllRows();
			rows = rowsFromRules();
			renderRows();
			setDirty(false);
			updateConfigUI();
			flash("已保存到 Zotero 配置笔记，等待数据同步");
		}
		catch (e) {
			Zotero.logError(e);
			setStatus("保存失败：" + e.message);
		}
		finally { busy = false; }
	}

	function updateConfigUI({ forceInput = false } = {}) {
		if (!configNameInput || typeof CT.getConfigInfo !== "function") return;
		const info = CT.getConfigInfo();
		const userUntouched = configNameInput.value === loadedConfigTitle && document.activeElement !== configNameInput;
		if (forceInput || userUntouched || !loadedConfigTitle) {
			configNameInput.value = info.title;
		}
		loadedConfigTitle = info.title;
		if (configHintEl) {
			configHintEl.textContent = info.exists
				? "保存在个人库独立笔记中（按正文标记识别，不新增标签；修改文件名不影响跨设备同步）。"
				: "尚未创建配置笔记，保存规则或配置笔记名称后将自动创建于「我的文库」（不新增标签）。";
		}
	}

	async function saveConfigName() {
		if (busy) return;
		const nextTitle = String(configNameInput?.value || "").trim();
		if (!nextTitle) {
			flash("配置笔记名称不能为空");
			return;
		}
		busy = true;
		saveConfigNameBtn.disabled = true;
		try {
			await CT.saveConfigTitle(nextTitle);
			updateConfigUI({ forceInput: true });
			flash("配置笔记名称已保存，等待 Zotero 数据同步");
		}
		catch (e) {
			Zotero.logError(e);
			setStatus("配置笔记名称保存失败：" + e.message);
		}
		finally {
			busy = false;
			saveConfigNameBtn.disabled = false;
		}
	}

	async function showInLibrary() {
		if (busy) return;
		showInLibBtn.disabled = true;
		try {
			await CT.showConfigNoteInLibrary();
			updateConfigUI();
			flash("已在文库中定位配置笔记");
		}
		catch (e) {
			Zotero.logError(e);
			setStatus("定位失败：" + e.message);
		}
		finally {
			showInLibBtn.disabled = false;
		}
	}

	function discard() {
		if (busy) return;
		if (dirty && !window.confirm("放弃未保存的改动？")) return;
		disposeAllRows();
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

	function cleanup() {
		if (rootObserver) {
			rootObserver.disconnect();
			rootObserver = null;
		}
		if (flashTimer) {
			clearTimeout(flashTimer);
			flashTimer = null;
		}
		disposeAllRows();
		removeGuards();
		if (activeOnRulesChanged && CT && CT.onRulesChanged === activeOnRulesChanged) {
			CT.onRulesChanged = null;
		}
		activeOnRulesChanged = null;
		if (unloadHandler) {
			window.removeEventListener("unload", unloadHandler);
			unloadHandler = null;
		}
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
		// 关闭整个设置窗口：尽力而为，拦不住就靠顶部的未保存标记兜底；
		// 插件正在关闭/热重载时不阻断窗口刷新。
		const onBeforeUnload = (e) => {
			if (!dirty || !CT || CT._shuttingDown) return;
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
		cleanup();
		unloadHandler = cleanup;
		window.addEventListener("unload", unloadHandler);
		root = paneRoot;
		root.textContent = "";

		dirtyBadge = h("span", { class: "ct-dirty", hidden: true, text: "有未保存的改动" });
		discardBtn = h("button", { type: "button", text: "放弃改动", onclick: discard, disabled: true });
		statusEl = h("span", { class: "ct-status", role: "status", "aria-live": "polite" });
		rowCountEl = h("span", { class: "ct-row-count" });
		rowsEl = h("div", { class: "ct-rows" });

		const addBtn = h("button", {
			type: "button",
			text: "＋ 添加规则",
			disabled: true,
			onclick: () => {
				if (busy) return;
				appendEmptyRow();
			}
		});
		applyBtn = h("button", {
			type: "button",
			text: "应用到现有条目",
			title: "按当前规则为已有条目补打标签（只增加标签）",
			disabled: true,
			onclick: applyExisting
		});
		const saveBtn = h("button", { type: "button", class: "ct-primary", text: "保存规则", onclick: save, disabled: true });

		loadedConfigTitle = "";
		configNameInput = h("input", {
			type: "text",
			class: "ct-config-input",
			id: "ct-config-note-name",
			placeholder: "输入 Zotero 配置笔记名称…",
			disabled: true
		});
		configNameInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				saveConfigName();
			}
		});
		saveConfigNameBtn = h("button", {
			type: "button",
			text: "保存名称",
			title: "保存 Zotero 中的配置笔记名称",
			disabled: true,
			onclick: saveConfigName
		});
		showInLibBtn = h("button", {
			type: "button",
			text: "在文库中显示",
			title: "在 Zotero 个人库中定位并选中此配置文件",
			disabled: true,
			onclick: showInLibrary
		});
		configHintEl = h("div", { class: "ct-config-hint" });

		const configSection = h("div", { class: "ct-config" }, [
			h("div", { class: "ct-config-title" }, [
				h("span", { text: "Zotero 配置笔记" }),
				h("span", { class: "ct-config-sync", text: "随 Zotero 原生同步" })
			]),
			h("div", { class: "ct-config-row" }, [
				h("label", { class: "ct-config-label", for: "ct-config-note-name", text: "笔记名称" }),
				configNameInput,
				saveConfigNameBtn,
				showInLibBtn
			]),
			configHintEl
		]);

		const parts = [
			h("div", { class: "ct-head" }, [
				h("div", { class: "ct-heading" }, [
					h("div", { class: "ct-title-line" }, [
						h("div", { class: "ct-title", text: "Collection Tag" }),
						dirtyBadge
					]),
					h("div", { class: "ct-desc", text: "条目加入指定分类时，自动添加对应标签。" })
				]),
				addBtn
			]),
			h("div", { class: "ct-rules-title" }, [
				h("span", { text: "自动标签规则" }),
				rowCountEl
			]),
			h("div", { class: "ct-rule-table" }, [
				h("div", { class: "ct-table-head" }, [
					h("span", { text: "触发分类" }),
					h("span", { text: "自动添加标签" }),
					h("span", { text: "操作" })
				]),
				rowsEl
			]),
			h("div", { class: "ct-actions" }, [
				statusEl,
				h("div", { class: "ct-action-buttons" }, [applyBtn, discardBtn, saveBtn])
			]),
			configSection
		];
		updateConfigUI({ forceInput: true });
		root.appendChild(h("div", { class: "ct-pane" }, parts));

		try {
			await CT.refreshSync().catch(e => { Zotero.logError(e); setStatus("配置读取失败：" + e.message); });
			await loadData();
		}
		catch (e) {
			Zotero.logError(e);
		}
		if (generation !== initGeneration || root !== paneRoot) return;
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
		updateConfigUI({ forceInput: true });
		installGuards();
		addBtn.disabled = false;
		applyBtn.disabled = false;
		saveBtn.disabled = false;
		configNameInput.disabled = false;
		saveConfigNameBtn.disabled = false;
		showInLibBtn.disabled = false;
		// 有远端更新时不覆盖未保存的草稿；下次保存会检测版本冲突。
		const onRulesChanged = () => {
			if (generation !== initGeneration || !root.isConnected) return;
			updateConfigUI();
			if (busy || dirty) { setStatus("配置已变化；如保存提示冲突，请放弃改动后重试"); return; }
			disposeAllRows();
			rows = rowsFromRules();
			renderRows();
			setDirty(false);
			setStatus("已接收同步配置");
		};
		activeOnRulesChanged = onRulesChanged;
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
		unloadHandler = cleanup;
		window.addEventListener("unload", unloadHandler);
	}

	waitForRoot();
})();
