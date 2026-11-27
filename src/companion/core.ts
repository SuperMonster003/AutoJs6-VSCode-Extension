/*
 * The logic of the companion pack commands without `vscode` (companion roadmap P9.3 / P9.4): the choices of a deployment
 * or a build and the library options they become, what a pack offers (setting categories, plugin settings), the
 * progress line made of the library's events and the summaries. Unit tested with `node --test`.
 * Never holds a setting value; the password only passes through as a Buffer that `withPassword` zeroes (R4).
 * zh-CN: 伴生包命令中与 `vscode` 无关的逻辑 (伴生包路线图 P9.3 / P9.4): 部署与制作的选择及其对应的库选项, 包里有什么 (设置分类,
 * 插件设置), 由库的进度事件拼成的进度文字与汇总. 用 `node --test` 做单元测试. 不保存任何设置值; 口令只以 Buffer 形式经过,
 * 由 `withPassword` 清零 (R4).
 */

import type { BuildOptions, BuildReport, CompanionEvent, DeployOptions, DeployReport, DeviceReport, InspectReport, LatestRelease, PackManifest } from 'autojs6-companion';
import type { CompanionLibrary } from './library';
import { t } from '../i18n';

export const PLUGIN_PREFIX = 'io.github.supermonster003.autojs6.plugin.';
export const HOST_PACKAGE = 'org.autojs.autojs6';
/** The ABIs a pack can embed packages for, in the usual order. zh-CN: 伴生包可内嵌安装包的 ABI (常见顺序). */
export const KNOWN_ABIS: readonly string[] = [ 'arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86' ];

/** `mcp.server` for a plugin, `AutoJs6` for the host. zh-CN: 插件取短名, 宿主显示为 AutoJs6. */
export function shortName(packageName: string): string {
    if (packageName === HOST_PACKAGE) return 'AutoJs6';
    return packageName.startsWith(PLUGIN_PREFIX) ? packageName.slice(PLUGIN_PREFIX.length) : packageName;
}

/** Bytes as KB / MB with one decimal. zh-CN: 以 KB / MB 显示字节数, 保留一位小数. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/* What a pack offers. zh-CN: 包里有什么. */

export interface PackFacts {
    name: string;
    plugins: number;
    embeddedPlugins: number;
    hostEmbedded: boolean;
    /** null: the pack has no settings. zh-CN: null 表示包内没有设置. */
    settings: { categories: string[]; pluginIds: string[]; sealed: boolean; passwordSlot: boolean } | null;
    permissions: number;
    files: number;
    policyHint: 'skip' | 'overwrite' | null;
}

/**
 * The facts of a pack that passed `inspect`: the ids of the setting categories and plugin settings come from the
 * `manifest.json` of its settings archive (ids only, never a value).
 * zh-CN: 已通过检查的伴生包的概况: 设置分类与插件设置的 id 取自其设置归档的 `manifest.json` (只有 id, 不读取设置值).
 */
export async function readPackFacts(lib: CompanionLibrary, file: string, manifest: PackManifest): Promise<PackFacts> {
    let settings: PackFacts['settings'] = null;
    if (manifest.settings) {
        const ids = await readSettingsIds(lib, file);
        settings = { categories: ids.categories, pluginIds: ids.plugins, sealed: manifest.settings.sealed, passwordSlot: manifest.settings.passwordSlot };
    }
    return {
        name: manifest.name,
        plugins: manifest.plugins.length,
        embeddedPlugins: manifest.plugins.filter(p => p.apk !== null).length,
        hostEmbedded: manifest.host.apk !== null,
        settings,
        permissions: manifest.permissions ? manifest.permissions.entries.length + (manifest.permissions.accessibilityService ? 1 : 0) : 0,
        files: manifest.files ? manifest.files.entries.length : 0,
        policyHint: manifest.files ? manifest.files.policyHint : null,
    };
}

