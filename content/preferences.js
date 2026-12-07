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
	let statusEl = null;

	let collections = [];   // [{ id, key, name, parentID, libraryID, label }]
	let editableLibraries = [];
	let suggestions = [];   // 库中 type 0 标签 ∪ 所有规则行已配置的标签名
	let rows = [];
	let dirty = false;
	let flashTimer = null;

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
		collections.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));

		const names = new Set();
		for (const library of libraries) {
			if (!library.editable) continue;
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
		suggestions = [...names].sort((a, b) => a.localeCompare(b, "zh-CN"));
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
		dirtyBadge.hidden = !dirty;
		discardBtn.disabled = !dirty;
	}

	function flash(text) {
		statusEl.textContent = text;
		if (flashTimer) clearTimeout(flashTimer);
		flashTimer = setTimeout(() => { statusEl.textContent = ""; }, 2500);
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
	 * 不用 HTML <select>，因为它的弹层在 Zotero 的 chrome 设置面板里打不开。 */
	function renderCollectionDropdown(row) {
		const menulist = document.createXULElement("menulist");
		menulist.setAttribute("class", "ct-menulist");
		const popup = document.createXULElement("menupopup");
		menulist.appendChild(popup);

		function labelOf(collection) {
			const found = collections.find(c => c.id === collection.id);
			return found ? found.label : collection.name;
		}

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
					col,
					popup,
					currentTreeViewID,
					(event, collection) => {
						row.libraryID = collection.libraryID;
						row.collectionKey = collection.key;
						row.error = "";
						updateRowError(row);
						setDirty(true);
						// 选中后把显示文字换成完整路径，避免同名分类分不清
						const item = menulist.selectedItem;
						if (item) item.setAttribute("label", labelOf(collection));
					},
					null
				);
			}
		}

		if (!popup.childNodes.length) {
			const empty = document.createXULElement("menuitem");
			empty.setAttribute("label", "没有分类");
			empty.setAttribute("disabled", "true");
			popup.appendChild(empty);
		}

		// 未选中任何项时，menulist 显示 label 属性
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
		input.addEventListener("focus", () => renderSuggestions(row, input.value));
		input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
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

	/* ---------- 保存 / 放弃 ---------- */

	function save() {
		let ok = true;
		for (const row of rows) {
			const errors = [];
			if (!row.collectionKey) errors.push("请选择分类");
			if (!row.tags.length) errors.push("请至少添加一个标签");
			row.error = errors.join("；");
			if (errors.length) ok = false;
		}
		for (const row of rows) updateRowError(row);
		if (!ok) {
			flash("有错误，未保存");
			return;
		}
		CT.saveRules(rows.map(r => ({
			libraryID: r.libraryID,
			collectionKey: r.collectionKey,
			includeSubcollections: !!r.includeSubcollections,
			tags: [...r.tags]
		})));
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

	/* ---------- 未保存改动保护 ---------- */

	function confirmLeave() {
		return window.confirm("有未保存的改动，确定离开吗？");
	}

	function installGuards() {
		const nav = document.getElementById("prefs-navigation");
		if (nav && CT.paneID) {
			// 点击导航项只触发 richlistbox 的 select → Zotero_Preferences._handleNavigationSelect()，
			// 不经过 navigateToPane，所以必须在捕获阶段抢在它自己的监听器之前拦截。
			document.addEventListener("select", (e) => {
				if (e.target !== nav || !dirty) return;
				if (nav.value === CT.paneID) return;   // 本面板内的切换（含还原产生的 select）无需确认
				if (confirmLeave()) return;
				e.stopImmediatePropagation();
				nav.value = CT.paneID;                 // 还原选中
			}, true);
		}
		// 关闭整个设置窗口：尽力而为，拦不住就靠顶部的未保存标记兜底
		window.addEventListener("beforeunload", (e) => {
			if (!dirty) return;
			e.preventDefault();
			e.returnValue = "";
		});
	}

	/* ---------- 初始化 ---------- */

	async function init(paneRoot) {
		root = paneRoot;
		root.textContent = "";

		dirtyBadge = h("span", { class: "ct-dirty", hidden: true, text: "有未保存的改动" });
		discardBtn = h("button", { type: "button", text: "放弃改动", onclick: discard });
		statusEl = h("span", { class: "ct-status" });
		rowsEl = h("div", { class: "ct-rows" });

		const addBtn = h("button", {
			type: "button",
			text: "添加规则",
			onclick: () => {
				rows.push(newEmptyRow());
				renderRows();
				setDirty(true);
			}
		});
		const saveBtn = h("button", { type: "button", text: "保存", onclick: save });

		root.appendChild(h("div", { class: "ct-pane" }, [
			h("div", { class: "ct-head" }, [
				h("div", { class: "ct-title", text: "Collection Tag" }),
				dirtyBadge
			]),
			h("div", { class: "ct-desc", text: "条目被加入下列分类时，自动打上对应的标签。" }),
			rowsEl,
			h("div", { class: "ct-actions" }, [
				addBtn,
				h("span", { class: "ct-spacer" }),
				statusEl,
				discardBtn,
				saveBtn
			])
		]));

		try {
			await loadData();
		}
		catch (e) {
			Zotero.logError(e);
		}
		rows = rowsFromRules();
		renderRows();
		setDirty(false);
		installGuards();
	}

	function waitForRoot() {
		const existing = document.getElementById(ROOT_ID);
		if (existing) {
			init(existing);
			return;
		}
		const observer = new MutationObserver(() => {
			const el = document.getElementById(ROOT_ID);
			if (el) {
				observer.disconnect();
				init(el);
			}
		});
		observer.observe(document, { childList: true, subtree: true });
	}

	waitForRoot();
})();
