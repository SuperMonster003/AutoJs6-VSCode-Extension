/**
 * Launch and attach configurations of the `autojs6` debugger (roadmap P5.1 / P5.3, decisions T16 / T25, appendix D of
 * the 3-Probe Debugger roadmap; the three frontends share the same properties).
 * zh-CN: `autojs6` 调试器的启动与附加配置 (路线图 P5.1 / P5.3, 决策 T16 / T25, 3-Probe Debugger 路线图附录 D; 三个前端共用同一组属性).
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

import * as path from 'path';
import { t } from './i18n';

export const DEBUG_TYPE = 'autojs6';

/** The scheme of device files opened through the remote file system. zh-CN: 经远程文件系统打开的设备文件所用的方案. */
export const DEVICE_FILE_SCHEME = 'autojs6fs';

export type Transport = 'auto' | 'tcp' | 'tunnel';
export const TRANSPORTS: readonly Transport[] = [ 'auto', 'tcp', 'tunnel' ];

export type LaunchEngine = 'auto' | 'rhino' | 'node';
export const LAUNCH_ENGINES: readonly LaunchEngine[] = [ 'auto', 'rhino', 'node' ];

/** Appendix D defaults (the adapter applies them as well; listed for the configuration UI and tests). zh-CN: 附录 D 的默认值. */
export const CONFIGURATION_DEFAULTS = {
    stopOnEntry: false,
    waitForTarget: false,
    justMyCode: true,
    stopAllThreads: true,
    uiThreadPauseTimeoutMs: 60_000,
    debugChildScripts: true,
    childSessions: false,
    transport: 'auto' as Transport,
    engine: 'auto' as LaunchEngine,
    launchTerminateOnDisconnect: true,
    attachTerminateOnDisconnect: false,
} as const;

/** The properties of appendix D plus the ones the extension fills in. zh-CN: 附录 D 的属性, 以及扩展填写的属性. */
export interface AutoJs6DebugConfiguration {
    type: string;
    request: 'launch' | 'attach' | string;
    name: string;
    program?: string;
    content?: string;
    project?: string;
    engine?: LaunchEngine;
    stopOnEntry?: boolean;
    targetId?: string;
    targetName?: string;
    waitForTarget?: boolean;
    waitTimeoutMs?: number;
    localRoot?: string;
    remoteRoot?: string;
    pathMappings?: { localPath: string; remoteName: string }[];
    justMyCode?: boolean;
    stopAllThreads?: boolean;
    uiThreadPauseTimeoutMs?: number;
    debugChildScripts?: boolean;
    childSessions?: boolean;
    device?: string;
    host?: string;
    port?: number;
    transport?: Transport;
    token?: string;
    terminateOnDisconnect?: boolean;
    [key: string]: any;
}

/**
 * What a script file runs on, by its name (AutoJs6 `JavaScriptSource.isNodeJsFileName`, `RemoteScriptRunner`): Node.js
 * for `.mjs`, `.cjs`, `.mts`, `.cts` and `.node.js`, TypeScript (compiled for Rhino) for `.ts` / `.tsx`, Rhino for other
 * `.js` files; Bun, QuickJS and the other languages have no debugger.
 * zh-CN: 按文件名判断脚本运行在什么上 (AutoJs6 `JavaScriptSource.isNodeJsFileName`, `RemoteScriptRunner`): `.mjs`, `.cjs`, `.mts`, `.cts`
 * 与 `.node.js` 为 Node.js, `.ts` / `.tsx` 为 TypeScript (编译后在 Rhino 上运行), 其他 `.js` 为 Rhino; Bun, QuickJS 与其他语言没有调试器.
 */
export type ScriptKind = 'javascript' | 'typescript' | 'node' | 'unsupported';

export function scriptKindOf(fileName: string): ScriptKind {
    const name = fileName.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
    if (name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')) {
        return 'unsupported';
    }
    if (/\.(bun|quickjs)\.(js|ts|tsx)$/.test(name)) {
        return 'unsupported';
    }
    if (/\.(mjs|cjs|mts|cts)$/.test(name) || name.endsWith('.node.js')) {
        return 'node';
    }
    if (/\.(ts|tsx)$/.test(name)) {
        return 'typescript';
    }
    if (name.endsWith('.js')) {
        return 'javascript';
    }
    return 'unsupported';
}

