/* Collection Tag — 设置面板
 *
 * 面板 DOM 全部在这里用 HTML 元素动态构建（面板容器本身是 XUL vbox）。
 * 规则行：分类下拉（完整路径，群组库带库名，只列可写库）
 *        + "包含子分类"复选框
 *        + 标签多选（可多选已有、可输入新增）
 * 保存：整表读取 → 校验 → 一次性覆盖写入；校验失败在出错行内显示错误。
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

	let collections = [];   // [{ id, key, name, parentID, libraryID, label }]
	let editableLibraries = [];
	let suggestions = [];   // 库中 type 0 标签 ∪ 所有规则行已配置的标签名
	let rows = [];
	let dirty = false;
	let leaveConfirmed = false;
	let flashTimer = null;
	let rootObserver = null;
	let guards = null;
	let initGeneration = 0;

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
		const parts = [];
		let c = col;
		let guard = 0;
		while (c && guard++ < 100) {
			parts.unshift(c.name);
			c = c.parentID ? Zotero.Collections.get(c.parentID) : null;
		}
		const label = parts.join(" › ");
		return library.isGroup ? "[" + library.name + "] " + label : label;
	}

	async function loadData() {
		collections = [];
		editableLibraries = [];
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
				collections.push({
					id: col.id,
					key: col.key,
					name: col.name,
					parentID: col.parentID || 0,
					libraryID: library.id,
					label: pathLabel(col, library)
				});
			}
		}
		collections.sort((a, b) => a.label.localeCompare(b.label));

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
		suggestions = [...names].sort((a, b) => a.localeCompare(b));
	}

	function newEmptyRow() {
		return {
			libraryID: null,
			collectionKey: "",
			includeSubcollections: false,
			tags: [],
			error: ""
		};
	}

	function rowsFromRules() {
		const rows = CT.getRules().map(r => ({
			libraryID: r.libraryID,
			collectionKey: r.collectionKey,
			includeSubcollections: !!r.includeSubcollections,
			tags: [...r.tags],
			error: ""
		}));
		// 没有任何规则时也先给一行，避免面板一打开看不到分类下拉
		if (!rows.length) rows.push(newEmptyRow());
		return rows;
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
		const q = String(query || "").trim().toLowerCase();
		const matches = suggestions.filter(s => !q || s.toLowerCase().includes(q)).slice(0, 50);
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

	/* 分类下拉：直接用 Zotero 原生实现。
	 *  - XUL <menulist> + <menupopup>（Zotero 自己的设置面板就是这么用的，弹层一定能开）
	 *  - Zotero.Utilities.Internal.createMenuForTarget() 负责建树：原生图标、子菜单、当前项打勾
	 * 不用 HTML <select>，因为它的弹层在 Zotero 的 chrome 设置面板里打不开。
	 * 菜单在 popupshowing 时才建，避免规则多时每行都生成整棵分类树。 */
	function renderCollectionDropdown(row) {
		const menulist = document.createXULElement("menulist");
		menulist.setAttribute("class", "ct-menulist");
		const popup = document.createXULElement("menupopup");
		menulist.appendChild(popup);

		function labelOf(collection) {
			const found = collections.find(c => c.id === collection.id);
			return found ? found.label : collection.name;
		}

		function updateLabel() {
			if (row.collectionKey) {
				const cur = collections.find(
					c => c.libraryID === row.libraryID && c.key === row.collectionKey
				);
				// 分类已被删除：保留规则并标记为失效，不自动删除
				menulist.setAttribute(
					"label",
					cur ? cur.label : "⚠ 已删除的分类（" + row.collectionKey + "）"
				);
			}
			else {
				menulist.setAttribute("label", "选择分类…");
			}
		}

		function onPicked(event, collection) {
			row.libraryID = collection.libraryID;
			row.collectionKey = collection.key;
			row.error = "";
			updateRowError(row);
			setDirty(true);
			// 只让新选中的项带勾；createMenuForTarget 是按渲染时的状态打勾的
			for (const item of popup.querySelectorAll("[checked]")) {
				if (item === menulist.selectedItem) continue;
				item.removeAttribute("checked");
				item.removeAttribute("type");
			}
			const item = menulist.selectedItem;
			if (item) {
				item.setAttribute("type", "checkbox");
				item.setAttribute("checked", "true");
				// 选中后把显示文字换成完整路径，避免同名分类分不清
				item.setAttribute("label", labelOf(collection));
			}
		}

		function buildItems() {
			// 当前选中项的 treeViewID，交给 createMenuForTarget 打勾
			let currentTreeViewID = null;
			if (row.collectionKey) {
				const cur = collections.find(
					c => c.libraryID === row.libraryID && c.key === row.collectionKey
				);
				if (cur) {
					const obj = Zotero.Collections.get(cur.id);
					if (obj) currentTreeViewID = obj.treeViewID;
				}
			}

			for (const library of editableLibraries) {
				if (editableLibraries.length > 1) {
					const header = document.createXULElement("menuitem");
					header.setAttribute("label", library.name);
					header.setAttribute("disabled", "true");
					popup.appendChild(header);
				}
				let topLevel = [];
				try {
					// 不传 recursive：只取顶层，子分类由 createMenuForTarget 自己递归成子菜单
					topLevel = Zotero.Collections.getByLibrary(library.id) || [];
				}
				catch (e) {
					Zotero.logError(e);
				}
				for (const col of topLevel) {
					Zotero.Utilities.Internal.createMenuForTarget(
						col, popup, currentTreeViewID, onPicked, null
					);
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
		updateLabel();

		return h("div", { class: "ct-dd" }, [menulist]);
	}

	function renderRow(row) {
		const select = renderCollectionDropdown(row);

		const sub = h("input", { type: "checkbox" });
		sub.checked = !!row.includeSubcollections;
		sub.addEventListener("change", () => {
			row.includeSubcollections = sub.checked;
			setDirty(true);
		});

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
				h("label", { class: "ct-sub" }, [sub, "包含子分类"]),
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

	function save() {
		let ok = true;
		const seen = new Set();
		for (const row of rows) {
			const errors = [];
			if (!row.collectionKey) errors.push("请选择分类");
			if (!(Number(row.libraryID) > 0) && row.collectionKey) errors.push("库信息缺失");
			if (!row.tags.length) errors.push("请至少添加一个标签");
			const key = row.libraryID + "/" + row.collectionKey;
			if (row.collectionKey && seen.has(key)) errors.push("同一分类只能有一条规则");
			seen.add(key);
			row.error = errors.join("；");
			if (errors.length) ok = false;
		}
		for (const row of rows) updateRowError(row);
		if (!ok) {
			flash("有错误，未保存");
			return;
		}
		try {
			CT.saveRules(rows.map(r => ({
				libraryID: r.libraryID,
				collectionKey: r.collectionKey,
				includeSubcollections: !!r.includeSubcollections,
				tags: [...r.tags]
			})));
		}
		catch (e) {
			Zotero.logError(e);
			flash("保存失败，详见错误控制台");
			return;
		}
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
		flash("已保存");
	}

	function discard() {
		if (dirty && !window.confirm("放弃未保存的改动？")) return;
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
	}

	async function applyExisting() {
		if (dirty) {
			flash("请先保存或放弃改动");
			return;
		}
		const confirmed = window.confirm(
			"按当前规则为已有条目补打标签（只增加标签，不删除，也不移除已有标签）。" +
			"条目较多时可能需要一些时间，期间请勿关闭 Zotero。继续吗？"
		);
		if (!confirmed) return;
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
			h("span", { class: "ct-spacer" }),
			statusEl,
			discardBtn,
			saveBtn
		]));
		root.appendChild(h("div", { class: "ct-pane" }, parts));

		try {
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
