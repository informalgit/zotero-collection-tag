English | [简体中文](README.md)

# Collection Tag

<p align="center">
  <img src="docs/banner.webp" alt="Collection Tag overview" width="960">
</p>

A Zotero plugin that automatically adds predefined tags to items when they are added to collections, without removing existing tags.

## Installation

1. Download `collection-tag.xpi` from the [latest release](https://github.com/informalgit/zotero-collection-tag/releases/latest).
2. Open Zotero's plugin manager, choose **Install Plugin From File**, and select the downloaded file.

Existing installations can be upgraded in place. The plugin supports Zotero 10.0 through 11.x.

## Multi-Collection Rules

In the Collection Tag settings, click **Add Rule** (添加规则), then use **Add Collection…** (添加分类…) to select one or more collections. Full collection paths are displayed immediately, and each collection can be removed with `×`.

- A compact table displays the trigger collections, tags to add, and available actions. The layout adapts to narrower windows.
- Collections in a rule share the same tags, while **Include Subcollections** (包含子分类) can be enabled independently for each collection (off by default).
- A collection can belong to only one rule. Rules with identical sets of tags are automatically merged in the settings.
- Existing items are not tagged automatically. Click **Apply to Existing Items** (应用到现有条目) to tag them retroactively.

## Zotero Cloud Configuration (Automatic Sync)

All rules are stored in a dedicated note in your personal Zotero library and synchronized across devices through Zotero's native data sync.

- **Human-readable JSON**: The note contains indented JSON with the fixed marker `COLLECTION_TAG_CONFIG_V1:` and remains compatible with the legacy URL-encoded format.
- **No extra tags**: The configuration note is identified by its content marker, keeping your tag list clean.
- **Custom name and quick access**: Under **Zotero Configuration Note** (Zotero 配置笔记), edit the name and click **Save Name** (保存名称). Click **Show in Library** (在文库中显示) to locate the note in Zotero's main window.
- **Safe updates**: Conflicting configuration notes, corrupted content, unsynchronized group libraries, and stale draft writes are detected and blocked to prevent silent overwrites of synced rules.

## License

Released under the [MIT License](LICENSE).
