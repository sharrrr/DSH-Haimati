# 更新日志

本页按版本倒序记录用户可见的变化。日期按北京时间列出。

## [v0.1.73-rc.1] · 预发布候选 · 2026-12-08（源码标签日期）

### 新增

- 一个 DSH 实例可配置多个稳定身份。每个身份可以绑定多个普通主会话，共用本身份的重点、开场选择和更正记录。
- 接收方可用 `readOnlySessionIds` 指定允许跨身份查询的旧主会话。只读授权覆盖这些会话中的用户和助手原话，并保留原会话署名。来源身份的重点库、工具结果和子会话不在授权范围内。

### 迁移注意

- 原有顶层 `mainSessionIds`、`mainPreset` 可继续使用，保留共享重点的行为。改用 `identities` 时，请移除顶层预设和非空会话列表。
- 首次切换可用 `legacyMemoryOwner` 指定唯一继承旧重点库的身份。继承的是整份库；省略时，各身份使用自己的重点库，旧文件保留。归档仍沿用原有格式和会话署名。[配置示例](README.md#multiple-identities)

[与 v0.1.72 比较](https://github.com/sharrrr/DSH-Haimati/compare/v0.1.72...v0.1.73-rc.1) · [发行与附件状态](https://github.com/sharrrr/DSH-Haimati/releases)

## [v0.1.72] · 首个公开正式版 · 2026-12-07

### 新增

- 将海马体绑定到已有普通主会话，按会话归档宿主保留的原始事件。首次安装可回扫旧记录，组件重新启用后可对账补档。
- 助手可以写入、更正重点并选择一条开场重点，供后续已绑定会话接续。
- 主助手可按需委托只读查档员，取回带说话人、原会话和事件号的引文。向新身份迁移选定的旧归档时，旧发言保留原出处。

[首发说明与安装包](https://github.com/sharrrr/DSH-Haimati/releases/tag/v0.1.72)

[v0.1.73-rc.1]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.73-rc.1
[v0.1.72]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.72