async function readSettingsIds(lib: CompanionLibrary, file: string): Promise<{ categories: string[]; plugins: string[] }> {
    const ids = { categories: [] as string[], plugins: [] as string[] };
    const source = await lib.FileSource.open(file);
    try {
        const directory = await lib.readDirectory(source);
        const entry = directory.entries.find(e => e.name === lib.SETTINGS);
        if (!entry) return ids;
        const archive = new lib.BufferSource(await lib.readEntryBytes(source, entry, lib.MAX_SETTINGS_BYTES));
        const inner = await lib.readDirectory(archive);
        const manifestEntry = inner.entries.find(e => e.name === 'manifest.json');
        if (!manifestEntry) return ids;
        const manifest = JSON.parse((await lib.readEntryBytes(archive, manifestEntry, lib.MAX_MANIFEST_BYTES)).toString('utf8')) as {
            categories?: Array<{ id?: unknown }>;
            plugins?: Array<{ id?: unknown }>;
        };
        for (const c of Array.isArray(manifest.categories) ? manifest.categories : []) {
            if (typeof c?.id === 'string' && !ids.categories.includes(c.id)) ids.categories.push(c.id);
        }
        for (const p of Array.isArray(manifest.plugins) ? manifest.plugins : []) {
            if (typeof p?.id === 'string' && !ids.plugins.includes(p.id)) ids.plugins.push(p.id);
        }
        return ids;
    } finally {
        await source.close();
    }
}

/* Deploy. zh-CN: 部署. */

export type PluginSource = 'pack' | 'latest' | 'offline';
export type FileChoice = 'pack' | 'skip' | 'overwrite';

export interface DeployChoices {
    pack: string;
    serials: string[];
    dryRun: boolean;
    parts: { plugins: boolean; settings: boolean; permissions: boolean; files: boolean };
    pluginSource: PluginSource;
    /** null: the categories the import wizard ticks. zh-CN: null 表示导入向导默认勾选的分类. */
    categories: string[] | null;
    /** null: the plugin settings the import wizard ticks; []: none (Q38 B). zh-CN: null 为向导默认, [] 为不导入 (Q38 B). */
    pluginSettings: string[] | null;
    filePolicy: FileChoice;
    hostApk: string | null;
}

export function defaultDeployChoices(pack: string, serials: string[]): DeployChoices {
    return {
        pack,
        serials,
        dryRun: false,
        parts: { plugins: true, settings: true, permissions: true, files: true },
        pluginSource: 'pack',
        categories: null,
        pluginSettings: null,
        filePolicy: 'pack',
        hostApk: null,
    };
}

/**
 * The options of `deploy` for these choices. Parts the pack does not have are left as they are (the library skips
 * them); the options of a part left out are not passed, as the command line refuses them together.
 * zh-CN: 这些选择对应的 deploy 选项. 包里没有的部分不必处理 (库会跳过); 被跳过的部分不传它的选项 (命令行也不接受两者同时出现).
 */
export function toDeployOptions(c: DeployChoices, password: Buffer | null): DeployOptions {
    const options: DeployOptions = { pack: c.pack, serials: [ ...c.serials ] };
    if (c.dryRun) options.dryRun = true;
    if (c.hostApk) options.hostApk = c.hostApk;
    if (!c.parts.plugins) options.plugins = false;
    else if (c.pluginSource === 'latest') options.latest = true;
    else if (c.pluginSource === 'offline') options.offline = true;
    if (!c.parts.settings) {
        options.settings = false;
    } else {
        if (c.categories !== null && c.categories.length > 0) options.categories = c.categories.join(',');
        if (c.pluginSettings !== null) options.pluginSettings = [ ...c.pluginSettings ];
        if (password && !c.dryRun) options.password = password;
    }
    if (!c.parts.permissions) options.permissions = false;
    if (!c.parts.files) options.files = false;
    else if (c.filePolicy !== 'pack') options.filePolicy = c.filePolicy;
    return options;
}

/** Whether the deployment will ask for the password of sealed settings. zh-CN: 部署是否需要加密设置的口令. */
export function needsPassword(c: DeployChoices, facts: PackFacts): boolean {
    return !c.dryRun && c.parts.settings && facts.settings !== null && facts.settings.sealed && facts.settings.passwordSlot;
}

