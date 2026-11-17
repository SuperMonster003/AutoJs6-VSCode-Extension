/**
 * Debugging scripts on a device with 3-Probe Debugger (roadmap P5.1 - P5.4 of 3-Probe Debugger, extension 1.2.0):
 * the `autojs6` debugger, its configurations, the way to the DAP server (`adb forward`, LAN, development connection
 * tunnel), the sources of a launch, and the automatic `node` attach for Node.js scripts.
 * zh-CN: 用 3-Probe Debugger 调试设备上的脚本 (3-Probe Debugger 路线图 P5.1 - P5.4, 扩展 1.2.0): `autojs6` 调试器与其配置, 到 DAP 服务端的通道
 * (`adb forward`, 局域网, 开发连接隧道), 启动的脚本来源, 以及 Node.js 脚本的自动 `node` 附加.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { Adb } from './adb';
import { ConnectionType, Device, DeviceError, Devices } from './device';
import { FileFilter } from './diff';
import { t } from './i18n';
import { logDebug, logError } from './logger';
import { connectTcp, DapTransport, ForwardingDebugAdapter, startTcpPipe, TcpTransport, TunnelTransport } from './debugAdapter';
import { ChannelPlan, childSessionsAllowed, DebugInfo, DeviceRoute, FEATURE_DAP, Guidance, GuidanceAction, hostTooOldGuidance, isLoopback, judgeDebugInfo, planChannels, startFailedGuidance } from './debugChannel';
import {
    AutoJs6DebugConfiguration,
    currentFileConfiguration,
    DEBUG_TYPE,
    DEVICE_FILE_SCHEME,
    launchSourceOf,
    nodeAttachMapping,
    parseDeviceFileUri,
    scriptKindOf,
    validateConfiguration,
} from './debugConfig';
import { addPairingArguments, PAIRING_KEY_EVENT, pairingIdentity, PairingKeyEntry, pairingSecretName, readPairingKeyEvent, removePairingEntry, upsertPairingEntry } from './debugPairing';
import { devicePathRewriter } from './debugPaths';
import { syncProjectForDebug } from './debugProject';
import { resolveProjectDir } from './project';
import { showPick } from './ui';

/** Where the extension keeps what it decided for a session, inside the resolved configuration. zh-CN: 扩展为会话作出的决定, 存放在解析后的配置里. */
const INTERNAL_KEY = '__autojs6';

interface SessionPlan {
    deviceId?: string;
    deviceName?: string;
    channel: ChannelPlan['kind'] | 'manual';
    adbSerial?: string;
    lanHost?: string;
    /** Owner of the `adb forward` rules of this session. zh-CN: 本会话的 `adb forward` 规则的归属键. */
    resourceKey?: string;
    /** The local file of the launched script (or project entry), for the `node` attach. zh-CN: 被启动脚本 (或项目入口) 的本地文件. */
    localEntry?: string;
    /**
     * A Node.js launch without `stopOnEntry` still asks for the first-line pause, and js-debug resumes from it on its own
     * once it has placed the breakpoints (decision T157).
     * zh-CN: 没有 `stopOnEntry` 的 Node.js 启动仍请求首行暂停, 由 js-debug 放好断点后自行继续 (决策 T157).
     */
    resumeEntryPause?: boolean;
}

/** The custom event 3-Probe Debugger sends for a Node.js launch (P3.7, decision T115). zh-CN: 3-Probe Debugger 为 Node.js 启动发送的自定义事件. */
export const NODE_INSPECTOR_EVENT = 'autojs6.nodeInspector';

/** The "Debug Scripts" guide of the project docs. zh-CN: 项目文档的 "调试脚本" 指南. */
const DEBUG_DOCS_URL = 'https://docs.autojs6.com/#/debugScripts';
const AUTOJS6_RELEASES_URL = 'https://github.com/SuperMonster003/AutoJs6/releases/';
const REMEMBERED_DEVICE_KEY = 'autojs6.debug.deviceId';
/** The list of phones with a saved pairing key (names and dates only; the keys are in the secret storage). zh-CN: 保存了配对密钥的手机列表 (只有名称与日期; 密钥在机密存储里). */
const PAIRING_INDEX_KEY = 'autojs6.debug.pairingKeys';
const IP_LOOP_BACK = '127.0.0.1';
const LAN_PROBE_TIMEOUT_MS = 1_500;
const TCP_CONNECT_TIMEOUT_MS = 8_000;
const START_TIMEOUT_MS = 20_000;
const STATE_POLL_TIMEOUT_MS = 15_000;
const PAIRING_HINT_DELAY_MS = 1_500;
/** Forwards set up for a configuration that never became a session are removed after this. zh-CN: 未成为会话的配置所建的转发在此之后移除. */
const UNCLAIMED_RESOURCE_MS = 60_000;

/** What the debugger needs from the rest of the extension. zh-CN: 调试器需要扩展其他部分提供的能力. */
export interface DebugHost {
    readonly devices: Devices;
    readonly adb: Adb;
    /** The ignore filter of the project in [localDir] (`project.json`). zh-CN: [localDir] 中项目的忽略规则. */
    projectFilter(localDir: string): FileFilter | null;
}

function findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, IP_LOOP_BACK, () => {
            const port = (server.address() as net.AddressInfo).port;
            server.close(() => resolve(port));
        });
    });
}

