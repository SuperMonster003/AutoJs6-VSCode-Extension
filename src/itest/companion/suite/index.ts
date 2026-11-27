/**
 * The scenarios of the companion pack device integration test (companion roadmap P9.3 / P9.4, cancelling P12.1),
 * run inside VS Code through the extension's own code (`companion` of the test API, the code behind the commands).
 * Each check prints one line `PASS|FAIL <label> | <key values>`: ids, versions, counts and states only, never the
 * password (R4).
 * zh-CN: 伴生包设备集成测试的场景 (伴生包路线图 P9.3 / P9.4, 取消为 P12.1), 在 VS Code 内经扩展自己的代码 (测试 API 的
 * `companion`, 即命令背后的代码) 运行. 每项检查打印一行 `PASS|FAIL <标签> | <关键数值>`: 只有 id, 版本, 数量与状态, 从不含口令 (R4).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { DeployReport } from 'autojs6-companion';
import type { CompanionCommands } from '../../../companion/commands';
import { BuildChoices, defaultBuildChoices, defaultDeployChoices, DeployChoices } from '../../../companion/core';

interface Check {
    ok: boolean;
    label: string;
    detail: string;
}

const checks: Check[] = [];
const env = process.env;
const work = env.AJ6_CITEST_WORK!;
const serial = env.AJ6_CITEST_SERIAL || '';
const adb = env.AJ6_CITEST_ADB || 'adb';
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';
const PLUGINS = [ `${PREFIX}mcp.server`, `${PREFIX}pinyin4j` ];
const HOST = 'org.autojs.autojs6';
/** The plugins the cancel-deploy scenario left out; deploy then completes them. zh-CN: cancel-deploy 场景没装的插件, 由 deploy 补齐. */
let cancelledPlugins: string[] = [];