/** One line telling the choices, for the "Deploy" item. zh-CN: 一行说明当前选择, 用于 "部署" 选项. */
export function describeDeployChoices(c: DeployChoices, facts: PackFacts): string {
    const parts: string[] = [ t('{0} device(s)', c.serials.length) ];
    if (facts.plugins > 0) {
        parts.push(!c.parts.plugins ? t('no plugins')
            : c.pluginSource === 'latest' ? t('{0} plugin(s), latest versions', facts.plugins)
                : c.pluginSource === 'offline' ? t('{0} plugin(s), offline', facts.plugins)
                    : t('{0} plugin(s)', facts.plugins));
    }
    if (facts.settings) {
        if (!c.parts.settings) {
            parts.push(t('no settings'));
        } else {
            parts.push(c.categories && c.categories.length > 0 ? t('settings: {0} categories', c.categories.length) : t('settings: default categories'));
            if (facts.settings.pluginIds.length > 0 && c.pluginSettings !== null) {
                parts.push(c.pluginSettings.length === 0 ? t('no plugin settings') : t('plugin settings: {0}', c.pluginSettings.length));
            }
        }
    }
    if (facts.permissions > 0) parts.push(c.parts.permissions ? t('{0} permission(s)', facts.permissions) : t('no permissions'));
    if (facts.files > 0) {
        parts.push(!c.parts.files ? t('no files')
            : t('{0} file(s), {1}', facts.files, fileChoiceLabel(c.filePolicy === 'pack' ? (facts.policyHint ?? 'skip') : c.filePolicy)));
    }
    if (c.hostApk) parts.push(t('AutoJs6 from {0}', baseName(c.hostApk)));
    return parts.join(' · ');
}

export function fileChoiceLabel(policy: 'skip' | 'overwrite'): string {
    return policy === 'overwrite' ? t('overwrite existing') : t('skip existing');
}

export function pluginSourceLabel(source: PluginSource): string {
    switch (source) {
        case 'latest':
            return t('Latest versions of the official index');
        case 'offline':
            return t('Offline: only the packages in the pack');
        default:
            return t('Versions in the pack (download listed ones)');
    }
}

function baseName(file: string): string {
    return file.split(/[\\/]/).pop() || file;
}

/* Progress. zh-CN: 进度. */

/**
 * Turns the events of `deploy` and `build` into one progress line: the devices ended out of all, and what the device
 * that changed last is doing. Devices deploy in parallel, so events are told apart by `serial`.
 * zh-CN: 把 deploy 与 build 的事件合成一行进度: 已结束的设备数 / 总数, 以及最近有变化的设备在做什么. 多台设备并行部署, 事件按 serial 区分.
 */
export class ProgressBoard {
    private readonly activity = new Map<string, string>();
    private readonly ended = new Set<string>();
    private last: string | null = null;

    constructor(private readonly serials: readonly string[]) {}

    /** Returns true when the line changed. zh-CN: 进度文字有变化时返回 true. */
    accept(event: CompanionEvent): boolean {
        const key = event.serial ?? '';
        const text = describeEvent(event);
        if (text === null) return false;
        if (event.type === 'device' && event.status !== 'started') this.ended.add(key);
        this.activity.set(key, text);
        this.last = key;
        return true;
    }

    /** Devices ended, from 0 to 1. zh-CN: 已结束的设备比例 (0 - 1). */
    fraction(): number {
        return this.serials.length === 0 ? 0 : Math.min(1, this.ended.size / this.serials.length);
    }

    message(): string {
        const doing = this.last === null ? null : this.activity.get(this.last) ?? null;
        if (this.serials.length === 0) return doing ?? '';
        const head = this.serials.length > 1 ? t('{0} of {1} devices ended', this.ended.size, this.serials.length) : '';
        const tail = doing === null ? '' : this.serials.length > 1 || this.last !== this.serials[0] ? `${this.last || '-'}: ${doing}` : doing;
        return [ head, tail ].filter(Boolean).join(' · ');
    }
}

