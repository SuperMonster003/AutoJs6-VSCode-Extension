import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as events from 'events';
import * as net from 'net';
import { DapReader, DapWireError, describeDapMessage, encodeDapMessage, MAX_DAP_MESSAGE_BYTES } from '../dapWire';
import { closeFrame, describeTunnelFrame, messageFrame, openFrame, readTunnelFrame, TunnelFrameData, TunnelFrameError, truncateUtf8 } from '../debugTunnel';
import { DeviceRoute, judgeDebugInfo, planChannels, reasonGuidance, childSessionsAllowed, isLoopback, firstOpenHint, unreachableGuidance, hostTooOldGuidance, startFailedGuidance } from '../debugChannel';
import {
    CONFIGURATION_DEFAULTS,
    currentFileConfiguration,
    deviceFileUri,
    fileUrlToPath,
    launchSourceOf,
    nodeAttachMapping,
    nodeAttachRoots,
    parseDeviceFileUri,
    posixRelativeInside,
    scriptKindOf,
    validateConfiguration,
} from '../debugConfig';
import { devicePathRewriter, forEachSource } from '../debugPaths';
import { addPairingArguments, pairingIdentity, pairingSecretName, readPairingKeyEvent, removePairingEntry, upsertPairingEntry } from '../debugPairing';
import { connectTcp, ForwardingDebugAdapter, startTcpPipe, TcpTransport, TunnelLink, TunnelTransport, tunnelCloseText } from '../debugAdapter';

/*
 * Debugging with 3-Probe Debugger (roadmap P5.1 - P5.4): configurations and their defaults, the channel choice,
 * the DAP base protocol, tunnel frames, the device file paths and the forwarding adapter against fake peers. No
 * VSCode needed.
 * zh-CN: 用 3-Probe Debugger 调试 (路线图 P5.1 - P5.4): 配置与默认值, 通道选择, DAP 基础协议, 隧道帧, 设备文件路径, 以及对着假对端的转发适配器.
 * 无需 VSCode.
 */

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeout = 3_000, what = 'condition') {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeout) {
            throw new Error(`timeout waiting for ${what}`);
        }
        await wait(10);
    }
}

/* Configurations (P5.1). */

test('script kinds follow the file names AutoJs6 uses', () => {
    assert.equal(scriptKindOf('main.js'), 'javascript');
    assert.equal(scriptKindOf('D:\\work\\a.TS'), 'typescript');
    assert.equal(scriptKindOf('/x/b.tsx'), 'typescript');
    for (const name of [ 'a.mjs', 'a.cjs', 'a.mts', 'a.cts', 'a.node.js', 'A.Node.JS' ]) {
        assert.equal(scriptKindOf(name), 'node', name);
    }
    for (const name of [ 'a.bun.js', 'a.bun.ts', 'a.quickjs.js', 'a.lua', 'a.py', 'types.d.ts', 'a.auto' ]) {
        assert.equal(scriptKindOf(name), 'unsupported', name);
    }
});

test('the configuration without a launch.json debugs the given file', () => {
    const local = currentFileConfiguration('D:\\work\\demo.js');
    assert.equal(local.type, 'autojs6');
    assert.equal(local.request, 'launch');
    assert.equal(local.program, 'D:\\work\\demo.js');
    assert.match(local.name, /demo\.js/);
    const remote = currentFileConfiguration('autojs6fs://dev-1/storage/emulated/0/Scripts/%E4%B8%AD.js');
    assert.match(remote.name, /中\.js/);
});

test('appendix D defaults', () => {
    assert.deepEqual(
        { ...CONFIGURATION_DEFAULTS },
        {
            stopOnEntry: false, waitForTarget: false, justMyCode: true, stopAllThreads: true, uiThreadPauseTimeoutMs: 60000,
            debugChildScripts: true, childSessions: false, transport: 'auto', engine: 'auto',
            launchTerminateOnDisconnect: true, attachTerminateOnDisconnect: false,
        },
    );
});

test('validation catches wrong types and half pairs', () => {
    const base = { type: 'autojs6', request: 'launch', name: 'x', program: 'a.js' };
    assert.equal(validateConfiguration(base), null);
    assert.notEqual(validateConfiguration({ ...base, request: 'run' }), null);
    assert.notEqual(validateConfiguration({ ...base, stopOnEntry: 'yes' as any }), null);
    assert.notEqual(validateConfiguration({ ...base, transport: 'usb' as any }), null);
    assert.notEqual(validateConfiguration({ ...base, engine: 'bun' as any }), null);
    assert.notEqual(validateConfiguration({ ...base, uiThreadPauseTimeoutMs: -1 }), null);
    assert.equal(validateConfiguration({ ...base, uiThreadPauseTimeoutMs: 0 }), null);
    assert.notEqual(validateConfiguration({ ...base, waitTimeoutMs: 0 }), null);
    assert.notEqual(validateConfiguration({ ...base, port: 70000, host: 'h' }), null);
    assert.notEqual(validateConfiguration({ ...base, host: '127.0.0.1' }), null);
    assert.equal(validateConfiguration({ ...base, host: '127.0.0.1', port: 8347 }), null);
    assert.notEqual(validateConfiguration({ ...base, localRoot: 'D:\\a' }), null);
    assert.notEqual(validateConfiguration({ ...base, pathMappings: [ { localPath: 'a' } as any ] }), null);
    assert.equal(validateConfiguration({ ...base, pathMappings: [ { localPath: 'a', remoteName: '/sdcard/a.js' } ] }), null);
    assert.notEqual(validateConfiguration({ ...base, token: 42 as any }), null);
});

