/**
 * The scenarios of the device integration tests (3-Probe roadmap P5.2 - P5.4, Q117), run inside VS Code. Each check
 * prints one line `PASS|FAIL <label> | <key values>`; no script text, evaluated expressions, tokens or values beyond the
 * fixtures' own numbers are printed.
 * zh-CN: 设备集成测试的场景 (3-Probe 路线图 P5.2 - P5.4, Q117), 在 VS Code 内运行. 每项检查打印一行 `PASS|FAIL <标签> | <关键数值>`; 不打印脚本文本,
 * 被求值的表达式, 令牌, 也不打印样例数字以外的值.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { deviceFileUri } from '../../debugConfig';
import { DEVICE_CHILD, DEVICE_SAMPLE, LINES, NODE_PROJECT_NAME, PROJECT_NAME } from '../fixtures';

interface Check {
    ok: boolean;
    label: string;
    detail: string;
}

interface Recorded {
    session: vscode.DebugSession;
    /** Messages from the adapter. zh-CN: 适配器发出的消息. */
    messages: any[];
    /** Messages VS Code sent to the adapter. zh-CN: VS Code 发给适配器的消息. */
    received: any[];
    terminated: boolean;
}

const checks: Check[] = [];
const sessions = new Map<string, Recorded>();
const workspace = process.env.AJ6_ITEST_WORKSPACE!;
const serial = process.env.AJ6_ITEST_SERIAL || '';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function check(ok: boolean, label: string, detail = '') {
    checks.push({ ok, label, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` | ${detail}` : ''}`);
}

async function until<T>(probe: () => T | undefined | null | false, timeoutMs: number, what: string): Promise<T> {
    const started = Date.now();
    for (;;) {
        const value = probe();
        if (value) {
            return value as T;
        }
        if (Date.now() - started > timeoutMs) {
            throw new Error(`timeout (${timeoutMs} ms) waiting for ${what}`);
        }
        await sleep(100);
    }
}

function record(session: vscode.DebugSession): Recorded {
    let entry = sessions.get(session.id);
    if (!entry) {
        entry = { session, messages: [], received: [], terminated: false };
        sessions.set(session.id, entry);
    }
    return entry;
}

/** Where a frame is, without the folders of this computer. zh-CN: 帧的位置, 不含本机目录. */
function where(frame: any): string {
    const p = String(frame?.source?.path || '');
    const kind = /^[a-z]:[\\/]/i.test(p) ? 'local' : p.includes('://') ? p.split('://')[0] : p.startsWith('/') ? 'device' : frame?.source?.sourceReference ? 'ref' : 'none';
    return `${kind} ${path.posix.basename(p.split(path.win32.sep).join('/')) || frame?.source?.name || '?'}:${frame?.line}:${frame?.column}`;
}

function samePath(a: string | undefined, b: string): boolean {
    if (!a) {
        return false;
    }
    const norm = (p: string) => decodeURIComponent(p).replace(/\\/g, '/').toLowerCase();
    return norm(a) === norm(b);
}

/** The sessions started after [since] whose type is one of [types]. zh-CN: [since] 之后启动的指定类型会话. */
function sessionsOf(types: string[], since: number): Recorded[] {
    return Array.from(sessions.values()).filter((r, i) => i >= since && types.includes(r.session.type));
}

function stoppedEvents(r: Recorded): any[] {
    return r.messages.filter(m => m.type === 'event' && m.event === 'stopped');
}

async function waitStop(r: Recorded, count: number, timeoutMs = 60_000): Promise<any> {
    return until(() => stoppedEvents(r).length >= count && stoppedEvents(r)[count - 1], timeoutMs, `stop #${count} in ${r.session.type}`).catch((e: Error) => {
        // What 3-Probe Debugger said to the person (notices and errors only, no script output). zh-CN: 3-Probe Debugger 对用户说的话 (只有提示与错误, 不含脚本输出).
        const said = r.messages
            .filter(m => (m.type === 'event' && m.event === 'output' && (m.body?.category === 'important' || m.body?.category === 'stderr')) || (m.type === 'response' && !m.success))
            .map(m => (m.type === 'response' ? `${m.command}: ${m.message}` : String(m.body.output).trim()).slice(0, 200));
        throw new Error(`${e.message}; ended ${r.terminated}; said: ${said.join(' / ') || 'nothing'}`);
    });
}

async function lastResponse(r: Recorded, command: string, after: number): Promise<any> {
    return until(() => r.messages.slice(after).reverse().find(m => m.type === 'response' && m.command === command), 10_000, `${command} response`);
}

async function stack(r: Recorded, threadId: number): Promise<any[]> {
    const mark = r.messages.length;
    await r.session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 20 });
    const response = await lastResponse(r, 'stackTrace', mark);
    return response.body?.stackFrames || [];
}

async function variables(r: Recorded, frameId: number): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    const scopes = await r.session.customRequest('scopes', { frameId });
    for (const scope of scopes.scopes || []) {
        if (!scope.variablesReference || (scope.expensive && /global/i.test(String(scope.name)))) {
            continue;
        }
        const listed = await r.session.customRequest('variables', { variablesReference: scope.variablesReference, start: 0, count: 200 });
        for (const v of listed.variables || []) {
            if (!values.has(v.name)) {
                values.set(v.name, String(v.value));
            }
        }
    }
    return values;
}

function addBreakpoint(uri: vscode.Uri, line: number): vscode.SourceBreakpoint {
    const bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)));
    vscode.debug.addBreakpoints([ bp ]);
    return bp;
}

function folder(): vscode.WorkspaceFolder | undefined {
    return vscode.workspace.workspaceFolders?.[0];
}

async function start(config: vscode.DebugConfiguration): Promise<Recorded> {
    const before = sessions.size;
    const started = await vscode.debug.startDebugging(folder(), config);
    if (!started) {
        throw new Error('startDebugging returned false');
    }
    return until(() => sessionsOf([ 'autojs6' ], before)[0], 30_000, 'the autojs6 session');
}

