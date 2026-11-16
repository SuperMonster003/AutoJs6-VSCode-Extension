/**
 * Scripts of the device integration tests; the suite sets breakpoints by the line numbers in `LINES`.
 * zh-CN: 设备集成测试用的脚本; 测试按 `LINES` 中的行号设置断点.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The project folder name is also the folder name on the device (`save_project`). zh-CN: 项目目录名也是设备上的目录名. */
export const PROJECT_NAME = 'probe-vscode-itest-proj';
export const NODE_PROJECT_NAME = 'probe-vscode-itest-nodets';
export const DEVICE_SAMPLE = '/storage/emulated/0/Download/probe-vscode/device-demo.js';
export const DEVICE_CHILD = '/storage/emulated/0/Download/probe-vscode/child-demo.js';

export const FILES: Record<string, string[]> = {
    'rhino/demo.js': [
        'var total = 0;',
        'for (var i = 1; i <= 3; i++) {',
        '    total += i;',
        '}',
        "var message = 'total ' + total;",
        'console.log(message);',
    ],
    'rhino/parent.js': [
        `var child = '${DEVICE_CHILD}';`,
        'engines.execScriptFile(child);',
        'sleep(1000);',
        'var deadline = Date.now() + 60000;',
        'while (engines.all().length > 1 && Date.now() < deadline) sleep(200);',
        "console.log('parent done');",
    ],
    'rhino/e4.js': [
        'var total = 0;',
        'for (var i = 1; i <= 3; i++) {',
        '    total += i;',
        '}',
        "var message = 'total ' + total;",
        'console.log(message);',
    ],
    'rhino/loop.js': [
        'var ticks = 0;',
        'var deadline = Date.now() + 90000;',
        'while (Date.now() < deadline) {',
        '    ticks++;',
        '    sleep(200);',
        '}',
        "console.log('loop done');",
    ],
    'rhino/typed.ts': [
        'interface Point { x: number; y: number }',
        'function norm(p: Point): number {',
        '    const squared: number = p.x * p.x + p.y * p.y;',
        '    return Math.sqrt(squared);',
        '}',
        'const length: number = norm({ x: 3, y: 4 });',
        "console.log('length ' + length);",
    ],
    [`${PROJECT_NAME}/project.json`]: [
        JSON.stringify({ name: PROJECT_NAME, main: 'main.js', packageName: 'org.autojs.probe.vscode.itest', versionName: '1.0.0', versionCode: 1 }),
    ],
    [`${PROJECT_NAME}/main.js`]: [
        "var util = require('./lib/util.js');",
        'var value = util.double(21);',
        "console.log('project ' + value);",
    ],
    [`${PROJECT_NAME}/lib/util.js`]: [
        'module.exports = {',
        '    double: function (n) {',
        '        var doubled = n * 2;',
        '        return doubled;',
        '    },',
        '};',
    ],
    'node/hello.node.js': [
        'const base = 40;',
        'function add(a, b) {',
        '    const sum = a + b;',
        '    return sum;',
        '}',
        'const result = add(base, 2);',
        "console.log('node demo ' + result);",
    ],
    'node/entry.mts': [
        "const greeting: string = 'hello';",
        'const count: number = greeting.length;',
        "console.log(greeting + ' ' + count);",
    ],
    'node/entry.cts': [
        "const greeting: string = 'hello';",
        'const count: number = greeting.length;',
        "console.log(greeting + ' ' + count);",
    ],
    [`${NODE_PROJECT_NAME}/project.json`]: [ JSON.stringify({ type: 'node', main: 'main.ts' }) ],
    [`${NODE_PROJECT_NAME}/package.json`]: [ JSON.stringify({ type: 'commonjs' }) ],
    [`${NODE_PROJECT_NAME}/main.ts`]: [
        "const greeting: string = 'hello';",
        'const count: number = greeting.length;',
        "console.log(greeting + ' ' + count);",
    ],
};

/** 1-based lines the checks use. zh-CN: 检查用到的行号 (从 1 起). */
export const LINES = {
    demoMessage: 5,
    typedReturn: 4,
    utilReturn: 4,
    mainCall: 2,
    deviceReturn: 4,
    nodeReturn: 4,
    childLabel: 4,
    demoLoopBody: 3,
    loopTick: 4,
};

export function writeFixtures(root: string) {
    for (const [ name, lines ] of Object.entries(FILES)) {
        const file = path.join(root, ...name.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    }
}