test('launch sources: text, local file, project, device file', () => {
    const base = { type: 'autojs6', request: 'launch', name: 'x' };
    assert.deepEqual(launchSourceOf({ ...base, content: 'log(1)', program: 'D:\\a.js' }, 'win32'), { kind: 'text', content: 'log(1)', program: 'D:\\a.js' });
    assert.deepEqual(launchSourceOf({ ...base, program: 'D:\\a.js' }, 'win32'), { kind: 'localFile', localPath: 'D:\\a.js' });
    assert.deepEqual(launchSourceOf({ ...base, project: 'D:\\proj' }, 'win32'), { kind: 'project', localDir: 'D:\\proj' });
    assert.deepEqual(launchSourceOf({ ...base, program: '/sdcard/Scripts/a.js' }, 'win32'), { kind: 'deviceFile', devicePath: '/sdcard/Scripts/a.js' });
    assert.deepEqual(launchSourceOf({ ...base, program: 'autojs6fs://dev%201/storage/emulated/0/a%20b.js' }, 'win32'),
        { kind: 'deviceFile', devicePath: '/storage/emulated/0/a b.js', deviceId: 'dev 1' });
    // On a POSIX computer an absolute path that exists locally is a local file. zh-CN: POSIX 电脑上本机存在的绝对路径是本地文件.
    assert.deepEqual(launchSourceOf({ ...base, program: '/home/me/a.js' }, 'linux', () => true), { kind: 'localFile', localPath: '/home/me/a.js' });
    assert.deepEqual(launchSourceOf({ ...base, program: '/sdcard/a.js' }, 'linux', () => false), { kind: 'deviceFile', devicePath: '/sdcard/a.js' });
    assert.equal(typeof launchSourceOf({ ...base }, 'win32'), 'string');
    assert.equal(typeof launchSourceOf({ ...base, project: 'p', program: 'a.js' }, 'win32'), 'string');
    assert.equal(typeof launchSourceOf({ ...base, project: 'p', content: 'x' }, 'win32'), 'string');
});

test('device file URIs round-trip with spaces and CJK names', () => {
    const uri = deviceFileUri('dev-1', '/storage/emulated/0/脚本/a b.js');
    assert.equal(uri, 'autojs6fs://dev-1/storage/emulated/0/%E8%84%9A%E6%9C%AC/a%20b.js');
    assert.deepEqual(parseDeviceFileUri(uri), { deviceId: 'dev-1', path: '/storage/emulated/0/脚本/a b.js' });
    assert.equal(parseDeviceFileUri('file:///a.js'), null);
    assert.deepEqual(parseDeviceFileUri('autojs6fs://dev-1'), { deviceId: 'dev-1', path: '/' });
});

test('node attach roots line the local entry up with the device entry', () => {
    assert.deepEqual(nodeAttachRoots('D:\\work\\proj\\src\\main.mts', '/data/user/0/x/files/run-1/src/main.mts', '/data/user/0/x/files/run-1'),
        { localRoot: 'D:\\work\\proj', remoteRoot: '/data/user/0/x/files/run-1' });
    assert.deepEqual(nodeAttachRoots('/home/me/a.node.js', '/data/cache/probe-text-1/a.node.js', '/data/cache/probe-text-1/'),
        { localRoot: '/home/me', remoteRoot: '/data/cache/probe-text-1' });
    // Names that do not line up fall back to the parent folders. zh-CN: 名字对不上时退回父目录.
    const fallback = nodeAttachRoots('/home/me/a.node.js', '/data/run/entry.js', '/data/run');
    assert.deepEqual(fallback, { localRoot: '/home/me', remoteRoot: '/data/run' });
    assert.equal(posixRelativeInside('/a/b', '/a/b/c/d.js'), 'c/d.js');
    assert.equal(posixRelativeInside('/a/b', '/a/bc/d.js'), null);
    assert.equal(posixRelativeInside('/', '/x.js'), 'x.js');
    assert.equal(fileUrlToPath('file:///data/user/0/a%20b.mjs'), '/data/user/0/a b.mjs');
    assert.equal(fileUrlToPath('/plain/path.js'), '/plain/path.js');
});