async function finish(r: Recorded, threadId: number) {
    try {
        await r.session.customRequest('continue', { threadId });
    } catch {
        // The script may have ended already. zh-CN: 脚本可能已经结束.
    }
    await until(() => r.terminated, 60_000, `end of ${r.session.name}`).catch(async () => {
        await vscode.debug.stopDebugging(r.session);
    });
}

function planOf(r: Recorded): string {
    return String(r.session.configuration.__autojs6?.channel || '?');
}

/* Scenarios. zh-CN: 场景. */

async function rhinoFile(label: string, extra: object, expectedChannel: string) {
    const file = path.join(workspace, 'rhino', 'demo.js');
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.demoMessage);
    try {
        const t0 = Date.now();
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file, ...extra });
        check(planOf(r) === expectedChannel, `${label}: channel`, planOf(r));
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === LINES.demoMessage, `${label}: breakpoint maps to the local file`,
            `line ${frames[0]?.line}, ${Date.now() - t0} ms to the stop`);
        const values = await variables(r, frames[0].id);
        check(values.get('total') === '6', `${label}: variables`, `total=${values.get('total')}`);
        await finish(r, stop.body.threadId);
        check(true, `${label}: session ended`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/**
 * P5.1 / P5.3: "Debug Script" on the active editor (the editor title button; F5 without a launch.json resolves to the
 * same configuration) sends the editor's text, unsaved changes included.
 * zh-CN: P5.1 / P5.3: 对活动编辑器执行 "调试脚本" (编辑器标题按钮; 没有 launch.json 时 F5 解析为同一配置), 下发编辑器中的文本, 包括未保存的修改.
 */
async function currentFile() {
    const label = 'adb-current-file';
    const file = path.join(workspace, 'rhino', 'demo.js');
    const document = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(document);
    const line = document.lineAt(2);
    await editor.edit(edit => edit.replace(line.range, '    total += i * 2;'));
    const bp = addBreakpoint(document.uri, LINES.demoMessage);
    try {
        const before = sessions.size;
        await vscode.commands.executeCommand('extension.debugCurrentFile');
        const r = await until(() => sessionsOf([ 'autojs6' ], before)[0], 30_000, 'the autojs6 session');
        check(r.session.configuration.request === 'launch' && samePath(r.session.configuration.program, file), `${label}: configuration of the active file`, String(r.session.name));
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === LINES.demoMessage, `${label}: breakpoint`, `line ${frames[0]?.line}`);
        const values = await variables(r, frames[0].id);
        check(values.get('total') === '12', `${label}: the unsaved text went with the launch`, `total=${values.get('total')}`);
        await finish(r, stop.body.threadId);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
        // The debug session may have moved the focus; revert this document, not whatever editor is active.
        // zh-CN: 调试会话可能移走了焦点; 还原这个文档, 而不是当前活动的编辑器.
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        check(!document.isDirty, `${label}: the edit was reverted after the check`);
    }
}

async function typescriptFile() {
    const label = 'adb-ts';
    const file = path.join(workspace, 'rhino', 'typed.ts');
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.typedReturn);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file });
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === LINES.typedReturn, `${label}: TypeScript breakpoint on the .ts line`, `line ${frames[0]?.line}`);
        const values = await variables(r, frames[0].id);
        check(values.get('squared') === '25', `${label}: variables`, `squared=${values.get('squared')}`);
        await finish(r, stop.body.threadId);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

async function project() {
    const label = 'adb-project';
    const dir = path.join(workspace, PROJECT_NAME);
    const util = path.join(dir, 'lib', 'util.js');
    const bp = addBreakpoint(vscode.Uri.file(util), LINES.utilReturn);
    try {
        const t0 = Date.now();
        const r = await start({ type: 'autojs6', request: 'launch', name: label, project: dir });
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, util) && frames[0]?.line === LINES.utilReturn, `${label}: breakpoint in a required module`,
            `line ${frames[0]?.line}, ${Date.now() - t0} ms incl. save_project`);
        const caller = frames.find(f => samePath(f.source?.path, path.join(dir, 'main.js')));
        check(caller?.line === LINES.mainCall, `${label}: caller frame maps to main.js`, `line ${caller?.line}`);
        const values = await variables(r, frames[0].id);
        check(values.get('doubled') === '42', `${label}: variables`, `doubled=${values.get('doubled')}`);
        check(String(r.session.configuration.remoteRoot || '').endsWith(`/${PROJECT_NAME}`), `${label}: remoteRoot`, String(r.session.configuration.remoteRoot));
        await finish(r, stop.body.threadId);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

async function deviceFile() {
    const label = 'adb-device-file';
    const api = vscode.extensions.getExtension('003.autojs6-vscode-ext')!.exports;
    const device = api.devices.devices[0];
    const uri = vscode.Uri.parse(deviceFileUri(device.deviceId, DEVICE_SAMPLE));
    const bp = addBreakpoint(uri, LINES.deviceReturn);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: uri.toString() });
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        const top = String(frames[0]?.source?.path || '');
        check(top.startsWith('autojs6fs://') && samePath(top, uri.toString()) && frames[0]?.line === LINES.deviceReturn,
            `${label}: breakpoint maps to the device file`, `line ${frames[0]?.line}, scheme ${top.split(':')[0]}`);
        const values = await variables(r, frames[0].id);
        check(values.get('sum') === '42', `${label}: variables`, `sum=${values.get('sum')}`);
        await finish(r, stop.body.threadId);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/**
 * P3.8: with `childSessions: true` the child script started by `engines.execScriptFile` gets a debug session of its
 * own (a `startDebugging` reverse request), stops on a breakpoint in the device file and ends on its own.
 * zh-CN: P3.8: `childSessions: true` 时, `engines.execScriptFile` 启动的子脚本得到自己的调试会话 (反向请求 `startDebugging`), 停在设备文件的断点上并自行结束.
 */
