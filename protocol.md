# AutoJs6 VSCode Extension - 通信协议 (Protocol)

> 适用范围: AutoJs6 VSCode Extension 1.1.0+ 与 AutoJs6 6.8.0+ (协议 v2); v1 部分同样适用于旧版本; 第 3.2 节 (客户端身份) 适用于 AutoJs6 6.8.1+; 第 11 节 (调试) 适用于扩展 1.2.0+ 与 AutoJs6 6.8.1+; 第 12 节 (脚本生命周期) 适用于 AutoJs6 6.8.1+, 本扩展不使用.
> 任何第三方工具 (如 WebStorm 插件, 命令行脚本) 均可按本文实现与 AutoJs6 的直接通信 (AutoJs6 issue #116, #482).

## 1. 连接方式与端口

| 模式 | 监听方 | 默认端口 | 说明 |
|---|---|---|---|
| AutoJs6 客户端模式 | VSCode 插件 | `6347` | AutoJs6 主动连接至插件, 插件需放行防火墙 TCP 6347 (可通过 `autojs6.server.port` 修改) |
| AutoJs6 服务端模式 (局域网) | AutoJs6 | `7347` | 插件主动连接至设备 IP (或域名) |
| AutoJs6 服务端模式 (ADB) | AutoJs6 | `7347` | 插件执行 `adb forward tcp:<随机端口> tcp:7347` 后连接 `127.0.0.1:<随机端口>` |
| HTTP 命令桥 | VSCode 插件 | `10347` | 仅本机 (`127.0.0.1`), `GET /exec?cmd=<命令>&path=<路径>` 触发插件命令 |

## 2. 帧格式 (Frame)

所有 TCP 数据均以帧为单位, 帧头固定 8 字节, 大端序 (Big Endian):

```
+----------------------+----------------------+------------------+
| int32BE payload 长度 | int32BE 帧类型       | payload          |
+----------------------+----------------------+------------------+
```

| 帧类型 | 值 | 载荷 |
|---|---|---|
| JSON | `1` | UTF-8 编码的 JSON 文本 |
| BYTES | `2` | 原始字节 (目前仅用于项目 zip 归档) |

* 单帧最大长度 `64 MB`, 超出或类型非法视为协议失步, 双方均会断开连接.
* JSON 帧为一个对象: `{ "id"?: number, "type": string, "data"?: object, "md5"?: string }`.

## 3. 握手 (Hello)

连接建立后, **AutoJs6 先发送** `hello`, 插件收到后回复 `hello`:

```jsonc
// AutoJs6 -> 插件
{ "type": "hello", "data": {
    "device_name": "Xiaomi M2004J19C",
    "app_version": "6.8.0",
    "app_version_code": 5280,
    "device_id": "<android id>",
    "protocol_version": 2,         // 6.8.0+ 携带; 缺省视为 1
    "features": [ "heartbeat", "request", "fs", "bye", "fs.chunked", "pairing" ],  // 6.8.0+ 声明的能力
    "qr_token": "k3JxPzQ2mA9d"     // 可选, 扫描插件二维码连接时回传的一次性配对令牌 (见 3.1)
} }

// 插件 -> AutoJs6
{ "id": 1, "type": "hello", "data": {
    "extensionVersion": "1.1.0",   // AutoJs6 客户端模式要求 >= VSCODE_EXT_REQUIRED_VERSION (第三方客户端见 3.2)
    "protocolVersion": 2,          // 缺省视为 1
    "features": [ "heartbeat", "request", "fs", "bye", "fs.chunked", "pairing" ],
    "name": "DESKTOP-PC",          // 可选, 计算机名 (AutoJs6 管理器中展示)
    "platform": "win32",           // 可选, 插件所在平台
    "client": "vscode",            // 可选, 客户端类型, 缺省视为 "vscode" (见 3.2, AutoJs6 6.8.1+)
    "clientVersion": "1.3.0",      // 可选, 客户端自身的版本 (见 3.2); 另有可选的 "ide" (IDE 名称, 本扩展不发送)
    "errorMessage": "...",         // 可选, 携带时 AutoJs6 断开并展示该信息
    "pending": true                // 可选, 插件正在询问用户是否允许该设备连接 (见 3.1), 之后还会再发一次 hello
} }
```

* 插件侧 `handshakeTimeout` (默认 6 s) 内未收到 `hello` 则断开; AutoJs6 侧握手超时 6.4 s.
* 版本检查: 插件要求 `app_version_code >= requiredClientVersionCode`; AutoJs6 (客户端模式) 要求 `extensionVersion >= VSCODE_EXT_REQUIRED_VERSION`, 6.8.1+ 按客户端类型检查 (见 3.2). AutoJs6 服务端模式不检查对端版本.
* 协议版本协商: 双方取各自声明版本, 新特性 (心跳, 请求/响应) 仅在对端 `>= 2` 时启用, 以保持向下兼容.
* 能力声明: `features` 列出对端可用的扩展能力 (`fs.chunked` 分块读写, `pairing` 配对确认, `dap` 远程调试 (只由 AutoJs6 6.8.1+ 声明, 见第 11 节), `script.lifecycle` 脚本开始与结束的回报 (AutoJs6 6.8.1+, 双方都声明时启用, 见第 12 节)); 缺省视为仅具备 v1/v2 基础能力.

### 3.1 配对 (Pairing, 插件 1.1.0+ / AutoJs6 6.8.0+)

仅适用于 **AutoJs6 客户端模式** (设备主动连接插件). 插件收到 `hello` 后按顺序判断:

1. `qr_token` 有效 (由插件二维码签发, 10 分钟内且仅可使用一次): 直接接受并将 `device_id` 加入已信任列表.
2. `device_id` 已在信任列表: 直接接受.
3. 其他: 先回复 `{ "type": "hello", "data": { ..., "pending": true } }` (仅当对端声明 `pairing`), 然后弹窗询问用户 "允许并记住 / 仅本次允许 / 拒绝" (90 s 无响应视为拒绝).
   * 允许: 再发送一次正常 `hello` (不含 `pending`), 之后握手完成, 心跳开始.
   * 拒绝: 发送带 `errorMessage` 的 `hello` 并关闭连接; AutoJs6 不会自动重连.

AutoJs6 收到 `pending` 后保持 "连接中" 状态并提示 "等待 VSCode 端确认" (6.8.1+ 显示 3.2 中的客户端名称, 所以 `pending` 的 `hello` 也应携带 `client` 与 `ide`), 不触发握手超时. 插件的 "管理已信任设备 (Manage Trusted Devices)" 命令可移除信任;
`autojs6.server.confirmUnknownDevices` 为 `false` 时跳过询问 (仍会记录扫码信任).

### 3.2 客户端身份 (Client Identity, AutoJs6 6.8.1+)

客户端在回复的 `hello` 中用三个可选字段说明自己, 供 AutoJs6 检查最低版本并在提示与管理器中显示:

| 字段 | 类型 | 说明 |
|---|---|---|
| `client` | string | 客户端类型: `vscode` (本扩展), `jetbrains` (AutoJs6 JetBrains 插件), 其他工具自取名称 (如 `autojs6-cli`); 不区分大小写, 缺省或为空时视为 `vscode` |
| `clientVersion` | string | 客户端自身的版本; 本扩展与 `extensionVersion` 相同 |
| `ide` | string | 可选, IDE 名称 (如 `WebStorm 2026.2`), 仅用于显示 |

AutoJs6 客户端模式按 `client` 检查最低版本 (不满足时断开并显示所需的最低版本与对应插件的项目地址):

| `client` | 比较的字段 | 最低版本 |
|---|---|---|
| 缺省或 `vscode` | `extensionVersion` | `VSCODE_EXT_REQUIRED_VERSION` (6.8.1 为 `1.0.13`, 与 6.8.0 相同) |
| `jetbrains` | `clientVersion` | `JETBRAINS_PLUGIN_REQUIRED_VERSION` (6.8.1 为 `1.0.0`) |
| 其他 | `protocolVersion` | `2` |

* 显示: 客户端名称取 `ide`, 没有时取类型名 (`VSCode`, `JetBrains IDE`, 其他取值显示 `client` 原文), 用于连接与断开的提示, 等待确认的提示和管理器; 版本显示 `clientVersion`, 没有时显示 `extensionVersion`.
* 兼容: AutoJs6 6.8.0 及更早版本忽略这三个字段, 只按 `extensionVersion >= VSCODE_EXT_REQUIRED_VERSION` 放行, 界面仍显示 VSCode 字样. 因此第三方客户端要连接这些版本, 应在 `extensionVersion` 中填写它实现的协议所对应的扩展版本 (如 `1.1.0`, 见本文适用范围), 自身版本放在 `clientVersion`.
* 服务端模式 (客户端连接 AutoJs6) 不检查版本, 三个字段只用于显示.

```jsonc
// JetBrains 插件 -> AutoJs6
{ "id": 1, "type": "hello", "data": {
    "extensionVersion": "1.1.0",   // 兼容值: 已发布的 AutoJs6 只读取这个字段
    "protocolVersion": 2,
    "features": [ "heartbeat", "request", "fs", "bye", "fs.chunked", "pairing" ],
    "name": "DESKTOP-PC",
    "platform": "win32",
    "client": "jetbrains",
    "clientVersion": "1.0.0",
    "ide": "WebStorm 2026.2"
} }
```

## 4. 命令 (v1)

插件 -> AutoJs6, `type = "command"`, 由 `data.command` 区分:

| command | data 字段 | 说明 |
|---|---|---|
| `run` | `id`, `name`, `script`, `path?` | 运行脚本文本. `id` 用于后续 `stop`; `name` 为文件名 |
| `stop` | `id` | 停止由 `run` 启动的脚本 |
| `rerun` | 同 `run` | 停止后重新运行 (6.8.0+; 插件为兼容旧版仍以 `stop` + `run` 实现) |
| `stopAll` | - | 停止所有脚本 |
| `save` | `id`, `name`, `script`, `path?` | 保存到工作目录. `path` 为相对工作区的 POSIX 路径, 6.8.0+ 按目录结构保存 (旧版仅取文件名) |

项目命令使用 BYTES 帧 + `bytes_command` JSON 帧, 两帧顺序不限, 以 zip 的 MD5 (hex) 关联:

```jsonc
// 先发 BYTES 帧 (zip), 再发:
{ "id": 2, "type": "bytes_command", "md5": "<zip md5 hex>", "data": {
    "id": "D:\\projects\\demo",       // 项目唯一标识 (插件使用本地目录路径), AutoJs6 以其 MD5 命名缓存目录
    "name": "demo",                   // 保存到工作目录时的目录名
    "command": "run_project",         // 或 "save_project"
    "override": true,                 // true: zip 为完整项目, AutoJs6 先清空缓存目录 (6.8.0+)
    "deletedFiles": [ "a/b.js" ]      // 自上次同步以来删除的文件 (POSIX 相对路径), 6.8.0+ 同步删除
} }
```

AutoJs6 -> 插件:

| type | data | 说明 |
|---|---|---|
| `log` | `{ "log": "<一行日志>" }` | 每条 `console` 输出一帧 |
| `command` | `{ "\u00a0cmd\u00a0": "run", ... }` | 请求插件执行命令 (保留能力, 键名为 NBSP 包裹的 `cmd`) |
| `script` | `{ "event": "started" \| "ended", ... }` | 由本连接的命令启动的脚本开始 / 结束 (AutoJs6 6.8.1+, 只发给声明了 `script.lifecycle` 的连接, 见第 12 节) |

## 5. 心跳 (v2)

任一方在空闲时发送 `ping`, 对端立即回复 `pong`. 收到对端的任何字节均视为存活证明, 包括仍在传输中的帧 (单帧最大 64 MiB, 慢速网络上可能要传数分钟).

```jsonc
{ "id": 7, "type": "ping", "data": { "ts": 1758000000000 } }
{ "type": "pong", "data": { "ts": 1758000000000 } }
```

| 方 | 空闲发送间隔 | 超时判定 |
|---|---|---|
| 插件 | `autojs6.connection.heartbeatInterval` (默认 15 s) 内没有收到任何字节 | `ping` 写出后 `heartbeatTimeout` (默认 10 s) 内没有收到任何字节 |
| AutoJs6 | 20 s 内没有收到完整的消息 | 60 s 内没有收到任何字节, 且其间的第一个 `ping` 写出后已满 40 s |

超时后关闭连接, 随后按下文的重连规则处理.

传输大帧时 (插件 1.4.0+, AutoJs6 6.8.1+):

* `ping` 与其他帧按顺序发送, 排在一个大帧之后的 `ping` 要等对端读完该帧才能得到应答. 因此 `ping` 写出之前不开始计时, 只要对端仍在收走它之前的字节 (套接字仍能写入); 对端停止收走满一个时限 (插件为 `heartbeatTimeout`, AutoJs6 为 40 s) 仍判定超时. 同时最多一个 `ping` 在等待写出.
* 除此之外, 本端发出的内容不算对端的存活证明: 停止读取或不再应答的对端照旧超时.
* 接收一帧的途中每 5 s 发送一次 `ping` (插件: 且不长于 `heartbeatInterval` 的三分之一), 使正忙于发送的对端能看到本端的动静. 对端的 `pong` 排在它正在发送的帧之后, 本端不等待它.

更早的版本不同: AutoJs6 6.8.0 只认完整的入站消息, 一帧传输超过 60 - 80 s 时由 AutoJs6 断开. 插件 1.3.0 及更早版本 (以及 AutoJs6 JetBrains 插件 1.0.0) 的 `heartbeatTimeout` 从 `ping` 入队时算起, 一帧发送超过 25 - 30 s 时可能断开; AutoJs6 6.8.1+ 在接收途中发送的 `ping` 使它们也能保持连接.

### 5.1 主动断开通告 (`bye`, v2)

任一方**主动**关闭连接前发送 `bye`, 随后关闭 socket; 对端据此区分 "意外断开" 与 "对方有意关闭":

```jsonc
{ "type": "bye", "data": { "reason": "user" } }
```

| `reason` | 含义 | 对端是否可自动重连 |
|---|---|---|
| `user` | 用户显式断开 (VSCode 命令 / AutoJs6 抽屉开关或管理器) | 否, 且启动时不再恢复该连接 |
| `shutdown` | 进程退出 (VSCode 关闭 / `deactivate`) | 是 |
| `restart` | 即将重启 | 是 |
| `replaced` | 同一目标建立了新连接, 旧连接被替换 | 否 (新连接已存在) |

收到 `bye` 后读到流结束视为正常关闭, 不再报错. 未收到 `bye` 的断开 (进程被杀, 网络中断, 心跳超时) 一律视为意外断开.

### 5.2 自动重连

| 方 | 触发 | 策略 |
|---|---|---|
| 插件 (客户端 LAN / ADB) | 意外断开, 或 VSCode 启动时恢复上次连接 (`autojs6.connection.restoreOnStartup`) | 指数退避 1, 2, 4 ... 秒, 上限 `reconnectMaxDelay` (默认 10 s); 持续 `reconnectTimeout` (默认 300 s, 0 不限) 或 `maxReconnectAttempts` 次 (默认 0 不限); 窗口结束后提示一次并提供 "重试" / "不再自动恢复" |
| AutoJs6 (客户端模式, 6.8.0+) | 意外断开 (含 `bye(shutdown)`), 或应用启动时恢复 (管理器 "启动时恢复连接") | 退避 2, 4, 8, 16, 30 秒 (会话超过 10 分钟后 60 秒), 网络恢复时立即重试, 直至成功或用户停止; 握手被拒绝 (版本不符) 不重试 |

任一方显式断开 (`bye(user)`) 后, 双方均不再自动重连, 直至用户再次手动连接.

## 6. 请求 / 响应 (v2)

```jsonc
// 插件 -> AutoJs6
{ "id": 12, "type": "request", "data": { "method": "fs.list", "params": { "path": "/sdcard/脚本" } } }

// AutoJs6 -> 插件
{ "id": 12, "type": "response", "data": { "ok": true, "result": { ... } } }
{ "id": 12, "type": "response", "data": { "ok": false, "error": "Not found: /sdcard/x" } }
```

* `id` 由请求方分配并原样回传; 插件默认 30 s 超时 (文件读写 120 s).
* 所有 `fs.*` 路径必须位于外部存储目录 (`/storage/emulated/0`) 内, 否则返回 `Access denied`.

| method | params | result |
|---|---|---|
| `sys.info` | - | `{ appVersion, appVersionCode, protocolVersion, features, deviceName, sdk, workingDir, externalStorage }` |
| `fs.roots` | - | `{ workingDir, externalStorage, roots: [ { name, path } ] }` |
| `fs.list` | `{ path, hash? }` | `{ path, entries: [ { name, path, type: "file" \| "directory", size, mtime, md5? } ] }` (`hash: true` 时不超过 16 MB 的文件附带 `md5`, 6.8.0+) |
| `fs.stat` | `{ path }` | `{ path, exists, type?, size?, mtime? }` |
| `fs.read` | `{ path, encoding?: "utf8" \| "base64", offset?, length? }` | `{ path, size, offset, length, eof, encoding, content }` (单次最大 32 MB; `size` 为文件总长, 见 6.1) |
| `fs.write` | `{ path, content, encoding?, create?, overwrite?, mkdirs?, append? }` | `{ path, size, written, mtime }` (`append` 需文件已存在, 见 6.1) |
| `fs.mkdir` | `{ path }` | `{ path }` |
| `fs.delete` | `{ path, recursive? }` | `{ path }` |
| `fs.rename` | `{ path, newPath, overwrite? }` | `{ path }` |
| `script.run` | `{ path }` | `{ path, executionId? }` 运行设备上的脚本文件 (`executionId` 只在本连接声明了 `script.lifecycle` 时给出, 见第 12 节) |
| `script.list` | - | `{ scripts: [ ... ] }` 由开发连接启动且仍在运行的脚本 (AutoJs6 6.8.1+, 见 12.4) |
| `debug.info` | - | 3-Probe Debugger 与调试服务的状态, 见 11.1 (对端声明 `dap` 时可用) |
| `debug.start` | - | 启动调试服务并应答 `debug.info` 的结果, 见 11.1 |

错误信息以英文短语开头, 插件据此映射为 VSCode 文件系统错误: `Not found`, `Already exists`, `Is a directory`, `Not a directory`, `Access denied`.

### 6.1 分块传输 (`fs.chunked`, AutoJs6 6.8.0+)

对端声明 `fs.chunked` 时, 插件对超过 1 MiB 的文件按 1 MiB 分块并显示可取消的进度:

* 读取: 先 `fs.stat` 取 `size`, 再循环 `fs.read { offset, length }` 直到响应 `eof: true` (或返回 0 字节); `offset`/`length` 之一存在即视为分块读取.
* 写入: 首块 `fs.write { append: false, overwrite, create }` 覆盖 / 创建文件, 后续块 `append: true` 追加 (此时不再检查 `overwrite`); 取消时设备上的文件可能不完整.

### 6.2 拉取设备端变更 (Pull Project, 插件 1.1.0+)

"从设备拉取项目变更" 命令将设备上 `<工作目录>/<项目目录名>` (即 `save_project` 的保存位置) 与本地项目比较, 列出设备端新增 / 修改的文件供勾选拉回 (可逐文件预览差异):

* 插件递归 `fs.list { hash: true }` 遍历设备项目 (沿用 `project.json` 的 `ignore` 规则), 本地缺失的文件为 "新增", 大小或 `md5` 不同的为 "已修改".
* 旧版 AutoJs6 不返回 `md5` 时, 同大小且不超过 8 MB 的文件通过 `fs.read` 下载后按内容比较.
* 仅本地存在的文件只做提示, 不会删除; 拉取通过 `fs.read` (大文件分块, 见 6.1) 完成.

## 7. 二维码 (QR Code)

插件生成的二维码内容:

```
autojs6://connect?host=192.168.1.5&port=6347&name=MY-PC&alt=10.0.0.5:6347&v=2&token=k3JxPzQ2mA9d
```

AutoJs6 (6.8.0+) 客户端模式地址输入框的扫码按钮解析 `host` 与 `port` 并直接连接; 纯文本 `host[:port]` 亦可识别.
`token` 为插件签发的一次性配对令牌 (10 分钟内有效, 二维码刷新时更新), AutoJs6 6.8.0+ 在随后的 `hello` 中以 `qr_token` 回传, 插件校验通过后直接信任该设备 (见 3.1).

## 8. HTTP 命令桥

```
GET http://127.0.0.1:10347/exec?cmd=run&path=D:\demo\main.js
GET http://127.0.0.1:10347/exec?cmd=rerunProject&path=D:\demo
```

`cmd` 取值: `viewDocument` `connect` `disconnectAll` `run` `runOnDevice` `stop` `stopAll` `rerun` `save` `saveToDevice` `newUntitledFile` `newProject` `runProject` `saveProject` `showQrCode` `rerunProject`.
默认仅监听 `127.0.0.1`, 可通过 `autojs6.http.host` / `autojs6.http.port` / `autojs6.http.enabled` 调整.

## 9. 最小客户端示例 (Node.js)

```js
const net = require('net');
const HEADER = 8;
const sock = net.createConnection({ host: '192.168.1.20', port: 7347 });
let buf = Buffer.alloc(0);
const send = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj));
    const header = Buffer.alloc(HEADER);
    header.writeInt32BE(payload.length, 0);
    header.writeInt32BE(1, 4);
    sock.write(Buffer.concat([ header, payload ]));
};
sock.on('data', (chunk) => {
    buf = Buffer.concat([ buf, chunk ]);
    while (buf.length >= HEADER) {
        const len = buf.readInt32BE(0), type = buf.readInt32BE(4);
        if (buf.length < HEADER + len) break;
        const payload = buf.subarray(HEADER, HEADER + len);
        buf = buf.subarray(HEADER + len);
        if (type !== 1) continue;
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.type === 'hello') {
            send({ id: 1, type: 'hello', data: { extensionVersion: '1.1.0', protocolVersion: 2, client: 'demo-cli', clientVersion: '0.1.0' } });
            send({ id: 2, type: 'command', data: { command: 'run', id: 'demo', name: 'demo.js', script: 'toast("hi")' } });
        } else if (msg.type === 'ping') {
            send({ type: 'pong', data: msg.data });
        } else if (msg.type === 'log') {
            console.log(msg.data.log);
        }
    }
});
```

## 10. 局域网发现 (mDNS, AutoJs6 6.8.0+)

AutoJs6 服务端模式开启且 "局域网发现 (mDNS)" 打开时, 通过 Android NSD 注册服务:

```
类型: _autojs6._tcp.     实例名: AutoJs6 <型号>     端口: 7347
TXT:  v=<应用版本>  p=<协议版本>  n=<设备名>  id=<设备 ID>
```

插件 "客户端模式 | 局域网" 的连接列表使用 `bonjour-service` 浏览该类型, 发现的设备以 `[ 发现 ] - <设备名>` 列出 (地址为 A 记录 + SRV 端口).
Windows 下通配 socket 的组播可能只经某一 (虚拟) 网卡发出, 因此插件会为每个 IPv4 接口分别打开一个浏览 socket. `autojs6.discovery.enabled` 可关闭发现.

## 11. 调试 (`dap`, 扩展 1.2.0+ / AutoJs6 6.8.1+)

设备上的调试由 AutoJs6 官方插件 **3-Probe Debugger** 提供: 它在手机上运行 DAP (Debug Adapter Protocol) 服务端 (默认端口 `8347`) 与 Node.js Inspector 中继 (默认端口 `8348`), AutoJs6 负责发现插件, 在开发连接上应答调试请求并转发隧道帧. 本节写编辑器一侧的用法; AutoJs6 一侧的权威说明见 AutoJs6 仓库 `docs/dev/debug-adapter-protocol-v1.md` 的 "Development Connection Tunnel" 一节, 两者互相引用. 用户层面的用法见 README 的 "调试脚本".

### 11.1 能力与请求

* AutoJs6 能连到 3-Probe Debugger 时在 `hello` 的 `features` 中加入 `dap` (打包应用从不声明). 扩展自身不声明 `dap`; 对端没有 `dap` (或不支持请求 / 响应) 时, 扩展提示 AutoJs6 版本过旧.
* `debug.info` / `debug.start` 沿用第 6 节的 `request` / `response`. 失败的请求应答 `{ "ok": false, "error": "<code>: <message>" }`, `<code>` 为下表的 `reason`, `timeout` 或插件的错误码.

| method | params | result |
|---|---|---|
| `debug.info` | - | `{ supported, autoStart, available, reason?, pluginVersion?, pluginVersionCode?, state, dapPort?, relayPort?, lastErrorCode?, lastError?, tunnel }` |
| `debug.start` | - | 启动调试服务 (等同用户自己打开, 会被记住, 抽屉开关随之打开), 监听运行后应答与 `debug.info` 相同的结果; 最多等 15 s, 之后以 `timeout` 失败 |

| 字段 | 含义 |
|---|---|
| `supported` | 打包应用为 `false`, 此时 `available` 为 `false`, `reason` 为 `not_supported` |
| `autoStart` | AutoJs6 设置 "连接时启动调试服务" (默认开启) |
| `available` | 3-Probe Debugger 已安装, 已启用, 已激活, 已授权且与 AutoJs6 兼容 |
| `reason` | 不可用的原因: `not_installed`, `application_disabled`, `activation_required`, `plugin_disabled`, `authorization_required`, `incompatible`, `unavailable` |
| `pluginVersion`, `pluginVersionCode` | 已安装插件的版本 |
| `state` | 调试服务的状态: `stopped`, `starting`, `running`, `stopping`, `failed` |
| `dapPort`, `relayPort` | 监听中的端口, 只在 `state` 为 `running` 时给出 |
| `lastErrorCode`, `lastError` | 插件最近一次错误 |
| `tunnel` | 本连接是否有打开的隧道 |

扩展的处理: `available` 且 `running` 时直接使用 `dapPort`; `available` 但未运行时发 `debug.start`, 并轮询 `debug.info` 至多 15 s; 不可用时按 `reason` 给出提示与按钮 ("重试", "了解更多", 版本不兼容时另有 "查看 AutoJs6 发行版"), 不启动调试.

### 11.2 隧道帧 (`type: "dap"`)

经开发连接隧道调试时, 编辑器与 AutoJs6 之间以 JSON 帧 `{ "type": "dap", "data": { "kind": ..., ... } }` 传递 DAP 消息, 不需要额外的端口:

```jsonc
// 编辑器 -> AutoJs6: 打开本连接的隧道, 即 3-Probe Debugger 中的一个 DAP 会话
{ "type": "dap", "data": { "kind": "open", "clientName": "Visual Studio Code" } }
// 双向: 一条完整的 DAP 消息, payload 为不带 Content-Length 头的 JSON 文本
{ "type": "dap", "data": { "kind": "message", "payload": "<一条 DAP 消息>" } }
// 双向: 关闭隧道; AutoJs6 发出的 close 在出错时带 errorCode / errorMessage
{ "type": "dap", "data": { "kind": "close", "errorCode": "not_running", "errorMessage": "<说明>" } }
```

* `open`: `clientName` 可选 (缺省为连接 `hello` 中的名称), 超过 256 字节 (UTF-8) 时截断. 一条连接至多一条隧道: 第二个 `open` 关闭前一个会话并开始新会话. 因此经隧道时一台设备同一时间只有一个调试会话, 子脚本没有独立会话 (扩展把 `childSessions` 视为 `false` 并提示).
* `message`: 一帧一条完整的 DAP 消息, 不切分. 任一方向超过 16 MiB (UTF-8) 时双方以 `message_too_large` 结束隧道; 扩展不发这样的消息, 该请求在本地答失败. AutoJs6 与插件之间另有 64 KiB 的切分, 编辑器看不到.
* `close`: 编辑器发出的 `close` 不应答; AutoJs6 对每条隧道至多发一次 `close`. 插件自己的错误码 (例如 `too_many_sessions`, `internal`) 原样转达.

| errorCode | 含义 |
|---|---|
| `not_running` | 调试服务未运行 (`open` 时), 或隧道打开期间服务停止 |
| `not_open` | 没有隧道时收到 `message` |
| `message_too_large` | DAP 消息超过 16 MiB |
| `invalid_frame` | 未知的 `kind`, 或 `message` 没有 `payload` |
| `not_supported` | 该构建没有远程调试 (打包应用) |
| `handshake_required` | 握手完成前收到 `dap` 帧 |
| `internal` | 帧无法交给插件 |

生命周期: 连接断开即关闭其隧道; 握手完成, "连接时启动调试服务" 开启, 插件可用且用户没有用抽屉开关停止服务时, AutoJs6 在连接期间保持调试服务运行, 连接全部结束后关闭; `debug.start` 启动的服务不随连接结束, 直到用户关闭抽屉开关.

### 11.3 通道选择 (扩展)

扩展按调试配置的 `transport` (缺省 `auto`) 选择到达 DAP 服务端的通道:

| 开发连接 | `auto` 的通道 |
|---|---|
| ADB (服务端模式经 `adb forward`, 或设备经 USB 连接) | `adb forward tcp:0 tcp:<dapPort>` 后连接 `127.0.0.1:<本地端口>`; 会话结束时移除该转发 |
| 局域网 (服务端模式的设备地址, 或客户端模式中非回环的对端) | 先以 1.5 s 探测 `<设备地址>:<dapPort>`, 通则直连; 不通且对端声明 `dap` 时回落到隧道 |
| 其他 (例如客户端模式经 `adb reverse` 的回环连接) | 隧道 |

`transport: "tcp"` 只用直连 (不回落), `"tunnel"` 只用隧道; 配置自带 `host` 与 `port` 时跳过以上引导, 直接连接该地址 (通用 DAP 客户端, 子会话).

### 11.4 扩展在 DAP 之上的约定

* 启动来源: 本机单个文件以 `content` 下发编辑器中的文本 (含未保存的修改), `program` 保持本机绝对路径, 插件据此登记 本机路径 <-> 源名; 项目先按 `save_project` 保存到设备 (等设备副本的大小与 `md5` 与本机一致, 至多 30 s), 再以设备目录启动并设置 `localRoot` / `remoteRoot`; 设备文件 (`autojs6fs://<设备>/<路径>`) 以设备路径启动. 请求中的本设备 `autojs6fs` URI 换算成设备路径, 应答与事件里的设备路径换回 `autojs6fs` URI.
* 配对密钥 (局域网, 3-Probe Debugger 不在令牌模式时): 扩展在每个 `launch` / `attach` 中带 `savesPairingKey: true`; 已保存这台手机的密钥且配置中没有 `pairingKey` 与 `token` 时一并带上 `pairingKey`. 手机上选 "允许并记住" 后, 插件发自定义事件 `autojs6.pairingKey` `{ "action": "store", "key": "<密钥>", "deviceName"?: "<手机名>" }`, 扩展把密钥按手机存进 VS Code 的机密存储; 手机撤销这台电脑时发 `{ "action": "forget" }`, 扩展删除密钥. 该事件在扩展内部消化, 不转给 VS Code 与其他扩展, 密钥不进 launch.json, 设置, 会话配置与日志.
* Node.js 脚本: 插件在 `launch` 应答后发自定义事件 `autojs6.nodeInspector` (`protocol: "cdp"`, `host`, `port` (中继端口), `targetId`, `name`, `executionId`, `entryUrl`, `remoteRoot`, `waitForFrontendTimeoutMs`, `waitTimeoutAction`); 扩展随即以 VS Code 自带的 JavaScript 调试器发起 `node` 附加子会话: ADB 通道 (以及有 adb 的隧道通道) 先 `adb forward` 中继端口; 局域网通道与没有 adb 的隧道通道连 `<设备地址>:<port>`, 经扩展在 127.0.0.1 上开的本机管道转接 (免得电脑的 HTTP 代理截走 js-debug 的请求); 由本机入口与 `entryUrl` / `remoteRoot` 对齐 `localRoot` / `remoteRoot`, 父会话结束时一并结束. 中继放行回环连接 (3-Probe Debugger 不在令牌模式时), 以及与已放行的 DAP 会话同一地址的连接; 隧道会话的地址是开发连接的对端地址 (AutoJs6 在隧道打开时告知插件), 所以经隧道调试 Node.js 脚本时电脑经局域网到达中继, 3-Probe Debugger 的监听范围要设为局域网.
* 继续事件: 扩展照 DAP 原样转发 `continued` (DAP 的该事件没有原因字段); 脚本因 UI 线程暂停过久等原因自行继续时, 3-Probe Debugger 另发一条 `important` 输出说明原因.

## 12. 脚本生命周期 (`script.lifecycle`, AutoJs6 6.8.1+)

客户端可以获知由自己的命令启动的脚本何时开始, 何时结束, 例如让 IDE 的运行会话持续到脚本结束, 由 IDE 的停止按钮停止 (AutoJs6 JetBrains 插件的运行配置). 本扩展不使用这一能力, 也不声明它.

### 12.1 启用

* AutoJs6 6.8.1+ 在 `hello` 的 `features` 中声明 `script.lifecycle`; 客户端在自己回复的 `hello` 的 `features` 中也声明它时, AutoJs6 对这条连接启用本节的事件. 任一方不声明 (AutoJs6 6.8.0 及更早, 本扩展) 时这条连接的行为不变.
* 只报告由这条连接的命令启动的脚本: `run`, `rerun`, `run_project` (第 4 节) 与请求 `script.run` (第 6 节). 在设备上运行的脚本, 其他连接启动的脚本, 以及脚本自己 (例如用 `engines.execScript`) 启动的脚本都不报告.

```jsonc
// 客户端 -> AutoJs6 (节选)
{ "id": 1, "type": "hello", "data": { "protocolVersion": 2, "features": [ "heartbeat", "request", "fs", "bye", "fs.chunked", "pairing", "script.lifecycle" ], ... } }
```

### 12.2 事件 (`type: "script"`)

```jsonc
// AutoJs6 -> 客户端: 脚本开始
{ "type": "script", "data": {
    "event": "started",
    "id": "D:\\demo\\main.js",     // 原样回传: run / rerun / run_project 的 data.id, script.run 的 params.path
    "command": "run",              // run | rerun | run_project | script.run
    "executionId": 17,             // AutoJs6 的执行 id; 同一 id 多次运行时据此区分
    "name": "$remote/main.js",     // 可选, 设备日志与任务列表中显示的脚本名
    "ts": 1763520000000            // 设备时钟, 毫秒
} }

// AutoJs6 -> 客户端: 脚本结束
{ "type": "script", "data": {
    "event": "ended",
    "id": "D:\\demo\\main.js", "command": "run", "executionId": 17, "name": "$remote/main.js",
    "reason": "error",             // success | error | stopped
    "error": "ReferenceError: \"x\" is not defined. (main.js#3)",   // 仅 reason = error: 一行摘要 (至多 300 个字符), 完整的错误仍以 log 发送
    "durationMs": 3012,            // 从 started 到 ended
    "ts": 1763520003012
} }
```

| `reason` | 含义 |
|---|---|
| `success` | 脚本运行完毕 |
| `error` | 脚本因未捕获的错误结束 (含 `exit(error)`), 或在开始之前就失败 (例如 TypeScript 编译出错, 引擎插件不可用) |
| `stopped` | 脚本被中断: `stop`, `rerun`, `stopAll`, 设备上的停止操作, 或脚本自己调用 `exit()` |

### 12.3 规则

* 每次执行恰好一条 `started`, 随后恰好一条 `ended`, 按此顺序到达. `started` 是脚本开始执行的时刻 (TypeScript 脚本在编译之后, 引擎创建之后; Node.js 等插件引擎的运行时启动计入其后的执行时长); 在此之前就失败的执行也先发 `started` 再发 `ended` (`reason: "error"`, 两条的 `ts` 相同, `durationMs` 为 0).
* 命令没有启动任何执行时 (例如脚本无法运行, 项目缺少主脚本), 只发一条 `ended`: `executionId` 为 `null`, `reason` 为 `error`, `error` 为原因 (不明时为 `Failed to start script`), `durationMs` 为 0. `script.run` 此时另以错误应答.
* `rerun`: 先发旧执行的 `ended` (`stopped`), 再发新执行的 `started`; 新脚本开始时旧脚本的线程仍在收尾, 则在新的 `started` 之前报告旧的结束, 旧脚本稍后的实际结束不再报告.
* `stopAll`: 每个由开发连接启动且仍在运行的脚本各发一条 `ended` (`stopped`).
* 短脚本: 脚本可能在命令处理完之前就已开始甚至结束, 这样的执行同样收到完整的一对事件 (`ts` 是实际的时刻).
* 断开: AutoJs6 不重放事件, 连接断开期间结束的脚本不补发; 客户端在连接断开时自行结束会话, 或重连后用 `script.list` (12.4) 接回仍在运行的脚本.
* 不同执行之间的事件没有顺序保证 (`rerun` 除外), 客户端按 `executionId` 跟踪.

### 12.4 `script.list` 与 `script.run` 的结果

| method | params | result |
|---|---|---|
| `script.list` | - | `{ scripts: [ { id, command, executionId, name?, startedAt?, own } ] }` |
| `script.run` | `{ path }` | `{ path, executionId }` (`executionId` 只在本连接声明了 `script.lifecycle` 时给出) |

* `script.list` 列出由声明了 `script.lifecycle` 的连接启动且仍在运行的脚本 (不声明的连接启动的脚本不登记); 任何连接都可以请求. `startedAt` 是已发 `started` 的时刻, 还没开始的脚本不给出; `own` 表示由本连接启动.
* 接回: 请求方声明了 `script.lifecycle` 时, 启动它们的连接已关闭的脚本改由请求方接收之后的事件 (结果中 `own` 为 `true`). 例如 IDE 自动重连后先请求 `script.list`, 列表中的脚本仍在运行, 继续等它们的 `ended`; 不在列表中的已经结束 (原因不明).
* AutoJs6 6.8.0 对 `script.list` 应答 `Unknown method: script.list`; 请求前先检查 `hello` 的 `features`.

### 12.5 兼容

* 只增改动: 不声明 `script.lifecycle` 的连接收不到 `script` 帧, `script.run` 的结果与 6.8.0 相同.
* AutoJs6 6.8.0 不声明 `script.lifecycle`, 客户端无从得知脚本何时结束, 应退化为 "命令发出即结束" (AutoJs6 JetBrains 插件即如此), 停止仍用 `stop` / `stopAll`.
