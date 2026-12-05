/**
 * The heartbeat on a slow link, against AutoJs6 on a real device (3-Probe Q240): a project of 36 MiB in one frame at 1 MiB/s,
 * longer than the heartbeat allows (25 - 30 s). Not part of `npm test`; needs no VS Code and no taps on the phone.
 * zh-CN: 慢速链路上的心跳, 对着真机上的 AutoJs6 (3-Probe Q240): 一个 36 MiB 的项目作为一帧以 1 MiB/s 传输, 长于心跳的时限 (25 - 30 s).
 * 不属于 `npm test`; 不需要 VS Code, 也不需要在手机上操作.
 *
 *     npm run compile && node out/itest/slowLink.js <adb serial> [KiB per second]
 *
 * Server mode is started by a script of the host when it is not running yet and put back afterwards (a debug build of
 * AutoJs6 runs it from its private files with run-as, a released one from /sdcard/Download with its storage permission);
 * the project folder on the device is deleted. Prints PASS / FAIL and key numbers only. The project is
 * sent right after connecting, because AutoJs6 before 6.8.1 pings only 20 - 40 s after the last whole message; a rate
 * under 600 KiB/s needs AutoJs6 6.8.1 (older ones drop the connection after 60 - 80 s without a whole message).
 * zh-CN: 服务端模式未运行时由宿主脚本开启, 之后恢复原状 (debug 构建的 AutoJs6 经 run-as 从私有目录运行该脚本, 发布版凭存储权限从 /sdcard/Download 运行);
 * 设备上的项目目录会删除. 只打印通过 / 失败与关键数值.
 * 连接后立即发送项目, 因为 6.8.1 之前的 AutoJs6 在最后一条完整消息 20 - 40 s 之后才发 ping; 低于 600 KiB/s 的速率需要 AutoJs6 6.8.1
 * (更早的版本在 60 - 80 s 没有完整消息时断开).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { ConnectionType, DEFAULT_CONNECTION_OPTIONS, Device, Devices } from '../device';

const PKG = 'org.autojs.autojs6';
const RUN_INTENT = `${PKG}/org.autojs.autojs.external.open.RunIntentActivity`;
const HELPER = 'files/vscode-slow-link-helper.js';
const TMP = '/data/local/tmp/aj6-slow-link.js';
const SHARED_HELPER = '/sdcard/Download/aj6-slow-link-helper.js';
const MARKER = 'AJ6SLOWLINK';
const FILE_BYTES = 36 * 1024 * 1024;
const QUIET = 40_000;

const serial = process.argv[2];
const rate = (parseInt(process.argv[3]) || 1024) * 1024;
let failures = 0;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function report(name: string, ok: boolean, detail = '') {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` | ${detail}` : ''}`);
    return ok;
}

function adb(...args: string[]): string {
    try {
        return execFileSync('adb', [ '-s', serial, ...args ], { encoding: 'utf8', timeout: 60_000, stdio: [ 'ignore', 'pipe', 'ignore' ] }).replace(/\r/g, '');
    } catch (e: any) {
        return String(e.stdout || '').replace(/\r/g, '');
    }
}

const shell = (command: string) => adb('shell', command);

let isDebuggable: boolean | undefined;

/** Whether run-as works for AutoJs6 (a debug build); a released one reads the helper from shared storage. zh-CN: AutoJs6 能否 run-as (debug 构建); 发布版从共享存储读取助手脚本. */
function debuggable(): boolean {
    isDebuggable ??= shell(`run-as ${PKG} id`).includes('uid=');
    return isDebuggable;
}