/* Channels (P5.2). */

test('channel plans for each kind of connection', () => {
    const name = 'Phone';
    assert.deepEqual(planChannels({ transport: 'auto', route: DeviceRoute.SERVER_ADB, remoteAddress: '127.0.0.1', adbSerial: 'S1', hasDapFeature: true }, name),
        [ { kind: 'adb', serial: 'S1' }, { kind: 'tunnel' } ]);
    assert.deepEqual(planChannels({ transport: 'auto', route: DeviceRoute.SERVER_LAN, remoteAddress: '192.168.1.9', hasDapFeature: true }, name),
        [ { kind: 'lan', host: '192.168.1.9' }, { kind: 'tunnel' } ]);
    assert.deepEqual(planChannels({ transport: 'auto', route: DeviceRoute.CLIENT, remoteAddress: '192.168.1.9', hasDapFeature: true }, name),
        [ { kind: 'lan', host: '192.168.1.9' }, { kind: 'tunnel' } ]);
    // Client mode through adb reverse arrives from the loopback address: only the tunnel. zh-CN: 经 adb reverse 的客户端模式来自回环地址: 只有隧道.
    assert.deepEqual(planChannels({ transport: 'auto', route: DeviceRoute.CLIENT, remoteAddress: '127.0.0.1', hasDapFeature: true }, name), [ { kind: 'tunnel' } ]);
    assert.deepEqual(planChannels({ transport: 'tunnel', route: DeviceRoute.SERVER_ADB, remoteAddress: '127.0.0.1', adbSerial: 'S1', hasDapFeature: true }, name), [ { kind: 'tunnel' } ]);
    assert.deepEqual(planChannels({ transport: 'tcp', route: DeviceRoute.SERVER_LAN, remoteAddress: '10.0.0.2', hasDapFeature: true }, name), [ { kind: 'lan', host: '10.0.0.2' } ]);
    assert.equal(typeof planChannels({ transport: 'tcp', route: DeviceRoute.CLIENT, remoteAddress: '127.0.0.1', hasDapFeature: true }, name), 'string');
    assert.equal(typeof planChannels({ transport: 'tunnel', route: DeviceRoute.SERVER_LAN, remoteAddress: '10.0.0.2', hasDapFeature: false }, name), 'string');
    assert.deepEqual(planChannels({ transport: 'auto', route: DeviceRoute.SERVER_LAN, remoteAddress: '10.0.0.2', hasDapFeature: false }, name), [ { kind: 'lan', host: '10.0.0.2' } ]);
    assert.equal(typeof planChannels({ transport: 'auto', route: DeviceRoute.CLIENT, remoteAddress: '::ffff:127.0.0.1', hasDapFeature: false }, name), 'string');
    assert.ok(isLoopback('::1') && isLoopback('127.0.0.2') && !isLoopback('192.168.0.1'));
    assert.equal(childSessionsAllowed('tunnel'), false);
    assert.equal(childSessionsAllowed('adb'), true);
    assert.equal(childSessionsAllowed('manual'), true);
});

test('debug.info verdicts', () => {
    assert.deepEqual(judgeDebugInfo({ supported: true, available: true, state: 'running', dapPort: 8347, relayPort: 8348 }, 'P'), { kind: 'ready', dapPort: 8347, relayPort: 8348 });
    assert.deepEqual(judgeDebugInfo({ supported: true, available: true, state: 'running', dapPort: 8347, relayPort: 0 }, 'P'), { kind: 'ready', dapPort: 8347, relayPort: undefined });
    assert.equal(judgeDebugInfo({ supported: true, available: true, state: 'stopped' }, 'P').kind, 'start');
    assert.equal(judgeDebugInfo({ supported: true, available: true, state: 'failed' }, 'P').kind, 'start');
    assert.equal(judgeDebugInfo({ supported: true, available: true, state: 'starting' }, 'P').kind, 'wait');
    const packaged = judgeDebugInfo({ supported: false, available: false, state: 'stopped', reason: 'not_supported' }, 'P');
    assert.equal(packaged.kind, 'unavailable');
    for (const reason of [ 'not_installed', 'application_disabled', 'activation_required', 'plugin_disabled', 'authorization_required', 'incompatible', 'unavailable', 'something_new' ]) {
        const verdict = judgeDebugInfo({ supported: true, available: false, state: 'stopped', reason, pluginVersion: '1.0.0' }, 'Phone');
        assert.equal(verdict.kind, 'unavailable', reason);
        if (verdict.kind === 'unavailable') {
            assert.match(verdict.guidance.message, /Phone/, reason);
            assert.ok(verdict.guidance.actions.length > 0, reason);
        }
    }
    assert.ok(reasonGuidance({ reason: 'incompatible' }, 'P').actions.includes('autojs6Releases'));
    assert.doesNotMatch(reasonGuidance({ reason: 'incompatible' }, 'P').message, / {2}/);
});