/** A short label of a script kind for configuration names. zh-CN: 脚本类型的简短标签, 用于配置名称. */
export function scriptKindLabel(kind: ScriptKind): string {
    switch (kind) {
        case 'node':
            return 'Node.js';
        case 'typescript':
            return 'TypeScript';
        default:
            return 'JavaScript';
    }
}

/** `autojs6fs://<device>/<path>` split into the device id and the device path. zh-CN: 把设备文件 URI 拆成设备 id 与设备路径. */
export function parseDeviceFileUri(value: string): { deviceId: string; path: string } | null {
    const match = /^autojs6fs:\/\/([^/]*)(\/.*)?$/i.exec(value);
    if (!match) {
        return null;
    }
    try {
        const devicePath = decodeURIComponent(match[2] || '/');
        return { deviceId: decodeURIComponent(match[1]), path: devicePath };
    } catch {
        return null;
    }
}

/**
 * The URI of a device file as the remote file system writes it (`remoteFs.remoteUri`): the device id as the authority,
 * percent-encoded like `vscode.Uri#toString` does for the path.
 * zh-CN: 远程文件系统所用的设备文件 URI (`remoteFs.remoteUri`): 设备 id 为 authority, 路径按 `vscode.Uri#toString` 的方式编码.
 */
export function deviceFileUri(deviceId: string, devicePath: string): string {
    const p = devicePath.startsWith('/') ? devicePath : `/${devicePath}`;
    return `${DEVICE_FILE_SCHEME}://${encodeURIComponent(deviceId)}${p.split('/').map(encodeURIComponent).join('/')}`;
}

/** A local absolute path of this computer (POSIX, UNC or drive path). zh-CN: 本机的绝对路径 (POSIX, UNC 或盘符路径). */
export function isLocalAbsolute(value: string, platform: NodeJS.Platform = process.platform): boolean {
    if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
        return true;
    }
    return platform !== 'win32' && value.startsWith('/');
}

/** A device path: absolute POSIX path that is not a path of this computer. zh-CN: 设备路径: 不是本机路径的 POSIX 绝对路径. */
export function looksLikeDevicePath(value: string, platform: NodeJS.Platform = process.platform, existsLocally: (p: string) => boolean = () => false): boolean {
    if (!value.startsWith('/') || value.startsWith('//')) {
        return false;
    }
    return platform === 'win32' || !existsLocally(value);
}

/** Where the script of a `launch` comes from (P5.3). zh-CN: `launch` 的脚本从哪里来 (P5.3). */
export type LaunchSource =
    | { kind: 'text'; content: string; program?: string }
    | { kind: 'localFile'; localPath: string }
    | { kind: 'project'; localDir: string }
    | { kind: 'deviceFile'; devicePath: string; deviceId?: string };

/**
 * Decides the source of a launch from `content`, `project` and `program`; returns an error text for a configuration
 * that names none or several conflicting ones.
 * zh-CN: 由 `content`, `project` 与 `program` 判定启动的来源; 一个都没有或互相冲突时返回错误文本.
 */
export function launchSourceOf(config: AutoJs6DebugConfiguration, platform: NodeJS.Platform = process.platform, existsLocally: (p: string) => boolean = () => false): LaunchSource | string {
    const program = typeof config.program === 'string' && config.program.trim() ? config.program.trim() : undefined;
    const project = typeof config.project === 'string' && config.project.trim() ? config.project.trim() : undefined;
    if (typeof config.content === 'string') {
        if (project) {
            return t('A launch takes either "content" or "project", not both');
        }
        return { kind: 'text', content: config.content, program };
    }
    if (project) {
        if (program) {
            return t('A launch takes either "program" or "project", not both');
        }
        return { kind: 'project', localDir: project };
    }
    if (!program) {
        return t('A launch needs "program", "project" or "content"; open a script and start debugging, or add one of them to launch.json');
    }
    const remote = parseDeviceFileUri(program);
    if (remote) {
        return { kind: 'deviceFile', devicePath: remote.path, deviceId: remote.deviceId };
    }
    if (looksLikeDevicePath(program, platform, existsLocally)) {
        return { kind: 'deviceFile', devicePath: program };
    }
    return { kind: 'localFile', localPath: program };
}

