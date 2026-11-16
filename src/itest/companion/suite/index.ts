/**
 * The scenarios of the companion pack device integration test (companion roadmap P9.3 / P9.4), run inside VS Code
 * through the extension's own code (`companion` of the test API, the code behind the commands). Each check prints
 * one line `PASS|FAIL <label> | <key values>`: ids, versions, counts and states only, never the password (R4).
 * zh-CN: 伴生包设备集成测试的场景 (伴生包路线图 P9.3 / P9.4), 在 VS Code 内经扩展自己的代码 (测试 API 的 `companion`, 即命令背后的代码)
 * 运行. 每项检查打印一行 `PASS|FAIL <标签> | <关键数值>`: 只有 id, 版本, 数量与状态, 从不含口令 (R4).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { DeployReport } from 'autojs6-companion';
import type { CompanionCommands } from '../../../companion/commands';
import { defaultBuildChoices, defaultDeployChoices, DeployChoices } from '../../../companion/core';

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

function deviceLine(report: DeployReport | null): string {
    const d = report?.devices[0];
    if (!d) return 'no report';
    return `status ${d.status}, host ${d.host?.outcome ?? '-'}, plugins ${d.plugins.map(p => `${p.packageName.replace(PREFIX, '')}:${p.outcome}`).join(' ')}, task ${d.task?.state ?? '-'}, ${Math.round(d.durationMs / 100) / 10} s`;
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

async function scenarioBuild(companion: CompanionCommands): Promise<string | null> {
    const output = path.join(work, 'p9-vscode-itest.aj6pack');
    fs.rmSync(output, { force: true });
    const choices = defaultBuildChoices(PLUGINS, [ env.AJ6_CITEST_ABI || 'x86_64' ]);
    choices.permissions = [ 'all_files_access', 'post_notifications', 'accessibility_service' ];
    choices.filesDir = path.join(env.AJ6_CITEST_WORKSPACE!, 'files');
    choices.name = 'p9-vscode itest';
    if (env.AJ6_CITEST_SOURCE_PACK) choices.settings = env.AJ6_CITEST_SOURCE_PACK;
    if (env.AJ6_CITEST_HOST_APK) choices.hostApk = env.AJ6_CITEST_HOST_APK;
    const started = Date.now();
    const report = await companion.runBuild(choices, output);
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
            ...(fetchable ? [ 'build' ] : []),
            ...(serial ? (fetchable ? [ 'deploy', 'again', 'dry-run', 'busy' ] : [ 'offline' ]) : []),
        ].join(',')).split(',').map(s => s.trim()).filter(Boolean);
        console.log(`INFO VS Code ${vscode.version}, Node.js ${process.version}, fetch ${fetchable}, scenarios ${wanted.join(',')}`);
        let pack = env.AJ6_CITEST_PACK || env.AJ6_CITEST_SOURCE_PACK || '';
        for (const name of wanted) {
            try {
                switch (name) {
                    case 'inspect':
                        await scenarioInspect(companion, pack || path.join(__dirname, '../../../../src/test/fixtures/companion/valid-full.aj6pack'));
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
