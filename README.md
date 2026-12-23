# Collection Tag v1.4.0

![Collection Tag Banner](docs/banner.png)

Zotero 插件：条目加入分类时自动增加配置的普通标签，不移除已有标签。

## 安装

下载本仓库或 Release 中的 `collection-tag.xpi`，在 Zotero 的插件管理器中选择「从文件安装」。保持相同插件 ID（`collection-tag@local`），可直接覆盖升级。

## 多分类规则

在 Collection Tag 设置中点「添加规则」，用「添加分类…」连续选择多个分类，选中的完整路径会即时显示，可点 `×` 移除。各分类共享该行的标签，但每个分类旁的「包含子分类」复选框独立设置（默认关闭）。同一分类只能存在于一行；相同标签集合的规则自动合并展示。不会自动为已有条目打标签，如需补打请点击「应用到现有条目」。

## Zotero 云端配置（自动同步）

所有规则直接保存在 Zotero 个人库的一条独立笔记中（不再使用本地 `prefs.js` 配置），随 Zotero 原生数据同步自动在多设备间保持一致：

- **可读 JSON 内容**：笔记正文以缩进 JSON 保存（含固定前缀标记 `COLLECTION_TAG_CONFIG_V1:`），直接打开也能看清全部规则，并向后兼容旧版 URL 编码格式。
- **不污染标签列表**：通过笔记正文标记定位，不再为配置笔记添加额外标签。
- **自定义文件名与快速定位**：在设置页下方「Zotero 配置文件」中可直接修改该配置笔记的名称并点击「保存」，改名会自动同步到其他设备且不会丢失关联；点击「在文库中显示」可在 Zotero 主窗口直接定位选中该笔记。
- **安全保护**：多份配置笔记冲突、正文损坏、群组库尚未同步或过期草稿写入都会被拦截提示，避免静默覆盖云端规则。

## 开发与测试

```sh
node --test tests/*.test.cjs
python build.py
```

Windows 下可使用独立测试窗口脚本源码直连调试（完全隔离主文库，免反复手动安装 `.xpi`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\dev-launch.ps1
```

需要重置空白测试库时附加 `-Reset`；若 Zotero 未装在默认路径，可通过 `-ZoteroExe` 或环境变量 `ZOTERO_EXE` 指定。