const BOOLEAN_KEYS = [ 'stopOnEntry', 'waitForTarget', 'justMyCode', 'stopAllThreads', 'debugChildScripts', 'childSessions', 'terminateOnDisconnect' ];

/**
 * Checks the types of the appendix D properties; returns the first problem or null. The adapter checks them again,
 * this only gives an early, editor-side message.
 * zh-CN: 检查附录 D 属性的类型, 返回第一个问题或 null. 适配器还会再检查, 这里只是让编辑器尽早提示.
 */
export function validateConfiguration(config: AutoJs6DebugConfiguration): string | null {
    if (config.request !== 'launch' && config.request !== 'attach') {
        return t('"request" must be "launch" or "attach"');
    }
    for (const key of BOOLEAN_KEYS) {
        if (config[key] !== undefined && typeof config[key] !== 'boolean') {
            return t('"{0}" must be true or false', key);
        }
    }
    if (config.transport !== undefined && !TRANSPORTS.includes(config.transport)) {
        return t('"transport" must be "auto", "tcp" or "tunnel"');
    }
    if (config.engine !== undefined && !LAUNCH_ENGINES.includes(config.engine)) {
        return t('"engine" must be "auto", "rhino" or "node"');
    }
    if (config.uiThreadPauseTimeoutMs !== undefined && !(Number.isInteger(config.uiThreadPauseTimeoutMs) && config.uiThreadPauseTimeoutMs >= 0)) {
        return t('"uiThreadPauseTimeoutMs" must be a whole number of milliseconds, 0 or more');
    }
    if (config.waitTimeoutMs !== undefined && !(Number.isInteger(config.waitTimeoutMs) && config.waitTimeoutMs > 0)) {
        return t('"waitTimeoutMs" must be a whole number of milliseconds above 0');
    }
    if (config.port !== undefined && !(Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535)) {
        return t('"port" must be a TCP port (1 - 65535)');
    }
    if ((config.host !== undefined) !== (config.port !== undefined)) {
        return t('"host" and "port" go together');
    }
    if ((config.localRoot !== undefined) !== (config.remoteRoot !== undefined)) {
        return t('"localRoot" and "remoteRoot" go together');
    }
    if (config.pathMappings !== undefined) {
        if (!Array.isArray(config.pathMappings) || config.pathMappings.some(m => !m || typeof m.localPath !== 'string' || !m.localPath || typeof m.remoteName !== 'string' || !m.remoteName)) {
            return t('"pathMappings" must be a list of {localPath, remoteName}');
        }
    }
    for (const key of [ 'program', 'content', 'project', 'targetId', 'targetName', 'device', 'host', 'token', 'localRoot', 'remoteRoot' ]) {
        if (config[key] !== undefined && typeof config[key] !== 'string') {
            return t('"{0}" must be a string', key);
        }
    }
    return null;
}

/**
 * The configuration F5 uses without a launch.json: debug [fileName] (a local path or a device file URI).
 * zh-CN: 没有 launch.json 时 F5 使用的配置: 调试 [fileName] (本地路径或设备文件 URI).
 */
export function currentFileConfiguration(fileName: string): AutoJs6DebugConfiguration {
    const remote = parseDeviceFileUri(fileName);
    const base = remote ? path.posix.basename(remote.path) : path.basename(fileName);
    return {
        type: DEBUG_TYPE,
        request: 'launch',
        name: t('AutoJs6: Debug {0}', base),
        program: fileName,
    };
}

/**
 * The relative path from [root] to [child] (both POSIX), or null when [child] is not inside [root].
 * zh-CN: 从 [root] 到 [child] 的相对路径 (都是 POSIX), [child] 不在 [root] 之下时为 null.
 */
export function posixRelativeInside(root: string, child: string): string | null {
    const r = root.replace(/\/+$/, '') || '/';
    if (child === r) {
        return '';
    }
    const prefix = r === '/' ? '/' : `${r}/`;
    return child.startsWith(prefix) ? child.slice(prefix.length) : null;
}

