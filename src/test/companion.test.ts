import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BuildReport, CompanionEvent, DeployReport, DeviceReport, InspectReport, LatestRelease } from 'autojs6-companion';
import { setLanguage } from '../i18n';
import { companionEnvironment, hasFetch, loadCompanion } from '../companion/library';
import {
    buildSummary, cancelledItems, cancelledLines, checkBuildChoices, defaultBuildChoices, defaultDeployChoices, deploySummary, describeDeployChoices, describeEvent, inspectSummary, isCancelled, needsPassword,
    PackFacts, permissionLabel, pluginItems, ProgressBoard, readPackFacts, shortName, toBuildOptions, toDeployOptions, withPassword,
} from '../companion/core';

/*
 * The companion pack commands without VS Code (companion roadmap P9.3 / P9.4): choices to library options, progress
 * lines, summaries, the facts of a pack. `fixtures/companion/valid-full.aj6pack` is the sample pack of the AutoJs6
 * repository (tools/companion/samples/, as synced into autojs6-companion's test fixtures).
 * zh-CN: 不依赖 VS Code 的伴生包命令逻辑 (伴生包路线图 P9.3 / P9.4): 选择到库选项的转换, 进度文字, 汇总, 包的概况.
 * `fixtures/companion/valid-full.aj6pack` 是 AutoJs6 仓库的样本包 (tools/companion/samples/, 与 autojs6-companion 测试夹具同一份).
 */

setLanguage('en');

const SAMPLE = path.join(__dirname, '..', '..', 'src', 'test', 'fixtures', 'companion', 'valid-full.aj6pack');

const FACTS: PackFacts = {
    name: 'lab', plugins: 3, embeddedPlugins: 2, hostEmbedded: true,
    settings: { categories: [ 'appearance', 'developer' ], pluginIds: [ 'io.github.supermonster003.autojs6.plugin.mcp.server' ], sealed: true, passwordSlot: true },
    permissions: 3, files: 2, policyHint: 'skip',
};

test('companion: default choices give only the pack and the devices', () => {
    const c = defaultDeployChoices('a.aj6pack', [ 'emulator-5554' ]);
    assert.deepEqual(toDeployOptions(c, null), { pack: 'a.aj6pack', serials: [ 'emulator-5554' ] });
});

test('companion: choices become the options of deploy, and a left-out part drops its options', () => {
    const password = Buffer.from('secret');
    const c = defaultDeployChoices('a.aj6pack', [ 's1', 's2' ]);
    c.pluginSource = 'latest';
    c.categories = [ 'appearance', 'developer' ];
    c.pluginSettings = [];
    c.filePolicy = 'overwrite';
    c.hostApk = 'host.apk';
    assert.deepEqual(toDeployOptions(c, password), {
        pack: 'a.aj6pack', serials: [ 's1', 's2' ], hostApk: 'host.apk', latest: true,
        categories: 'appearance,developer', pluginSettings: [], password, filePolicy: 'overwrite',
    });
    c.parts = { plugins: false, settings: false, permissions: false, files: false };
    assert.deepEqual(toDeployOptions(c, password), {
        pack: 'a.aj6pack', serials: [ 's1', 's2' ], hostApk: 'host.apk', plugins: false, settings: false, permissions: false, files: false,
    });
    c.parts = { plugins: true, settings: true, permissions: true, files: true };
    c.pluginSource = 'offline';
    c.dryRun = true;
    const dry = toDeployOptions(c, password);
    assert.equal(dry.offline, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.password, undefined, 'a dry run never takes the password');
});

test('companion: the password is asked only for sealed settings with a password slot that are deployed', () => {
    const c = defaultDeployChoices('a.aj6pack', [ 's1' ]);
    assert.equal(needsPassword(c, FACTS), true);
    assert.equal(needsPassword({ ...c, dryRun: true }, FACTS), false);
    assert.equal(needsPassword({ ...c, parts: { ...c.parts, settings: false } }, FACTS), false);
    assert.equal(needsPassword(c, { ...FACTS, settings: { ...FACTS.settings!, passwordSlot: false } }), false);
    assert.equal(needsPassword(c, { ...FACTS, settings: null }), false);
});