test('3-Probe N1: only the failures where 3-Probe Debugger does not listen ask to open a new install once', () => {
    const hint = firstOpenHint();
    assert.match(hint, /newly installed 3-Probe Debugger/);
    assert.match(hint, /plugin center of AutoJs6/);
    const stopped = reasonGuidance({ reason: 'activation_required' }, 'Phone').message;
    assert.equal(stopped, '3-Probe Debugger on Phone has to be activated first. ' + hint);
    const unreachable = unreachableGuidance('Phone', [ 'adb: connect ECONNREFUSED 127.0.0.1:50000', 'lan: handshake failed' ]);
    assert.equal(unreachable.message, 'Cannot reach 3-Probe Debugger on Phone (adb: connect ECONNREFUSED 127.0.0.1:50000; lan: handshake failed). ' + hint);
    assert.deepEqual(unreachable.actions, [ 'retry', 'learnMore' ]);
    for (const reason of [ 'not_installed', 'application_disabled', 'plugin_disabled', 'authorization_required', 'incompatible', 'unavailable', 'something_new' ]) {
        assert.ok(!reasonGuidance({ reason, pluginVersion: '1.0.0' }, 'Phone').message.includes(hint), reason);
    }
    assert.ok(!hostTooOldGuidance('Phone', '6.7.0').message.includes(hint));
    assert.ok(!startFailedGuidance('Phone', 'port in use').message.includes(hint));
});

/* DAP base protocol and tunnel frames (P5.2). */

test('DAP messages are framed by Content-Length in UTF-8 bytes', () => {
    const message = { seq: 1, type: 'request', command: 'evaluate', arguments: { expression: '"中文"' } };
    const framed = encodeDapMessage(message);
    const header = framed.subarray(0, framed.indexOf('\r\n\r\n')).toString('ascii');
    assert.equal(header, `Content-Length: ${Buffer.byteLength(JSON.stringify(message), 'utf8')}`);
    const reader = new DapReader();
    // Byte by byte, then two messages in one chunk. zh-CN: 逐字节, 然后一个分片里两条消息.
    const out: any[] = [];
    for (const byte of framed) {
        out.push(...reader.push(Buffer.from([ byte ])));
    }
    assert.deepEqual(out, [ message ]);
    const two = Buffer.concat([ encodeDapMessage({ seq: 2, type: 'event', event: 'a' }), encodeDapMessage({ seq: 3, type: 'event', event: 'b' }) ]);
    assert.deepEqual(reader.push(two).map(m => m.event), [ 'a', 'b' ]);
    const withOtherHeader = Buffer.from('Content-Type: application/json\r\ncontent-length: 27\r\n\r\n{"seq":4,"type":"event"}   ', 'utf8');
    assert.equal(new DapReader().push(withOtherHeader)[0].seq, 4);
});

test('DAP reader refuses streams that are not DAP', () => {
    assert.throws(() => new DapReader().push(Buffer.from('Hello\r\n\r\n')), DapWireError);
    assert.throws(() => new DapReader().push(Buffer.from('X-Other: 1\r\n\r\n')), DapWireError);
    assert.throws(() => new DapReader().push(Buffer.from(`Content-Length: ${MAX_DAP_MESSAGE_BYTES + 1}\r\n\r\n`)), DapWireError);
    assert.throws(() => new DapReader().push(Buffer.from('Content-Length: 2\r\n\r\n[]')), DapWireError);
    assert.throws(() => new DapReader().push(Buffer.alloc(20_000, 0x41)), DapWireError);
    assert.throws(() => encodeDapMessage({ type: 'event', body: 'x'.repeat(MAX_DAP_MESSAGE_BYTES) }), DapWireError);
});

test('message descriptions leave arguments and bodies out', () => {
    const text = describeDapMessage({ seq: 7, type: 'request', command: 'evaluate', arguments: { expression: 'secretValue' } }, 99);
    assert.match(text, /evaluate/);
    assert.doesNotMatch(text, /secretValue/);
    const failed = describeDapMessage({ seq: 8, type: 'response', command: 'launch', request_seq: 3, success: false, message: 'pairing_refused' });
    assert.match(failed, /pairing_refused/);
});