/** The text of an event, or null for an event that does not change the line. zh-CN: 事件对应的文字, 不影响进度时为 null. */
export function describeEvent(event: CompanionEvent): string | null {
    switch (event.type) {
        case 'device':
            switch (event.status) {
                case 'started':
                    return t('preparing');
                case 'done':
                    return t('done');
                case 'incomplete':
                    return t('incomplete');
                case 'failed':
                    return t('failed');
                case 'planned':
                    return t('planned');
                case 'cancelled':
                    return t('cancelled');
                default:
                    return null;
            }
        case 'install':
            return t('installing {0}', shortName(event.packageName));
        case 'download':
            return t('downloading {0} ({1}%)', shortName(event.packageName), event.percent);
        case 'inbox':
            return t('sending the pack to AutoJs6 ({0})', formatBytes(event.bytes));
        case 'task':
            return t('AutoJs6 is applying the pack ({0})', event.phase || event.state);
        case 'resolve':
            return t('found {0} {1}', shortName(event.packageName), event.versionName);
        case 'write':
            return t('writing the pack ({0} entries)', event.entries);
        case 'check':
            return t('checking the pack');
        default:
            // New event types of later library versions. zh-CN: 库的后续版本可能新增事件类型.
            return null;
    }
}

/* Summaries. zh-CN: 汇总. */

export type Level = 'info' | 'warning' | 'error';

export interface Summary {
    level: Level;
    text: string;
}

export function inspectSummary(report: InspectReport): Summary {
    const problems = report.result.problems.length;
    if (problems > 0) {
        return { level: 'error', text: t('The companion pack {0} failed the check: {1} problem(s). See the output for the codes.', report.file, problems) };
    }
    const warnings = report.result.warnings.length;
    return warnings > 0
        ? { level: 'warning', text: t('The companion pack {0} passed the check with {1} warning(s).', report.file, warnings) }
        : { level: 'info', text: t('The companion pack {0} passed the check.', report.file) };
}

export function deploySummary(report: DeployReport): Summary {
    const s = report.summary;
    const seconds = Math.round(report.durationMs / 100) / 10;
    if (report.dryRun) {
        return { level: s.failed > 0 ? 'warning' : 'info', text: t('Dry run: the plan for {0} device(s) is in the output; nothing on the devices changed.', s.devices) };
    }
    if (s.cancelled) {
        return {
            level: s.failed > 0 ? 'error' : 'warning',
            text: t('Deployment cancelled: {0} done, {1} cancelled, {2} incomplete, {3} failed ({4} s). See the output for what was left out; deploy the pack again to complete it.', s.done, s.cancelled, s.incomplete, s.failed, seconds),
        };
    }
    if (s.failed > 0) {
        return { level: 'error', text: t('Deployment ended: {0} done, {1} incomplete, {2} failed ({3} s). See the output for the reasons.', s.done, s.incomplete, s.failed, seconds) };
    }
    if (s.incomplete > 0) {
        return { level: 'warning', text: t('Deployment ended: {0} done, {1} incomplete ({2} s). See the output for what is left.', s.done, s.incomplete, seconds) };
    }
    return { level: 'info', text: t('Deployment done on {0} device(s) ({1} s).', s.done, seconds) };
}

/** An item of `undone` that was left out because of a cancel (since library 1.2.0). zh-CN: undone 中因取消而没做的项 (库 1.2.0 起). */
const CANCELLED_ITEM = /^(.+): CANCELLED$/;

/**
 * What a cancel left out on [device], in words: the items of its `undone` ending with `: CANCELLED` (AutoJs6, a plugin,
 * a permission, and the steps with no item of their own: the device, the plugins, the permissions, the apply step).
 * zh-CN: 取消使 [device] 上没做的项 (文字): 其 undone 中以 `: CANCELLED` 结尾的项 (AutoJs6, 插件, 权限, 以及没有单独条目的步骤:
 * 整台设备, 全部插件, 全部权限, 应用步骤).
 */