test('companion: the one-line description tells the choices', () => {
    const c = defaultDeployChoices('a.aj6pack', [ 's1', 's2' ]);
    assert.equal(describeDeployChoices(c, FACTS), '2 device(s) · 3 plugin(s) · settings: default categories · 3 permission(s) · 2 file(s), skip existing');
    c.pluginSettings = [];
    c.categories = [ 'developer' ];
    c.parts.permissions = false;
    c.filePolicy = 'overwrite';
    assert.equal(describeDeployChoices(c, FACTS), '2 device(s) · 3 plugin(s) · settings: 1 categories · no plugin settings · no permissions · 2 file(s), overwrite existing');
});

test('companion: the progress line follows the events of each device', () => {
    const board = new ProgressBoard([ 'emulator-5554', 'emulator-5556' ]);
    const ev = (e: Record<string, unknown>) => board.accept({ serial: null, message: null, ...e } as unknown as CompanionEvent);
    assert.equal(ev({ type: 'device', serial: 'emulator-5554', status: 'started' }), true);
    assert.equal(board.message(), '0 of 2 devices ended · emulator-5554: preparing');
    ev({ type: 'download', serial: 'emulator-5556', packageName: 'io.github.supermonster003.autojs6.plugin.mcp.server', versionCode: 9, versionName: '1.3.0', doneBytes: 1, totalBytes: 2, percent: 50 });
    assert.equal(board.message(), '0 of 2 devices ended · emulator-5556: downloading mcp.server (50%)');
    ev({ type: 'device', serial: 'emulator-5554', status: 'done' });
    assert.equal(board.fraction(), 0.5);
    assert.equal(board.message(), '1 of 2 devices ended · emulator-5554: done');
    assert.equal(ev({ type: 'something-new', serial: 'emulator-5554' }), false, 'event types of later versions are ignored');
    const single = new ProgressBoard([ 's1' ]);
    single.accept({ type: 'install', serial: 's1', message: null, packageName: 'org.autojs.autojs6', versionCode: 6641, versionName: '6.8.1', source: 'pack' } as CompanionEvent);
    assert.equal(single.message(), 'installing AutoJs6');
    const build = new ProgressBoard([]);
    build.accept({ type: 'write', serial: null, message: null, file: 'x.aj6pack', entries: 7 } as CompanionEvent);
    assert.equal(build.message(), 'writing the pack (7 entries)');
    assert.equal(describeEvent({ type: 'task', serial: 's1', message: null, taskId: 't', state: 'RUNNING', phase: 'settings' } as CompanionEvent), 'AutoJs6 is applying the pack (settings)');
});

test('companion: a cancelled device counts as ended; the cancel event itself does not change the line (T54)', () => {
    const board = new ProgressBoard([ 's1', 's2' ]);
    const ev = (e: Record<string, unknown>) => board.accept({ serial: null, message: null, ...e } as unknown as CompanionEvent);
    ev({ type: 'device', serial: 's1', status: 'started' });
    assert.equal(ev({ type: 'cancel', message: 'cancelling: the steps under way finish, the others are left out' }), false);
    assert.equal(board.message(), '0 of 2 devices ended · s1: preparing');
    ev({ type: 'device', serial: 's1', status: 'cancelled' });
    ev({ type: 'device', serial: 's2', status: 'done' });
    assert.equal(board.fraction(), 1);
    assert.equal(board.message(), '2 of 2 devices ended · s2: done');
    assert.equal(describeEvent({ type: 'device', serial: 's1', message: null, status: 'cancelled' } as CompanionEvent), 'cancelled');
});

test('companion: what a cancel left out is listed device by device, in words (T53)', () => {
    const device = (serial: string, undone: string[]) => ({ serial, undone } as unknown as DeviceReport);
    const left = device('emulator-5554', [
        'plugin pinyin4j: CANCELLED', 'permission post_notifications: CANCELLED', 'permission accessibility_service: CANCELLED',
        'apply: CANCELLED', 'plugin mcp.server: FAILED', 'files: 1 not written (CONFLICT)',
    ]);
    assert.deepEqual(cancelledItems(left), [ 'install pinyin4j', 'grant Post notifications', 'grant Accessibility service', 'apply the settings, permissions and files of the pack in AutoJs6' ]);
    assert.deepEqual(cancelledItems(device('s2', [ 'AutoJs6: CANCELLED', 'plugins: CANCELLED', 'permissions: CANCELLED', 'apply: CANCELLED' ])),
        [ 'install AutoJs6', 'install the plugins', 'grant the permissions', 'apply the settings, permissions and files of the pack in AutoJs6' ]);
    assert.deepEqual(cancelledItems(device('s3', [ 'device: CANCELLED' ])), [ 'everything on this device' ]);
    assert.deepEqual(cancelledItems(device('s4', [ 'something new: CANCELLED' ])), [ 'something new' ], 'items of later library versions are kept as they are');
    const report = { devices: [ left, device('s5', [ 'plugin x: FAILED' ]), device('s3', [ 'device: CANCELLED' ]) ] } as unknown as DeployReport;
    assert.deepEqual(cancelledLines(report), [
        'Left out because of the cancel (deploy the pack again to complete them; what was done stays done):',
        '  emulator-5554: install pinyin4j; grant Post notifications; grant Accessibility service; apply the settings, permissions and files of the pack in AutoJs6',
        '  s3: everything on this device',
    ]);
    assert.deepEqual(cancelledLines({ devices: [ device('s5', [ 'plugin x: FAILED' ]) ] } as unknown as DeployReport), []);
});