function check(ok: boolean, label: string, detail = '') {
    checks.push({ ok, label, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` | ${detail}` : ''}`);
}

function shell(...args: string[]): string {
    return execFileSync(adb, [ '-s', serial, 'shell', ...args ], { encoding: 'utf8', timeout: 60_000 });
}

function installed(): Set<string> {
    return new Set(shell('pm', 'list', 'packages').split(/\r?\n/).map(l => l.replace(/^package:/, '').trim()).filter(Boolean));
}

function password(): string | undefined {
    return env.AJ6_CITEST_PASSWORD_FILE ? fs.readFileSync(env.AJ6_CITEST_PASSWORD_FILE, 'utf8').trim() : undefined;
}

function transcriptHasNo(companion: CompanionCommands, text: string | undefined): boolean {
    return !text || !(companion.transcript ?? []).some(line => line.includes(text));
}

/** The partial files (`*.part`, `*.part.json`) in [dir], and in its subfolders when [deep]. zh-CN: [dir] (deep 时含子目录) 中的未完成文件 (`*.part`, `*.part.json`). */
function partFiles(dir: string, deep: boolean): string[] {
    const found: string[] = [];
    const walk = (d: string) => {
        for (const entry of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
            if (entry.isDirectory()) {
                if (deep) walk(path.join(d, entry.name));
            } else if (/\.part(\.json)?$/.test(entry.name)) found.push(path.relative(work, path.join(d, entry.name)));
        }
    };
    walk(dir);
    return found;
}

function deviceLine(report: DeployReport | null): string {
    const d = report?.devices[0];
    if (!d) return 'no report';
    return `status ${d.status}, host ${d.host?.outcome ?? '-'}, plugins ${d.plugins.map(p => `${p.packageName.replace(PREFIX, '')}:${p.outcome}`).join(' ')}, task ${d.task?.state ?? '-'}, ${Math.round(d.durationMs / 100) / 10} s${d.error ? `, error at ${d.error.step}: ${d.error.message}` : ''}`;
}

async function scenarioInspect(companion: CompanionCommands, pack: string) {
    const before = companion.transcript!.length;
    const report = await companion.runInspect(pack);
    const lines = companion.transcript!.slice(before);
    const noted = lines.some(l => l.includes('cannot read the official plugin index'));
    const fetchable = typeof (globalThis as { fetch?: unknown }).fetch === 'function';
    check(report.result.problems.length === 0 && lines.some(l => l.includes(path.basename(pack))) && noted === !fetchable,
        `inspect ${path.basename(pack)}`, `problems ${report.result.problems.length}, warnings ${report.result.warnings.length}, output ${lines.length} lines, index ${report.index ? (report.index.error ? 'error' : `${report.index.notes.length} notes`) : 'not read'}, VS Code ${vscode.version}, fetch ${fetchable}`);
}

function buildChoices(): BuildChoices {
    const choices = defaultBuildChoices(PLUGINS, [ env.AJ6_CITEST_ABI || 'x86_64' ]);
    choices.permissions = [ 'all_files_access', 'post_notifications', 'accessibility_service' ];
    choices.filesDir = path.join(env.AJ6_CITEST_WORKSPACE!, 'files');
    choices.name = 'p9-vscode itest';
    if (env.AJ6_CITEST_SOURCE_PACK) choices.settings = env.AJ6_CITEST_SOURCE_PACK;
    if (env.AJ6_CITEST_HOST_APK) choices.hostApk = env.AJ6_CITEST_HOST_APK;
    return choices;
}

/**
 * "Cancel" while a plugin is being downloaded (P12.1, T53): no pack, no partial file in the output folder or in the
 * package store (an empty store, AUTOJS6_COMPANION_CACHE, so that the plugins are downloaded).
 * zh-CN: 在下载插件时 "取消" (P12.1, T53): 不写出伴生包, 输出目录与下载缓存里都不留未完成文件 (下载缓存是空目录
 * AUTOJS6_COMPANION_CACHE, 以保证插件确实要下载).
 */
async function scenarioCancelBuild(companion: CompanionCommands) {
    const output = path.join(work, 'p12-vscode-cancelled.aj6pack');
    fs.rmSync(output, { force: true });
    const store = env.AUTOJS6_COMPANION_CACHE || '';
    let cancelledAt = '';
    const subscription = companion.onEvent(event => {
        if (cancelledAt || event.type !== 'download' || event.percent <= 0 || event.percent >= 100) return;
        cancelledAt = `${event.packageName.replace(PREFIX, '')} at ${event.percent}%`;
        companion.cancel();
    });
    const before = companion.transcript!.length;
    const started = Date.now();
    let report: unknown = null;
    try {
        report = await companion.runBuild(buildChoices(), output);
    } finally {
        subscription.dispose();
    }
    const lines = companion.transcript!.slice(before);
    check(!!cancelledAt && report === null && !fs.existsSync(output), 'cancel-build: cancelled during a download, no pack written',
        `cancelled ${cancelledAt || 'never'}, report ${report ? 'made' : 'none'}, ${Math.round((Date.now() - started) / 1000)} s`);
    const leftovers = [ ...partFiles(path.dirname(output), false), ...(store ? partFiles(store, true) : []) ];
    check(!!store && leftovers.length === 0, 'cancel-build: no partial file in the output folder and the package store', `store ${store ? 'set' : 'not set'}, partial files ${leftovers.length}${leftovers.length ? `: ${leftovers.join(', ')}` : ''}`);
    check(lines.some(l => l.startsWith('Cancel requested.')) && lines.some(l => l.includes('was cancelled; the pack was not written')) && !lines.some(l => /^error/i.test(l)),
        'cancel-build: the output tells the cancel, without an error', `${lines.length} lines`);
}

async function scenarioBuild(companion: CompanionCommands): Promise<string | null> {
    const output = path.join(work, 'p9-vscode-itest.aj6pack');
    fs.rmSync(output, { force: true });
    const started = Date.now();
    const report = await companion.runBuild(buildChoices(), output);
    check(!!report && fs.existsSync(output), 'build: pack made',
        report ? `${report.pack.bytes} bytes, plugins ${report.plugins.map(p => `${p.packageName.replace(PREFIX, '')}@${p.versionCode}${p.embedded ? '+apk' : ''}`).join(' ')}, host ${report.host.embedded ? 'embedded' : 'listed'} ${report.host.versionCode}, settings ${report.settings ? `${report.settings.categories} categories / ${report.settings.plugins} plugins / sealed ${report.settings.sealed}` : 'none'}, permissions ${report.permissions?.entries.length ?? 0}+${report.permissions?.accessibilityService ? 'a11y' : '-'}, files ${report.files?.count ?? 0}, ${Math.round((Date.now() - started) / 1000)} s` : 'no report');
    if (!report) return null;
    const inspected = await companion.runInspect(output);
    check(inspected.result.problems.length === 0, 'build: the pack passes inspect', `problems ${inspected.result.problems.length}, entries ${inspected.result.entries}`);
    return output;
}

async function deploy(companion: CompanionCommands, choices: DeployChoices, label: string, pw?: string): Promise<DeployReport | null> {
    const before = companion.transcript!.length;
    const report = await companion.runDeploy(choices, pw);
    const lines = companion.transcript!.slice(before);
    check(transcriptHasNo(companion, pw) && lines.some(l => l.startsWith(`${serial}: `)), `${label}: output has the device lines and no password`, `${lines.length} lines`);
    return report;
}

/**
 * "Cancel" when the first plugin starts installing on a fresh device (P12.1, T53): that install finishes, the other
 * plugins, the permissions, the inbox and apply are left out; the device has whole packages only, no slim pack in the
 * inbox and no task. The deploy scenario after it completes the rest.
 * zh-CN: 在全新设备上第一个插件开始安装时 "取消" (P12.1, T53): 这个安装做完, 其余插件, 权限, 收件箱与应用都不做; 设备上只有完整
 * 安装的包, 收件箱里没有瘦身包, 也没有任务. 之后的 deploy 场景补齐其余部分.
 */
async function scenarioCancelDeploy(companion: CompanionCommands, pack: string) {
    const was = installed();
    const fresh = !was.has(HOST) && PLUGINS.every(p => !was.has(p));
    const choices = defaultDeployChoices(pack, [ serial ]);
    choices.pluginSettings = [ 'mcp.server' ];
    const pw = password();
    let cancelledAt = '';
    const subscription = companion.onEvent(event => {
        if (cancelledAt || event.type !== 'install' || !event.packageName.startsWith(PREFIX)) return;
        cancelledAt = event.packageName.replace(PREFIX, '');
        companion.cancel();
    });
    const before = companion.transcript!.length;
    let report: DeployReport | null = null;
    try {
        report = await deploy(companion, choices, 'cancel-deploy', pw);
    } finally {
        subscription.dispose();
    }
    const lines = companion.transcript!.slice(before);
    const d = report?.devices[0];
    const plugins = d?.plugins ?? [];
    cancelledPlugins = plugins.filter(p => p.outcome === 'CANCELLED').map(p => p.packageName);
    const done = plugins.filter(p => p.outcome === 'INSTALLED').map(p => p.packageName);
    check(fresh && !!cancelledAt && report?.summary.cancelled === 1 && d?.status === 'cancelled' && done.includes(PREFIX + cancelledAt) && cancelledPlugins.length > 0,
        'cancel-deploy: the install under way finished, the rest was left out', `${deviceLine(report)}, cancelled at the install of ${cancelledAt || '-'}, fresh device ${fresh}`);
    const pkgs = installed();
    check(pkgs.has(HOST) && done.every(p => pkgs.has(p)) && cancelledPlugins.every(p => !pkgs.has(p)),
        'cancel-deploy: the device has whole packages only', `installed ${[ HOST, ...PLUGINS ].filter(p => pkgs.has(p)).map(p => p.replace(PREFIX, '')).join(' ')}`);
    const info = shell('content', 'call', '--uri', 'content://org.autojs.autojs6.companion', '--method', 'info');
    const inboxEmpty = /"inboxFiles"\s*:\s*\[\s*\]/.test(info);
    const noTask = /"task"\s*:\s*null/.test(info);
    const grants = d?.grants ?? [];
    check(inboxEmpty && noTask && grants.every(g => g.outcome === 'CANCELLED'), 'cancel-deploy: no slim pack in the inbox, no task, no permission granted',
        `inbox empty ${inboxEmpty}, no task ${noTask}, permissions ${grants.map(g => `${g.id}:${g.outcome}`).join(' ')}`);
    const undone = d?.undone ?? [];
    check(lines.some(l => l.startsWith('Cancel requested.')) && lines.some(l => l.startsWith('Left out because of the cancel')) && lines.some(l => l.startsWith(`  ${serial}: `)) && undone.includes('apply: CANCELLED'),
        'cancel-deploy: the output tells what was left out', `undone ${undone.length}: ${undone.map(u => u.replace(PREFIX, '')).join('; ')}`);
}

async function scenarioDeploy(companion: CompanionCommands, pack: string) {
    const choices = defaultDeployChoices(pack, [ serial ]);
    choices.pluginSettings = [ 'mcp.server' ];
    const pw = password();
    const report = await deploy(companion, choices, 'deploy', pw);
    const d = report?.devices[0];
    const s = d?.result?.settings;
    check(report?.summary.done === 1 && d?.status === 'done', 'deploy: done', deviceLine(report));
    const pkgs = installed();
    check(pkgs.has('org.autojs.autojs6') && PLUGINS.every(p => pkgs.has(p)), 'deploy: AutoJs6 and the plugins are installed', `${[ 'org.autojs.autojs6', ...PLUGINS ].filter(p => pkgs.has(p)).length} / ${PLUGINS.length + 1}`);
    if (env.AJ6_CITEST_SOURCE_PACK) {
        check(!!s && s.plugins.length === 1 && s.plugins[0].endsWith('mcp.server') && s.categories.length > 0 && s.locked.length === 0 && (pw ? s.password === 'used' : true),
            'deploy: settings with only the plugin settings asked for (Q38 B)', s ? `categories ${s.categories.length}, plugins ${JSON.stringify(s.plugins.map(p => p.replace(PREFIX, '')))}, left out ${JSON.stringify(s.leftOutPlugins.map(p => p.replace(PREFIX, '')))}, ignored ${JSON.stringify((s.ignoredPlugins ?? []).map(p => p.replace(PREFIX, '')))}, password ${s.password}` : 'no settings result');
    }
    const files = d?.result?.files ?? [];
    check(files.length === 2 && files.every(f => !f.failure), 'deploy: files written', files.map(f => `${f.path}:${f.outcome}`).join(' '));
    const grants = d?.grants ?? [];
    check(grants.length > 0 && grants.every(g => g.outcome !== 'FAILED'), 'deploy: permissions', grants.map(g => `${g.id}:${g.outcome}`).join(' '));
    if (cancelledPlugins.length > 0) {
        const outcomes = cancelledPlugins.map(p => `${p.replace(PREFIX, '')}:${d?.plugins.find(x => x.packageName === p)?.outcome ?? '-'}`);
        check(outcomes.every(o => o.endsWith(':INSTALLED')), 'deploy: completes what the cancel left out', outcomes.join(' '));
    }
}

async function scenarioAgain(companion: CompanionCommands, pack: string) {
    const choices = defaultDeployChoices(pack, [ serial ]);
    choices.parts.settings = false;
    const report = await deploy(companion, choices, 'again');
    const d = report?.devices[0];
    check(report?.summary.done === 1 && d?.host?.outcome === 'SKIPPED' && (d?.plugins ?? []).every(p => p.outcome === 'SKIPPED'), 'again: everything skipped', deviceLine(report));
}

async function scenarioDryRun(companion: CompanionCommands, pack: string, offline: boolean) {
    const choices = defaultDeployChoices(pack, [ serial ]);
    choices.dryRun = true;
    if (offline) choices.pluginSource = 'offline';
    const before = companion.transcript!.length;
    const report = await companion.runDeploy(choices);
    const lines = companion.transcript!.slice(before);
    const fetchable = typeof (globalThis as { fetch?: unknown }).fetch === 'function';
    const noted = lines.some(l => l.includes('deployed offline'));
    check(report?.summary.planned === 1 && noted === !fetchable, offline ? 'offline: dry run planned' : 'dry run: planned', `${deviceLine(report)}, offline note ${noted}, VS Code ${vscode.version}`);
}

/** The commands are registered, and "Inspect" from the Explorer (with a file) runs without a picker. zh-CN: 命令已注册, 从资源管理器 (带文件) 执行 "检查" 不经选择器. */
async function scenarioCommands(companion: CompanionCommands, pack: string) {
    const all = await vscode.commands.getCommands(true);
    const ids = [ 'extension.companion.deploy', 'extension.companion.inspect', 'extension.companion.build' ];
    check(ids.every(id => all.includes(id)), 'commands: registered', ids.filter(id => all.includes(id)).length + ' / 3');
    const before = companion.transcript!.length;
    // Not awaited: the command waits for its notification to be closed. zh-CN: 不等待: 命令会等到通知被关闭.
    void vscode.commands.executeCommand('extension.companion.inspect', vscode.Uri.file(pack));
    const started = Date.now();
    while (Date.now() - started < 60_000 && !companion.transcript!.slice(before).some(l => l.includes('problems') || l.includes(path.basename(pack)))) {
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    const lines = companion.transcript!.slice(before);
    check(lines.some(l => l.includes(path.basename(pack))), 'commands: inspect from the Explorer', `${lines.length} lines, ${Date.now() - started} ms`);
}

async function scenarioBusy(companion: CompanionCommands, pack: string) {
    const choices = defaultDeployChoices(pack, [ serial ]);
    choices.dryRun = true;
    const first = companion.runDeploy(choices);
    const second = await companion.runDeploy(choices);
    const report = await first;
    check(second === null && report?.summary.planned === 1, 'busy: a second task waits for the first', `second ${second === null ? 'refused' : 'ran'}, first ${report ? 'planned' : 'none'}`);
}

export async function run(): Promise<void> {
    const started = Date.now();
    try {
        const ext = vscode.extensions.getExtension('003.autojs6-vscode-ext')!;
        await ext.activate();
        const companion = ext.exports.companion as CompanionCommands;
        const fetchable = typeof (globalThis as { fetch?: unknown }).fetch === 'function';
        const wanted = (env.AJ6_CITEST_SCENARIOS || [
            'commands',
            'inspect',
            ...(fetchable ? [ 'cancel-build', 'build' ] : []),
            ...(serial ? (fetchable ? [ 'cancel-deploy', 'deploy', 'again', 'dry-run', 'busy' ] : [ 'offline' ]) : []),
        ].join(',')).split(',').map(s => s.trim()).filter(Boolean);
        console.log(`INFO VS Code ${vscode.version}, Node.js ${process.version}, fetch ${fetchable}, scenarios ${wanted.join(',')}`);
        let pack = env.AJ6_CITEST_PACK || env.AJ6_CITEST_SOURCE_PACK || '';
        for (const name of wanted) {
            try {
                switch (name) {
                    case 'inspect':
                        await scenarioInspect(companion, pack || path.join(__dirname, '../../../../src/test/fixtures/companion/valid-full.aj6pack'));
                        break;
                    case 'cancel-build':
                        await scenarioCancelBuild(companion);
                        break;
                    case 'cancel-deploy':
                        await scenarioCancelDeploy(companion, pack);
                        break;
                    case 'build': {
                        const built = await scenarioBuild(companion);
                        if (built && !env.AJ6_CITEST_PACK) pack = built;
                        break;
                    }
                    case 'deploy':
                        await scenarioDeploy(companion, pack);
                        break;
                    case 'again':
                        await scenarioAgain(companion, pack);
                        break;
                    case 'dry-run':
                        await scenarioDryRun(companion, pack, false);
                        break;
                    case 'offline':
                        await scenarioDryRun(companion, pack || path.join(__dirname, '../../../../src/test/fixtures/companion/valid-full.aj6pack'), true);
                        break;
                    case 'busy':
                        await scenarioBusy(companion, pack);
                        break;
                    case 'commands':
                        await scenarioCommands(companion, pack || path.join(__dirname, '../../../../src/test/fixtures/companion/valid-full.aj6pack'));
                        break;
                    default:
                        check(false, `unknown scenario ${name}`);
                }
            } catch (e) {
                check(false, `${name}: exception`, String((e as Error)?.message ?? e).slice(0, 200));
            }
        }
    } finally {
        console.log(`INFO duration ${Math.round((Date.now() - started) / 1000)} s`);
        fs.writeFileSync(env.AJ6_ITEST_RESULT!, JSON.stringify(checks, null, 2), 'utf8');
    }
}