export function cancelledItems(device: DeviceReport): string[] {
    const items: string[] = [];
    for (const entry of device.undone) {
        const what = CANCELLED_ITEM.exec(entry)?.[1];
        if (what === undefined) continue;
        if (what === 'AutoJs6') items.push(t('install AutoJs6'));
        else if (what.startsWith('plugin ')) items.push(t('install {0}', what.slice('plugin '.length)));
        else if (what.startsWith('permission ')) items.push(t('grant {0}', permissionLabel(what.slice('permission '.length))));
        else if (what === 'device') items.push(t('everything on this device'));
        else if (what === 'plugins') items.push(t('install the plugins'));
        else if (what === 'permissions') items.push(t('grant the permissions'));
        else if (what === 'apply') items.push(t('apply the settings, permissions and files of the pack in AutoJs6'));
        else items.push(what);
    }
    return items;
}

/**
 * The lines telling what a cancel left out, device by device, or none when nothing was left out.
 * zh-CN: 逐台设备说明取消后没做的项; 没有遗漏时为空.
 */
export function cancelledLines(report: DeployReport): string[] {
    const devices = report.devices.map(d => ({ serial: d.serial, items: cancelledItems(d) })).filter(d => d.items.length > 0);
    if (devices.length === 0) return [];
    return [
        t('Left out because of the cancel (deploy the pack again to complete them; what was done stays done):'),
        ...devices.map(d => `  ${d.serial}: ${d.items.join('; ')}`),
    ];
}

/** Whether [error] is the `CancelledError` of the library (a build cancelled before the pack was written). zh-CN: 是否为库的 CancelledError (制作在写包前被取消). */
export function isCancelled(lib: CompanionLibrary, error: unknown): boolean {
    return error instanceof lib.CancelledError || (error as { name?: unknown } | null)?.name === 'CancelledError';
}

export function buildSummary(report: BuildReport): Summary {
    const embedded = report.plugins.filter(p => p.embedded).length;
    return {
        level: report.notes.length > 0 ? 'warning' : 'info',
        text: t('Companion pack {0} made: {1}, {2} plugin(s) ({3} embedded).', report.pack.file, formatBytes(report.pack.bytes), report.plugins.length, embedded),
    };
}

/* Build. zh-CN: 制作. */

export interface BuildChoices {
    /** Package names of the official index. zh-CN: 官方索引中的包名. */
    plugins: string[];
    abis: string[];
    manifestOnly: boolean;
    settings: string | null;
    /** Permission ids, or the path of a pack or a JSON file. zh-CN: 权限 id, 或伴生包 / JSON 文件的路径. */
    permissions: string[] | string | null;
    filesDir: string | null;
    filePolicy: 'skip' | 'overwrite';
    hostApk: string | null;
    name: string;
}

export function defaultBuildChoices(plugins: string[], defaultAbis: readonly string[]): BuildChoices {
    return {
        plugins,
        abis: [ ...defaultAbis ],
        manifestOnly: false,
        settings: null,
        permissions: null,
        filesDir: null,
        filePolicy: 'skip',
        hostApk: null,
        name: '',
    };
}

export function toBuildOptions(c: BuildChoices, output: string): BuildOptions {
    const options: BuildOptions = { output, plugins: [ ...c.plugins ], overwrite: true };
    if (c.manifestOnly) options.manifestOnly = true;
    else options.abis = [ ...c.abis ];
    if (c.settings) options.settings = c.settings;
    if (c.permissions !== null && (typeof c.permissions === 'string' || c.permissions.length > 0)) {
        options.permissions = typeof c.permissions === 'string' ? c.permissions : [ ...c.permissions ];
    }
    if (c.filesDir) {
        options.filesDir = c.filesDir;
        options.filePolicy = c.filePolicy;
    }
    if (c.hostApk) options.hostApk = c.hostApk;
    if (c.name.trim()) options.name = c.name.trim();
    return options;
}