function routeOf(device: Device): DeviceRoute {
    switch (device.target) {
        case ConnectionType.SERVER_ADB:
            return DeviceRoute.SERVER_ADB;
        case ConnectionType.SERVER_LAN:
            return DeviceRoute.SERVER_LAN;
        default:
            return DeviceRoute.CLIENT;
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Pairing keys handed out by phones (Q122 B, decision T144), one per phone, in VS Code's secret storage.
 * zh-CN: 手机下发的配对密钥 (Q122 B, 决策 T144), 每台手机一个, 存在 VS Code 的机密存储里.
 */
class PairingKeys {
    constructor(private readonly context: vscode.ExtensionContext) {
    }

    entries(): PairingKeyEntry[] {
        return this.context.globalState.get<PairingKeyEntry[]>(PAIRING_INDEX_KEY, []);
    }

    async get(identity: string): Promise<string | undefined> {
        try {
            return await this.context.secrets.get(pairingSecretName(identity));
        } catch (e) {
            logError('Reading a pairing key failed:', (e as Error).message);
            return undefined;
        }
    }

    async store(identity: string, key: string, deviceName: string) {
        await this.context.secrets.store(pairingSecretName(identity), key);
        await this.context.globalState.update(PAIRING_INDEX_KEY, upsertPairingEntry(this.entries(), { identity, deviceName, savedAt: Date.now() }));
    }

    async forget(identity: string) {
        await this.context.secrets.delete(pairingSecretName(identity));
        await this.context.globalState.update(PAIRING_INDEX_KEY, removePairingEntry(this.entries(), identity));
    }

    nameOf(identity: string): string | undefined {
        return this.entries().find(e => e.identity === identity)?.deviceName;
    }
}

/** A failure the person can act on; shown with buttons instead of a plain error. zh-CN: 用户可以处理的失败, 带按钮显示. */
class GuidedError extends Error {
    constructor(readonly guidance: Guidance) {
        super(guidance.message);
    }
}

export class DebugSupport implements vscode.Disposable {

    private readonly disposables: vscode.Disposable[] = [];
    private readonly resources = new Map<string, { release: (() => void)[]; claimTimer?: NodeJS.Timeout }>();
    private readonly nodeChildren = new Map<string, vscode.DebugSession[]>();
    private nextResource = 1;
    private readonly pairingKeys: PairingKeys;

    constructor(private readonly context: vscode.ExtensionContext, private readonly host: DebugHost) {
        this.pairingKeys = new PairingKeys(context);
        const provider: vscode.DebugConfigurationProvider = {
            provideDebugConfigurations: folder => this.initialConfigurations(folder),
            resolveDebugConfiguration: (folder, config) => this.resolveDebugConfiguration(folder, config as AutoJs6DebugConfiguration),
            resolveDebugConfigurationWithSubstitutedVariables: (folder, config, token) => this.prepare(folder, config as AutoJs6DebugConfiguration, token),
        };
        const dynamic: vscode.DebugConfigurationProvider = {
            provideDebugConfigurations: () => [ { type: DEBUG_TYPE, request: 'launch', name: t('AutoJs6: Debug Current File'), program: '${file}' } ],
        };
        this.disposables.push(
            vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, provider, vscode.DebugConfigurationProviderTriggerKind.Initial),
            vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, dynamic, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
            vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, { createDebugAdapterDescriptor: session => this.createAdapter(session) }),
            vscode.debug.onDidReceiveDebugSessionCustomEvent(e => this.onCustomEvent(e)),
            vscode.debug.onDidStartDebugSession(session => this.onSessionStarted(session)),
            vscode.debug.onDidTerminateDebugSession(session => this.onSessionTerminated(session)),
            vscode.commands.registerCommand('extension.debugCurrentFile', (uri?: vscode.Uri) => this.debugCurrentFile(uri)),
            vscode.commands.registerCommand('extension.selectDebugDevice', () => this.selectDebugDevice()),
            vscode.commands.registerCommand('extension.forgetDebugPairingKey', () => this.forgetPairingKey()),
        );
    }

    dispose() {
        this.disposables.forEach(d => d.dispose());
        Array.from(this.resources.keys()).forEach(key => this.releaseResources(key));
    }

    /* Configurations (P5.1). zh-CN: 配置 (P5.1). */

    private initialConfigurations(folder: vscode.WorkspaceFolder | undefined): vscode.DebugConfiguration[] {
        const configs: vscode.DebugConfiguration[] = [
            { type: DEBUG_TYPE, request: 'launch', name: t('AutoJs6: Debug Current File'), program: '${file}' },
        ];
        if (folder && fs.existsSync(path.join(folder.uri.fsPath, 'project.json'))) {
            configs.push({ type: DEBUG_TYPE, request: 'launch', name: t('AutoJs6: Debug Project'), project: '${workspaceFolder}' });
        }
        configs.push({ type: DEBUG_TYPE, request: 'attach', name: t('AutoJs6: Attach to Script'), waitForTarget: true });
        return configs;
    }

    private resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined, config: AutoJs6DebugConfiguration): vscode.DebugConfiguration | undefined {
        if (!config.type && !config.request && !config.name) {
            // F5 without a launch.json: debug the file of the active editor. zh-CN: 没有 launch.json 时 F5: 调试活动编辑器中的文件.
            const document = vscode.window.activeTextEditor?.document;
            if (!document) {
                vscode.window.showErrorMessage(t('AutoJs6: open a script to debug it'));
                return undefined;
            }
            return currentFileConfiguration(this.programOf(document.uri));
        }
        return config;
    }

    /** The `program` of a document: its path, or the URI of a device file. zh-CN: 文档的 `program`: 本地路径或设备文件 URI. */
    private programOf(uri: vscode.Uri): string {
        return uri.scheme === 'file' ? uri.fsPath : uri.toString();
    }

    private async debugCurrentFile(uri?: vscode.Uri) {
        const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
        if (!target) {
            vscode.window.showErrorMessage(t('AutoJs6: open a script to debug it'));
            return;
        }
        const folder = vscode.workspace.getWorkspaceFolder(target);
        await vscode.debug.startDebugging(folder, currentFileConfiguration(this.programOf(target)));
    }

    /* Preparing a session (P5.2 / P5.3). zh-CN: 准备会话 (P5.2 / P5.3). */

    private async prepare(folder: vscode.WorkspaceFolder | undefined, config: AutoJs6DebugConfiguration, token?: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined> {
        const original: AutoJs6DebugConfiguration = { ...config };
        delete original[INTERNAL_KEY];
        const problem = validateConfiguration(config);
        if (problem) {
            vscode.window.showErrorMessage(`AutoJs6: ${problem}`);
            return undefined;
        }
        try {
            return await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('AutoJs6: preparing the debug session...') },
                () => this.prepareSession(config, token));
        } catch (e) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            this.reportPreparationError(e as Error, folder, original);
            return undefined;
        }
    }

    private reportPreparationError(e: Error, folder: vscode.WorkspaceFolder | undefined, original: AutoJs6DebugConfiguration) {
        logError('debug preparation failed:', e.message);
        if (!(e instanceof GuidedError)) {
            vscode.window.showErrorMessage(e instanceof DeviceError ? e.message : `AutoJs6: ${e.message}`);
            return;
        }
        const labels: Record<GuidanceAction, string> = {
            retry: t('Retry'),
            learnMore: t('Learn More'),
            autojs6Releases: t('View Releases'),
        };
        const buttons = e.guidance.actions.map(a => labels[a]);
        vscode.window.showErrorMessage(`AutoJs6: ${e.guidance.message}`, ...buttons).then((choice) => {
            const action = e.guidance.actions.find(a => labels[a] === choice);
            if (action === 'retry') {
                vscode.debug.startDebugging(folder, original);
            } else if (action === 'learnMore') {
                vscode.env.openExternal(vscode.Uri.parse(DEBUG_DOCS_URL));
            } else if (action === 'autojs6Releases') {
                vscode.env.openExternal(vscode.Uri.parse(AUTOJS6_RELEASES_URL));
            }
        });
    }

    private async prepareSession(config: AutoJs6DebugConfiguration, token?: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined> {
        const source = config.request === 'launch'
            ? launchSourceOf(config, process.platform, p => fs.existsSync(p))
            : null;
        if (typeof source === 'string') {
            throw new Error(source);
        }

        // A configuration with `host` and `port` skips the bootstrap (generic clients, child sessions of P3.8).
        // zh-CN: 带 `host` 与 `port` 的配置跳过引导 (通用客户端, P3.8 的子会话).
        if (config.host && config.port) {
            const device = config.device ? this.findDevice(config.device) : undefined;
            const plan: SessionPlan = { channel: 'manual', deviceId: device?.deviceId, deviceName: device?.name };
            config.transport = 'tcp';
            if (source) {
                await this.applySource(config, source, device, plan);
                this.planNodeEntryPause(config, plan);
            }
            config[INTERNAL_KEY] = plan;
            return config;
        }

        const device = await this.chooseDevice(config, source && source.kind === 'deviceFile' ? source.deviceId : undefined);
        if (!device || token?.isCancellationRequested) {
            return undefined;
        }
        const info = await this.readyDebugService(device);
        const plan = await this.openChannel(config, device, info.dapPort);
        if (source) {
            await this.applySource(config, source, device, plan);
            this.planNodeEntryPause(config, plan);
        }
        if (config.childSessions && !childSessionsAllowed(plan.channel)) {
            // Decision T158: one tunnel per development connection, a child would end its parent.
            // zh-CN: 决策 T158: 一条开发连接只有一条隧道, 子会话会结束父会话.
            config.childSessions = false;
            vscode.window.showInformationMessage(t('AutoJs6: child scripts join this session: separate child sessions need a TCP channel (ADB or LAN), not the tunnel'));
        }
        config.device = device.deviceId;
        config[INTERNAL_KEY] = plan;
        return config;
    }

    private findDevice(nameOrId: string): Device | undefined {
        const wanted = nameOrId.toLowerCase();
        return this.host.devices.devices.find(d => d.deviceId === nameOrId)
            || this.host.devices.devices.find(d => d.name.toLowerCase() === wanted || d.deviceId.toLowerCase() === wanted);
    }

    /**
     * The device of a session: `device` from the configuration, the device of a device file, the device chosen
     * earlier in this workspace, the only device, or the person's pick (remembered).
     * zh-CN: 会话的设备: 配置里的 `device`, 设备文件所属设备, 本工作区之前选过的设备, 唯一的设备, 或用户的选择 (会记住).
     */
    private async chooseDevice(config: AutoJs6DebugConfiguration, fileDeviceId?: string): Promise<Device | undefined> {
        const devices = this.host.devices.devices.filter(d => d.isConnected);
        if (config.device) {
            const device = this.findDevice(config.device);
            if (!device) {
                throw new GuidedError({ message: t('Device "{0}" is not connected', config.device), actions: [ 'retry' ] });
            }
            return device;
        }
        if (fileDeviceId) {
            const device = this.host.devices.getDevice(fileDeviceId);
            if (!device) {
                throw new GuidedError({ message: t('The device of this file is not connected ({0})', fileDeviceId), actions: [ 'retry' ] });
            }
            return device;
        }
        if (devices.length === 0) {
            const connect = t('Connect');
            vscode.window.showErrorMessage(t('AutoJs6: connect a device first, then start debugging'), connect).then((choice) => {
                if (choice === connect) {
                    vscode.commands.executeCommand('extension.connect');
                }
            });
            return undefined;
        }
        const remembered = this.context.workspaceState.get<string>(REMEMBERED_DEVICE_KEY);
        const known = remembered ? devices.find(d => d.deviceId === remembered) : undefined;
        if (known) {
            return known;
        }
        if (devices.length === 1) {
            return devices[0];
        }
        return this.pickDevice(devices);
    }

    private async pickDevice(devices: Device[]): Promise<Device | undefined> {
        const picked = await showPick({
            title: t('Debug on which device?'),
            placeholder: t('Pick a device; the choice is remembered for this workspace'),
            items: devices.map(d => ({ label: d.toString(), description: `AutoJs6 ${d.versionName}`, device: d })),
        });
        if (!picked || typeof picked !== 'object') {
            return undefined;
        }
        await this.context.workspaceState.update(REMEMBERED_DEVICE_KEY, picked.device.deviceId);
        return picked.device;
    }

    private async selectDebugDevice() {
        const devices = this.host.devices.devices.filter(d => d.isConnected);
        if (devices.length === 0) {
            vscode.window.showErrorMessage(t('AutoJs6: connect a device first, then start debugging'));
            return;
        }
        const device = await this.pickDevice(devices);
        if (device) {
            vscode.window.showInformationMessage(t('AutoJs6: scripts are debugged on {0} in this workspace', device.toString()));
        }
    }

    /**
     * Asks AutoJs6 for 3-Probe Debugger (`debug.info`), starts its debug service when it is off (`debug.start`), and
     * returns the running state with its ports; otherwise throws a `GuidedError`.
     * zh-CN: 向 AutoJs6 询问 3-Probe Debugger (`debug.info`), 服务关闭时启动它 (`debug.start`), 返回带端口的运行状态; 否则抛出 `GuidedError`.
     */
    private async readyDebugService(device: Device): Promise<{ dapPort: number; relayPort?: number }> {
        if (!device.supportsRequests) {
            throw new GuidedError(hostTooOldGuidance(device.name, device.versionName));
        }
        let info: DebugInfo;
        try {
            info = await device.request<DebugInfo>('debug.info', {}, 10_000);
        } catch (e) {
            logDebug(`debug.info failed on ${device}: ${(e as Error).message}`);
            if (!device.hasFeature(FEATURE_DAP)) {
                throw new GuidedError(hostTooOldGuidance(device.name, device.versionName));
            }
            throw e;
        }
        const started = Date.now();
        let startRequested = false;
        for (;;) {
            const verdict = judgeDebugInfo(info, device.name);
            switch (verdict.kind) {
                case 'ready':
                    return verdict;
                case 'unavailable':
                    throw new GuidedError(verdict.guidance);
                case 'start':
                    if (startRequested) {
                        throw new GuidedError(startFailedGuidance(device.name, info.lastError || info.lastErrorCode || info.state));
                    }
                    startRequested = true;
                    logDebug(`starting the debug service on ${device} (state ${info.state})`);
                    try {
                        info = await device.request<DebugInfo>('debug.start', {}, START_TIMEOUT_MS);
                    } catch (e) {
                        throw new GuidedError(startFailedGuidance(device.name, (e as Error).message));
                    }
                    continue;
                case 'wait':
                    if (Date.now() - started > STATE_POLL_TIMEOUT_MS) {
                        throw new GuidedError(startFailedGuidance(device.name, info.state));
                    }
                    await sleep(500);
                    info = await device.request<DebugInfo>('debug.info', {}, 10_000);
                    continue;
            }
        }
    }

    /** Picks the channel (decision T154) and sets `host` / `port` / `transport` of [config]. zh-CN: 选择通道并写入配置. */
    private async openChannel(config: AutoJs6DebugConfiguration, device: Device, dapPort: number): Promise<SessionPlan> {
        const plans = planChannels({
            transport: config.transport || 'auto',
            route: routeOf(device),
            remoteAddress: device.remoteAddress,
            adbSerial: device.connectionTarget?.adbDeviceId,
            hasDapFeature: device.hasFeature(FEATURE_DAP),
        }, device.name);
        if (typeof plans === 'string') {
            throw new GuidedError({ message: plans, actions: [ 'learnMore' ] });
        }
        const failures: string[] = [];
        for (const plan of plans) {
            const base: SessionPlan = { channel: plan.kind, deviceId: device.deviceId, deviceName: device.name };
            try {
                switch (plan.kind) {
                    case 'adb': {
                        const key = this.newResourceKey();
                        const localPort = await this.forward(key, plan.serial, dapPort);
                        config.host = IP_LOOP_BACK;
                        config.port = localPort;
                        config.transport = 'tcp';
                        logDebug(`debug channel for ${device}: adb forward tcp:${localPort} -> tcp:${dapPort}`);
                        return { ...base, adbSerial: plan.serial, resourceKey: key };
                    }
                    case 'lan': {
                        const probe = await connectTcp(plan.host, dapPort, LAN_PROBE_TIMEOUT_MS);
                        probe.destroy();
                        config.host = plan.host;
                        config.port = dapPort;
                        config.transport = 'tcp';
                        logDebug(`debug channel for ${device}: LAN ${plan.host}:${dapPort}`);
                        return { ...base, lanHost: plan.host, resourceKey: this.newResourceKey() };
                    }
                    case 'tunnel':
                        delete config.host;
                        delete config.port;
                        config.transport = 'tunnel';
                        logDebug(`debug channel for ${device}: development connection tunnel`);
                        return { ...base, resourceKey: this.newResourceKey() };
                }
            } catch (e) {
                logDebug(`debug channel ${plan.kind} for ${device} failed: ${(e as Error).message}`);
                failures.push(`${plan.kind}: ${(e as Error).message}`);
            }
        }
        throw new GuidedError({ message: t('Cannot reach 3-Probe Debugger on {0} ({1})', device.name, failures.join('; ')), actions: [ 'retry', 'learnMore' ] });
    }

    /**
     * Fills in the script of a launch (P5.3, decision T156): a local file goes as `content` with its path as `program`;
     * a project is saved to the device first and launched there with `localRoot` / `remoteRoot`; a device file is
     * launched by its device path.
     * zh-CN: 填写启动的脚本 (P5.3, 决策 T156): 本地文件以 `content` 下发, `program` 为其路径; 项目先保存到设备再在设备上启动, 带 `localRoot` / `remoteRoot`;
     * 设备文件按设备路径启动.
     */
    private async applySource(config: AutoJs6DebugConfiguration, source: Exclude<ReturnType<typeof launchSourceOf>, string>, device: Device | undefined, plan: SessionPlan) {
        switch (source.kind) {
            case 'text':
                if (source.program && path.isAbsolute(source.program) && fs.existsSync(source.program)) {
                    plan.localEntry = source.program;
                }
                return;
            case 'localFile': {
                const localPath = path.resolve(source.localPath);
                const kind = scriptKindOf(localPath);
                if (kind === 'unsupported') {
                    throw new Error(t('{0} cannot be debugged: AutoJs6 debugs JavaScript, TypeScript and Node.js scripts', path.basename(localPath)));
                }
                const open = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath).toLowerCase() === localPath.toLowerCase());
                let content: string;
                if (open) {
                    content = open.getText();
                } else {
                    try {
                        content = await fs.promises.readFile(localPath, 'utf8');
                    } catch (e) {
                        throw new Error(t('Cannot read {0}: {1}', localPath, (e as Error).message));
                    }
                }
                config.program = localPath;
                config.content = content;
                plan.localEntry = localPath;
                return;
            }
            case 'project': {
                if (!device) {
                    throw new Error(t('A project launch needs a connected device (it is saved to the device first)'));
                }
                const resolved = resolveProjectDir(path.resolve(source.localDir));
                if (resolved.error) {
                    throw new Error(resolved.error);
                }
                const localDir = resolved.dir;
                const synced = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: t('AutoJs6: saving project {0} to {1}...', path.basename(localDir), device.name) },
                    () => syncProjectForDebug(this.host.devices, device, localDir, this.host.projectFilter(localDir)),
                );
                config.project = localDir;
                if (config.localRoot === undefined) {
                    config.localRoot = localDir;
                    config.remoteRoot = synced.remoteDir;
                }
                plan.localEntry = this.projectEntry(localDir);
                return;
            }
            case 'deviceFile': {
                if (source.deviceId && device && source.deviceId !== device.deviceId) {
                    throw new Error(t('{0} belongs to another device than the one of this session', source.devicePath));
                }
                if (scriptKindOf(source.devicePath) === 'unsupported') {
                    throw new Error(t('{0} cannot be debugged: AutoJs6 debugs JavaScript, TypeScript and Node.js scripts', path.posix.basename(source.devicePath)));
                }
                config.program = source.devicePath;
                return;
            }
        }
    }

    /**
     * Decision T157: js-debug places breakpoints of compiled or source-mapped Node.js scripts (TypeScript) only once a
     * script has been parsed, and the compiled files exist only on the device, so without a pause the script can run
     * past them. A Node.js launch therefore always asks for the first-line pause; when the person did not ask for
     * `stopOnEntry`, js-debug resumes from it by itself (`continueOnAttach`) after placing the breakpoints.
     * zh-CN: 决策 T157: js-debug 要等脚本解析后才能放置编译产物或带源映射的 Node.js 脚本 (TypeScript) 的断点, 而编译产物只在设备上, 不暂停的话脚本可能
     * 先跑过断点. 因此 Node.js 启动总是请求首行暂停; 用户没有要求 `stopOnEntry` 时, 由 js-debug 放好断点后自行继续 (`continueOnAttach`).
     */
    private planNodeEntryPause(config: AutoJs6DebugConfiguration, plan: SessionPlan) {
        if (config.request !== 'launch' || config.stopOnEntry || !this.isNodeLaunch(config)) {
            return;
        }
        config.stopOnEntry = true;
        plan.resumeEntryPause = true;
    }

    private isNodeLaunch(config: AutoJs6DebugConfiguration): boolean {
        if (config.engine === 'node' || config.engine === 'rhino') {
            return config.engine === 'node';
        }
        if (config.project) {
            try {
                return JSON.parse(fs.readFileSync(path.join(config.project, 'project.json'), 'utf8'))?.type === 'node';
            } catch {
                return false;
            }
        }
        return typeof config.program === 'string' && scriptKindOf(config.program) === 'node';
    }

    private projectEntry(localDir: string): string | undefined {
        try {
            const main = JSON.parse(fs.readFileSync(path.join(localDir, 'project.json'), 'utf8'))?.main;
            return path.join(localDir, typeof main === 'string' && main ? main : 'main.js');
        } catch {
            return undefined;
        }
    }

    /* Resources (adb forward). zh-CN: 资源 (adb forward). */

    private newResourceKey(): string {
        const key = `r${this.nextResource++}`;
        const entry = { release: [] as (() => void)[], claimTimer: setTimeout(() => this.releaseResources(key), UNCLAIMED_RESOURCE_MS) };
        entry.claimTimer.unref?.();
        this.resources.set(key, entry);
        return key;
    }

    private claimResources(key: string | undefined) {
        const entry = key ? this.resources.get(key) : undefined;
        if (entry?.claimTimer) {
            clearTimeout(entry.claimTimer);
            entry.claimTimer = undefined;
        }
    }

    private async forward(key: string | undefined, serial: string, remotePort: number): Promise<number> {
        const localPort = await findFreePort();
        this.host.adb.forward(serial, localPort, remotePort);
        const release = () => this.host.adb.removeForward(serial, localPort);
        const entry = key ? this.resources.get(key) : undefined;
        if (entry) {
            entry.release.push(release);
        } else {
            this.disposables.push({ dispose: release });
        }
        return localPort;
    }

    /** A local pipe to [host]:[port] (see `startTcpPipe`), closed with the session. zh-CN: 到 [host]:[port] 的本机管道, 随会话关闭. */
    private async pipe(key: string | undefined, host: string, port: number): Promise<number> {
        const pipe = await startTcpPipe(host, port);
        const release = () => pipe.close();
        const entry = key ? this.resources.get(key) : undefined;
        if (entry) {
            entry.release.push(release);
        } else {
            this.disposables.push({ dispose: release });
        }
        return pipe.port;
    }

    /**
     * The address js-debug uses for the relay at [host]:[port]: a loopback address as it is, any other through a local
     * pipe, so that an HTTP proxy of this computer does not take the requests (gap G5).
     * zh-CN: js-debug 用来连接 [host]:[port] 中继的地址: 回环地址原样使用, 其他地址经本机管道, 免得本机的 HTTP 代理截走请求 (缺口 G5).
     */
    private async relayThroughLoopback(key: string | undefined, host: string, port: number): Promise<{ host: string; port: number }> {
        return isLoopback(host) ? { host, port } : { host: IP_LOOP_BACK, port: await this.pipe(key, host, port) };
    }

    private releaseResources(key: string | undefined) {
        const entry = key ? this.resources.get(key) : undefined;
        if (!entry) {
            return;
        }
        this.resources.delete(key!);
        if (entry.claimTimer) {
            clearTimeout(entry.claimTimer);
        }
        entry.release.forEach((release) => {
            try {
                release();
            } catch (e) {
                logDebug(`releasing a debug resource failed: ${(e as Error).message}`);
            }
        });
    }

    /* The adapter (P5.2). zh-CN: 适配器 (P5.2). */

    private async createAdapter(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor> {
        const config = session.configuration as AutoJs6DebugConfiguration;
        const plan = (config[INTERNAL_KEY] || { channel: 'manual' }) as SessionPlan;
        this.claimResources(plan.resourceKey);
        let transport: DapTransport;
        if (config.transport === 'tunnel') {
            const device = plan.deviceId ? this.host.devices.getDevice(plan.deviceId) : null;
            if (!device || !device.isConnected) {
                throw new Error(t('AutoJs6: the device of this debug session is no longer connected'));
            }
            const tunnel = new TunnelTransport(device, `tunnel ${device.name}`, text => logDebug(text));
            tunnel.start();
            transport = tunnel;
        } else {
            if (!config.host || !config.port) {
                throw new Error(t('AutoJs6: this debug configuration has no address; start it through the AutoJs6 debugger'));
            }
            const socket = await connectTcp(config.host, config.port, TCP_CONNECT_TIMEOUT_MS).catch((e: Error) => {
                throw new Error(t('AutoJs6: cannot connect to 3-Probe Debugger at {0}:{1}: {2}', config.host!, config.port!, e.message));
            });
            transport = new TcpTransport(socket, `${config.host}:${config.port}`);
        }
        const deviceId = plan.deviceId;
        // A LAN connection without a token is let in at its `launch` / `attach`: by the pairing key the phone handed out
        // earlier, or by the person on the phone (P3.5, D12, Q122 B, T144).
        // zh-CN: 不用令牌的局域网连接在其 `launch` / `attach` 时放行: 凭手机此前下发的配对密钥, 或由用户在手机上确认 (P3.5, D12, Q122 B, T144).
        const pairable = !config.token && config.transport !== 'tunnel'
            && (plan.channel === 'lan' || (plan.channel === 'manual' && !!config.host && !isLoopback(config.host)));
        const identity = pairingIdentity(deviceId, config.host);
        const pairingKey = pairable && identity ? await this.pairingKeys.get(identity) : undefined;
        const phoneName = plan.deviceName || (identity && this.pairingKeys.nameOf(identity)) || config.host || '?';
        const waiting = new Set<number>();
        let hint: vscode.Disposable | undefined;
        let hintTimer: NodeJS.Timeout | undefined;
        const settle = () => {
            if (hintTimer) {
                clearTimeout(hintTimer);
                hintTimer = undefined;
            }
            hint?.dispose();
            hint = undefined;
        };
        const adapter = new ForwardingDebugAdapter(transport, {
            rewriter: deviceId ? devicePathRewriter(deviceId, p => this.isLocalPath(p, config)) : undefined,
            log: text => logDebug(text),
            beforeSend: (message) => {
                if (message.type !== 'request') {
                    return;
                }
                if (addPairingArguments(message, pairingKey)) {
                    logDebug(`[dap] the saved pairing key of ${phoneName} goes with ${message.command}`);
                }
                const gated = message.command === 'initialize' || message.command === 'launch' || (message.command === 'attach' && !config.waitForTarget);
                if (pairable && gated && !pairingKey) {
                    waiting.add(message.seq);
                    hintTimer ??= setTimeout(() => {
                        hintTimer = undefined;
                        if (waiting.size > 0 && !transport.isClosed) {
                            hint = this.showPairingHint(phoneName);
                        }
                    }, PAIRING_HINT_DELAY_MS);
                }
            },
            consume: (message) => {
                if (message.type !== 'event' || message.event !== PAIRING_KEY_EVENT) {
                    return false;
                }
                // Never forwarded: other extensions see the custom events of a session. zh-CN: 从不转发: 其他扩展能看到会话的自定义事件.
                this.onPairingKeyEvent(identity, phoneName, message.body).then(undefined, (e: Error) => logError('Saving the pairing key failed:', e.message));
                return true;
            },
            observe: (message) => {
                if (message.type === 'response' && waiting.delete(message.request_seq) && waiting.size === 0) {
                    settle();
                }
            },
            onEnd: settle,
        });
        return new vscode.DebugAdapterInlineImplementation(adapter as unknown as vscode.DebugAdapter);
    }

    /** Q122 B, decision T144. zh-CN: Q122 B, 决策 T144. */
    private async onPairingKeyEvent(identity: string | undefined, phoneName: string, body: any) {
        const action = readPairingKeyEvent(body);
        if (!action || !identity) {
            logDebug(`[dap] ignored a ${PAIRING_KEY_EVENT} event (${action ? 'no identity' : 'malformed'})`);
            return;
        }
        if (action.action === 'store') {
            const name = action.deviceName || phoneName;
            await this.pairingKeys.store(identity, action.key, name);
            logDebug(`[dap] saved the pairing key of ${name}`);
            vscode.window.showInformationMessage(t('AutoJs6: {0} remembered this computer; VS Code keeps the pairing key, so the phone will not ask again', name));
            return;
        }
        const name = this.pairingKeys.nameOf(identity) || phoneName;
        const had = this.pairingKeys.entries().some(e => e.identity === identity);
        await this.pairingKeys.forget(identity);
        logDebug(`[dap] removed the pairing key of ${name} at the phone's request`);
        if (had) {
            vscode.window.showWarningMessage(t('AutoJs6: {0} no longer knows this computer; the saved pairing key was removed and the phone will ask again', name));
        }
    }

    /** For the device integration tests only (`src/itest`). zh-CN: 仅供设备集成测试使用. */
    async storePairingKeyForTests(deviceId: string, key: string, deviceName: string) {
        await this.pairingKeys.store(pairingIdentity(deviceId, undefined)!, key, deviceName);
    }

    /** For the device integration tests only (`src/itest`). zh-CN: 仅供设备集成测试使用. */
    async hasPairingKeyForTests(deviceId: string): Promise<boolean> {
        return !!(await this.pairingKeys.get(pairingIdentity(deviceId, undefined)!));
    }

    private async forgetPairingKey() {
        const entries = this.pairingKeys.entries();
        if (entries.length === 0) {
            vscode.window.showInformationMessage(t('AutoJs6: no debug pairing key is saved'));
            return;
        }
        const picked = await showPick({
            title: t('Forget the debug pairing key of which phone?'),
            placeholder: t('That phone will ask on its screen the next time this computer debugs on it over the LAN'),
            items: entries.map(e => ({ label: e.deviceName, description: t('saved {0}', new Date(e.savedAt).toLocaleString()), entry: e })),
        });
        if (!picked || typeof picked !== 'object') {
            return;
        }
        await this.pairingKeys.forget(picked.entry.identity);
        vscode.window.showInformationMessage(t('AutoJs6: forgot the pairing key of {0}; to remove this computer from the phone as well, revoke it in 3-Probe Debugger', picked.entry.deviceName));
    }

    private showPairingHint(deviceName: string): vscode.Disposable {
        let finish: () => void = () => undefined;
        const done = new Promise<void>(resolve => finish = resolve);
        vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('AutoJs6: confirm this computer on {0}; 3-Probe Debugger asks in a notification on the phone, in full screen while the screen is off (unlock the phone to allow), or on its home page', deviceName) }, () => done);
        return { dispose: () => finish() };
    }

    /** A path of this computer, as opposed to a device path (POSIX computers only). zh-CN: 本机路径, 区别于设备路径 (仅 POSIX 电脑需要). */
    private isLocalPath(p: string, config: AutoJs6DebugConfiguration): boolean {
        if (process.platform === 'win32') {
            return false;
        }
        const roots = [ config.localRoot, config.program, config.project, ...(config.pathMappings || []).map(m => m.localPath) ].filter((r): r is string => typeof r === 'string' && r.startsWith('/'));
        if (roots.some(r => p === r || p.startsWith(r.endsWith('/') ? r : `${r}/`))) {
            return true;
        }
        return fs.existsSync(p);
    }

    /* Sessions and the Node.js attach (P5.4). zh-CN: 会话与 Node.js 附加 (P5.4). */

    private onSessionStarted(session: vscode.DebugSession) {
        const parent = session.parentSession;
        if (parent && parent.type === DEBUG_TYPE && session.type !== DEBUG_TYPE) {
            const list = this.nodeChildren.get(parent.id) || [];
            list.push(session);
            this.nodeChildren.set(parent.id, list);
        }
    }

    private onSessionTerminated(session: vscode.DebugSession) {
        if (session.type !== DEBUG_TYPE) {
            return;
        }
        const children = this.nodeChildren.get(session.id) || [];
        this.nodeChildren.delete(session.id);
        children.forEach(child => vscode.debug.stopDebugging(child).then(undefined, () => undefined));
        const plan = session.configuration[INTERNAL_KEY] as SessionPlan | undefined;
        this.releaseResources(plan?.resourceKey);
    }

    private async onCustomEvent(e: vscode.DebugSessionCustomEvent) {
        if (e.session.type !== DEBUG_TYPE || e.event !== NODE_INSPECTOR_EVENT) {
            return;
        }
        try {
            await this.attachNode(e.session, e.body || {});
        } catch (err) {
            logError('Node.js attach failed:', (err as Error).message);
            vscode.window.showErrorMessage(t('AutoJs6: cannot attach the Node.js debugger: {0}', (err as Error).message));
        }
    }

    private async attachNode(session: vscode.DebugSession, body: any) {
        const relayPort = Number(body.port);
        if (!Number.isInteger(relayPort) || relayPort <= 0) {
            throw new Error(t('3-Probe Debugger gave no relay port'));
        }
        const config = session.configuration as AutoJs6DebugConfiguration;
        const plan = (config[INTERNAL_KEY] || { channel: 'manual' }) as SessionPlan;
        const address = await this.relayAddress(config, plan, relayPort);
        const attach: vscode.DebugConfiguration = {
            type: 'node',
            request: 'attach',
            name: t('{0} (Node.js)', String(body.name || session.name)),
            address: address.host,
            port: address.port,
            sourceMaps: true,
            // The compiled files (TypeScript) exist only on the device, so js-debug cannot learn the breakpoint
            // locations ahead from local files: it pauses before each script with a source map to place them.
            // zh-CN: 编译产物 (TypeScript) 只在设备上, js-debug 无法预先从本地文件得知断点位置: 让它在每个带源映射的脚本执行前暂停并放置断点.
            pauseForSourceMap: true,
            continueOnAttach: plan.resumeEntryPause === true,
            attachExistingChildren: false,
            restart: false,
        };
        const entryUrl = typeof body.entryUrl === 'string' && body.entryUrl ? body.entryUrl : undefined;
        if (plan.localEntry && entryUrl) {
            Object.assign(attach, nodeAttachMapping(plan.localEntry, entryUrl, typeof body.remoteRoot === 'string' ? body.remoteRoot : undefined));
        }
        logDebug(`attaching js-debug to ${address.host}:${address.port} for ${session.name}: entry ${entryUrl ?? '?'}, `
            + (attach.remoteRoot ? `remoteRoot ${attach.remoteRoot} (event ${body.remoteRoot ?? '-'})` : `the entry name is mapped to ${plan.localEntry ?? '-'}`));
        const started = await vscode.debug.startDebugging(session.workspaceFolder, attach, {
            parentSession: session,
            lifecycleManagedByParent: true,
            consoleMode: vscode.DebugConsoleMode.MergeWithParent,
        });
        if (!started) {
            throw new Error(t('VS Code did not start the "node" attach session'));
        }
    }

    /**
     * Where this computer reaches the Node.js Inspector relay of 3-Probe Debugger (decision T157): through the same
     * route as the DAP connection; the tunnel carries only DAP, so a tunnel session uses the device's ADB serial or its
     * LAN address. A LAN address goes through a local pipe on 127.0.0.1 (gap G5, `startTcpPipe`).
     * zh-CN: 本机到达 3-Probe Debugger 的 Node.js Inspector 中继的地址 (决策 T157): 走与 DAP 连接相同的路; 隧道只承载 DAP, 所以隧道会话使用设备的
     * ADB 序列号或局域网地址. 局域网地址经 127.0.0.1 上的本机管道 (缺口 G5, `startTcpPipe`).
     */
    private async relayAddress(config: AutoJs6DebugConfiguration, plan: SessionPlan, relayPort: number): Promise<{ host: string; port: number }> {
        switch (plan.channel) {
            case 'adb':
                return { host: IP_LOOP_BACK, port: await this.forward(plan.resourceKey, plan.adbSerial!, relayPort) };
            case 'lan':
                return this.relayThroughLoopback(plan.resourceKey, plan.lanHost!, relayPort);
            case 'manual':
                return this.relayThroughLoopback(plan.resourceKey, config.host || IP_LOOP_BACK, relayPort);
            case 'tunnel': {
                const device = plan.deviceId ? this.host.devices.getDevice(plan.deviceId) : null;
                if (!device) {
                    throw new Error(t('the device of this debug session is no longer connected'));
                }
                const serial = device.connectionTarget?.adbDeviceId || await this.adbSerialForClientMode(device);
                if (serial) {
                    return { host: IP_LOOP_BACK, port: await this.forward(plan.resourceKey, serial, relayPort) };
                }
                if (!isLoopback(device.remoteAddress)) {
                    return this.relayThroughLoopback(plan.resourceKey, device.remoteAddress, relayPort);
                }
                throw new Error(t('the Node.js relay is not reachable through the tunnel; connect {0} over ADB or turn on the LAN listener of 3-Probe Debugger', device.name));
            }
        }
    }

    /**
     * A device in client mode over `adb reverse` has no serial of its own; with exactly one ADB device online that is
     * the one, with several the person picks.
     * zh-CN: 经 `adb reverse` 以客户端模式连接的设备没有自己的序列号; 只有一台在线 ADB 设备时就是它, 有多台时由用户选择.
     */
    private async adbSerialForClientMode(device: Device): Promise<string | undefined> {
        if (!isLoopback(device.remoteAddress)) {
            return undefined;
        }
        let online: { id: string; name: string }[];
        try {
            online = this.host.adb.listDevices().filter(d => d.state === 'device');
        } catch (e) {
            return undefined;
        }
        if (online.length <= 1) {
            return online[0]?.id;
        }
        const picked = await showPick({
            title: t('Which ADB device is {0}?', device.name),
            items: online.map(d => ({ label: d.name, serial: d.id })),
        });
        return picked && typeof picked === 'object' ? picked.serial : undefined;
    }
}

export { DEBUG_TYPE, DEVICE_FILE_SCHEME, parseDeviceFileUri };