async function childSession() {
    const label = 'adb-child';
    const api = vscode.extensions.getExtension('003.autojs6-vscode-ext')!.exports;
    const device = api.devices.devices[0];
    const parentFile = path.join(workspace, 'rhino', 'parent.js');
    const childUri = vscode.Uri.parse(deviceFileUri(device.deviceId, DEVICE_CHILD));
    const bp = addBreakpoint(childUri, LINES.childLabel);
    try {
        const since = sessions.size;
        const parent = await start({ type: 'autojs6', request: 'launch', name: label, program: parentFile, childSessions: true });
        const child = await until(() => sessionsOf([ 'autojs6' ], since).find(r => r.session.id !== parent.session.id), 60_000, 'the child session');
        check(child.session.parentSession?.id === parent.session.id, `${label}: the child script has a session of its own`, `name ${path.basename(child.session.name)}`);
        const stop = await waitStop(child, 1);
        const frames = await stack(child, stop.body.threadId);
        const top = String(frames[0]?.source?.path || '');
        check(samePath(top, childUri.toString()) && frames[0]?.line === LINES.childLabel, `${label}: breakpoint in the child maps to the device file`,
            `line ${frames[0]?.line}, scheme ${top.split(':')[0]}`);
        const values = await variables(child, frames[0].id);
        check(values.get('depth') === '2', `${label}: variables`, `depth=${values.get('depth')}`);
        check(stoppedEvents(parent).length === 0, `${label}: the parent session did not stop`);
        await finish(child, stop.body.threadId);
        await until(() => parent.terminated, 90_000, 'end of the parent session').catch(() => vscode.debug.stopDebugging(parent.session));
        check(child.terminated && parent.terminated, `${label}: child and parent ended`, `child ${child.terminated}, parent ${parent.terminated}`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/** Waits for the js-debug session that pauses (the leaf `pwa-node` session). zh-CN: 等待会暂停的 js-debug 会话. */
async function nodeLeaf(since: number, timeoutMs = 90_000): Promise<Recorded> {
    return until(() => sessionsOf([ 'pwa-node', 'node' ], since).find(r => stoppedEvents(r).length > 0), timeoutMs, 'a paused js-debug session');
}

async function nodeEntry(label = 'node-entry', expectedChannel = 'adb', extra: object = {}) {
    const file = path.join(workspace, 'node', 'hello.node.js');
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.nodeReturn);
    try {
        const since = sessions.size;
        const t0 = Date.now();
        const parent = await start({ type: 'autojs6', request: 'launch', name: label, program: file, ...extra });
        check(planOf(parent) === expectedChannel, `${label}: channel`, planOf(parent));
        const leaf = await nodeLeaf(since);
        let parentOf = leaf.session.parentSession;
        while (parentOf && parentOf.type !== 'autojs6') {
            parentOf = parentOf.parentSession;
        }
        check(parentOf?.id === parent.session.id, `${label}: js-debug runs as a child of the autojs6 session`, `${leaf.session.type}, ${Date.now() - t0} ms to the first stop`);
        // A single .node.js file runs as a file of the same name (gap G3 fixed by the host, Q138 A).
        // zh-CN: 单个 .node.js 文件以同名文件运行 (缺口 G3 由宿主修复, Q138 A).
        const stop = await waitStop(leaf, 1).catch((e: Error) => {
            throw new Error(`breakpoint in the local file (gap G3): ${e.message}`);
        });
        const frames = await stack(leaf, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === LINES.nodeReturn, `${label}: breakpoint in the local file`, `${where(frames[0])}, reason ${stop.body.reason}`);
        check(frames.length >= 2, `${label}: call stack`, `${frames.length} frame(s)`);
        const values = await variables(leaf, frames[0].id);
        check(values.get('sum') === '42', `${label}: variables`, `sum=${values.get('sum')}`);
        await leaf.session.customRequest('continue', { threadId: stop.body.threadId });
        await until(() => parent.terminated, 60_000, 'end of the autojs6 session').catch(() => vscode.debug.stopDebugging(parent.session));
        check(parent.terminated && leaf.terminated, `${label}: parent and child ended`, `parent ${parent.terminated}, child ${leaf.terminated}`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/**
 * `stopOnEntry` of a single Node.js file: without breakpoints in the file the script stops on its first line; with one
 * there, js-debug's own breakpoint on line 1 of the module (set to bind breakpoints before the module runs) meets the
 * entry pause and js-debug passes over it, so the first stop is that breakpoint; a breakpoint on line 1 stops there.
 * zh-CN: 单个 Node.js 文件的 `stopOnEntry`: 文件中没有断点时停在第一行; 有断点时, js-debug 自己在模块第一行设的断点 (为在模块运行前绑定断点) 与入口暂停
 * 重合, js-debug 会越过它, 首次暂停落在该断点; 在第一行设断点则停在第一行.
 */
async function nodeEntryStop() {
    const label = 'node-entry-stop';
    const file = path.join(workspace, 'node', 'hello.node.js');
    for (const [ name, lines, expected ] of [ [ 'no breakpoints', [], [ 1 ] ], [ 'breakpoints on lines 1 and 4', [ 1, LINES.nodeReturn ], [ 1, LINES.nodeReturn ] ] ] as const) {
        const bps = lines.map(line => addBreakpoint(vscode.Uri.file(file), line));
        try {
            const since = sessions.size;
            const parent = await start({ type: 'autojs6', request: 'launch', name: `${label} (${name})`, program: file, stopOnEntry: true });
            const leaf = await nodeLeaf(since);
            const seen: string[] = [];
            for (let n = 1; n <= expected.length; n++) {
                const stop = await waitStop(leaf, n);
                const frames = await stack(leaf, stop.body.threadId);
                seen.push(`${where(frames[0])} (${stop.body.reason})`);
                if (!samePath(frames[0]?.source?.path, file) || frames[0]?.line !== expected[n - 1]) {
                    break;
                }
                await leaf.session.customRequest('continue', { threadId: stop.body.threadId });
            }
            check(seen.length === expected.length && seen.every((w, i) => w.includes(`:${expected[i]}:`)), `${label}: ${name}`, seen.join(' -> '));
            await until(() => parent.terminated, 60_000, 'end of the autojs6 session').catch(() => vscode.debug.stopDebugging(parent.session));
        } finally {
            vscode.debug.removeBreakpoints(bps);
        }
    }
}

/**
 * A breakpoint in a single TypeScript file run on Node.js (`.mts` / `.cts`, Q98 B): js-debug places it through the
 * inline source map of the compiled entry.
 * zh-CN: 在 Node.js 上运行的单个 TypeScript 文件 (`.mts` / `.cts`, Q98 B) 里的断点: js-debug 经编译产物的内联源映射放置.
 */
async function nodeTypeScriptBreakpoint(label: string, file: string, config: object) {
    const bp = addBreakpoint(vscode.Uri.file(file), 2);
    try {
        const since = sessions.size;
        const parent = await start({ type: 'autojs6', request: 'launch', name: label, ...config });
        const leaf = await nodeLeaf(since);
        const stop = await waitStop(leaf, 1);
        const frames = await stack(leaf, stop.body.threadId);
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === 2, `${label}: breakpoint in the TypeScript source`, `${where(frames[0])}, reason ${stop.body.reason}`);
        const values = await variables(leaf, frames[0].id);
        check(String(values.get('greeting')).includes('hello'), `${label}: variables`, `greeting ${values.has('greeting') ? 'present' : 'missing'}`);
        await leaf.session.customRequest('continue', { threadId: stop.body.threadId }).then(undefined, () => undefined);
        await until(() => parent.terminated, 60_000, 'end of the autojs6 session').catch(() => vscode.debug.stopDebugging(parent.session));
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/** Q117: where the entry pause shows and what the first "step over" does. zh-CN: Q117: 首停位置与第一次单步跳过. */
async function q117(label: string, config: object, entry: string) {
    const since = sessions.size;
    const parent = await start({ type: 'autojs6', request: 'launch', name: label, stopOnEntry: true, ...config });
    const leaf = await nodeLeaf(since);
    const first = await waitStop(leaf, 1);
    const one = (await stack(leaf, first.body.threadId))[0];
    await leaf.session.customRequest('next', { threadId: first.body.threadId });
    const second = await waitStop(leaf, 2);
    const two = (await stack(leaf, second.body.threadId))[0];
    const name = (f: any) => (f?.source?.path ? path.basename(String(f.source.path)) : String(f?.source?.name || '?'));
    const extra = name(one) === name(two) && one?.line === two?.line;
    check(samePath(one?.source?.path, entry), `${label}: entry pause shows in the source file`, `${name(one)}:${one?.line}:${one?.column}`);
    check(true, `${label}: first step over`, `${name(two)}:${two?.line}:${two?.column} (reason ${second.body.reason}), extra stop on the same line: ${extra ? 'yes' : 'no'}`);
    await leaf.session.customRequest('continue', { threadId: second.body.threadId }).then(undefined, () => undefined);
    await until(() => parent.terminated, 60_000, 'end of the autojs6 session').catch(() => vscode.debug.stopDebugging(parent.session));
}

/* P7.1 E4: the editor features a person uses at a stop. zh-CN: P7.1 E4: 停下时用户会用到的编辑器功能. */

function outputs(r: Recorded): string[] {
    return r.messages.filter(m => m.type === 'event' && m.event === 'output').map(m => String(m.body?.output ?? ''));
}

/** A conditional breakpoint stops only when its condition holds. zh-CN: 条件断点只在条件成立时停下. */
async function conditionalBreakpoint() {
    const label = 'e4-conditional';
    const file = path.join(workspace, 'rhino', 'e4.js');
    const bp = new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(file), new vscode.Position(LINES.demoLoopBody - 1, 0)), true, 'i === 3');
    vscode.debug.addBreakpoints([ bp ]);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file });
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        const values = await variables(r, frames[0].id);
        check(frames[0]?.line === LINES.demoLoopBody && values.get('i') === '3', `${label}: stops when the condition holds`, `line ${frames[0]?.line}, i=${values.get('i')}, total=${values.get('total')}`);
        await finish(r, stop.body.threadId);
        check(stoppedEvents(r).length === 1, `${label}: no stop while the condition is false`, `${stoppedEvents(r).length} stop(s)`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/** A logpoint writes its message and does not stop. zh-CN: 日志点输出消息且不停下. */
async function logpoint() {
    const label = 'e4-logpoint';
    const file = path.join(workspace, 'rhino', 'e4.js');
    const marker = 'probe-e4-logpoint';
    const bp = new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(file), new vscode.Position(LINES.demoMessage - 1, 0)), true, undefined, undefined, `${marker} total={total}`);
    vscode.debug.addBreakpoints([ bp ]);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file });
        await until(() => r.terminated, 60_000, `end of ${label}`);
        const line = outputs(r).find(o => o.includes(marker));
        check(line !== undefined && line.includes(`${marker} total=6`), `${label}: the message is written with the value`, line === undefined ? 'no output' : 'output with total=6');
        check(stoppedEvents(r).length === 0, `${label}: the script did not stop`, `${stoppedEvents(r).length} stop(s)`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/**
 * Watch, hover and Debug Console evaluation, then a changed value that the next statement uses.
 * zh-CN: 监视, 悬停与调试控制台求值, 然后修改一个值并由下一条语句使用.
 */
async function inspect() {
    const label = 'e4-inspect';
    const file = path.join(workspace, 'rhino', 'e4.js');
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.demoMessage);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file });
        const stop = await waitStop(r, 1);
        const frames = await stack(r, stop.body.threadId);
        const frameId = frames[0].id;
        const evaluate = async (expression: string, context: string) => {
            try {
                const answer = await r.session.customRequest('evaluate', { expression, frameId, context });
                return String(answer.result);
            } catch (e) {
                return `error ${(e as Error).message.slice(0, 80)}`;
            }
        };
        const watch = await evaluate('total * 2', 'watch');
        check(watch === '12', `${label}: watch`, `result ${watch}`);
        const hover = await evaluate('total', 'hover');
        check(hover === '6', `${label}: hover`, `result ${hover}`);
        const console = await evaluate('total + 1', 'repl');
        check(console === '7', `${label}: Debug Console`, `result ${console}`);
        const scopes = await r.session.customRequest('scopes', { frameId });
        let changed = '';
        for (const scope of scopes.scopes || []) {
            if (!scope.variablesReference || changed) {
                continue;
            }
            const listed = await r.session.customRequest('variables', { variablesReference: scope.variablesReference, start: 0, count: 200 });
            if ((listed.variables || []).some((v: any) => v.name === 'total')) {
                const answer = await r.session.customRequest('setVariable', { variablesReference: scope.variablesReference, name: 'total', value: '100' });
                changed = String(answer.value);
            }
        }
        check(changed === '100', `${label}: set value`, `answer ${changed || 'none'}`);
        const before = stoppedEvents(r).length;
        await r.session.customRequest('next', { threadId: stop.body.threadId });
        const stepped = await waitStop(r, before + 1);
        const after = await stack(r, stepped.body.threadId);
        const values = await variables(r, after[0].id);
        // String values may come quoted. zh-CN: 字符串值可能带引号.
        const message = String(values.get('message') ?? '').replace(/^["']|["']$/g, '');
        check(after[0]?.line === LINES.demoMessage + 1 && message === 'total 100', `${label}: the next statement uses the changed value`,
            `line ${after[0]?.line}, message ${message === 'total 100' ? 'uses 100' : message === 'total 6' ? 'still uses 6' : 'is something else'}, total ${values.get('total')}`);
        await finish(r, stepped.body.threadId);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

/**
 * Disconnect leaves the script running (`terminateOnDisconnect: false`); a new `attach` by name finds it again, stops
 * on a breakpoint, and a changed value ends the loop.
 * zh-CN: 断开后脚本继续运行 (`terminateOnDisconnect: false`); 按名称重新 `attach` 找到它, 停在断点上, 再改一个值让循环结束.
 */
async function reconnect() {
    const label = 'e4-reconnect';
    const file = path.join(workspace, 'rhino', 'loop.js');
    const first = await start({ type: 'autojs6', request: 'launch', name: label, program: file, terminateOnDisconnect: false });
    await until(() => first.messages.some(m => m.type === 'response' && m.command === 'configurationDone'), 30_000, 'configurationDone');
    await sleep(1_500);
    // "Disconnect" of the debug toolbar (alt + Stop), not "Stop": Stop ends a launched script whatever the configuration says.
    // zh-CN: 调试工具栏的 "断开" (按住 Alt 的停止按钮), 不是 "停止": 停止会结束启动的脚本, 与配置无关.
    await vscode.commands.executeCommand('workbench.action.debug.disconnect', undefined, { sessionId: first.session.id });
    await until(() => first.terminated, 20_000, 'the end of the first session');
    const request = first.received.find(m => m.type === 'request' && m.command === 'disconnect');
    const disconnect = first.messages.find(m => m.type === 'response' && m.command === 'disconnect');
    check(first.terminated && disconnect?.success !== false && request?.arguments?.terminateDebuggee !== true, `${label}: disconnected, the script keeps running`,
        `disconnect ${disconnect ? (disconnect.success ? 'answered' : 'failed') : 'not seen'}, terminateDebuggee ${request?.arguments?.terminateDebuggee}`);
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.loopTick);
    try {
        const t0 = Date.now();
        // The launch sent the text of the file, so its source is named after the file; the attach maps it back.
        // zh-CN: 启动时下发的是文件文本, 源以文件名命名; 附加时把它映射回本地文件.
        const again = await start({
            type: 'autojs6', request: 'attach', name: `${label} (attach)`, targetName: path.basename(file),
            pathMappings: [ { localPath: file, remoteName: path.basename(file) } ],
        });
        const stop = await waitStop(again, 1);
        const frames = await stack(again, stop.body.threadId);
        const values = await variables(again, frames[0].id);
        const ticks = Number(values.get('ticks'));
        check(samePath(frames[0]?.source?.path, file) && frames[0]?.line === LINES.loopTick && ticks > 0, `${label}: attach found the running script`,
            `line ${frames[0]?.line}, ticks ${ticks > 0 ? '> 0' : values.get('ticks')}, ${Date.now() - t0} ms to the stop`);
        vscode.debug.removeBreakpoints([ bp ]);
        const scopes = await again.session.customRequest('scopes', { frameId: frames[0].id });
        for (const scope of scopes.scopes || []) {
            const listed = scope.variablesReference ? await again.session.customRequest('variables', { variablesReference: scope.variablesReference, start: 0, count: 200 }) : { variables: [] };
            if ((listed.variables || []).some((v: any) => v.name === 'deadline')) {
                await again.session.customRequest('setVariable', { variablesReference: scope.variablesReference, name: 'deadline', value: '0' });
                break;
            }
        }
        await again.session.customRequest('continue', { threadId: stop.body.threadId });
        await until(() => again.terminated, 30_000, 'the end of the attached script');
        check(again.terminated, `${label}: the script ended after the changed value`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

const PROBE = 'io.github.supermonster003.autojs6.plugin.three.probe.debugger';

function adbShell(...args: string[]): string {
    return execFileSync('adb', [ '-s', serial, 'shell', ...args ], { encoding: 'utf8', timeout: 30_000 });
}

function api(): any {
    return vscode.extensions.getExtension('003.autojs6-vscode-ext')!.exports;
}

/** The lines `debug preparation failed: ...` in the extension's debug output of this run. zh-CN: 本次运行中扩展调试输出里的 `debug preparation failed: ...` 行. */
function preparationErrors(): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const entry of dir && fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.name.endsWith('AutoJs6 VSCode Extension Debug.log')) {
                found.push(...fs.readFileSync(full, 'utf8').split(/\r?\n/).filter(l => l.includes('debug preparation failed:')));
            }
        }
    };
    walk(process.env.AJ6_ITEST_LOGS || '');
    return found;
}

