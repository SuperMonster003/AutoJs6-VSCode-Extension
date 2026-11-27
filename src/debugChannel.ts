/**
 * How the extension reaches the DAP server of 3-Probe Debugger on a device (roadmap P5.2, decision D11): the state
 * from `debug.info` / `debug.start` on the development connection, and the order in which the channels are tried.
 * zh-CN: 扩展怎样到达设备上 3-Probe Debugger 的 DAP 服务端 (路线图 P5.2, 决策 D11): 开发连接上 `debug.info` / `debug.start` 给出的状态,
 * 以及各通道的尝试顺序.
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

import { t } from './i18n';
import { Transport } from './debugConfig';

/** The result of `debug.info` / `debug.start` (AutoJs6 protocol document, "Development Connection Tunnel"). zh-CN: `debug.info` / `debug.start` 的结果. */
export interface DebugInfo {
    supported: boolean;
    autoStart?: boolean;
    available: boolean;
    reason?: string;
    pluginVersion?: string;
    pluginVersionCode?: number;
    state: string;
    dapPort?: number;
    relayPort?: number;
    lastErrorCode?: string;
    lastError?: string;
    tunnel?: boolean;
}

/** The development connection feature of AutoJs6 builds that can reach 3-Probe Debugger. zh-CN: 能连到 3-Probe Debugger 的 AutoJs6 构建声明的特性. */
export const FEATURE_DAP = 'dap';

/** What the person can do about a failure; the extension turns each into a button. zh-CN: 用户能对失败做的事, 扩展把每一项变成按钮. */
export type GuidanceAction = 'retry' | 'learnMore' | 'autojs6Releases';

export interface Guidance {
    message: string;
    actions: GuidanceAction[];
}

/** The verdict on a `debug.info` result. zh-CN: 对 `debug.info` 结果的判断. */
export type DebugInfoVerdict =
    | { kind: 'ready'; dapPort: number; relayPort?: number }
    | { kind: 'start' }
    | { kind: 'wait' }
    | { kind: 'unavailable'; guidance: Guidance };

/**
 * Reads a `debug.info` result: running with a port is ready; a stopped (or failed) service is started with
 * `debug.start`; a starting or stopping one is asked again; anything unavailable explains itself.
 * zh-CN: 解读 `debug.info` 结果: 运行中且有端口即可用; 已停止 (或失败) 的服务用 `debug.start` 启动; 启动中或停止中的再问一次; 不可用的给出说明.
 */
export function judgeDebugInfo(info: DebugInfo, deviceName: string): DebugInfoVerdict {
    if (!info || info.supported === false) {
        return { kind: 'unavailable', guidance: { message: t('AutoJs6 on {0} has no remote debugging (packaged apps never have it)', deviceName), actions: [ 'learnMore' ] } };
    }
    if (!info.available) {
        return { kind: 'unavailable', guidance: reasonGuidance(info, deviceName) };
    }
    if (info.state === 'running' && Number.isInteger(info.dapPort) && info.dapPort! > 0) {
        return { kind: 'ready', dapPort: info.dapPort!, relayPort: info.relayPort && info.relayPort > 0 ? info.relayPort : undefined };
    }
    if (info.state === 'starting' || info.state === 'stopping') {
        return { kind: 'wait' };
    }
    return { kind: 'start' };
}

/** The message for an unavailable 3-Probe Debugger, by `reason`. zh-CN: 按 `reason` 给出 3-Probe Debugger 不可用时的说明. */
export function reasonGuidance(info: Pick<DebugInfo, 'reason' | 'pluginVersion'>, deviceName: string): Guidance {
    switch (info.reason) {
        case 'not_installed':
            return { message: t('3-Probe Debugger is not installed on {0}. Install it from the plugin center of AutoJs6, then try again', deviceName), actions: [ 'retry', 'learnMore' ] };
        case 'plugin_disabled':
            return { message: t('3-Probe Debugger is turned off in the plugin center of AutoJs6 on {0}. Turn it on, then try again', deviceName), actions: [ 'retry', 'learnMore' ] };
        case 'application_disabled':
            return { message: t('The 3-Probe Debugger app is disabled in the Android settings of {0}. Enable it, then try again', deviceName), actions: [ 'retry', 'learnMore' ] };
        case 'activation_required':
            return { message: t('3-Probe Debugger on {0} has to be activated first', deviceName) + '. ' + firstOpenHint(), actions: [ 'retry', 'learnMore' ] };
        case 'authorization_required':
            return { message: t('3-Probe Debugger on {0} waits for authorization: allow it in the plugin center of AutoJs6, then try again', deviceName), actions: [ 'retry', 'learnMore' ] };
        case 'incompatible':
            return {
                message: t('3-Probe Debugger {0} on {1} does not work with this AutoJs6 version. Update AutoJs6 and the plugin, then try again', info.pluginVersion || '', deviceName).replace(/ {2,}/g, ' '),
                actions: [ 'retry', 'autojs6Releases', 'learnMore' ],
            };
        default:
            return { message: t('3-Probe Debugger is not available on {0} ({1})', deviceName, info.reason || 'unavailable'), actions: [ 'retry', 'learnMore' ] };
    }
}

/**
 * 3-Probe N1: added to the failures where the phone answers but 3-Probe Debugger does not listen (`activation_required`,
 * every channel failed). A new install stays in the Android stopped state until it is opened once; opening the plugin
 * center of AutoJs6 ends that state, and the switch there has to be on anyway.
 * zh-CN: 手机有应答但 3-Probe Debugger 没在监听的失败 (`activation_required`, 所有通道都失败) 附上这一句. 刚安装的
 * 3-Probe Debugger 在打开一次之前处于 Android 的停止状态; 打开 AutoJs6 的插件中心即可解除, 那里的开关本来也要打开.
 */