test('companion: summaries pick their level from the result', () => {
    const deploy = (summary: Partial<DeployReport['summary']>, dryRun = false) => deploySummary({
        dryRun, durationMs: 12_340, summary: { devices: 2, done: 0, incomplete: 0, failed: 0, planned: 0, ...summary },
    } as DeployReport);
    assert.deepEqual(deploy({ done: 2 }), { level: 'info', text: 'Deployment done on 2 device(s) (12.3 s).' });
    assert.equal(deploy({ done: 1, incomplete: 1 }).level, 'warning');
    assert.equal(deploy({ done: 1, failed: 1 }).level, 'error');
    assert.equal(deploy({ planned: 2 }, true).level, 'info');
    assert.deepEqual(deploy({ done: 1, cancelled: 1 }), {
        level: 'warning',
        text: 'Deployment cancelled: 1 done, 1 cancelled, 0 incomplete, 0 failed (12.3 s). See the output for what was left out; deploy the pack again to complete it.',
    });
    assert.equal(deploy({ cancelled: 1, failed: 1 }).level, 'error');
    assert.deepEqual(deploy({ done: 2, cancelled: 0 }), { level: 'info', text: 'Deployment done on 2 device(s) (12.3 s).' }, 'a cancel that left nothing out changes nothing');
    const inspect = (problems: number, warnings: number) => inspectSummary({ file: 'a.aj6pack', result: { problems: new Array(problems).fill({}), warnings: new Array(warnings).fill({}) } } as InspectReport);
    assert.equal(inspect(0, 0).level, 'info');
    assert.equal(inspect(0, 1).level, 'warning');
    assert.equal(inspect(2, 0).text, 'The companion pack a.aj6pack failed the check: 2 problem(s). See the output for the codes.');
    const build = buildSummary({ pack: { file: 'lab.aj6pack', bytes: 3 * 1024 * 1024 }, plugins: [ { embedded: true }, { embedded: false } ], notes: [] } as unknown as BuildReport);
    assert.deepEqual(build, { level: 'info', text: 'Companion pack lab.aj6pack made: 3.0 MB, 2 plugin(s) (1 embedded).' });
});

test('companion: build choices become the options of build', () => {
    const c = defaultBuildChoices([ 'io.github.supermonster003.autojs6.plugin.mcp.server' ], [ 'arm64-v8a' ]);
    assert.deepEqual(toBuildOptions(c, 'out.aj6pack'), { output: 'out.aj6pack', plugins: [ 'io.github.supermonster003.autojs6.plugin.mcp.server' ], overwrite: true, abis: [ 'arm64-v8a' ] });
    c.manifestOnly = true;
    c.settings = 'settings.zip';
    c.permissions = [ 'all_files_access' ];
    c.filesDir = 'scripts';
    c.filePolicy = 'overwrite';
    c.hostApk = 'host.apk';
    c.name = '  Lab  ';
    assert.deepEqual(toBuildOptions(c, 'out.aj6pack'), {
        output: 'out.aj6pack', plugins: [ 'io.github.supermonster003.autojs6.plugin.mcp.server' ], overwrite: true, manifestOnly: true,
        settings: 'settings.zip', permissions: [ 'all_files_access' ], filesDir: 'scripts', filePolicy: 'overwrite', hostApk: 'host.apk', name: 'Lab',
    });
    assert.equal(checkBuildChoices(c), null);
    assert.match(checkBuildChoices(defaultBuildChoices([], [ 'arm64-v8a' ])) ?? '', /at least one plugin/);
    assert.match(checkBuildChoices({ ...defaultBuildChoices([ 'x' ], []) }) ?? '', /at least one ABI/);
    assert.match(checkBuildChoices({ ...c, name: 'a\nb' }) ?? '', /one line/);
});

