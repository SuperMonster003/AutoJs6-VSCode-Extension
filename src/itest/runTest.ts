/**
 * Runs the device integration tests of the debugger (3-Probe roadmap P5) in a VS Code with this extension, against a
 * real AutoJs6 and a real 3-Probe Debugger on a device prepared by `.internal/debug_device.py`. Not part of `npm test`.
 * zh-CN: 在装有本扩展的 VS Code 中运行调试器的设备集成测试 (3-Probe 路线图 P5), 对着由 `.internal/debug_device.py` 准备好的设备上真实的 AutoJs6 与
 * 3-Probe Debugger. 不属于 `npm test`.
 *
 * Environment: AJ6_ITEST_SERIAL (ADB serial, required), AJ6_ITEST_SCENARIOS (comma list, default all but the `lan-*`
 * ones), AJ6_ITEST_WORK (work folder, default under the OS temp folder), VSCODE_EXECUTABLE (default: the installed
 * VS Code, else a downloaded one); the `lan-*` scenarios need AJ6_ITEST_LAN_HOST (the phone's address) and
 * AJ6_ITEST_STATE (the state file after `debug_device.py lan`, whose pairing key and record id are passed on without
 * being printed). AJ6_ITEST_VSIX (a packaged .vsix): install it into the isolated extensions folder with the VS Code
 * command line and run the scenarios against the installed extension instead of this source folder (P5.5).
 * zh-CN: 环境变量见上; `lan-*` 场景需要 AJ6_ITEST_LAN_HOST (手机地址) 与 AJ6_ITEST_STATE (`debug_device.py lan` 之后的状态文件, 其中的配对密钥与
 * 记录 id 原样传下去, 不打印). AJ6_ITEST_VSIX (打包好的 .vsix): 用 VS Code 命令行把它装进隔离的扩展目录, 场景对着装好的扩展运行, 而不是本源码目录 (P5.5).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';
import { writeFixtures } from './fixtures';

const INSTALLED_VSCODE = [
    'D:/Program Files/VS Code/Code.exe',
    path.join(os.homedir(), 'AppData/Local/Programs/Microsoft VS Code/Code.exe'),
];

async function main() {
    const root = path.resolve(__dirname, '../..');
    const work = process.env.AJ6_ITEST_WORK || path.join(os.tmpdir(), 'aj6-vscode-itest');
    const workspace = path.join(work, 'workspace');
    fs.rmSync(workspace, { recursive: true, force: true });
    writeFixtures(workspace);
    const result = path.join(work, 'result.json');
    fs.rmSync(result, { force: true });
    // The debug log of the extension (message kinds and sizes only, never arguments, bodies or keys) helps with a failed run.
    // zh-CN: 扩展的调试日志 (只有消息类型与长度, 从不含参数, 消息体与密钥) 便于排查失败.
    const userDir = path.join(work, 'user-data', 'User');
    fs.mkdirSync(userDir, { recursive: true });
    // `debug.saveBeforeStart` off: VS Code would otherwise save the edited file before the launch, so the "unsaved text"
    // check would change the fixture on disk for the scenarios after it.
    // zh-CN: 关掉 `debug.saveBeforeStart`: 否则 VS Code 会在启动前保存被编辑的文件, "未保存的文本" 检查会改动磁盘上的样例, 影响之后的场景.
    fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ 'autojs6.log.debug': true, 'workbench.startupEditor': 'none', 'debug.saveBeforeStart': 'none' }, null, 4));
    const startedAt = Date.now();
    const executable = process.env.VSCODE_EXECUTABLE || INSTALLED_VSCODE.find(p => fs.existsSync(p));
    const userData = path.join(work, 'user-data');
    const extensionsDir = path.join(work, 'extensions');
    let developmentPath = root;
    const vsix = process.env.AJ6_ITEST_VSIX;
    if (vsix) {
        // The installed package is the one under test; a stub without code stands in as the development extension.
        // zh-CN: 被测的是装好的包; 一个没有代码的占位扩展充当开发扩展.
        fs.rmSync(extensionsDir, { recursive: true, force: true });
        if (!executable) {
            console.log('FAIL install the vsix | no VS Code executable');
            process.exit(1);
        }
        const [ cli, ...cliArgs ] = resolveCliArgsFromVSCodeExecutablePath(executable);
        // On Windows the command line is a .cmd file, which needs a shell, and the shell needs the paths quoted.
        // zh-CN: Windows 上的命令行是 .cmd 文件, 要经 shell 运行, shell 又要求给路径加引号.
        const shell = process.platform === 'win32';
        const quote = (s: string) => (shell && /\s/.test(s) ? `"${s}"` : s);
        const out = execFileSync(quote(cli), [ ...cliArgs, `--user-data-dir=${userData}`, `--extensions-dir=${extensionsDir}`, '--install-extension', path.resolve(vsix), '--force' ].map(quote),
            { encoding: 'utf8', shell, timeout: 120_000 });
        const installed = fs.readdirSync(extensionsDir).filter(n => n.startsWith('003.autojs6-vscode-ext-'));
        console.log(`${installed.length === 1 ? 'PASS' : 'FAIL'} install the vsix | ${installed.join(', ') || out.trim().slice(-120)}`);
        developmentPath = path.join(work, 'stub-extension');
        fs.mkdirSync(developmentPath, { recursive: true });
        fs.writeFileSync(path.join(developmentPath, 'package.json'), JSON.stringify({ name: 'aj6-itest-stub', publisher: 'aj6-itest', version: '0.0.1', engines: { vscode: '^1.75.0' } }));
    }
    const pairing: Record<string, string> = {};
    if (process.env.AJ6_ITEST_STATE) {
        const state = JSON.parse(fs.readFileSync(process.env.AJ6_ITEST_STATE, 'utf8'));
        if (state.pairingKey && state.pairingRecord) {
            pairing.AJ6_ITEST_PAIRING_KEY = state.pairingKey;
            pairing.AJ6_ITEST_PAIRING_RECORD = state.pairingRecord;
        }
    }
    const code = await runTests({
        vscodeExecutablePath: executable,
        extensionDevelopmentPath: developmentPath,
        extensionTestsPath: path.join(__dirname, 'suite'),
        launchArgs: [
            workspace,
            // Only the extension under test: with a vsix the isolated extensions folder holds nothing else.
            // zh-CN: 只有被测扩展: 用 vsix 时隔离的扩展目录里没有别的扩展.
            ...(vsix ? [] : [ '--disable-extensions' ]),
            '--disable-workspace-trust',
            '--skip-welcome',
            '--skip-release-notes',
            `--user-data-dir=${userData}`,
            `--extensions-dir=${extensionsDir}`,
        ],
        extensionTestsEnv: {
            AJ6_ITEST_RESULT: result,
            AJ6_ITEST_WORKSPACE: workspace,
            AJ6_ITEST_DEVICE_SCRIPT: path.join(root, '.internal', 'debug_device.py'),
            // The extension's output channels are written here (the `stopped-probe-hint` scenario reads its message). zh-CN: 扩展的输出面板写在这里 (`stopped-probe-hint` 场景读取其中的提示).
            AJ6_ITEST_LOGS: path.join(userData, 'logs'),
            ...(process.env.AJ6_ITEST_STATE ? { AJ6_ITEST_STATE: path.resolve(process.env.AJ6_ITEST_STATE) } : {}),
            ...pairing,
        },
    }).catch((e: Error) => {
        console.error(`FAIL VS Code run: ${e.message}`);
        return 1;
    });
    for (const line of extensionErrors(path.join(work, 'user-data', 'logs'), startedAt)) {
        console.log(`LOG ${line}`);
    }
    if (fs.existsSync(result)) {
        const checks = JSON.parse(fs.readFileSync(result, 'utf8')) as { ok: boolean }[];
        const failed = checks.filter(c => !c.ok).length;
        console.log(`RESULT ${failed === 0 && code === 0 ? 'PASS' : 'FAIL'} | ${checks.length - failed} passed, ${failed} failed`);
        process.exit(failed === 0 && code === 0 ? 0 : 1);
    }
    console.log('RESULT FAIL | no result file');
    process.exit(1);
}

/** The `[ERROR]` lines of the extension's debug output of this run. zh-CN: 本次运行中扩展调试输出里的 `[ERROR]` 行. */
function extensionErrors(logs: string, since: number): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.name.endsWith('AutoJs6 VSCode Extension Debug.log') && fs.statSync(full).mtimeMs >= since) {
                found.push(...fs.readFileSync(full, 'utf8').split(/\r?\n/).filter(l => l.includes('[ERROR]')).map(l => l.slice(0, 300)));
            }
        }
    };
    walk(logs);
    return found;
}

main();