function probeStopped(): boolean {
    return /\bstopped=true\b/.test(adbShell('dumpsys', 'package', PROBE));
}

/**
 * 3-Probe N1 (T304, extension d966252) on the device: while 3-Probe Debugger is in the Android stopped state (as after a
 * new install; `am force-stop` puts it there as well), AutoJs6 answers `activation_required`, no session starts, and the
 * extension's message carries the first-open hint. Opening 3-Probe Debugger once, as the hint says, ends the state, and
 * the same launch then reaches its breakpoint. Not in the default list, because it stops the plugin.
 * zh-CN: 3-Probe N1 (T304, 扩展 d966252) 的真机检查: 3-Probe Debugger 处于 Android 停止状态时 (刚安装时如此, `am force-stop` 也会进入该状态),
 * AutoJs6 应答 `activation_required`, 不启动会话, 扩展的提示里带 "先打开一次" 这一句. 照提示打开一次 3-Probe Debugger 即解除停止状态, 同样的启动随后停在断点.
 * 会停止插件, 所以不在默认列表里.
 */
async function stoppedProbeHint() {
    const label = 'stopped-probe-hint';
    const device = api().devices.devices[0];
    const file = path.join(workspace, 'rhino', 'demo.js');
    adbShell('am', 'force-stop', PROBE);
    await sleep(1_000);
    check(probeStopped(), `${label}: 3-Probe Debugger is in the stopped state`);
    const info = await device.request('debug.info', {});
    check(info?.reason === 'activation_required', `${label}: AutoJs6 answers activation_required`, `available ${info?.available}, state ${info?.state}, reason ${info?.reason}`);
    const seen = preparationErrors().length;
    const before = sessions.size;
    const started = await vscode.debug.startDebugging(folder(), { type: 'autojs6', request: 'launch', name: label, program: file });
    await sleep(2_000);
    check(!started && sessionsOf([ 'autojs6' ], before).length === 0, `${label}: no session starts`, `startDebugging ${started}`);
    const message = await until(() => preparationErrors().slice(seen).find(l => l.includes('3-Probe Debugger')), 15_000, 'the message in the extension log').catch(() => '');
    const activation = [ 'has to be activated first', '需要先激活' ].some(s => message.includes(s));
    const hint = [ 'A newly installed 3-Probe Debugger has to be opened once on the device first', '刚安装的 3-Probe Debugger 需要先在设备上打开一次' ].some(s => message.includes(s));
    check(activation && hint, `${label}: the message is activation_required with the first-open hint`, `activation ${activation}, hint ${hint}`);
    adbShell('monkey', '-p', PROBE, '-c', 'android.intent.category.LAUNCHER', '1');
    await sleep(3_000);
    adbShell('monkey', '-p', 'org.autojs.autojs6', '-c', 'android.intent.category.LAUNCHER', '1');
    await sleep(2_000);
    check(!probeStopped(), `${label}: opening 3-Probe Debugger once ends the stopped state`);
    await rhinoFile(`${label} (after opening)`, {}, 'adb');
}

