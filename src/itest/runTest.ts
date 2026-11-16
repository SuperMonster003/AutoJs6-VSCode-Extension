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
 * being printed).
 * zh-CN: 环境变量见上; `lan-*` 场景需要 AJ6_ITEST_LAN_HOST (手机地址) 与 AJ6_ITEST_STATE (`debug_device.py lan` 之后的状态文件, 其中的配对密钥与
 * 记录 id 原样传下去, 不打印).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';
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
    fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ 'autojs6.log.debug': true, 'workbench.startupEditor': 'none' }, null, 4));
    const startedAt = Date.now();
    const executable = process.env.VSCODE_EXECUTABLE || INSTALLED_VSCODE.find(p => fs.existsSync(p));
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
        extensionDevelopmentPath: root,
        extensionTestsPath: path.join(__dirname, 'suite'),
        launchArgs: [
            workspace,
            '--disable-extensions',
            '--disable-workspace-trust',
            '--skip-welcome',
            '--skip-release-notes',
            `--user-data-dir=${path.join(work, 'user-data')}`,
            `--extensions-dir=${path.join(work, 'extensions')}`,
        ],
        extensionTestsEnv: {
            AJ6_ITEST_RESULT: result,
            AJ6_ITEST_WORKSPACE: workspace,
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
