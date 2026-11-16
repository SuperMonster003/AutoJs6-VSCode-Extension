/*
 * The companion pack commands (companion roadmap P9.3 / P9.4): "Companion Pack: Inspect", "Companion Pack: Deploy to
 * Devices" and "Companion Pack: Make". The work is done by the autojs6-companion library, the same code as the command
 * line; this file is the VS Code side: pickers, the options menu (the usual choices first, the rest one level down),
 * the progress notification and the output channel, whose summaries are the library's English text (Q19 A).
 * The password of sealed settings is read without echo, passed as a Buffer and zeroed; it never reaches the output,
 * the logs or the settings (R4). The library cannot cancel a deployment or a build (1.1.0), so "Cancel" only stops
 * waiting; the work goes on and its summary still comes to the output (T48).
 * zh-CN: 伴生包命令 (伴生包路线图 P9.3 / P9.4): "伴生包: 检查", "伴生包: 部署到设备", "伴生包: 制作". 实际工作由 autojs6-companion
 * 库完成, 与命令行同一份代码; 本文件是 VS Code 一侧: 选择器, 选项菜单 (常用的在前, 其余放到下一层), 进度通知与输出面板, 汇总用库的
 * 英文文本 (Q19 A). 加密设置的口令不回显输入, 以 Buffer 传入后清零, 不进入输出面板, 日志与设置 (R4). 库 (1.1.0) 不能取消部署与
 * 制作, 所以 "取消" 只停止等待; 工作继续进行, 结束后汇总照样写入输出面板 (T48).
 */

import * as path from 'path';
import * as vscode from 'vscode';
import type { BuildReport, CompanionEvent, DeployReport, InspectReport } from 'autojs6-companion';
import { AdbDeviceInfo, AdbNotFoundError } from '../adb';
import { t } from '../i18n';
import { logError } from '../logger';
import { showErrorWithAction, showPick } from '../ui';
import { companionEnvironment, CompanionLibrary, hasFetch, loadCompanion } from './library';
import {
    BuildChoices, buildSummary, checkBuildChoices, defaultBuildChoices, defaultDeployChoices, DeployChoices, deploySummary, describeBuildChoices,
    describeDeployChoices, fileChoiceLabel, inspectSummary, KNOWN_ABIS, needsPassword, PackFacts, permissionLabel, pluginItems, pluginSourceLabel,
    PluginSource, ProgressBoard, readPackFacts, shortName, Summary, toBuildOptions, toDeployOptions, withPassword,
} from './core';

/** The adb of the extension. zh-CN: 扩展的 adb. */
export interface AdbAccess {
    executable(): string;
    listDevices(): AdbDeviceInfo[];
}

export const COMMANDS = {
    inspect: 'extension.companion.inspect',
    deploy: 'extension.companion.deploy',
    build: 'extension.companion.build',
} as const;

const PACK_FILTER = () => ({ [t('AutoJs6 companion pack')]: [ 'aj6pack' ] });

interface MenuItem<T extends string> extends vscode.QuickPickItem {
    id?: T;
}

interface Choice<T> extends vscode.QuickPickItem {
    value: T;
}

export class CompanionCommands implements vscode.Disposable {
    private readonly output: vscode.OutputChannel;
    private running: string | null = null;
    /** What was written to the output, kept for the device integration tests only. zh-CN: 输出内容的副本, 只在设备集成测试中保留. */
    readonly transcript: string[] | null = process.env.AJ6_ITEST_RESULT ? [] : null;

    constructor(private readonly adb: AdbAccess) {
        this.output = vscode.window.createOutputChannel('AutoJs6 Companion Pack');
    }

    register(context: vscode.ExtensionContext) {
        const guarded = (name: string, fn: (uri?: vscode.Uri) => Promise<unknown>) => vscode.commands.registerCommand(name, (uri?: unknown) => {
            fn(uri instanceof vscode.Uri ? uri : undefined).catch(e => this.showError(e));
        });
        context.subscriptions.push(
            guarded(COMMANDS.inspect, uri => this.inspect(uri)),
            guarded(COMMANDS.deploy, uri => this.deploy(uri)),
            guarded(COMMANDS.build, () => this.build()),
        );
    }