let lanDeviceId: string | undefined;

/**
 * Moves the test from ADB to the LAN development connection once, with the pairing key `debug_device.py lan` stored
 * on the phone without asking (Q122 B, T144); the key is handed to the extension like a key the phone handed out.
 * zh-CN: 一次性把测试从 ADB 换到局域网开发连接, 并带上 `debug_device.py lan` 在手机上免确认保存的配对密钥 (Q122 B, T144); 密钥像手机下发的那样交给扩展.
 */
async function lanDevice(): Promise<any> {
    if (lanDeviceId) {
        return api().devices.devices.find((d: any) => d.deviceId === lanDeviceId);
    }
    const host = process.env.AJ6_ITEST_LAN_HOST;
    const key = process.env.AJ6_ITEST_PAIRING_KEY;
    if (!host || !key) {
        throw new Error('AJ6_ITEST_LAN_HOST or the pairing key of debug_device.py lan is missing');
    }
    for (const d of api().devices.devices.slice()) {
        d.disconnect('user');
    }
    await sleep(1_000);
    const device = await api().connectForTests('lan', host, 7347);
    check(device.hasFeature('dap'), 'LAN development connection', `AutoJs6 ${device.versionName}, feature dap ${device.hasFeature('dap')}`);
    await api().storePairingKeyForTests(device.deviceId, key, device.name);
    lanDeviceId = device.deviceId;
    return device;
}

