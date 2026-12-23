[English](README.en.md) | 简体中文

# Collection Tag

<p align="center">
  <img src="docs/banner.webp" alt="Collection Tag 功能示意图" width="960">
</p>

Zotero 插件：条目加入分类时自动添加预设标签，不移除已有标签。

## 安装

1. 从 [Releases](https://github.com/informalgit/zotero-collection-tag/releases/latest) 下载 `collection-tag.xpi`。
2. 在 Zotero 的插件管理器中选择「从文件安装」，选择下载的文件。

已安装的用户可直接覆盖升级。插件支持 Zotero 10.0 至 11.x。

## 多分类规则

在 Collection Tag 设置中点击「添加规则」，用「添加分类…」连续选择多个分类，选中的完整路径会即时显示，可点击 `×` 移除。

- 设置页以紧凑表格展示触发分类、自动添加的标签和操作；窗口较窄时自动调整布局。
- 各分类共享该行的标签，但每个分类的「包含子分类」选项独立设置（默认关闭）。
- 同一分类只能存在于一行；相同标签集合的规则会自动合并展示。
- 不会自动为已有条目打标签，如需补打，请点击「应用到现有条目」。

## Zotero 云端配置（自动同步）

所有规则直接保存在 Zotero 个人库的一条独立笔记中，随 Zotero 原生数据同步在多设备间保持一致。

- **可读 JSON 内容**：笔记正文以缩进 JSON 保存（含固定前缀标记 `COLLECTION_TAG_CONFIG_V1:`），并向后兼容旧版 URL 编码格式。
- **不污染标签列表**：通过笔记正文标记定位，不为配置笔记添加额外标签。
- **自定义名称与快速定位**：在设置页下方「Zotero 配置笔记」中可修改名称并点击「保存名称」。点击「在文库中显示」可在 Zotero 主窗口定位笔记。
- **安全保护**：多份配置笔记冲突、正文损坏、群组库尚未同步或过期草稿写入都会被拦截提示，避免静默覆盖云端规则。

## 开源协议

本项目采用 [MIT License](LICENSE) 开源协议。