test('tunnel frames carry whole messages up to 16 MiB', () => {
    assert.deepEqual(openFrame(), { kind: 'open' });
    assert.deepEqual(openFrame('  VS Code\n '), { kind: 'open', clientName: 'VS Code' });
    const longName = '调'.repeat(100);
    const cut = openFrame(longName).clientName!;
    assert.ok(Buffer.byteLength(cut, 'utf8') <= 256 && cut.length === 85);
    assert.equal(truncateUtf8('a😀b', 4), 'a');
    assert.equal(truncateUtf8('a😀b', 5), 'a😀');
    const big = { seq: 1, type: 'request', command: 'evaluate', arguments: { expression: '中'.repeat(100_000) } };
    const frame = messageFrame(big);
    assert.equal(frame.kind, 'message');
    assert.deepEqual(JSON.parse(frame.payload!), big);
    assert.throws(() => messageFrame({ type: 'event', body: 'x'.repeat(MAX_DAP_MESSAGE_BYTES) }), TunnelFrameError);
    assert.deepEqual(closeFrame(), { kind: 'close' });
    assert.equal(describeTunnelFrame(frame), `dap message | ${Buffer.byteLength(frame.payload!, 'utf8')} bytes`);
});

test('incoming tunnel frames', () => {
    const msg = readTunnelFrame({ kind: 'message', payload: '{"seq":1,"type":"event","event":"initialized"}' });
    assert.equal(msg.kind, 'message');
    assert.deepEqual(readTunnelFrame({ kind: 'close' }), { kind: 'close', errorCode: undefined, errorMessage: undefined });
    assert.deepEqual(readTunnelFrame({ kind: 'close', errorCode: 'not_running', errorMessage: 'x' }), { kind: 'close', errorCode: 'not_running', errorMessage: 'x' });
    assert.equal(readTunnelFrame({ kind: 'open' }).kind, 'ignored');
    assert.equal(readTunnelFrame(null).kind, 'ignored');
    assert.throws(() => readTunnelFrame({ kind: 'message' }), TunnelFrameError);
    assert.throws(() => readTunnelFrame({ kind: 'message', payload: 'not json' }), TunnelFrameError);
    assert.match(tunnelCloseText('not_running'), /not_running/);
    assert.match(tunnelCloseText('host_died'), /host_died/);
    assert.match(tunnelCloseText('weird', 'detail'), /detail \(weird\)/);
});

/* Device file paths (decision T156). */

test('device file sources become device paths and back', () => {
    const rewriter = devicePathRewriter('dev-1', p => p.startsWith('/home/'));
    const request = {
        seq: 3, type: 'request', command: 'setBreakpoints',
        arguments: { source: { name: 'a b.js', path: 'autojs6fs://dev-1/storage/emulated/0/a%20b.js' }, breakpoints: [ { line: 2 } ] },
    };
    rewriter.toAdapter(request);
    assert.equal(request.arguments.source.path, '/storage/emulated/0/a b.js');
    const other = { seq: 4, type: 'request', command: 'source', arguments: { source: { path: 'autojs6fs://dev-2/x.js' } } };
    rewriter.toAdapter(other);
    assert.equal(other.arguments.source.path, 'autojs6fs://dev-2/x.js');
    const response = {
        seq: 5, type: 'response', command: 'stackTrace', success: true,
        body: {
            stackFrames: [
                { id: 1, name: 'f', line: 2, source: { name: 'a b.js', path: '/storage/emulated/0/a b.js' } },
                { id: 2, name: 'g', line: 9, source: { name: 'main.js', path: '/home/me/proj/main.js' } },
                { id: 3, name: 'h', line: 1, source: { name: 'remote.js', path: '/x/remote.js', sourceReference: 12 } },
                { id: 4, name: 'i', line: 1, source: { name: 'D:\\p\\m.js', path: 'D:\\p\\m.js' } },
            ],
        },
    };
    rewriter.toClient(response);
    const paths = response.body.stackFrames.map(f => f.source.path);
    assert.deepEqual(paths, [ 'autojs6fs://dev-1/storage/emulated/0/a%20b.js', '/home/me/proj/main.js', '/x/remote.js', 'D:\\p\\m.js' ]);
    const loaded = { seq: 6, type: 'response', command: 'loadedSources', success: true, body: { sources: [ { name: 'x', path: '/sdcard/x.js' } ] } };
    rewriter.toClient(loaded);
    assert.equal(loaded.body.sources[0].path, 'autojs6fs://dev-1/sdcard/x.js');
    let visited = 0;
    forEachSource({ a: { source: { path: 'p', source: { path: 'q' } } } }, () => visited++);
    assert.equal(visited, 2);
});

/* The forwarding adapter (decision T153). */