async function lanKeyFile() {
    await lanDevice();
    // Without the key 3-Probe Debugger would ask on the phone and the launch would wait for the person (T144).
    // zh-CN: 没有密钥时 3-Probe Debugger 会在手机上询问, 启动要等用户 (T144).
    await rhinoFile('lan-key-js', {}, 'lan');
}

async function lanNode() {
    await lanDevice();
    await nodeEntry('lan-node', 'lan');
}

/**
 * The development connection over the LAN with `transport: "tunnel"`: Rhino, and a Node.js script whose js-debug
 * reaches the relay of the phone without adb (gap G1, Q137 A).
 * zh-CN: 局域网开发连接加 `transport: "tunnel"`: Rhino, 以及 js-debug 不经 adb 连接手机中继的 Node.js 脚本 (缺口 G1, Q137 A).
 */
async function lanTunnelFile() {
    await lanDevice();
    await rhinoFile('lan-tunnel-js', { transport: 'tunnel' }, 'tunnel');
}

async function lanTunnelNode() {
    await lanDevice();
    await nodeEntry('lan-tunnel-node', 'tunnel', { transport: 'tunnel' });
}

/**
 * Token mode of 3-Probe Debugger (D12): over the LAN a `launch` without the token or with a wrong one is refused without
 * asking the phone; after three failures the phone closes the address's connections at once for 30 s (T24), and the
 * session still ends with an error instead of waiting; with the token it runs. The token is read from the debug
 * package's files and never printed.
 * zh-CN: 3-Probe Debugger 的令牌模式 (D12): 局域网上不带令牌或令牌错误的 `launch` 被拒绝且不询问手机; 连续三次失败后手机在 30 s 内立即关闭该地址的连接
 * (T24), 会话仍以错误结束而不是一直等待; 带令牌则运行. 令牌从 debug 包的文件读取, 从不打印.
 */
