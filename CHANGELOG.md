# 更新日志

本页按版本倒序记录用户可见的变化。日期按北京时间列出。

## [v0.1.73] · 稳定版 · 2026-12-10

### 新增

- 同一 DSH 实例可配置多个身份。每个身份可绑定多个普通主会话，重点、开场选择和更正记录只在本身份内共享。
- 在接收方用 `readOnlySessionIds` 列出获准只读的旧主会话。授权为单向，限于用户和助手原话，引用保留原会话署名。来源身份的重点库、工具结果和子会话仍按原权限管理。

### 改进

- 日常查证提示和回执用第一人称说明已知或尚未核对的内容，去掉“派人 / 查档员 / 读档”等后台流程措辞。缺少场合线索且没有实际候选时，只追问一个能区分场合的细节。有候选时可据实消歧。保留未核对与核对后未命中的区分，用户问起查证经过时仍可如实说明。
- 已授权的主会话持续挂载 `haimati_lookup`，普通回复沿用当前请求。闲聊、回想、询问进展、托记，或开场重点已足够时，误调用只返回提示。
- 本地留言板的自动未读提醒会从联想判断和近期对话中滤除。同轮的用户发言照常处理。
- 补充共用工作区时的会话配置、跨身份归档迁移和 DSH 升级核验步骤。

### 迁移注意

- 顶层 `mainSessionIds`、`mainPreset` 可继续使用，已绑定的主会话仍共用重点和开场。改用 `identities` 时，移除顶层预设和非空会话列表。
- 首次切换可用 `legacyMemoryOwner` 指定唯一继承整份旧重点库的身份。省略时，各身份使用自己的重点库，旧文件保留。会话归档沿用原有目录、事件格式和署名。[配置示例](README.md#multiple-identities)

[与 v0.1.72 比较](https://github.com/sharrrr/DSH-Haimati/compare/v0.1.72...v0.1.73) · [发行与安装包](https://github.com/sharrrr/DSH-Haimati/releases/tag/v0.1.73)

## [v0.1.73-rc.3] · 预发布候选 · 2026-12-10

### 改进

- 已授权的主会话持续挂载 `haimati_lookup`，普通回复提示沿用当前请求。
- 闲聊、回想、询问进展、托记，或开场重点已足够时，误调查档工具只返回提示。
- 本地留言板的自动未读提醒会从联想判断和近期对话中滤除。同轮有用户发言时，按用户发言继续处理。

[与 v0.1.73-rc.2 比较](https://github.com/sharrrr/DSH-Haimati/compare/v0.1.73-rc.2...v0.1.73-rc.3) · [发行与附件状态](https://github.com/sharrrr/DSH-Haimati/releases)

## [v0.1.73-rc.2] · 预发布候选 · 2026-12-09

### 改进

- 修订 `src/recall.mjs` 与 `src/lookup.mjs` 中面向模型的内部提示与回执文案，去除“派人 / 查档员 / 读档”等外显后台机制措辞，改为第一人称的已知/尚未核对表述，日常对话避免向用户播报内部查证流程。
- 缺少场合线索且尚无实际候选时，提示仅自然追问一个能区分场合的细节，不自编选项或举例让用户二选一。
- 保留原有工具名、状态字段、触发条件、未核对与已核对未命中的区分，以及用户主动问起查证经过时的如实说明。

[与 v0.1.73-rc.1 比较](https://github.com/sharrrr/DSH-Haimati/compare/v0.1.73-rc.1...v0.1.73-rc.2) · [发行与附件状态](https://github.com/sharrrr/DSH-Haimati/releases)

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

[v0.1.73]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.73
[v0.1.73-rc.3]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.73-rc.3
[v0.1.73-rc.2]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.73-rc.2
[v0.1.73-rc.1]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.73-rc.1
[v0.1.72]: https://github.com/sharrrr/DSH-Haimati/tree/v0.1.72