async function fakeDapServer(onMessage: (message: any, reply: (m: object) => void, socket: net.Socket) => void) {
    const server = net.createServer((socket) => {
        const reader = new DapReader();
        socket.on('data', (chunk) => {
            for (const message of reader.push(chunk)) {
                onMessage(message, m => socket.write(encodeDapMessage(m)), socket);
            }
        });
        socket.on('error', () => undefined);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, port: (server.address() as net.AddressInfo).port };
}

test('the adapter forwards over TCP, rewrites device files and ends the session when the server goes away', async () => {
    const seen: any[] = [];
    const { server, port } = await fakeDapServer((message, reply, socket) => {
        seen.push(message);
        if (message.command === 'initialize') {
            reply({ seq: 1, type: 'response', request_seq: message.seq, command: 'initialize', success: true, body: { supportsConfigurationDoneRequest: true } });
            reply({ seq: 2, type: 'event', event: 'initialized' });
        } else if (message.command === 'setBreakpoints') {
            reply({ seq: 3, type: 'response', request_seq: message.seq, command: 'setBreakpoints', success: true, body: { breakpoints: [ { verified: true, line: 2, source: { path: message.arguments.source.path } } ] } });
        } else if (message.command === 'crash') {
            socket.destroy();
        }
    });
    try {
        const socket = await connectTcp('127.0.0.1', port, 2_000);
        const adapter = new ForwardingDebugAdapter(new TcpTransport(socket, 'test'), { rewriter: devicePathRewriter('dev-1', () => false) });
        const out: any[] = [];
        adapter.onDidSendMessage(m => out.push(m));
        adapter.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: { clientID: 'vscode' } });
        await until(() => out.length >= 2, 2_000, 'initialize');
        assert.equal(out[0].command, 'initialize');
        assert.equal(out[1].event, 'initialized');
        adapter.handleMessage({ seq: 2, type: 'request', command: 'setBreakpoints', arguments: { source: { path: 'autojs6fs://dev-1/sdcard/a.js' }, breakpoints: [ { line: 2 } ] } });
        await until(() => out.length >= 3, 2_000, 'setBreakpoints');
        assert.equal(seen[1].arguments.source.path, '/sdcard/a.js');
        assert.equal(out[2].body.breakpoints[0].source.path, 'autojs6fs://dev-1/sdcard/a.js');
        adapter.handleMessage({ seq: 3, type: 'request', command: 'crash', arguments: {} });
        await until(() => out.some(m => m.event === 'terminated'), 2_000, 'terminated');
        assert.ok(out.some(m => m.event === 'output' && m.body.category === 'important'));
        adapter.handleMessage({ seq: 4, type: 'request', command: 'disconnect', arguments: {} });
        await until(() => out.some(m => m.type === 'response' && m.command === 'disconnect'), 1_000, 'disconnect answer');
        assert.equal(out.find(m => m.command === 'disconnect').success, true);
        adapter.handleMessage({ seq: 5, type: 'request', command: 'threads' });
        await until(() => out.some(m => m.type === 'response' && m.command === 'threads'), 1_000, 'threads answer');
        assert.equal(out.find(m => m.command === 'threads').success, false);
        adapter.dispose();
    } finally {
        server.close();
    }
});

test('the adapter answers a request it cannot send instead of dropping it', async () => {
    const { server, port } = await fakeDapServer(() => undefined);
    try {
        const socket = await connectTcp('127.0.0.1', port, 2_000);
        const adapter = new ForwardingDebugAdapter(new TcpTransport(socket, 'test'));
        const out: any[] = [];
        adapter.onDidSendMessage(m => out.push(m));
        adapter.handleMessage({ seq: 9, type: 'request', command: 'evaluate', arguments: { expression: 'x'.repeat(MAX_DAP_MESSAGE_BYTES) } });
        assert.equal(out.length, 1);
        assert.equal(out[0].request_seq, 9);
        assert.equal(out[0].success, false);
        assert.doesNotMatch(out[0].body.error.format, /[{}]/);
        adapter.dispose();
    } finally {
        server.close();
    }
});

test('a connection closed before its answers fails the waiting requests and ends the session', async () => {
    const link = new FakeTunnelLink();
    const transport = new TunnelTransport(link, 'tunnel test');
    const adapter = new ForwardingDebugAdapter(transport);
    const out: any[] = [];
    adapter.onDidSendMessage(m => out.push(m));
    transport.start();
    adapter.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
    adapter.handleMessage({ seq: 2, type: 'request', command: 'threads' });
    link.emit('dap', { kind: 'message', payload: JSON.stringify({ seq: 1, type: 'response', request_seq: 2, command: 'threads', success: true, body: { threads: [] } }) });
    link.emit('dap', { kind: 'close', errorCode: 'not_running', errorMessage: 'gone' });
    const answers = out.filter(m => m.type === 'response');
    assert.deepEqual(answers.map(m => `${m.request_seq}:${m.success}`), [ '2:true', '1:false' ]);
    assert.equal(out[out.length - 1].event, 'terminated');
    adapter.dispose();
});