/** Problems that keep the choices from making a pack, or null. zh-CN: 使这些选择无法制作伴生包的问题, 没有时为 null. */
export function checkBuildChoices(c: BuildChoices): string | null {
    if (c.plugins.length === 0 && !c.settings && !c.filesDir && !c.hostApk && (c.permissions === null || (Array.isArray(c.permissions) && c.permissions.length === 0))) {
        return t('Pick at least one plugin, or add settings, permissions, files or an AutoJs6 package.');
    }
    if (!c.manifestOnly && c.abis.length === 0) {
        return t('Pick at least one ABI, or list the plugins only.');
    }
    if (Buffer.byteLength(c.name.trim(), 'utf8') > 256 || /[\r\n]/.test(c.name)) {
        return t('The name must be one line of at most 256 bytes.');
    }
    return null;
}

export function describeBuildChoices(c: BuildChoices): string {
    const parts: string[] = [ t('{0} plugin(s)', c.plugins.length) ];
    parts.push(c.manifestOnly ? t('listed only') : t('ABI {0}', c.abis.join(', ')));
    if (c.settings) parts.push(t('settings from {0}', baseName(c.settings)));
    if (c.permissions !== null) {
        parts.push(typeof c.permissions === 'string' ? t('permissions from {0}', baseName(c.permissions)) : t('{0} permission(s)', c.permissions.length));
    }
    if (c.filesDir) parts.push(t('files of {0}', baseName(c.filesDir)));
    if (c.hostApk) parts.push(t('AutoJs6 from {0}', baseName(c.hostApk)));
    return parts.join(' · ');
}

export interface PluginItem {
    packageName: string;
    label: string;
    description: string;
    detail: string;
}

/** The plugins of the official index as pick items, by title. zh-CN: 官方索引中的插件 (按标题排序的选择项). */
export function pluginItems(latest: ReadonlyMap<string, LatestRelease>): PluginItem[] {
    return [ ...latest.values() ]
        .map(r => ({
            packageName: r.packageName,
            label: r.title || shortName(r.packageName),
            description: `${shortName(r.packageName)} ${r.versionName}`,
            detail: [
                r.supportedAbis && r.supportedAbis.length > 0 ? t('ABI: {0}', r.supportedAbis.join(', ')) : t('No native code'),
                r.requiresHostVersion ? t('needs AutoJs6 build {0} or newer', r.requiresHostVersion) : '',
            ].filter(Boolean).join(' · '),
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
}

/** The name of a permission id of the permission wizard. zh-CN: 权限向导中权限 id 的名称. */
export function permissionLabel(id: string): string {
    switch (id) {
        case 'all_files_access':
            return t('All files access');
        case 'post_notifications':
            return t('Post notifications');
        case 'ignore_battery_optimizations':
            return t('Ignore battery optimizations');
        case 'display_over_other_apps':
            return t('Display over other apps');
        case 'usage_stats':
            return t('Usage stats access');
        case 'write_system_settings':
            return t('Write system settings');
        case 'write_secure_settings':
            return t('Write secure settings');
        case 'project_media':
            return t('Project media access');
        case 'notification_access':
            return t('Notification access');
        case 'xiaomi_background_popup':
            return t('Background pop-ups (Xiaomi)');
        case 'vivo_background_popup':
            return t('Background pop-ups (vivo)');
        case 'shizuku':
            return t('Shizuku');
        case 'local_network':
            return t('Local network permission');
        case 'accessibility_service':
            return t('Accessibility service');
        default:
            return id;
    }
}

/* Password. zh-CN: 口令. */

/**
 * Runs [fn] with the password as a Buffer and zeroes it afterwards; an empty text is no password. The text itself
 * cannot be wiped (JavaScript strings are immutable), so the caller drops it right away.
 * zh-CN: 以 Buffer 形式把口令交给 [fn], 结束后清零; 空文本视为没有口令. 文本本身无法擦除 (JavaScript 字符串不可变), 调用方应立即丢弃.
 */
export async function withPassword<T>(text: string | undefined, fn: (password: Buffer | null) => Promise<T>): Promise<T> {
    const password = text ? Buffer.from(text, 'utf8') : null;
    try {
        return await fn(password);
    } finally {
        password?.fill(0);
    }
}