async function lanToken() {
    const label = 'lan-token';
    await lanDevice();
    const state = process.env.AJ6_ITEST_STATE;
    const script = process.env.AJ6_ITEST_DEVICE_SCRIPT;
    if (!state || !script) {
        throw new Error('AJ6_ITEST_STATE or the device script is missing');
    }
    // `debug_device.py token` saves the token mode and switches the debug service off, so that the next open uses it.
    // zh-CN: `debug_device.py token` 保存令牌模式并关闭调试服务, 让下次打开时生效.
    const tokenMode = (mode: 'on' | 'off') => {
        try {
            return /PASS debug service off/.test(execFileSync('py', [ '-3', '-I', script, 'token', '--state', state, mode ], { encoding: 'utf8', timeout: 120_000 }));
        } catch {
            return false;
        }
    };
    check(tokenMode('on'), `${label}: token mode on`);
    try {
        const file = path.join(workspace, 'rhino', 'e4.js');
        // A wrong token as well, so that 3-Probe Debugger compares it with (and so creates) its own token.
        // zh-CN: 也试错误的令牌, 让 3-Probe Debugger 与自己的令牌比较 (因而生成令牌).
        let blockedAt = 0;
        for (const [ name, extra ] of [ [ 'no token', {} ], [ 'a wrong token', { token: '0'.repeat(64) } ], [ 'another wrong token', { token: '1'.repeat(64) } ] ] as const) {
            const before = sessions.size;
            // VS Code shows the failed launch in a dialog, which throws in tests. zh-CN: VS Code 用对话框显示启动失败, 测试中会抛出.
            let shown = '';
            await Promise.resolve(vscode.debug.startDebugging(folder(), { type: 'autojs6', request: 'launch', name: `${label} (${name})`, program: file, transport: 'tcp', ...extra }))
                .catch((e: Error) => (shown = e.message));
            const refused = await until(() => sessionsOf([ 'autojs6' ], before)[0], 30_000, 'the autojs6 session');
            await until(() => refused.messages.some(m => m.type === 'response' && m.command === 'launch') || refused.terminated, 30_000, 'the answer to launch');
            if (!refused.terminated) {
                await vscode.debug.stopDebugging(refused.session);
                await until(() => refused.terminated, 30_000, 'the end of the refused session');
            }
            const answer = refused.messages.find(m => m.type === 'response' && m.command === 'launch');
            const answered = refused.messages.filter(m => m.type === 'response').map(m => `${m.command}:${m.success ? 'ok' : 'failed'}`).join(' ');
            const byToken = /token/.test(String(answer?.message ?? '') + ' ' + JSON.stringify(answer?.body ?? {}) + ' ' + shown);
            check(answer?.success === false && byToken && stoppedEvents(refused).length === 0, `${label}: refused with ${name}`, answered || 'no answer');
            blockedAt = Date.now();
        }
        {
            const before = sessions.size;
            const startedAt = Date.now();
            await Promise.resolve(vscode.debug.startDebugging(folder(), { type: 'autojs6', request: 'launch', name: `${label} (blocked)`, program: file, transport: 'tcp' }))
                .catch(() => undefined);
            const blocked = await until(() => sessionsOf([ 'autojs6' ], before)[0], 30_000, 'the autojs6 session');
            // VS Code shuts a session down when `initialize` fails (it sends `disconnect`) without ending it as a started one.
            // zh-CN: `initialize` 失败时 VS Code 关闭会话 (发送 `disconnect`), 但不按已启动的会话结束它.
            const ended = await until(() => blocked.terminated || blocked.received.some(m => m.command === 'disconnect'), 30_000, 'the end of the blocked session')
                .then(() => true, () => false);
            const answered = blocked.messages.map(m => `${m.type === 'response' ? m.command : m.event ?? m.type}:${m.type === 'response' ? (m.success ? 'ok' : 'failed') : ''}`).join(' ');
            check(ended && !blocked.messages.some(m => m.type === 'response' && m.success && m.command === 'launch'), `${label}: a blocked address ends the session`, `${answered || 'nothing'}, ${ended ? Date.now() - startedAt + ' ms' : 'still running'}`);
            if (!ended) {
                await vscode.debug.stopDebugging(blocked.session);
            }
        }
        // The block of three failures lasts 30 s. zh-CN: 三次失败的封锁持续 30 s.
        await sleep(Math.max(0, blockedAt + 32_000 - Date.now()));
        const token = String(JSON.parse(adbShell('run-as', PROBE, 'cat', 'files/pairing-token.json')).token || '');
        check(token.length >= 16, `${label}: token read from the phone`, `${token.length} characters`);
        await rhinoFile(`${label} (with the token)`, { token, transport: 'tcp' }, 'lan');
    } finally {
        check(tokenMode('off'), `${label}: token mode off again`);
    }
}

async function lanRevoke() {
    const label = 'lan-revoke';
    const device = await lanDevice();
    const record = process.env.AJ6_ITEST_PAIRING_RECORD;
    if (!record) {
        throw new Error('the record id of debug_device.py lan is missing');
    }
    const file = path.join(workspace, 'rhino', 'demo.js');
    const bp = addBreakpoint(vscode.Uri.file(file), LINES.demoMessage);
    try {
        const r = await start({ type: 'autojs6', request: 'launch', name: label, program: file });
        await waitStop(r, 1);
        const out = adbShell('am', 'broadcast', '-n', `${PROBE}/.debugsupport.E2eControlReceiver`, '-a', `${PROBE}.e2e.REVOKE`, '--es', 'record', record);
        check(out.includes('ok revoked'), `${label}: record revoked on the phone`);
        await until(() => r.terminated, 20_000, 'the end of the revoked session');
        check(r.terminated, `${label}: the session of the revoked computer ended`);
        let kept = true;
        for (let i = 0; i < 50 && kept; i++) {
            kept = await api().hasPairingKeyForTests(device.deviceId);
            if (kept) {
                await sleep(200);
            }
        }
        check(!kept, `${label}: the saved pairing key was removed on the phone's "forget"`);
        const leaked = Array.from(sessions.values()).some(x => x.messages.some(m => m.type === 'event' && m.event === 'autojs6.pairingKey'));
        check(!leaked, `${label}: autojs6.pairingKey events stay inside the adapter`);
    } finally {
        vscode.debug.removeBreakpoints([ bp ]);
    }
}

