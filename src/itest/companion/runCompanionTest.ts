/**
 * Device integration test of the companion pack commands (companion roadmap P9.3 / P9.4, cancelling P12.1), in an
 * isolated VS Code (own user-data and extensions folders) through `@vscode/test-electron`. The scenarios call the same
 * code as the commands, without the pickers: cancel making a pack during a download, make a pack from the official
 * index, inspect it, cancel deploying it to a fresh device (an emulator), deploy it to complete the rest and again, a
 * dry run; on a VS Code without `fetch` (before 1.82) the offline path. Each check prints one line
 * `PASS|FAIL <label> | <key values>`; no password and no setting value is printed (R4). The package store of the
 * library is an empty folder under the work folder (AUTOJS6_COMPANION_CACHE), so the plugins are downloaded.
 *
 * Run after `npm run bundle` and `npm run compile` (the extension under test is `dist/extension.js`):
 * `node out/itest/companion/runCompanionTest.js`. Environment:
 * - AJ6_CITEST_SCENARIOS: comma list of commands, inspect, cancel-build, build, cancel-deploy, deploy, again, dry-run,
 *   offline, busy (default: those the other variables allow). cancel-deploy needs a device without AutoJs6.
 * - AJ6_CITEST_SERIAL: the device of cancel-deploy, deploy, again, dry-run, offline, busy (an emulator: it is changed).
 * - AJ6_CITEST_SOURCE_PACK / AJ6_CITEST_PASSWORD_FILE: a pack whose (sealed) settings go into the built pack, and the
 *   password of those settings (`tools/companion/device_unattended_check.py source` of AutoJs6 makes both).
 * - AJ6_CITEST_HOST_APK: the AutoJs6 package to embed (official signature; 6.8.1 with the unattended entry).
 * - AJ6_CITEST_ABI: the ABI of the embedded packages (default x86_64).
 * - AJ6_CITEST_PACK: deploy this pack instead of the built one.
 * - AJ6_CITEST_VSCODE: a VS Code version to download and run (for example 1.75.0 or 1.82.0); otherwise
 *   VSCODE_EXECUTABLE or the installed VS Code. AJ6_CITEST_VSCODE_CACHE: where downloads go.
 * - AJ6_CITEST_VSIX: install this packaged extension into the isolated extensions folder and test it.
 * - AJ6_CITEST_WORK: the work folder (default under the OS temp folder); AJ6_CITEST_ADB: adb (default from PATH).
 * zh-CN: 伴生包命令的设备集成测试 (伴生包路线图 P9.3 / P9.4, 取消为 P12.1), 经 `@vscode/test-electron` 在隔离的 VS Code (独立的
 * user-data 与 extensions 目录) 中运行. 场景直接调用命令背后的代码 (不经选择器): 在下载中取消制作, 从官方索引制作伴生包, 检查, 在全新
 * 设备 (模拟器) 上取消部署, 再部署补齐并再部署一次, 演练; 在没有 `fetch` 的 VS Code (1.82 之前) 上走离线路径. 每项检查打印一行
 * `PASS|FAIL <标签> | <关键数值>`, 不打印口令与设置值 (R4). 库的下载缓存是工作目录下的空目录 (AUTOJS6_COMPANION_CACHE), 以保证插件确实要下载.
 * 先 `npm run bundle` 与 `npm run compile` (被测的是 `dist/extension.js`), 再 `node out/itest/companion/runCompanionTest.js`; 环境变量见上.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';

const INSTALLED_VSCODE = [
    'D:/Program Files/VS Code/Code.exe',
    path.join(os.homedir(), 'AppData/Local/Programs/Microsoft VS Code/Code.exe'),
];

async function main() {
    const root = path.resolve(__dirname, '../../..');
    const work = path.resolve(process.env.AJ6_CITEST_WORK || path.join(os.tmpdir(), 'aj6-companion-itest'));
    const workspace = path.join(work, 'workspace');
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.mkdirSync(path.join(workspace, 'files', 'companion-itest'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'files', 'companion-itest', 'hello.js'), 'console.log("companion itest");\n');
    fs.writeFileSync(path.join(workspace, 'files', 'companion-itest', 'notes.txt'), 'made by the companion itest of the VSCode extension\n');
    const result = path.join(work, 'result.json');
    fs.rmSync(result, { force: true });
    const userData = path.join(work, 'user-data');
    const userDir = path.join(userData, 'User');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ 'autojs6.log.debug': true, 'autojs6.language': 'en', 'workbench.startupEditor': 'none' }, null, 4));
    const extensionsDir = path.join(work, 'extensions');
    const packageStore = path.join(work, 'package-store');
    fs.rmSync(packageStore, { recursive: true, force: true });
    fs.mkdirSync(packageStore, { recursive: true });
    const startedAt = Date.now();

    let executable: string | undefined;
    if (process.env.AJ6_CITEST_VSCODE) {
        executable = await downloadAndUnzipVSCode({ version: process.env.AJ6_CITEST_VSCODE, cachePath: process.env.AJ6_CITEST_VSCODE_CACHE || path.join(work, 'vscode') });
    } else {
        executable = process.env.VSCODE_EXECUTABLE || INSTALLED_VSCODE.find(p => fs.existsSync(p));
    }
    let developmentPath = root;
    const vsix = process.env.AJ6_CITEST_VSIX;
    if (vsix) {
        fs.rmSync(extensionsDir, { recursive: true, force: true });
        if (!executable) {
            console.log('FAIL install the vsix | no VS Code executable');
            process.exit(1);
        }
        const [ cli, ...cliArgs ] = resolveCliArgsFromVSCodeExecutablePath(executable);
        const shell = process.platform === 'win32';
        const quote = (s: string) => (shell && /\s/.test(s) ? `"${s}"` : s);
        const out = execFileSync(quote(cli), [ ...cliArgs, `--user-data-dir=${userData}`, `--extensions-dir=${extensionsDir}`, '--install-extension', path.resolve(vsix), '--force' ].map(quote),
            { encoding: 'utf8', shell, timeout: 120_000 });
        const installed = fs.readdirSync(extensionsDir).filter(n => n.startsWith('003.autojs6-vscode-ext-'));
        console.log(`${installed.length === 1 ? 'PASS' : 'FAIL'} install the vsix | ${installed.join(', ') || out.trim().slice(-120)}`);
        developmentPath = path.join(work, 'stub-extension');
        fs.mkdirSync(developmentPath, { recursive: true });
        fs.writeFileSync(path.join(developmentPath, 'package.json'), JSON.stringify({ name: 'aj6-citest-stub', publisher: 'aj6-itest', version: '0.0.1', engines: { vscode: '^1.75.0' } }));
    }
    const passwordFile = process.env.AJ6_CITEST_PASSWORD_FILE ? path.resolve(process.env.AJ6_CITEST_PASSWORD_FILE) : '';
    const code = await runTests({
        vscodeExecutablePath: executable,
        extensionDevelopmentPath: developmentPath,
        extensionTestsPath: path.join(__dirname, 'suite'),
        launchArgs: [
            workspace,
            ...(vsix ? [] : [ '--disable-extensions' ]),
            '--disable-workspace-trust',
            '--skip-welcome',
            '--skip-release-notes',
            `--user-data-dir=${userData}`,
            `--extensions-dir=${extensionsDir}`,
        ],
        extensionTestsEnv: {
            AJ6_ITEST_RESULT: result,
            AJ6_CITEST_WORK: work,
            AJ6_CITEST_WORKSPACE: workspace,
            AJ6_CITEST_SCENARIOS: process.env.AJ6_CITEST_SCENARIOS || '',
            AJ6_CITEST_SERIAL: process.env.AJ6_CITEST_SERIAL || '',
            AJ6_CITEST_SOURCE_PACK: process.env.AJ6_CITEST_SOURCE_PACK ? path.resolve(process.env.AJ6_CITEST_SOURCE_PACK) : '',
            AJ6_CITEST_PASSWORD_FILE: passwordFile,
            AJ6_CITEST_HOST_APK: process.env.AJ6_CITEST_HOST_APK ? path.resolve(process.env.AJ6_CITEST_HOST_APK) : '',
            AJ6_CITEST_ABI: process.env.AJ6_CITEST_ABI || 'x86_64',
            AJ6_CITEST_PACK: process.env.AJ6_CITEST_PACK ? path.resolve(process.env.AJ6_CITEST_PACK) : '',
            AJ6_CITEST_ADB: process.env.AJ6_CITEST_ADB || 'adb',
            AUTOJS6_COMPANION_CACHE: packageStore,
        },
    }).catch((e: Error) => {
        console.error(`FAIL VS Code run: ${e.message}`);
        return 1;
    });
    // R4: the password is in no log of this VS Code. zh-CN: R4: 本次 VS Code 的日志里没有口令.
    if (passwordFile && fs.existsSync(passwordFile)) {
        const password = fs.readFileSync(passwordFile, 'utf8').trim();
        const hits = password ? filesContaining(path.join(userData, 'logs'), startedAt, password) : 0;
        console.log(`${hits === 0 ? 'PASS' : 'FAIL'} secrets: password in the logs of VS Code | ${hits} file(s)`);
        if (hits > 0) process.exitCode = 1;
    }
    if (fs.existsSync(result)) {
        const checks = JSON.parse(fs.readFileSync(result, 'utf8')) as { ok: boolean }[];
        const failed = checks.filter(c => !c.ok).length;
        console.log(`RESULT ${failed === 0 && code === 0 && !process.exitCode ? 'PASS' : 'FAIL'} | ${checks.length - failed} passed, ${failed} failed`);
        process.exit(failed === 0 && code === 0 && !process.exitCode ? 0 : 1);
    }
    console.log('RESULT FAIL | no result file');
    process.exit(1);
}

/** The number of files under [dir] changed since [since] that contain [text]. zh-CN: [dir] 下自 [since] 起改动且含 [text] 的文件数. */
function filesContaining(dir: string, since: number, text: string): number {
    let hits = 0;
    const walk = (d: string) => {
        for (const entry of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (fs.statSync(full).mtimeMs >= since && fs.readFileSync(full, 'utf8').includes(text)) hits++;
        }
    };
    walk(dir);
    return hits;
}

main();