export function firstOpenHint(): string {
    return t('A newly installed 3-Probe Debugger has to be opened once on the device first: open the plugin center of AutoJs6 and turn 3-Probe Debugger on there, then try again');
}

/** Every planned channel failed; `failures` lists `<channel>: <error>` parts. zh-CN: 所有计划的通道都失败; `failures` 列出 `<通道>: <错误>`. */
export function unreachableGuidance(deviceName: string, failures: string[]): Guidance {
    return { message: t('Cannot reach 3-Probe Debugger on {0} ({1})', deviceName, failures.join('; ')) + '. ' + firstOpenHint(), actions: [ 'retry', 'learnMore' ] };
}

/** AutoJs6 that cannot answer `debug.info` (no request support, or no feature `dap`). zh-CN: 无法应答 `debug.info` 的 AutoJs6. */
export function hostTooOldGuidance(deviceName: string, versionName: string): Guidance {
    return {
        message: t('AutoJs6 {0} on {1} cannot debug scripts remotely. Update AutoJs6 to a version with remote debugging, then try again', versionName || '?', deviceName),
        actions: [ 'autojs6Releases', 'learnMore' ],
    };
}

/** The service could not start (`debug.start` failed or stayed in `failed`). zh-CN: 服务未能启动. */
export function startFailedGuidance(deviceName: string, detail: string): Guidance {
    return { message: t('The debug service of 3-Probe Debugger on {0} did not start: {1}', deviceName, detail), actions: [ 'retry', 'learnMore' ] };
}

export enum DeviceRoute {
    /** AutoJs6 connected to this computer (client mode). zh-CN: AutoJs6 连接本机 (客户端模式). */
    CLIENT,
    /** This computer connected to AutoJs6 over the LAN (server mode). zh-CN: 本机经局域网连接 AutoJs6 (服务端模式). */
    SERVER_LAN,
    /** This computer connected to AutoJs6 through `adb forward` (server mode). zh-CN: 本机经 `adb forward` 连接 AutoJs6 (服务端模式). */
    SERVER_ADB,
}

export interface ChannelInput {
    transport: Transport;
    route: DeviceRoute;
    /** The address of the development connection's peer as this computer sees it. zh-CN: 本机看到的开发连接对端地址. */
    remoteAddress: string;
    adbSerial?: string;
    hasDapFeature: boolean;
}

/** One way to reach the DAP server, tried in order. zh-CN: 到达 DAP 服务端的一种方式, 按顺序尝试. */
export type ChannelPlan =
    | { kind: 'adb'; serial: string }
    | { kind: 'lan'; host: string }
    | { kind: 'tunnel' };

export function isLoopback(address: string): boolean {
    const a = address.replace(/^::ffff:/i, '');
    return a === '::1' || a === 'localhost' || /^127\./.test(a);
}

/**
 * The channels to try for a device (decision T154): an ADB device gets `adb forward` to the DAP port; a device reached
 * over the LAN is connected directly at its address (3-Probe Debugger listens there only after "LAN" is turned on in
 * the plugin); everything else, and every failed direct attempt under `auto`, uses the tunnel of the development
 * connection when AutoJs6 announces `dap`. `tcp` never falls back, `tunnel` never tries TCP. Returns an error text
 * when nothing can work.
 * zh-CN: 一台设备要尝试的通道 (决策 T154): ADB 设备 `adb forward` 到 DAP 端口; 经局域网到达的设备直连其地址 (插件里开启 "局域网" 后 3-Probe Debugger
 * 才在那里监听); 其他情况, 以及 `auto` 下直连失败时, 在 AutoJs6 声明 `dap` 时使用开发连接的隧道. `tcp` 从不回落, `tunnel` 从不尝试 TCP.
 * 都不可行时返回错误文本.
 */
export function planChannels(input: ChannelInput, deviceName: string): ChannelPlan[] | string {
    const direct: ChannelPlan[] = [];
    if (input.adbSerial) {
        direct.push({ kind: 'adb', serial: input.adbSerial });
    } else if (input.route !== DeviceRoute.SERVER_ADB && input.remoteAddress && !isLoopback(input.remoteAddress)) {
        direct.push({ kind: 'lan', host: input.remoteAddress });
    }
    const tunnel: ChannelPlan[] = input.hasDapFeature ? [ { kind: 'tunnel' } ] : [];
    switch (input.transport) {
        case 'tunnel':
            return tunnel.length > 0 ? tunnel : t('AutoJs6 on {0} offers no debug tunnel on this connection', deviceName);
        case 'tcp':
            return direct.length > 0 ? direct : t('{0} has no direct route for debugging (connected through adb reverse?); use "transport": "tunnel" or connect over ADB or the LAN', deviceName);
        default: {
            const plans = [ ...direct, ...tunnel ];
            return plans.length > 0 ? plans : t('AutoJs6 on {0} offers no way to reach its debugger on this connection', deviceName);
        }
    }
}

/**
 * The plan for a child session started by 3-Probe Debugger (`startDebugging`, P3.8): it reuses the parent's
 * address. Over a tunnel there are no child sessions (one tunnel per development connection; a second `open` would
 * end the parent), see decision T158.
 * zh-CN: 3-Probe Debugger 发起的子会话 (`startDebugging`, P3.8) 沿用父会话的地址. 隧道上没有子会话 (一条开发连接只有一条隧道, 第二个 `open`
 * 会结束父会话), 见决策 T158.
 */
export function childSessionsAllowed(channel: ChannelPlan['kind'] | 'manual'): boolean {
    return channel !== 'tunnel';
}