async function removeDeviceProjects() {
    const api = vscode.extensions.getExtension('003.autojs6-vscode-ext')!.exports;
    const device = api.devices.devices[0];
    if (!device) {
        return;
    }
    try {
        const roots = await device.request('fs.roots', {});
        for (const name of [ PROJECT_NAME, NODE_PROJECT_NAME ]) {
            const dir = `${String(roots.workingDir).replace(/\/+$/, '')}/${name}`;
            const stat = await device.request('fs.stat', { path: dir });
            if (stat.exists) {
                await device.request('fs.delete', { path: dir, recursive: true });
            }
        }
        check(true, 'device project copies removed');
    } catch (e) {
        check(false, 'device project copies removed', (e as Error).message);
    }
}

const SCENARIOS: Record<string, () => Promise<void>> = {
    'adb-js': () => rhinoFile('adb-js', {}, 'adb'),
    'tunnel-js': () => rhinoFile('tunnel-js', { transport: 'tunnel' }, 'tunnel'),
    'adb-ts': typescriptFile,
    'adb-current-file': currentFile,
    'adb-project': project,
    'adb-device-file': deviceFile,
    'adb-child': childSession,
    'node-entry': nodeEntry,
    'node-entry-stop': nodeEntryStop,
    'node-mts-bp': () => nodeTypeScriptBreakpoint('node-mts-bp', path.join(workspace, 'node', 'entry.mts'), { program: path.join(workspace, 'node', 'entry.mts') }),
    'node-project-bp': () => nodeTypeScriptBreakpoint('node-project-bp', path.join(workspace, NODE_PROJECT_NAME, 'main.ts'), { project: path.join(workspace, NODE_PROJECT_NAME) }),
    'q117-mts': () => q117('q117-mts', { program: path.join(workspace, 'node', 'entry.mts') }, path.join(workspace, 'node', 'entry.mts')),
    'q117-cts': () => q117('q117-cts', { program: path.join(workspace, 'node', 'entry.cts') }, path.join(workspace, 'node', 'entry.cts')),
    'q117-project-ts': () => q117('q117-project-ts', { project: path.join(workspace, NODE_PROJECT_NAME) }, path.join(workspace, NODE_PROJECT_NAME, 'main.ts')),
    'e4-conditional': conditionalBreakpoint,
    'e4-logpoint': logpoint,
    'e4-inspect': inspect,
    'e4-reconnect': reconnect,
    'stopped-probe-hint': stoppedProbeHint,
    'lan-key-js': lanKeyFile,
    'lan-node': lanNode,
    'lan-tunnel-js': lanTunnelFile,
    'lan-tunnel-node': lanTunnelNode,
    'lan-token': lanToken,
    'lan-revoke': lanRevoke,
};

export async function run(): Promise<void> {
    const tracker = vscode.debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker(session) {
            const r = record(session);
            return {
                onDidSendMessage: m => r.messages.push(m),
                onWillReceiveMessage: m => r.received.push(m),
                onExit: () => (r.terminated = true),
                onWillStopSession: () => undefined,
            };
        },
    });
    const ended = vscode.debug.onDidTerminateDebugSession(s => (record(s).terminated = true));
    // AJ6_ITEST_JS_TRACE: a js-debug trace file for diagnosing a run (deleted with the work folder). zh-CN: 供排查用的 js-debug 跟踪文件 (随工作目录删除).
    const traced = process.env.AJ6_ITEST_JS_TRACE
        ? vscode.debug.registerDebugConfigurationProvider('node', { resolveDebugConfiguration: (_, c) => ({ ...c, trace: { logFile: process.env.AJ6_ITEST_JS_TRACE, stdio: false } }) })
        : undefined;
    const wanted = (process.env.AJ6_ITEST_SCENARIOS || 'adb-js,tunnel-js,adb-ts,adb-current-file,adb-project,adb-device-file,adb-child,node-entry,node-mts-bp,node-project-bp,q117-mts,q117-cts,q117-project-ts,node-entry-stop,e4-conditional,e4-logpoint,e4-inspect,e4-reconnect')
        .split(',').map(s => s.trim()).filter(Boolean);
    try {
        const api = vscode.extensions.getExtension('003.autojs6-vscode-ext')!;
        await api.activate();
        if (!wanted.every(w => w.startsWith('lan-'))) {
            const device = await api.exports.connectForTests('adb', serial);
            check(device.hasFeature('dap'), 'ADB development connection', `AutoJs6 ${device.versionName}, protocol v${device.protocolVersion}, feature dap ${device.hasFeature('dap')}`);
        }
        for (const name of wanted) {
            const scenario = SCENARIOS[name];
            if (!scenario) {
                check(false, `unknown scenario ${name}`);
                continue;
            }
            try {
                await scenario();
            } catch (e) {
                check(false, `${name}: ${(e as Error).message}`);
                await vscode.debug.stopDebugging();
                await sleep(2_000);
            }
        }
        if (wanted.some(w => w === 'adb-project' || w === 'q117-project-ts' || w === 'node-project-bp')) {
            await removeDeviceProjects();
        }
    } finally {
        tracker.dispose();
        ended.dispose();
        traced?.dispose();
        fs.writeFileSync(process.env.AJ6_ITEST_RESULT!, JSON.stringify(checks, null, 2), 'utf8');
    }
}