test('a local pipe carries both directions and its close ends the open connections', async () => {
    const accepted: net.Socket[] = [];
    const server = net.createServer((socket) => {
        accepted.push(socket);
        socket.on('data', data => socket.write(Buffer.concat([ Buffer.from('echo:'), data ])));
        socket.on('error', () => undefined);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const pipe = await startTcpPipe('127.0.0.1', (server.address() as net.AddressInfo).port);
    try {
        const socket = await connectTcp('127.0.0.1', pipe.port, 2_000);
        const answer = await new Promise<string>((resolve) => {
            socket.once('data', data => resolve(data.toString()));
            socket.write('GET /json/version');
        });
        assert.equal(answer, 'echo:GET /json/version');
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
        pipe.close();
        await closed;
        await assert.rejects(connectTcp('127.0.0.1', pipe.port, 2_000));
        assert.equal(accepted.length, 1);
    } finally {
        pipe.close();
        server.close();
    }
});

test('connecting to a closed port fails quickly', async () => {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await assert.rejects(connectTcp('127.0.0.1', port, 2_000));
});

class FakeTunnelLink extends events.EventEmitter implements TunnelLink {
    readonly sent: TunnelFrameData[] = [];
    isConnected = true;

    sendDap(data: TunnelFrameData): boolean {
        if (!this.isConnected) return false;
        this.sent.push(data);
        return true;
    }
}

test('the tunnel transport opens, forwards whole messages and closes', async () => {
    const link = new FakeTunnelLink();
    const transport = new TunnelTransport(link, 'tunnel test');
    const adapter = new ForwardingDebugAdapter(transport);
    const out: any[] = [];
    adapter.onDidSendMessage(m => out.push(m));
    transport.start();
    assert.deepEqual(link.sent[0], { kind: 'open' });
    adapter.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
    assert.equal(link.sent[1].kind, 'message');
    assert.equal(JSON.parse(link.sent[1].payload!).command, 'initialize');
    link.emit('dap', { kind: 'message', payload: JSON.stringify({ seq: 1, type: 'response', request_seq: 1, command: 'initialize', success: true }) });
    assert.equal(out[0].command, 'initialize');
    // A frame that is not DAP ends the tunnel. zh-CN: 不是 DAP 的帧结束隧道.
    link.emit('dap', { kind: 'unknown' });
    assert.equal(transport.isClosed, false);
    adapter.dispose();
    assert.deepEqual(link.sent[link.sent.length - 1], { kind: 'close' });
    assert.equal(transport.isClosed, true);
    assert.equal(link.listenerCount('dap'), 0);
});

test('a close frame of AutoJs6 ends the session with its reason', async () => {
    const link = new FakeTunnelLink();
    const transport = new TunnelTransport(link, 'tunnel test');
    const adapter = new ForwardingDebugAdapter(transport);
    const out: any[] = [];
    adapter.onDidSendMessage(m => out.push(m));
    transport.start();
    link.emit('dap', { kind: 'close', errorCode: 'not_running', errorMessage: 'listener stopped' });
    assert.ok(out.some(m => m.event === 'output' && /not_running/.test(m.body.output)));
    assert.ok(out.some(m => m.event === 'terminated'));
    const sentBefore = link.sent.length;
    adapter.dispose();
    // No close frame after AutoJs6 closed. zh-CN: AutoJs6 关闭后不再发 close 帧.
    assert.equal(link.sent.length, sentBefore);
});

test('a dropped development connection ends the tunnel session', async () => {
    const link = new FakeTunnelLink();
    const transport = new TunnelTransport(link, 'tunnel test');
    const adapter = new ForwardingDebugAdapter(transport);
    const out: any[] = [];
    adapter.onDidSendMessage(m => out.push(m));
    transport.start();
    link.isConnected = false;
    link.emit('disconnect', 'heartbeat timeout');
    assert.ok(out.some(m => m.event === 'terminated'));
    assert.ok(out.some(m => m.event === 'output' && /heartbeat timeout/.test(m.body.output)));
    adapter.handleMessage({ seq: 2, type: 'request', command: 'disconnect' });
    assert.equal(out[out.length - 1].command, 'disconnect');
    assert.equal(out[out.length - 1].success, true);
});

test('pairing keys: identity, events and launch arguments (Q122 B, T144)', () => {
    assert.equal(pairingIdentity('abc', '192.168.1.5'), 'device:abc');
    assert.equal(pairingIdentity(undefined, 'Phone.LAN'), 'address:phone.lan');
    assert.equal(pairingIdentity(undefined, undefined), undefined);
    assert.equal(pairingSecretName('device:abc'), 'autojs6.debug.pairingKey/device:abc');
    const key = 'ab'.repeat(32);
    assert.deepEqual(readPairingKeyEvent({ action: 'store', key, argument: 'pairingKey', deviceName: 'Redmi 22120RN86C' }), { action: 'store', key, deviceName: 'Redmi 22120RN86C' });
    assert.deepEqual(readPairingKeyEvent({ action: 'forget' }), { action: 'forget' });
    assert.equal(readPairingKeyEvent({ action: 'store', key: 'not hex' }), null);
    assert.equal(readPairingKeyEvent({ action: 'store' }), null);
    assert.equal(readPairingKeyEvent(null), null);
    // launch / attach carry savesPairingKey always, the key only when there is one and no token or own key.
    const launch: any = { seq: 3, type: 'request', command: 'launch', arguments: { program: '/a.js' } };
    assert.equal(addPairingArguments(launch, key), true);
    assert.deepEqual(launch.arguments, { program: '/a.js', savesPairingKey: true, pairingKey: key });
    const attach: any = { seq: 3, type: 'request', command: 'attach' };
    assert.equal(addPairingArguments(attach, undefined), false);
    assert.deepEqual(attach.arguments, { savesPairingKey: true });
    const token: any = { seq: 3, type: 'request', command: 'launch', arguments: { token: 't' } };
    assert.equal(addPairingArguments(token, key), false);
    assert.equal(token.arguments.pairingKey, undefined);
    const own: any = { seq: 3, type: 'request', command: 'attach', arguments: { pairingKey: 'cd'.repeat(32) } };
    assert.equal(addPairingArguments(own, key), false);
    assert.equal(own.arguments.pairingKey, 'cd'.repeat(32));
    const other: any = { seq: 4, type: 'request', command: 'threads' };
    assert.equal(addPairingArguments(other, key), false);
    assert.equal(other.arguments, undefined);
    let entries = upsertPairingEntry([], { identity: 'device:a', deviceName: 'A', savedAt: 1 });
    entries = upsertPairingEntry(entries, { identity: 'device:b', deviceName: 'B', savedAt: 2 });
    entries = upsertPairingEntry(entries, { identity: 'device:a', deviceName: 'A2', savedAt: 3 });
    assert.deepEqual(entries.map(e => e.deviceName), [ 'A2', 'B' ]);
    assert.deepEqual(removePairingEntry(entries, 'device:a').map(e => e.identity), [ 'device:b' ]);
});

test('the adapter can add arguments before sending and keep a message from VS Code', async () => {
    const link = new FakeTunnelLink();
    const transport = new TunnelTransport(link, 'tunnel test');
    const seen: any[] = [];
    const adapter = new ForwardingDebugAdapter(transport, {
        beforeSend: m => addPairingArguments(m, 'ef'.repeat(32)),
        consume: m => m.type === 'event' && m.event === 'autojs6.pairingKey',
        observe: m => seen.push(m),
    });
    const out: any[] = [];
    adapter.onDidSendMessage(m => out.push(m));
    transport.start();
    adapter.handleMessage({ seq: 2, type: 'request', command: 'launch', arguments: { program: '/a.js' } });
    const sent = JSON.parse(link.sent[1].payload!);
    assert.equal(sent.arguments.pairingKey, 'ef'.repeat(32));
    assert.equal(sent.arguments.savesPairingKey, true);
    link.emit('dap', { kind: 'message', payload: JSON.stringify({ seq: 5, type: 'event', event: 'autojs6.pairingKey', body: { action: 'store', key: '12'.repeat(32) } }) });
    link.emit('dap', { kind: 'message', payload: JSON.stringify({ seq: 6, type: 'response', request_seq: 2, command: 'launch', success: true }) });
    assert.deepEqual(out.map(m => m.type), [ 'response' ]);
    assert.deepEqual(seen.map(m => m.type), [ 'response' ]);
    adapter.dispose();
});

test('a Node.js text launch maps its bare name to the local file, a device file lines up the folders', () => {
    assert.deepEqual(nodeAttachMapping('E:/w/node/hello.node.js', 'hello.node.js', '/data/sandbox'),
        { sourceMapPathOverrides: { 'hello.node.js': 'E:/w/node/hello.node.js' }, resolveSourceMapLocations: null });
    const backslash = 'E:' + String.fromCharCode(92) + 'w' + String.fromCharCode(92) + 'entry.mts';
    assert.deepEqual(nodeAttachMapping(backslash, 'autojs-typescript-entry.generated.mjs', '/data/sandbox'),
        { sourceMapPathOverrides: { 'entry.mts': backslash }, resolveSourceMapLocations: null });
    assert.deepEqual(nodeAttachMapping('/home/me/p/main.ts', 'file:///data/run-1/main.ts', '/data/run-1'), { localRoot: '/home/me/p', remoteRoot: '/data/run-1' });
    // A plain text runs as a file of the same name in the Node.js sandbox since AutoJs6 6.8.1 (Q138 A). zh-CN: 6.8.1 起普通文本在 Node.js 沙箱中以同名文件运行.
    assert.deepEqual(nodeAttachMapping('E:/w/node/hello.node.js', 'file:///data/data/x/sandbox/hello.node.js', '/data/data/x/sandbox'),
        { localRoot: 'E:/w/node', remoteRoot: '/data/data/x/sandbox' });
});