    dispose() {
        this.output.dispose();
    }

    /* Commands. zh-CN: 命令. */

    async inspect(uri?: vscode.Uri) {
        const file = uri?.fsPath ?? await this.pickPack(t('Companion Pack: Inspect'));
        if (!file) return;
        const report = await this.runInspect(file);
        const summary = inspectSummary(report);
        const actions = summary.level === 'error' ? [ t('Show Output') ] : [ t('Deploy to Devices'), t('Show Output') ];
        const choice = await this.notify(summary, ...actions);
        if (choice === t('Deploy to Devices')) await this.deploy(vscode.Uri.file(file));
        else if (choice === t('Show Output')) this.output.show(true);
    }

    async deploy(uri?: vscode.Uri) {
        const file = uri?.fsPath ?? await this.pickPack(t('Companion Pack: Deploy to Devices'));
        if (!file) return;
        const lib = await loadCompanion();
        const report = await this.runInspect(file);
        if (report.result.problems.length > 0 || !report.result.manifest) {
            const choice = await this.notify(inspectSummary(report), t('Show Output'));
            if (choice) this.output.show(true);
            return;
        }
        const facts = await readPackFacts(lib, file, report.result.manifest);
        const serials = await this.pickDevices(facts.name || path.basename(file));
        if (!serials) return;
        const choices = defaultDeployChoices(file, serials);
        if (!hasFetch()) choices.pluginSource = 'offline';
        const action = await this.deployMenu(choices, facts);
        if (!action) return;
        choices.dryRun = action === 'dryRun';
        let password: string | undefined;
        if (needsPassword(choices, facts)) {
            password = await vscode.window.showInputBox({
                title: t('Password of the sealed settings'),
                prompt: t('Some settings of this pack are sealed. Type the password given when they were exported, or leave it empty to skip the sealed part.'),
                password: true,
                ignoreFocusOut: true,
            });
            if (password === undefined) return;
        }
        const run = this.runDeploy(choices, password, facts);
        password = undefined;
        await run;
    }

