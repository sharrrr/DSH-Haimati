# 安装、停用与归档迁移

Haimati（海马体）是 DeepSeek Harness（DSH）的本地插件。安装包名为 `dsh-haimati`，组件 ID 为 `haimati`。本页以 Windows 桌面为例。多身份配置中的会话分组与单向原话授权见[首页配置示例](../README.md#multiple-identities)。

## 1. 准备空白宿主和安装包

- 0.1.72 原实现的桌面实测组合为 DSH `0.2.2-rc.5` 与 Electron `44.7.0`。`package.json` 的 Node.js 要求是 `>=24`，各 DSH peer 依赖接受清单列出的 `0.2.2-rc.1 || 0.2.2-rc.5`。本页以 rc.5 说明桌面操作，公开件的验证范围以本轮独立核验为准。
- 首次试用可在测试虚拟机或单独的操作系统用户下正常启动 DSH，使用空白的应用数据、`DSH_HOME` 和工作区。若桌面要求登录，由你使用试验身份完成。只建立合成会话。
- 下载后，保留一份 `dsh-haimati-0.1.73.tgz`。若交付同时提供 SHA-256，请先将安装包的完整路径赋给变量，再用 `Get-FileHash -Algorithm SHA256 -LiteralPath "$packagePath"` 核对。恢复安装也使用这份留存文件。
- 从 `v0.1.73` 源码准备安装包时，在含 `package.json` 的目录运行下面的命令。`npm pack` 在当前目录生成 tgz，随后把它留存在一个稳定路径。

```powershell
node --version
npm pack --offline --ignore-scripts
Get-FileHash -Algorithm SHA256 -LiteralPath .\dsh-haimati-0.1.73.tgz
```

## 2. 先取得主会话 ID

在隔离 DSH 建一个普通主会话，发送一条有辨识度的试验发言，例如“今天给模型船贴了方形蓝签”，等宿主写入会话。`mainSessionIds` 里填会话记录的 `id`。默认的会话存储根是 `<DSH_HOME>/sessions`，如果更改过 `session-persistence-jsonl.config.root`，以实际配置为准。`DSH_HOME` 未覆盖时通常是当前操作系统用户的 `.dsh` 目录。

在该会话对应的宿主文件中，第一条 JSON 是会话头。文件位于工作区和会话两层目录下。rc.5 的当前文件名为 `session.v4.jsonl.zstd` 或 `session.v4.jsonl`。目录名可能经过编码，复制会话头的 `id` 能保留正确值。可把下列片段保存成试验工作区中的 `read-session-id.mjs`，用选定的宿主会话文件运行它。脚本只读取会话头。

```js
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

const file = process.argv[2];
if (!file) throw new Error('请传入一个宿主会话文件');
const source = createReadStream(file);
const decoder = file.endsWith('.zstd') ? createZstdDecompress() : null;
if (decoder) source.on('error', error => decoder.destroy(error));

const stream = decoder ? source.pipe(decoder) : source;
const lines = createInterface({ input: stream, crlfDelay: Infinity });
try {
  let found = false;
  for await (const line of lines) {
    const header = JSON.parse(line);
    if (header.type !== 'session' || typeof header.id !== 'string'
        || header.origin === 'subagent' || header.parentSession
        || header.delegationDepth > 0) {
      throw new Error('请选择属于目标主会话的宿主记录');
    }
    console.log(header.id);
    found = true;
    break;
  }
  if (!found) throw new Error('宿主记录没有会话头');
} finally {
  lines.close();
  stream.destroy();
  source.destroy();
}
```

例如把真实测试文件的路径设为变量后执行 `node .\read-session-id.mjs "$sessionFile"`。在空白试用环境中可用文件修改时间辅助定位。若有多个候选，请用工作区、创建时间或试验发言核对身份。

## 3. 通过桌面插件页安装和启用

安装前可备份这个试验 profile 的 `cordis.patch.yml` 和 `package.json`，便于回退时核对本次变更。文件还未生成时，记录当时为空白配置。

1. 从侧栏进入 **插件**，通过 **添加插件** 或 **选择添加插件方式 → 安装第三方插件** 打开安装框。在 **包名或地址** 填入本地 tgz 的完整路径，点击 **安装**。页面显示 **已安装** 后，记下包名与版本。此时先让组件保持默认停用。
2. 退出试验桌面。在该宿主自己的 `<DSH_HOME>/profiles/desktop/cordis.patch.yml` 中加入下面的 **顶层列表项**。`desktop` 是桌面 profile。使用另一个明确命名的 profile 时，改到它自己的目录。若文件只有 `[]`，以该列表项替换空列表。若已有同一 `id` 的普通覆盖项，只合并它的 `config`。保留现有其他条目，已存在的 `disabled` 字段仍由管理页开关管理。安装包内同名 YAML 属于包的默认层，用户覆盖写在 profile 下。
3. 把 `dataRoot` 改为此试验专用、可写的绝对路径，把 `mainSessionIds` 改为刚核对的实际主会话 ID。保存后重新打开同一个隔离桌面。若已安装包仍在包级停用状态，先点包开关，也可在安装完成回执中选 **立即启用**。进入包详情，再在 **包含的组件** 下点 **启用组件**，等组件状态显示 **运行中**。之后再发送试验消息。若页面要求重启，按提示重开同一 profile 后重新查状态。
4. 打开试验主会话，发送一条合成发言，观察档案目录出现并增长。宿主保存过的同一会话旧发言可在初次或定期对账时补入。换到未绑定的普通会话发送另一条合成发言，核对它没有进入本插件的归档。宿主自身仍会按其设置保存对话。

```yaml
- id: haimati
  config:
    dataRoot: "<你的专用数据目录的绝对路径>"
    mainSessionIds: ["替换为宿主记录中的主会话 ID"]
    archiveIntervalMs: 30000
```

在 PowerShell 中进入你选定的试验目录，下面一行会输出该目录下 `haimati-data` 的绝对路径。将结果填入 `dataRoot`。

`[IO.Path]::GetFullPath((Join-Path (Get-Location).Path 'haimati-data')).Replace('\', '/')`

`mainSessionIds` 可填多个明确选择的主会话，每个会话各有独立原档，但旧配置下同一 `dataRoot` 的重点库共享。若希望新会话使用不同身份或重点，从新建会话和新的 `dataRoot` 开始。高级用法可通过 `mainPreset` 绑定一个专属主预设 ID，它与显式 ID 选择是并集。只做点对点迁移时，使用明确的 `mainSessionIds` 即可。该组件要求至少一种有效绑定，普通队友无法作为此处的主会话目标。插件另有自己的只读查档子会话。

同一个真实 `dataRoot` 同时只允许一个活动写入者，指向同一目录的路径别名也共用锁。发现 `Cannot acquire the writer lock` 时，确认哪个宿主仍在写，停用它或正常退出，待其结束后再启用新实例。底层 SQLite 文件是锁载体，文件仍存在属于正常状态。

## 4. 看懂磁盘上的文件

```text
<DSH 会话存储根>/...            DSH 保存的宿主会话源
<dataRoot>/
  writer-lock.sqlite           海马体的写入租约载体
  archive/
    <sha256(会话 ID 的 UTF-8 字节)>/
      events.jsonl             逐行原始事件，从事件序号 0 开始
      state.json               原会话头、归属、已确认位置与已知缺口
      index.md                 可人工浏览的发言索引
  memory/
    notes.json                 启用后按实际写入产生的重点库
```

归档 JSONL 每一行对应一个宿主原事件，其中包括部分没有发言正文的事件。`index.md` 只作浏览预览，完整话语和事件以 `events.jsonl` 为准。`state.json` 的 `header.id` 保留宿主会话 ID，`confirmedThrough` 是已确认的末事件序号，`gap` 记录已知缺口。哈希取 ID 原字符串的 UTF-8 字节，目录名使用小写十六进制。

## 5. 只把旧会话的原档复制到新身份

1. 在旧身份的试验副本里核对需要保留的旧会话 ID 和当前归档覆盖。正常停用旧组件或退出旧宿主，待写入结束。将新身份建在独立的 `dataRoot`，先给它建一个不同 ID 的主会话。复制期间，新数据根的写入者也应停用。
2. 在 PowerShell 中改好以下三个变量。示例只复制一个完整旧档的三份文件，保留原目录哈希与 JSON 内的旧身份。同一路径目标已存在时，命令会停下，请先核对新数据根或另选空白目标。需要多个旧档时，逐个指定 ID 并重复核验。

```powershell
$oldRoot = Join-Path $env:USERPROFILE 'HaimatiDemo\data-old'
$newRoot = Join-Path $env:USERPROFILE 'HaimatiDemo\data-current'
$oldId = '替换为旧会话的原始 ID'

$sha = [Security.Cryptography.SHA256]::Create()
try {
  $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($oldId))
} finally {
  $sha.Dispose()
}
$key = ([BitConverter]::ToString($digest)).Replace('-', '').ToLowerInvariant()
$source = Join-Path (Join-Path $oldRoot 'archive') $key
$archive = Join-Path $newRoot 'archive'
$target = Join-Path $archive $key
if (Test-Path -LiteralPath $target) { throw '目标已存在，请保留并核对' }

$files = 'events.jsonl', 'state.json', 'index.md'
foreach ($name in $files) {
  if (-not (Test-Path -LiteralPath (Join-Path $source $name) -PathType Leaf)) {
    throw "旧归档不完整，请核对 $name"
  }
}
$state = Get-Content -LiteralPath (Join-Path $source 'state.json') -Raw -Encoding utf8 |
  ConvertFrom-Json
if ($state.header.id -cne $oldId -or $null -ne $state.gap -or
    $null -ne $state.pendingThrough) {
  throw '旧会话身份不符或存在待确认的缺口，请先核对源'
}

New-Item -ItemType Directory -Force -Path $archive | Out-Null
New-Item -ItemType Directory -Path $target | Out-Null
foreach ($name in $files) {
  $from = Join-Path $source $name
  $to = Join-Path $target $name
  Copy-Item -LiteralPath $from -Destination $to -ErrorAction Stop
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $from).Hash -ne
      (Get-FileHash -Algorithm SHA256 -LiteralPath $to).Hash) {
    throw "复制后摘要不一致，请在启用前核对 $name"
  }
}
```

3. 在新 profile 的组件配置中绑定新主会话 ID，`dataRoot` 指向新目录。只迁移原档时，旧 ID 留在旧档的 `state.json` 和引用里，并保留原始目录名。`mainSessionIds` 只填新主会话。上面的复制只带原档、状态和预览。旧重点、宿主会话、账号状态、附件文件与写入锁留在原处。
4. 启用新组件，发送一条新合成发言，例如“新一轮改用圆形绿签”。请在新会话核对旧故事，例如“请查蓝签那次我的确切原话，并标出原会话和事件序号”。查证引用应保留旧 `sessionId`、事件序号、说话人、来源和时间。模型若没有交回引文，可用旧档 `state.json` 和 `events.jsonl` 核对已确认原文，再补充线索重试。
5. 查新主会话 ID 哈希对应的 `events.jsonl`，确认新发言属于新会话。重算旧档 `events.jsonl`、`state.json` 和 `index.md` 的摘要并与复制时对照。没有旧宿主源时，归档对账仍可使用已确认的旧前缀。发现旧档状态变化时先读 `gap`、`pendingThrough` 和 `index.md`，核对变化缘由后再处理。

## 6. 停用、回退与补档对账

- **短暂停用**时，在包详情的组件开关停用 `haimati`，等页面显示已停用。需要撤下整个包时，在同一管理页卸载。宿主会话在其自己的存储中继续保存，插件的归档和重点保留在原 `dataRoot`。
- **回退试用配置**时，先让组件停止，等宿主与组件写入结束，再备份当前宿主会话存储与当前整个 `dataRoot`。保留试用开始前的配置备份，以及现在的配置文件。通过管理页退回包和组件状态，按配置差异仅恢复本次改动的字段。保留试用期间新增的宿主记录、`archive`、`memory/notes.json` 与其他数据文件。旧备份可用于对照，请勿将它覆盖到当前数据根。
- **重新装回并补档**时，使用留存的同一 tgz，通过管理页重新选择包并启用组件。确认原来的 `dataRoot` 与主会话 ID 再继续。如回退时撤掉了这段配置，在启用组件之前恢复这些原值。等待归档对账完成后，在主会话归档中按两个已知宿主事件的 `seq` 和文字逐个计数。等至少一个所配的 `archiveIntervalMs` 后再比对。无新会话事件时，归档正文的 SHA-256 也应一致。宿主源完整且两条发言此前均未归档时，恢复后应各补为 1 次，再核仍各为 1。
- **缺源或缺口**会限制补档。补档依赖宿主仍有同一会话的原始事件，且原会话身份和已归档的边界与宿主相符。宿主源已删除、截短、损坏或发生身份冲突时，应以当前已确认范围为准，保留现有档案和源文件。已知的未覆盖区段可出现在 `gap`。完全没有记录过的后续缺失可能无法被检测，因此 `gap: null` 只表明当前没有记录到已知缺口。归档目录用于读取已确认的旧记录，完整恢复宿主会话及外部附件仍需要宿主源和其各自的存储。

如果要核对两句试验发言，可用下列命令，将 `$archiveEventsPath` 指向主会话归档的 `events.jsonl`，并把两句替换成宿主中保存的完整原文。再结合原记录的 `seq` 核对出处。

```powershell
$exam = [string[]]@(
  '第一次断开时，我把青签放到右侧。',
  '拆下插件时，我把白夹放到玻璃旁。'
)
$count = [ordered]@{}
foreach ($line in $exam) { $count[$line] = 0 }
Get-Content -LiteralPath $archiveEventsPath -Encoding utf8 | ForEach-Object {
  $r = $_ | ConvertFrom-Json
  if ($r.type -eq 'user/message' -and $r.data.source.kind -eq 'user') {
    $body = ($r.data.content | Where-Object type -eq 'text' |
      ForEach-Object { $_.text }) -join ''
    if ($exam -ccontains $body) { $count[$body]++ }
  }
}
$count
```


<a id="dsh-upgrade"></a>

## 7. 升级 DSH 前的兼容核对

Haimati 0.1.72 的 [DSH peer 依赖声明](../package.json) 只列出两个精确版本，`0.2.2-rc.1` 和 `0.2.2-rc.5`。后续 DSH 版本的兼容性未知。同版原实现在 rc.5 / Electron 44.7.0 完成桌面验证，公开件在 rc.5 用原生 CLI 和合成会话核验。两者都无法代替目标版本的验证。

1. **核对版本。** 记录实际运行的 DSH runtime 版本和拟用插件的声明。使用目标安装随附的 DSH 命令时，可用 `dsh --version` 辅助核对。rc.5 会检查运行版本是否符合包的声明，在安装、启用或启动加载时都可能拒绝不匹配的包。看到 `incompatible-version`，核对诊断中的包版本、实际 runtime 和未满足的要求。版本豁免只放宽这个检查门槛，不能修复 API 或存储不兼容。
2. **先在副本试用。** 用目标 DSH 建立独立试验 profile、合成身份和独立数据副本，确认 `dataRoot` 与目标主会话 ID。按第 3 节检查 `dsh-haimati` 的包级开关和 `haimati` 的组件开关。完全退出再重开同一试验 profile，确认组件显示「运行中」。管理页的「已安装」表示包已在当前 profile 中，是否生效要看组件是否显示「运行中」。发送一条合成发言，核对宿主记录和一次实际插件工具回执。
3. **按现象定位。** 组件显示运行中、当前会话却无功能时，先核对宿主记录里的会话 ID 是否匹配绑定。记重点可用、查档却无法派出时，核对宿主的预设注册与委派服务（`agentPresets`、`subagents` 和可用的 `spawn`）。确认版本不匹配应看宿主诊断。已授权的主会话持续挂载 `haimati_lookup`。闲聊等无需查档的场合，误调用只返回提示。参见[使用说明](USAGE.md)。

| 通过标准 | 可观察结果 |
| --- | --- |
| 查已有旧档 | 查到预先放入副本的旧档原话。核对说话人、事件时间和出处，引用保留旧会话 ID 与事件序号。 |
| 新发言归档 | 从宿主记录取新发言的实际会话 ID 和事件序号，在应属的主档只找到一次，其他主档未混入。等至少一个归档周期再对账，本主档仍为 1 次，其他主档仍为 0 次。 |
| 开场重点跨重启恢复 | 用 `haimati_remember` 设置 `opening: true`，取得成功回执。完全退出桌面和 runtime，重开同一试验 profile。用同一数据副本中一个已绑定的空白主会话开启相关话题，确认开场实际取回那条重点。 |
| 同进程热停用与补档 | 在桌面和 runtime 进程均未重启时，确认组件已停用。发一条合成消息，核对宿主已保存而归档计数为 0。再启用后核对补入 1 次，复查仍为 1，先前归档与重点保留。需要重启的结果不计为热切换通过。 |

只有目标 runtime 已有对应的插件支持声明，并且在隔离副本通过以上四项，才将升级用于长期会话。任一项不满足时保留当前正式环境，继续在副本核对。