/** Runs a script of the host that starts or stops server mode. zh-CN: 运行宿主脚本以开启或停止服务端模式. */
async function helper(mode: 'start' | 'stop', normally = 'true'): Promise<RegExpMatchArray | null> {
    const script = `
let host = org.autojs.autojs.AutoJs.getInstance();
let getters = host.getClass().getMethods();
let svc = null;
for (let i = 0; i < getters.length; i++) {
    if (String(getters[i].getName()).indexOf('getDevPluginService') === 0) svc = getters[i].invoke(host);
}
let before = svc.isServerSocketConnected();
let normally = svc.isServerSocketNormallyClosed();
if ('${mode}' === 'start') {
    if (!before) svc.enableLocalServer().subscribe(function () {}, function (e) {});
    let deadline = Date.now() + 10000;
    while (!svc.isServerSocketConnected() && Date.now() < deadline) sleep(200);
} else {
    svc.disconnectJsonSocketServer();
    svc.setServerSocketNormallyClosed(${normally});
}
console.log('${MARKER} ${mode} before=' + before + ' listening=' + svc.isServerSocketConnected() + ' normally=' + normally);
`;
    const local = path.join(os.tmpdir(), `aj6-slow-link-${process.pid}.js`);
    fs.writeFileSync(local, script);
    if (debuggable()) {
        adb('push', local, TMP);
        shell(`chmod 644 ${TMP} && run-as ${PKG} sh -c 'mkdir -p files && cp ${TMP} ${HELPER}'; rm -f ${TMP}`);
    } else {
        adb('push', local, SHARED_HELPER);
    }
    fs.unlinkSync(local);
    adb('logcat', '-c');
    shell(`am start -n ${RUN_INTENT} -e path ${debuggable() ? `/data/user/0/${PKG}/${HELPER}` : SHARED_HELPER}`);
    for (let waited = 0; waited < 25_000; waited += 500) {
        await sleep(500);
        const match = adb('logcat', '-d').match(new RegExp(`${MARKER} ${mode} before=(\\w+) listening=(\\w+) normally=(\\w+)`));
        if (match) return match;
    }
    return null;
}

/** A local port that passes everything on, towards the device at `rate`. zh-CN: 把一切转发出去的本机端口, 去往设备的方向限速. */
class SlowLink {
    forwarded = 0;
    readonly server = net.createServer(from => this.accept(from));
    private readonly sockets: net.Socket[] = [];

    constructor(private readonly target: number) {
    }

    private accept(from: net.Socket) {
        const to = net.connect(this.target, '127.0.0.1');
        this.sockets.push(from, to);
        for (const socket of [ from, to ]) {
            socket.on('error', () => {
                from.destroy();
                to.destroy();
            });
        }
        let free = 0;
        from.on('data', (chunk: Buffer) => {
            to.write(chunk);
            this.forwarded += chunk.length;
            free = Math.max(free, Date.now() - 100) + chunk.length / rate * 1_000;
            if (free > Date.now()) {
                from.pause();
                setTimeout(() => from.resume(), free - Date.now());
            }
        });
        from.on('end', () => to.end());
        to.on('data', (chunk: Buffer) => from.write(chunk));
        to.on('end', () => from.end());
    }

    async listen(): Promise<number> {
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', () => resolve()));
        return (this.server.address() as net.AddressInfo).port;
    }

    close() {
        this.server.close();
        this.sockets.forEach(s => s.destroy());
    }
}