    async build() {
        if (!hasFetch()) {
            vscode.window.showErrorMessage(t('Making a companion pack reads the official plugin index, which needs VS Code 1.82 or newer (this is {0}).', vscode.version));
            return;
        }
        const lib = await loadCompanion();
        const env = companionEnvironment(lib, {});
        const latest = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('Reading the official plugin index...') },
            () => env.index().latestReleases(),
        );
        const items = pluginItems(latest).map(p => ({ label: p.label, description: p.description, detail: p.detail, value: p.packageName }));
        const plugins = await this.pickMany(t('Companion Pack: Make (plugins)'), t('Pick the plugins to put in the pack, then press Enter'), items);
        if (!plugins) return;
        const choices = defaultBuildChoices(plugins, lib.DEFAULT_ABIS);
        const next = await this.buildMenu(choices, lib);
        if (!next) return;
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const fileName = `${(choices.name.trim() || 'companion').replace(/[\\/:*?"<>|\s]+/g, '-')}.aj6pack`;
        const target = await vscode.window.showSaveDialog({
            title: t('Save the companion pack'),
            defaultUri: folder ? vscode.Uri.file(path.join(folder, fileName)) : undefined,
            filters: PACK_FILTER(),
            saveLabel: t('Make'),
        });
        if (!target) return;
        const report = await this.runBuild(choices, target.fsPath);
        if (!report) return;
        const choice = await this.notify(buildSummary(report), t('Deploy to Devices'), t('Show Output'));
        if (choice === t('Deploy to Devices')) await this.deploy(target);
        else if (choice === t('Show Output')) this.output.show(true);
    }

    /* The work, also used by the device integration tests. zh-CN: 实际执行 (设备集成测试也直接调用). */

    async runInspect(file: string): Promise<InspectReport> {
        const lib = await loadCompanion();
        const report = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('Checking the companion pack {0}...', path.basename(file)) },
            () => lib.inspectPackFile(file, hasFetch() ? { index: companionEnvironment(lib, {}).index() } : {}),
        );
        this.header(t('Inspect {0}', file));
        if (!hasFetch()) this.append(t('Note: this VS Code ({0}) cannot read the official plugin index (VS Code 1.82 or newer can); the plugins were not compared with it.', vscode.version));
        this.append(lib.renderText(report));
        return report;
    }

    /** Deploys with progress; resolves when the deployment ends, also after "Cancel". zh-CN: 带进度地部署; 部署结束时才完成 (点了 "取消" 也一样). */
    async runDeploy(choices: DeployChoices, passwordText?: string, knownFacts?: PackFacts): Promise<DeployReport | null> {
        if (!this.claim(t('deploying {0}', path.basename(choices.pack)))) return null;
        try {
            const lib = await loadCompanion();
            const adb = this.adbExecutable();
            if (adb === null) return null;
            const offline = !hasFetch() && choices.parts.plugins && choices.pluginSource !== 'offline';
            if (offline) choices = { ...choices, pluginSource: 'offline' };
            const facts = knownFacts ?? await this.factsFor(lib, choices.pack);
            const board = new ProgressBoard(choices.serials);
            this.header(choices.dryRun ? t('Dry run of {0} on {1}', choices.pack, choices.serials.join(', ')) : t('Deploy {0} to {1}', choices.pack, choices.serials.join(', ')));
            if (facts) this.append(describeDeployChoices(choices, facts));
            if (!hasFetch()) this.append(t('Note: this VS Code ({0}) cannot read the official plugin index (VS Code 1.82 or newer can); the pack is deployed offline, so plugins the pack only lists are left out.', vscode.version));
            let listener: ((event: CompanionEvent) => void) | null = null;
            const env = companionEnvironment(lib, {
                adb,
                onEvent: e => listener?.(e),
                progress: (serial, line) => this.append(`${serial}: ${line}`),
            });
            const work = withPassword(passwordText, password => lib.deploy(toDeployOptions(choices, password), env));
            passwordText = undefined;
            const report = await this.follow(
                choices.dryRun ? t('Planning the deployment of {0}', path.basename(choices.pack)) : t('Deploying {0}', path.basename(choices.pack)),
                board, l => (listener = l), work,
                t('Stopped waiting. The deployment goes on (devices are not interrupted); its summary will be written here when it ends.'),
            );
            this.append(lib.renderDeployText(report));
            const summary = deploySummary(report);
            this.notify(summary, t('Show Output')).then(choice => choice && this.output.show(true));
            return report;
        } catch (e) {
            await this.showError(e);
            return null;
        } finally {
            this.running = null;
        }
    }

    /** Makes a pack with progress; resolves when the build ends. zh-CN: 带进度地制作伴生包; 制作结束时才完成. */
    async runBuild(choices: BuildChoices, output: string): Promise<BuildReport | null> {
        if (!this.claim(t('making {0}', path.basename(output)))) return null;
        try {
            const lib = await loadCompanion();
            const board = new ProgressBoard([]);
            this.header(t('Make {0}', output));
            this.append(describeBuildChoices(choices));
            let listener: ((event: CompanionEvent) => void) | null = null;
            const env = companionEnvironment(lib, { onEvent: e => listener?.(e) });
            const report = await this.follow(
                t('Making {0}', path.basename(output)), board, l => (listener = l),
                lib.build(toBuildOptions(choices, output), env),
                t('Stopped waiting. The pack is still being made; its summary will be written here when it ends.'),
            );
            this.append(lib.renderBuildText(report));
            return report;
        } catch (e) {
            await this.showError(e);
            return null;
        } finally {
            this.running = null;
        }
    }

    /* Menus. zh-CN: 菜单. */

    private async deployMenu(choices: DeployChoices, facts: PackFacts): Promise<'deploy' | 'dryRun' | undefined> {
        type Id = 'deploy' | 'dryRun' | 'parts' | 'source' | 'categories' | 'pluginSettings' | 'files' | 'host';
        for (;;) {
            const items: MenuItem<Id>[] = [
                { id: 'deploy', label: `$(cloud-upload) ${t('Deploy')}`, detail: describeDeployChoices(choices, facts) },
                { id: 'dryRun', label: `$(eye) ${t('Dry run')}`, detail: t('Read the devices and write the plan to the output; nothing on the devices changes') },
                { label: t('Options'), kind: vscode.QuickPickItemKind.Separator },
            ];
            const present = this.presentParts(facts);
            if (present.length > 1) {
                items.push({ id: 'parts', label: t('Parts to deploy'), description: present.filter(p => choices.parts[p.key]).map(p => p.label).join(', ') || t('none') });
            }
            if (facts.plugins > 0 && choices.parts.plugins) {
                items.push({ id: 'source', label: t('Plugin versions'), description: pluginSourceLabel(choices.pluginSource) });
            }
            if (facts.settings && choices.parts.settings) {
                if (facts.settings.categories.length > 0) {
                    items.push({ id: 'categories', label: t('Setting categories'), description: choices.categories?.length ? choices.categories.join(', ') : t('the defaults of the import wizard') });
                }
                if (facts.settings.pluginIds.length > 0) {
                    items.push({
                        id: 'pluginSettings', label: t('Plugin settings'),
                        description: choices.pluginSettings === null ? t('the defaults of the import wizard') : choices.pluginSettings.length === 0 ? t('none') : choices.pluginSettings.map(shortName).join(', '),
                    });
                }
            }
            if (facts.files > 0 && choices.parts.files) {
                items.push({ id: 'files', label: t('Existing files'), description: choices.filePolicy === 'pack' ? t('as the pack suggests ({0})', fileChoiceLabel(facts.policyHint ?? 'skip')) : fileChoiceLabel(choices.filePolicy) });
            }
            items.push({ id: 'host', label: t('AutoJs6 package'), description: choices.hostApk ? path.basename(choices.hostApk) : facts.hostEmbedded ? t('the one in the pack') : t('the installed one') });
            const picked = await showPick({ title: t('Deploy {0}', facts.name || path.basename(choices.pack)), placeholder: t('Press Enter to deploy, or change an option first'), items });
            if (typeof picked !== 'object' || !picked.id) return undefined;
            switch (picked.id) {
                case 'deploy':
                case 'dryRun':
                    return picked.id;
                case 'parts': {
                    const kept = await this.pickMany(t('Parts to deploy'), t('Unchecked parts are left out'),
                        present.map(p => ({ label: p.label, value: p.key, picked: choices.parts[p.key] })));
                    if (kept) present.forEach(p => (choices.parts[p.key] = kept.includes(p.key)));
                    break;
                }
                case 'source': {
                    const sources: PluginSource[] = hasFetch() ? [ 'pack', 'latest', 'offline' ] : [ 'offline' ];
                    const source = await this.pickOne(t('Plugin versions'), sources.map(s => ({ label: pluginSourceLabel(s), value: s, picked: s === choices.pluginSource })),
                        hasFetch() ? undefined : t('This VS Code cannot read the official plugin index (VS Code 1.82 or newer can)'));
                    if (source) choices.pluginSource = source;
                    break;
                }
                case 'categories': {
                    const picked = await this.pickMany(t('Setting categories'), t('Check the categories to import; none checked means the defaults of the import wizard'),
                        facts.settings!.categories.map(c => ({ label: c, value: c, picked: choices.categories?.includes(c) ?? false })));
                    if (picked) choices.categories = picked.length > 0 ? picked : null;
                    break;
                }
                case 'pluginSettings': {
                    const mode = await this.pickOne(t('Plugin settings'), [
                        { label: t('The defaults of the import wizard'), value: 'default' as const, picked: choices.pluginSettings === null },
                        { label: t('None'), value: 'none' as const, picked: choices.pluginSettings?.length === 0 },
                        { label: t('Choose...'), value: 'choose' as const, picked: (choices.pluginSettings?.length ?? 0) > 0 },
                    ]);
                    if (mode === 'default') choices.pluginSettings = null;
                    else if (mode === 'none') choices.pluginSettings = [];
                    else if (mode === 'choose') {
                        const ids = await this.pickMany(t('Plugin settings'), t('Check the plugins whose settings to import'),
                            facts.settings!.pluginIds.map(id => ({ label: shortName(id), description: id, value: id, picked: choices.pluginSettings?.includes(id) ?? false })));
                        if (ids) choices.pluginSettings = ids;
                    }
                    break;
                }
                case 'files': {
                    const policy = await this.pickOne(t('Existing files'), [
                        { label: t('As the pack suggests ({0})', fileChoiceLabel(facts.policyHint ?? 'skip')), value: 'pack' as const, picked: choices.filePolicy === 'pack' },
                        { label: fileChoiceLabel('skip'), value: 'skip' as const, picked: choices.filePolicy === 'skip' },
                        { label: fileChoiceLabel('overwrite'), value: 'overwrite' as const, picked: choices.filePolicy === 'overwrite' },
                    ], t('Files of the pack that exist on the device with other content'));
                    if (policy) choices.filePolicy = policy;
                    break;
                }
                case 'host': {
                    const apk = await this.pickApkOrClear(t('AutoJs6 package'), choices.hostApk, facts.hostEmbedded ? t('Use the one in the pack') : t('Keep the installed one'));
                    if (apk !== undefined) choices.hostApk = apk;
                    break;
                }
            }
        }
    }

    private async buildMenu(choices: BuildChoices, lib: CompanionLibrary): Promise<boolean> {
        type Id = 'next' | 'abis' | 'manifestOnly' | 'settings' | 'permissions' | 'files' | 'host' | 'name';
        for (;;) {
            const problem = checkBuildChoices(choices);
            const items: MenuItem<Id>[] = [
                { id: 'next', label: `$(package) ${t('Choose where to save and make the pack')}`, detail: problem ?? describeBuildChoices(choices) },
                { label: t('Options'), kind: vscode.QuickPickItemKind.Separator },
                { id: 'manifestOnly', label: t('Embedded packages'), description: choices.manifestOnly ? t('none: the device downloads every plugin') : t('for ABI {0}', choices.abis.join(', ') || '-') },
            ];
            if (!choices.manifestOnly) items.push({ id: 'abis', label: t('ABIs'), description: choices.abis.join(', ') || '-' });
            items.push(
                { id: 'settings', label: t('Settings'), description: choices.settings ? path.basename(choices.settings) : t('none') },
                { id: 'permissions', label: t('Permissions'), description: choices.permissions === null ? t('none') : typeof choices.permissions === 'string' ? path.basename(choices.permissions) : t('{0} permission(s)', choices.permissions.length) },
                { id: 'files', label: t('Files'), description: choices.filesDir ? `${path.basename(choices.filesDir)} (${fileChoiceLabel(choices.filePolicy)})` : t('none') },
                { id: 'host', label: t('AutoJs6 package'), description: choices.hostApk ? path.basename(choices.hostApk) : t('none') },
                { id: 'name', label: t('Name'), description: choices.name.trim() || t('none') },
            );
            const picked = await showPick({ title: t('Companion Pack: Make'), placeholder: t('Press Enter to continue, or change an option first'), items });
            if (typeof picked !== 'object' || !picked.id) return false;
            switch (picked.id) {
                case 'next':
                    if (problem) {
                        vscode.window.showWarningMessage(problem);
                        break;
                    }
                    return true;
                case 'manifestOnly': {
                    const only = await this.pickOne(t('Embedded packages'), [
                        { label: t('Embed the packages of the plugins'), detail: t('The device installs them without a network'), value: false, picked: !choices.manifestOnly },
                        { label: t('List the plugins only'), detail: t('A small pack; the device downloads the plugins from the official index'), value: true, picked: choices.manifestOnly },
                    ]);
                    if (only !== undefined) choices.manifestOnly = only;
                    break;
                }
                case 'abis': {
                    const abis = await this.pickMany(t('ABIs'), t('Packages for the checked ABIs are embedded, in this order of preference'),
                        KNOWN_ABIS.map(a => ({ label: a, value: a, picked: choices.abis.includes(a) })));
                    if (abis) choices.abis = abis;
                    break;
                }
                case 'settings': {
                    const file = await this.pickFileOrClear(t('Settings'), choices.settings, { [t('Settings archive or companion pack')]: [ 'zip', 'aj6pack' ] });
                    if (file !== undefined) choices.settings = file;
                    break;
                }
                case 'permissions': {
                    const mode = await this.pickOne(t('Permissions'), [
                        { label: t('None'), value: 'none' as const },
                        { label: t('Choose...'), value: 'choose' as const },
                        { label: t('From a companion pack or a JSON file...'), value: 'file' as const },
                    ]);
                    if (mode === 'none') choices.permissions = null;
                    else if (mode === 'choose') {
                        const current = Array.isArray(choices.permissions) ? choices.permissions : [];
                        const ids = [ ...lib.PERMISSION_IDS, lib.ACCESSIBILITY_PERMISSION ];
                        const pickedIds = await this.pickMany(t('Permissions'), t('Check the permissions the device should grant'),
                            ids.map(id => ({ label: permissionLabel(id), description: id, value: id, picked: current.includes(id) })));
                        if (pickedIds) choices.permissions = pickedIds.length > 0 ? pickedIds : null;
                    } else if (mode === 'file') {
                        const file = await this.pickFile(t('Permissions'), { [t('Companion pack or JSON file')]: [ 'aj6pack', 'json' ] });
                        if (file) choices.permissions = file;
                    }
                    break;
                }
                case 'files': {
                    const mode = await this.pickOne(t('Files'), [
                        { label: t('None'), value: 'none' as const },
                        { label: t('Choose a folder...'), value: 'folder' as const },
                        ...(choices.filesDir ? [ { label: t('Existing files on the device: {0}', fileChoiceLabel(choices.filePolicy === 'skip' ? 'overwrite' : 'skip')), value: 'policy' as const } ] : []),
                    ]);
                    if (mode === 'none') choices.filesDir = null;
                    else if (mode === 'policy') choices.filePolicy = choices.filePolicy === 'skip' ? 'overwrite' : 'skip';
                    else if (mode === 'folder') {
                        const dir = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: t('Folder whose files go to the working directory of AutoJs6') });
                        if (dir?.[0]) choices.filesDir = dir[0].fsPath;
                    }
                    break;
                }
                case 'host': {
                    const apk = await this.pickApkOrClear(t('AutoJs6 package'), choices.hostApk, t('None'));
                    if (apk !== undefined) choices.hostApk = apk;
                    break;
                }
                case 'name': {
                    const name = await vscode.window.showInputBox({
                        title: t('Name'), prompt: t('The name the device shows for the pack (one line)'), value: choices.name,
                        validateInput: v => (Buffer.byteLength(v.trim(), 'utf8') > 256 ? t('The name must be one line of at most 256 bytes.') : null),
                    });
                    if (name !== undefined) choices.name = name.trim();
                    break;
                }
            }
        }
    }

    /* Helpers. zh-CN: 辅助方法. */

    private presentParts(facts: PackFacts): Array<{ key: keyof DeployChoices['parts']; label: string }> {
        const parts: Array<{ key: keyof DeployChoices['parts']; label: string }> = [];
        if (facts.plugins > 0) parts.push({ key: 'plugins', label: t('Plugins') });
        if (facts.settings) parts.push({ key: 'settings', label: t('Settings') });
        if (facts.permissions > 0) parts.push({ key: 'permissions', label: t('Permissions') });
        if (facts.files > 0) parts.push({ key: 'files', label: t('Files') });
        return parts;
    }

    private async factsFor(lib: CompanionLibrary, pack: string): Promise<PackFacts | null> {
        try {
            const source = await lib.FileSource.open(pack);
            let manifest;
            try {
                manifest = (await lib.inspectSource(source)).manifest;
            } finally {
                await source.close();
            }
            return manifest ? await readPackFacts(lib, pack, manifest) : null;
        } catch {
            return null;
        }
    }

    private adbExecutable(): string | null {
        try {
            return this.adb.executable();
        } catch (e) {
            if (e instanceof AdbNotFoundError) {
                this.showAdbMissing();
                return null;
            }
            throw e;
        }
    }

    private showAdbMissing() {
        showErrorWithAction(t('adb seems to be missing or misconfigured; set its path in autojs6.adb.path'), t('Open Settings'), () => {
            vscode.commands.executeCommand('workbench.action.openSettings', 'autojs6.adb.path');
        });
    }

    private async pickDevices(packName: string): Promise<string[] | undefined> {
        let devices: AdbDeviceInfo[];
        try {
            devices = this.adb.listDevices();
        } catch (e) {
            if (e instanceof AdbNotFoundError) {
                this.showAdbMissing();
                return undefined;
            }
            throw e;
        }
        const online = devices.filter(d => d.state === 'device');
        const others = devices.filter(d => d.state !== 'device');
        if (online.length === 0) {
            vscode.window.showErrorMessage(others.length > 0
                ? t('No usable ADB device ({0}); confirm the USB debugging prompt on the device', others.map(d => `${d.id}: ${d.state}`).join(', '))
                : t('No device connected over ADB'));
            return undefined;
        }
        const placeholder = others.length > 0
            ? t('Check the devices to deploy to ({0} more not usable: {1})', others.length, others.map(d => `${d.id}: ${d.state}`).join(', '))
            : t('Check the devices to deploy to, then press Enter');
        const serials = await this.pickMany(t('Deploy {0}', packName), placeholder,
            online.map(d => ({ label: d.name, description: d.product, value: d.id, picked: online.length === 1 })));
        return serials && serials.length > 0 ? serials : undefined;
    }

    private async pickPack(title: string): Promise<string | undefined> {
        return this.pickFile(title, PACK_FILTER());
    }

    private async pickFile(title: string, filters: Record<string, string[]>): Promise<string | undefined> {
        const picked = await vscode.window.showOpenDialog({ title, canSelectMany: false, filters, defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri });
        return picked?.[0]?.fsPath;
    }

    /** A file, null for "none", undefined when nothing changes. zh-CN: 返回文件; null 表示不用; undefined 表示不变. */
    private async pickFileOrClear(title: string, current: string | null, filters: Record<string, string[]>): Promise<string | null | undefined> {
        const mode = await this.pickOne(title, [
            { label: t('None'), value: 'none' as const, picked: current === null },
            { label: t('Choose a file...'), value: 'file' as const, picked: current !== null },
        ]);
        if (mode === 'none') return null;
        if (mode === 'file') return this.pickFile(title, filters);
        return undefined;
    }

    private async pickApkOrClear(title: string, current: string | null, noneLabel: string): Promise<string | null | undefined> {
        const mode = await this.pickOne(title, [
            { label: noneLabel, value: 'none' as const, picked: current === null },
            { label: t('Choose an AutoJs6 package (.apk)...'), detail: t('Only packages with the official signature are accepted'), value: 'file' as const, picked: current !== null },
        ]);
        if (mode === 'none') return null;
        if (mode === 'file') return this.pickFile(title, { [t('Android package')]: [ 'apk' ] });
        return undefined;
    }

    private async pickOne<T>(title: string, items: Choice<T>[], placeholder?: string): Promise<T | undefined> {
        const marked = items.map(i => ({ ...i, label: i.picked ? `$(check) ${i.label}` : i.label }));
        const picked = await showPick({ title, placeholder, items: marked });
        return typeof picked === 'object' ? picked.value : undefined;
    }

    /** A multi-pick whose result may be empty. zh-CN: 允许不勾选任何项的多选. */
    private pickMany<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T[] | undefined> {
        return new Promise(resolve => {
            const input = vscode.window.createQuickPick<Choice<T>>();
            input.title = title;
            input.placeholder = placeholder;
            input.canSelectMany = true;
            input.matchOnDescription = true;
            input.items = items;
            input.selectedItems = items.filter(i => i.picked);
            let result: T[] | undefined;
            input.onDidAccept(() => {
                result = input.selectedItems.map(i => i.value);
                input.hide();
            });
            input.onDidHide(() => {
                input.dispose();
                resolve(result);
            });
            input.show();
        });
    }

    /**
     * Shows the progress of [work] until it ends or "Cancel" is pressed; then waits for the end without the
     * notification. [attach] receives the listener of the library's events.
     * zh-CN: 显示 [work] 的进度, 直到结束或点了 "取消"; 之后不再显示通知, 仍等待其结束. [attach] 接收库事件的监听器.
     */
    private async follow<T>(title: string, board: ProgressBoard, attach: (listener: (event: CompanionEvent) => void) => void, work: Promise<T>, stopped: string): Promise<T> {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
            let reported = 0;
            attach(event => {
                if (!board.accept(event)) return;
                const fraction = board.fraction() * 100;
                progress.report({ message: board.message(), increment: fraction > reported ? fraction - reported : undefined });
                reported = Math.max(reported, fraction);
            });
            return new Promise<void>(resolve => {
                work.then(() => resolve(), () => resolve());
                token.onCancellationRequested(() => {
                    this.append(stopped);
                    vscode.window.showInformationMessage(stopped);
                    resolve();
                });
            });
        });
        return work;
    }

    private claim(what: string): boolean {
        if (this.running !== null) {
            vscode.window.showWarningMessage(t('A companion pack task is still running ({0}); try again when it ends.', this.running), t('Show Output'))
                .then(choice => choice && this.output.show(true));
            return false;
        }
        this.running = what;
        return true;
    }

    private header(text: string) {
        this.append('');
        this.append(`[${new Date().toLocaleString()}] ${text}`);
    }

    private append(text: string) {
        for (const line of text.replace(/\n+$/, '').split('\n')) {
            this.output.appendLine(line);
            this.transcript?.push(line);
        }
    }

    private notify(summary: Summary, ...actions: string[]): Thenable<string | undefined> {
        switch (summary.level) {
            case 'error':
                return vscode.window.showErrorMessage(summary.text, ...actions);
            case 'warning':
                return vscode.window.showWarningMessage(summary.text, ...actions);
            default:
                return vscode.window.showInformationMessage(summary.text, ...actions);
        }
    }

    private async showError(error: unknown) {
        if (error instanceof AdbNotFoundError) {
            this.showAdbMissing();
            return;
        }
        const e = error as { name?: string; message?: string; hint?: string; problems?: unknown[] };
        logError('companion pack command failed:', e?.name, e?.message);
        const message = e?.message || String(error);
        this.append(`error: ${message}${e?.hint ? `\nhint: ${e.hint}` : ''}`);
        if (Array.isArray(e?.problems)) {
            for (const p of e.problems) this.append(`  ${typeof p === 'string' ? p : JSON.stringify(p)}`);
        }
        const choice = await vscode.window.showErrorMessage(t('Companion pack: {0}', message), t('Show Output'));
        if (choice) this.output.show(true);
    }
}