/**
 * `localRoot` / `remoteRoot` for the `node` attach of a Node.js launch (P5.4): the device entry [entryPath] lies
 * below [remoteRoot]; the local entry [localEntry] is the same file on this computer, so the local root is the local
 * entry with the relative part cut off. Falls back to the two parent directories when the names do not line up.
 * zh-CN: Node.js 启动的 `node` 附加所用的 `localRoot` / `remoteRoot` (P5.4): 设备入口 [entryPath] 在 [remoteRoot] 之下, 本地入口 [localEntry]
 * 是本机上的同一个文件, 去掉相对部分即得本地根目录; 名字对不上时退回两者的父目录.
 */
export function nodeAttachRoots(localEntry: string, entryPath: string, remoteRoot: string | undefined): { localRoot: string; remoteRoot: string } {
    const localPosix = localEntry.replace(/\\/g, '/');
    const separator = localEntry.includes('\\') && !localEntry.includes('/') ? '\\' : '/';
    const relative = remoteRoot ? posixRelativeInside(remoteRoot, entryPath) : null;
    if (relative && localPosix.endsWith(`/${relative}`)) {
        const localRoot = localPosix.slice(0, localPosix.length - relative.length - 1);
        return { localRoot: separator === '\\' ? localRoot.replace(/\//g, '\\') : localRoot, remoteRoot: remoteRoot!.replace(/\/+$/, '') || '/' };
    }
    return { localRoot: path.dirname(localEntry), remoteRoot: path.posix.dirname(entryPath) };
}

/** How the `node` attach finds the local files of a Node.js launch (P5.4). zh-CN: `node` 附加怎样找到 Node.js 启动的本地文件. */
export type NodeAttachMapping =
    | { localRoot: string; remoteRoot: string }
    | { sourceMapPathOverrides: Record<string, string>; resolveSourceMapLocations: null };

/**
 * The mapping for the `node` attach: a script that runs from a file on the device ([entryUrl] a `file:` URL or an
 * absolute path; since AutoJs6 6.8.1 also a plain text from this computer, as a file of the same name, gap G3 / Q138 A)
 * lines its folder up with the local one ([nodeAttachRoots]); a TypeScript text (`.mts` / `.cts`) runs under the bare
 * name of its compiled entry (T114), which js-debug cannot rebase onto a folder, so the local file's name is mapped to
 * the local file instead (the source in the compiled entry's inline source map), and source maps are read wherever
 * the script is (js-debug reads them only inside the workspace by default).
 * zh-CN: `node` 附加的映射: 从设备上的文件运行的脚本 ([entryUrl] 是 `file:` URL 或绝对路径; AutoJs6 6.8.1 起本机的普通文本也以同名文件运行, 缺口 G3 /
 * Q138 A) 把其目录与本地目录对齐 ([nodeAttachRoots]); TypeScript 文本 (`.mts` / `.cts`) 以其编译产物的裸名称运行 (T114), js-debug 无法把它换算到某个
 * 目录, 所以改为把本地文件名映射到本地文件 (编译产物内联源映射里的源文件), 并允许在脚本所在的任何位置读取源映射 (js-debug 默认只读工作区内的).
 */
export function nodeAttachMapping(localEntry: string, entryUrl: string, remoteRoot: string | undefined): NodeAttachMapping {
    const entryPath = fileUrlToPath(entryUrl);
    if (entryPath.startsWith('/')) {
        return nodeAttachRoots(localEntry, entryPath, remoteRoot);
    }
    const name = localEntry.split(/[\\/]/).pop() || localEntry;
    return { sourceMapPathOverrides: { [name]: localEntry }, resolveSourceMapLocations: null };
}

/** `file:///a/b.js` -> `/a/b.js`; other values come back unchanged. zh-CN: 把 file URL 换成路径, 其他值原样返回. */
export function fileUrlToPath(value: string): string {
    if (!/^file:\/\//i.test(value)) {
        return value;
    }
    try {
        return decodeURIComponent(new URL(value).pathname);
    } catch {
        return value;
    }
}