/** Returns the folder of the project on the device. zh-CN: 返回项目在设备上的目录. */
async function checks(port: number, link: SlowLink, folder: string): Promise<string> {
    const devices = new Devices(() => ({ ...DEFAULT_CONNECTION_OPTIONS, autoReconnect: false }));
    let reason: string | null = null;
    devices.on('detach_device', (_device: Device, r: string) => reason = r);
    let remote = '';
    try {
        const device = await devices.connectTo({ type: ConnectionType.SERVER_LAN, host: '127.0.0.1', port });
        report('attached through the slow link', device.isAttached, `AutoJs6 ${device.versionName} (${device.versionCode})`);
        // AutoJs6 looks at its heartbeat every 20 s and pings after 20 s without a whole message. With a message 1.5 s after the
        // hello, released versions ping only after 40 s, so that nothing arrives from the device during the transfer.
        // zh-CN: AutoJs6 每 20 s 检查一次心跳, 20 s 内没有完整消息才发 ping. 在 hello 之后 1.5 s 再发一条消息, 已发布的版本就要到 40 s 才发 ping,
        // 因此传输期间设备不会发来任何内容.
        await sleep(1_500);
        const { workingDir } = await device.request<{ workingDir: string }>('fs.roots');
        remote = `${workingDir}/${path.basename(folder)}`;
        let inbound = performance.now();
        let silence = 0;
        device.on('message', () => {
            silence = Math.max(silence, performance.now() - inbound);
            inbound = performance.now();
        });
        const started = performance.now();
        const before = link.forwarded;
        await devices.sendProjectCommand(folder, 'save_project', [ device ]);
        while (!reason && link.forwarded - before < FILE_BYTES && performance.now() - started < 400_000) await sleep(100);
        const seconds = (performance.now() - started) / 1_000;
        silence = Math.max(silence, performance.now() - inbound) / 1_000;
        report('the connection outlives a transfer that is longer than the heartbeat', !reason && seconds > 30,
            `${seconds.toFixed(1)} s, ${Math.round((link.forwarded - before) / 1024)} KiB passed on, ${device.pingsSent} ping(s), `
            + `longest time without a message ${silence.toFixed(1)} s, ${reason ?? 'connected'}`);
        if (!reason) {
            const md5 = crypto.createHash('md5').update(fs.readFileSync(path.join(folder, 'data.bin'))).digest('hex');
            let found = '';
            for (let i = 0; i < 60 && found !== md5; i++) {
                await sleep(1_000);
                found = shell(`md5sum ${remote}/data.bin 2>/dev/null`).split(/\s/)[0];
            }
            report('the file on the device has the same md5', found === md5);
            const pings = device.pingsSent;
            for (let waited = 0; waited < 35_000 && !reason; waited += 500) await sleep(500);
            report('the heartbeat goes on afterwards', !reason && device.pingsSent > pings, `${device.pingsSent - pings} ping(s), ${reason ?? 'connected'}`);
            device.disconnect('user');
            await sleep(1_000);
        }
    } finally {
        devices.dispose();
    }
    return remote;
}

async function main() {
    if (!serial) {
        console.log('usage: node out/itest/slowLink.js <adb serial> [KiB per second]');
        process.exit(2);
    }
    const launcher = shell(`cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${PKG}`)
        .split('\n').map(l => l.trim()).find(l => l.startsWith(`${PKG}/`) && !l.includes('leakcanary'));
    shell(launcher ? `am start -n ${launcher}` : `monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
    await sleep(2_000);
    const started = await helper('start');
    if (!report('server mode on', started?.[2] === 'true', started ? `was running: ${started[1]}` : 'no answer from the helper script')) {
        process.exit(1);
    }
    const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aj6-slow-')), `slow-link-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ name: path.basename(folder), main: 'main.js' }));
    fs.writeFileSync(path.join(folder, 'main.js'), 'console.log("slow link");\n');
    fs.writeFileSync(path.join(folder, 'data.bin'), crypto.randomBytes(FILE_BYTES));
    const forwards = adb('forward', '--list');
    const port = parseInt(adb('forward', 'tcp:0', 'tcp:7347'));
    const link = new SlowLink(port);
    let remote = '';
    try {
        // What the helper script left to log must not count as traffic. zh-CN: 助手脚本遗留的日志行不能算作往来数据.
        await sleep(QUIET);
        remote = await checks(await link.listen(), link, folder);
    } catch (e) {
        report('no unexpected error', false, String(e));
    } finally {
        link.close();
        adb('forward', '--remove', `tcp:${port}`);
        report('the forward is removed', adb('forward', '--list') === forwards);
        if (started![1] === 'false') {
            report('server mode off again', (await helper('stop', started![3]))?.[2] === 'false');
        }
        shell(debuggable() ? `run-as ${PKG} rm -f ${HELPER}` : `rm -f ${SHARED_HELPER}`);
        if (remote) shell(`rm -rf ${remote}`);
        report('the project on the device is deleted', !!remote && !shell(`ls -d ${remote} 2>/dev/null`).trim());
        fs.rmSync(path.dirname(folder), { recursive: true, force: true });
    }
    console.log(`slow link: ${failures ? `FAIL (${failures})` : 'PASS'}`);
    process.exit(failures ? 1 : 0);
}

main();