test('companion: plugins of the index are sorted by title, with short names', () => {
    const release = (packageName: string, title: string, abis: string[] | null): LatestRelease => ({
        packageName, title, versionCode: 1, versionName: '1.0.0', requiresHostVersion: abis ? 6641 : null, supportedAbis: abis, assets: [],
    });
    const items = pluginItems(new Map([
        [ 'b', release('io.github.supermonster003.autojs6.plugin.mcp.server', 'MCP Server', null) ],
        [ 'a', release('io.github.supermonster003.autojs6.plugin.three.macaw.speech', '3-Macaw Speech', [ 'arm64-v8a', 'x86_64' ]) ],
    ]));
    assert.deepEqual(items.map(i => i.label), [ '3-Macaw Speech', 'MCP Server' ]);
    assert.equal(items[0].description, 'three.macaw.speech 1.0.0');
    assert.equal(items[0].detail, 'ABI: arm64-v8a, x86_64 · needs AutoJs6 build 6641 or newer');
    assert.equal(items[1].detail, 'No native code');
    assert.equal(shortName('org.autojs.autojs6'), 'AutoJs6');
    assert.equal(permissionLabel('accessibility_service'), 'Accessibility service');
    assert.equal(permissionLabel('unknown_id'), 'unknown_id');
});

test('companion: the password Buffer is zeroed after use, also when the work fails', async () => {
    let seen: Buffer | null = null;
    await withPassword('pw-1234', async p => {
        seen = p;
        assert.equal(p?.toString('utf8'), 'pw-1234');
    });
    assert.deepEqual([ ...seen! ], new Array(7).fill(0));
    await assert.rejects(withPassword('pw-5678', async p => {
        seen = p;
        throw new Error('boom');
    }), /boom/);
    assert.deepEqual([ ...seen! ], new Array(7).fill(0));
    await withPassword('', async p => assert.equal(p, null));
});

test('companion: the library loads, inspects the sample pack and tells its setting categories', async () => {
    const lib = await loadCompanion();
    assert.equal(lib.VERSION, (require('autojs6-companion/package.json') as { version: string }).version);
    assert.equal(hasFetch(), true);
    const report = await lib.inspectPackFile(SAMPLE);
    assert.deepEqual(report.result.problems, []);
    const facts = await readPackFacts(lib, SAMPLE, report.result.manifest!);
    assert.equal(facts.plugins, 3);
    assert.equal(facts.embeddedPlugins, 2);
    assert.equal(facts.hostEmbedded, true);
    assert.equal(facts.permissions, 3);
    assert.equal(facts.files, 2);
    assert.equal(facts.settings?.categories.length, 2);
    assert.deepEqual(facts.settings?.pluginIds, []);
    assert.equal(facts.settings?.sealed, false);
    const text = lib.renderText(report);
    assert.match(text, /valid-full\.aj6pack/);
});

test('companion: a build cancelled before the pack is written throws CancelledError and writes nothing (library 1.2.0, T53)', async () => {
    const lib = await loadCompanion();
    const [ major, minor ] = lib.VERSION.split('.').map(Number);
    assert.ok(major > 1 || minor >= 2, `library ${lib.VERSION} has cancelling`);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aj6-companion-cancel-'));
    try {
        const files = path.join(work, 'files');
        fs.mkdirSync(files);
        fs.writeFileSync(path.join(files, 'main.js'), 'toast(1);');
        const output = path.join(work, 'cancelled.aj6pack');
        const controller = new AbortController();
        const events: string[] = [];
        const env = companionEnvironment(lib, { onEvent: e => events.push(e.type) });
        controller.abort();
        const choices = defaultBuildChoices([], [ 'x86_64' ]);
        choices.filesDir = files;
        const error = await lib.build({ ...toBuildOptions(choices, output), signal: controller.signal }, env).then(() => null, (e: unknown) => e);
        assert.ok(error, 'the build was refused');
        assert.equal(isCancelled(lib, error), true);
        assert.equal(lib.exitCodeOf(error), 32);
        assert.deepEqual(events, [ 'cancel' ]);
        assert.deepEqual(fs.readdirSync(work), [ 'files' ], 'no pack and no temporary file');
        assert.equal(isCancelled(lib, new Error('other')), false);
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
});
