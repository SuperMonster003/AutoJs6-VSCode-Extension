"""Prepares a test device for the debugging integration tests (3-Probe roadmap P5) and puts it back afterwards.

Usage:
  py -3 -I .internal/debug_device.py prepare --serial SERIAL --state STATE.json --host HOST.apk --plugin PLUGIN.apk
         [--node NODE.apk]
  py -3 -I .internal/debug_device.py server --state STATE.json
  py -3 -I .internal/debug_device.py lan --state STATE.json --computer COMPUTER_LAN_ADDRESS
  py -3 -I .internal/debug_device.py token --state STATE.json on|off
  py -3 -I .internal/debug_device.py restore --state STATE.json

`prepare` backs up the installed AutoJs6 (and the Node.js runtime plugin when --node replaces it) with their md5,
installs the given debug packages, starts 3-Probe Debugger once (activation), switches it on in the Plugin Center of
AutoJs6, starts the server mode of AutoJs6 (port 7347) and pushes the device sample files to
/sdcard/Download/probe-vscode. `restore` reverses all of it: the debug
service and server mode go back to the state the run found, the Plugin Center choice is put back, 3-Probe Debugger is
uninstalled when it was not installed before, the backups are reinstalled and their md5 checked, the sample files and
forwards are removed. `lan` moves the debug service to the LAN without token mode for the next open (it switches the
service off) and stores a paired record for the computer without the phone (debug package of 3-Probe Debugger, decision
T144); the pairing key and the record id go into the state file only, never to the output, and `restore` revokes the
record. `token on` / `token off` (after `lan`) switches the token mode of the LAN listener and the service off, so that
the next open uses it (the `lan-token` scenario runs it). Without --host the installed AutoJs6 stays; a released
(not debuggable) one runs the helper script from shared storage instead of its private files. Output: one line per
step, PASS / FAIL with key values only.

zh-CN: 为调试集成测试 (3-Probe 路线图 P5) 准备测试设备, 结束后恢复. `prepare` 备份现装的 AutoJs6 (以及 --node 替换的 Node.js 运行时插件) 并记 md5,
安装给定的 debug 包, 启动一次 3-Probe Debugger (激活), 在 AutoJs6 插件中心打开它, 开启 AutoJs6 服务端模式 (端口 7347), 并把设备样例文件推到
/sdcard/Download/probe-vscode. `restore` 逆向恢复: 调试服务与服务端模式回到运行前的状态, 恢复插件中心的选择, 原本未装的 3-Probe Debugger 被卸载, 重新安装备份并核对 md5,
删除样例文件与端口转发. `lan` 让调试服务下次打开时监听局域网且不用令牌模式 (会先关闭服务), 并不经手机为这台电脑保存一条配对记录 (3-Probe Debugger
的 debug 包, 决策 T144); 配对密钥与记录 id 只写进状态文件, 从不输出, `restore` 会撤销这条记录. `token on` / `token off` (在 `lan` 之后) 切换局域网
监听的令牌模式并关闭服务, 让下次打开时生效 (`lan-token` 场景调用它). 不给 --host 时保留现装的 AutoJs6; 发布版 (不可调试) 的 AutoJs6 从共享存储
而不是私有目录运行助手脚本. 输出每步一行, 只有通过 / 失败与关键数值.
"""

import argparse
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path

HOST = 'org.autojs.autojs6'
PLUGIN = 'io.github.supermonster003.autojs6.plugin.three.probe.debugger'
NODE = 'io.github.supermonster003.autojs6.plugin.nodejs'
RUN_INTENT = f'{HOST}/org.autojs.autojs.external.open.RunIntentActivity'
E2E_RECEIVER = f'{PLUGIN}/.debugsupport.E2eControlReceiver'
E2E_SETTINGS = 'io.github.supermonster003.autojs6.plugin.three.probe.debugger.e2e.SETTINGS'
E2E_PAIR = 'io.github.supermonster003.autojs6.plugin.three.probe.debugger.e2e.PAIR'
E2E_REVOKE = 'io.github.supermonster003.autojs6.plugin.three.probe.debugger.e2e.REVOKE'
SAMPLES = '/sdcard/Download/probe-vscode'
HELPER = 'files/probe-vscode-helper.js'
SHARED_HELPER = f'{SAMPLES}/probe-vscode-helper.js'
MARKER = 'AJ6VSC'

HELPER_SCRIPT = """
let mode = '%MODE%';
let marker = '%MARKER%';
let plugin = '%PLUGIN%';
let owner = org.autojs.autojs.app.tool.DebugAdapterOwner.Companion.get(context);
function debugState() {
    let status = owner.status();
    let state = status == null ? null : status.getString('statusState');
    return state == null ? 'stopped' : String(state);
}
function devService() {
    let host = org.autojs.autojs.AutoJs.getInstance();
    let getters = host.getClass().getMethods();
    for (let i = 0; i < getters.length; i++) {
        if (String(getters[i].getName()).indexOf('getDevPluginService') === 0) return getters[i].invoke(host);
    }
    return null;
}
if (mode === 'status') {
    let svc = devService();
    console.log(marker + ' status debug=' + debugState() + ' server=' + svc.isServerSocketConnected());
} else if (mode === 'switch-off') {
    owner.disconnect();
    let deadline = Date.now() + 15000;
    while (debugState() !== 'stopped' && Date.now() < deadline) sleep(200);
    console.log(marker + ' status debug=' + debugState() + ' server=' + devService().isServerSocketConnected());
} else if (mode === 'server-start') {
    let svc = devService();
    let before = svc.isServerSocketConnected();
    if (!before) svc.enableLocalServer().subscribe(function () {}, function (e) { console.log(marker + ' server error ' + e); });
    let deadline = Date.now() + 10000;
    while (!svc.isServerSocketConnected() && Date.now() < deadline) sleep(200);
    console.log(marker + ' server before=' + before + ' listening=' + svc.isServerSocketConnected() + ' normally=' + svc.isServerSocketNormallyClosed());
} else if (mode.indexOf('server-stop:') === 0) {
    let svc = devService();
    svc.disconnectJsonSocketServer();
    svc.setServerSocketNormallyClosed(mode.substring(12) === 'true');
    console.log(marker + ' server stopped listening=' + svc.isServerSocketConnected());
} else if (mode === 'plugin-enable' || mode.indexOf('plugin-restore:') === 0) {
    let store = org.autojs.autojs.core.plugin.center.PluginEnableStore.INSTANCE;
    let prefs = context.getSharedPreferences('plugin_center_enable_state', 0);
    let key = 'key_$_enabled_plugin_$_' + plugin;
    if (mode === 'plugin-enable') {
        let prev = prefs.contains(key) ? String(prefs.getBoolean(key, false)) : 'none';
        store.setEnabled(context, plugin, true);
        console.log(marker + ' plugin prev=' + prev + ' enabled=' + store.isEnabled(context, plugin, false));
    } else {
        let prev = mode.substring(15);
        if (prev === 'none') prefs.edit().remove(key).commit();
        else store.setEnabled(context, plugin, prev === 'true');
        console.log(marker + ' plugin restored=' + prev);
    }
}
"""

STATUS = re.compile(MARKER + r' status debug=(\w+) server=(\w+)')
SERVER = re.compile(MARKER + r' server (?:before=(\w+) listening=(\w+) normally=(\w+)|stopped listening=(\w+)|error (.*))')
PLUGIN_LINE = re.compile(MARKER + r' plugin (?:prev=(\w+) enabled=(\w+)|restored=(\w+))')

# Device sample files (the integration tests set breakpoints by these line numbers). zh-CN: 设备样例文件.
DEVICE_SAMPLES = {
    'device-demo.js': [
        'var base = 40;',
        'function add(a, b) {',
        '    var sum = a + b;',
        '    return sum;',
        '}',
        'var result = add(base, 2);',
        "console.log('device demo ' + result);",
    ],
    'child-demo.js': [
        "var level = 'child';",
        'var depth = 2;',
        "var label = level + ' ' + depth;",
        'console.log(label);',
    ],
}


def adb(serial, *args, check=True, timeout=180, stdin=None):
    result = subprocess.run(['adb', '-s', serial, *args], capture_output=True, input=stdin, timeout=timeout)
    out = (result.stdout or b'').decode('utf-8', 'replace').replace('\r', '')
    if check and result.returncode != 0:
        err = (result.stderr or b'').decode('utf-8', 'replace')
        raise SystemExit(f"FAIL adb {' '.join(args[:2])}: {(out + err).strip()[-300:]}")
    return out


def shell(serial, command):
    return adb(serial, 'shell', command, check=False)


def report(ok, label, detail=''):
    print(f"{'PASS' if ok else 'FAIL'} {label}{(' | ' + detail) if detail else ''}", flush=True)
    return ok


def md5(path):
    return hashlib.md5(Path(path).read_bytes()).hexdigest()


def version_code(serial, package):
    match = re.search(r'versionCode=(\d+)', shell(serial, f'dumpsys package {package}'))
    return int(match.group(1)) if match else None


def bring_to_front(serial, package):
    out = shell(serial, f'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER {package}')
    lines = [line.strip() for line in out.splitlines() if '/' in line and ' ' not in line.strip()]
    if lines:
        shell(serial, f'am start -W -n {lines[-1]}')
    else:
        shell(serial, f'monkey -p {package} -c android.intent.category.LAUNCHER 1')
    time.sleep(2)


_DEBUGGABLE = {}


def host_debuggable(serial):
    """Whether run-as works for AutoJs6 (a debug build). zh-CN: AutoJs6 能否 run-as (debug 构建)."""
    if serial not in _DEBUGGABLE:
        _DEBUGGABLE[serial] = 'uid=' in shell(serial, f'run-as {HOST} id')
    return _DEBUGGABLE[serial]


def run_helper(serial, mode, pattern, timeout=40):
    script = HELPER_SCRIPT.replace('%MODE%', mode).replace('%MARKER%', MARKER).replace('%PLUGIN%', PLUGIN)
    if host_debuggable(serial):
        adb(serial, 'shell', f'run-as {HOST} sh -c "mkdir -p files && cat > {HELPER}"', stdin=script.encode(), check=False)
        script_path = f'/data/user/0/{HOST}/{HELPER}'
    else:
        # A released AutoJs6 is not debuggable: the script goes to shared storage, which AutoJs6 reads with its storage
        # permission; `restore` deletes the folder. zh-CN: 发布版 AutoJs6 不可调试: 脚本放到共享存储 (AutoJs6 凭存储权限读取), `restore` 删除该目录.
        shell(serial, f'mkdir -p {SAMPLES}')
        adb(serial, 'shell', f'cat > {SHARED_HELPER}', stdin=script.encode(), check=False)
        script_path = SHARED_HELPER
    adb(serial, 'logcat', '-c', check=False)
    shell(serial, f'am start -n {RUN_INTENT} -e path {script_path}')
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for line in adb(serial, 'logcat', '-d', check=False).splitlines():
            match = pattern.search(line)
            if match:
                return match
        time.sleep(0.5)
    return None


def backup(serial, package, folder):
    paths = [line[8:].strip() for line in shell(serial, f'pm path {package}').splitlines() if line.startswith('package:')]
    if not paths:
        return None
    if len(paths) > 1:
        raise SystemExit(f'FAIL backup {package}: split APKs are not supported ({len(paths)} parts)')
    target = folder / f'{package}.apk'
    adb(serial, 'pull', paths[0], str(target))
    return {'apk': str(target), 'md5': md5(target), 'versionCode': version_code(serial, package)}


def install(serial, apk):
    out = adb(serial, 'install', '-r', '-d', str(apk), check=False, timeout=300)
    return 'Success' in out, out.strip().splitlines()[-1][:120] if out.strip() else ''


def prepare(args):
    serial = args.serial
    state_file = Path(args.state)
    folder = state_file.parent / 'device-backup'
    folder.mkdir(parents=True, exist_ok=True)
    state = {'serial': serial, 'backups': {}, 'pluginInstalledBefore': version_code(serial, PLUGIN) is not None}
    state['backups'][HOST] = backup(serial, HOST, folder)
    report(state['backups'][HOST] is not None, 'backup AutoJs6', f"versionCode {state['backups'][HOST]['versionCode']} md5 {state['backups'][HOST]['md5'][:8]}")
    if args.node:
        state['backups'][NODE] = backup(serial, NODE, folder)
        node = state['backups'][NODE]
        report(True, 'backup Node.js runtime', f"versionCode {node['versionCode']} md5 {node['md5'][:8]}" if node else 'not installed')
    state_file.write_text(json.dumps(state, indent=2), encoding='utf-8')
    for label, apk in [('AutoJs6', args.host), ('3-Probe Debugger', args.plugin), ('Node.js runtime', args.node)]:
        if apk:
            ok, line = install(serial, apk)
            report(ok, f'install {label}', line)
            if not ok:
                return 1
    bring_to_front(serial, PLUGIN)
    bring_to_front(serial, HOST)
    time.sleep(4)
    enabled = run_helper(serial, 'plugin-enable', PLUGIN_LINE)
    state['pluginChoiceBefore'] = enabled.group(1) if enabled else None
    if not report(bool(enabled) and enabled.group(2) == 'true', 'plugin enabled in Plugin Center', f"choice before {state['pluginChoiceBefore']}"):
        state_file.write_text(json.dumps(state, indent=2), encoding='utf-8')
        return 1
    status = run_helper(serial, 'status', STATUS)
    state['debugBefore'] = status.group(1) if status else None
    started = run_helper(serial, 'server-start', SERVER)
    ok = bool(started) and not started.group(5) and started.group(2) == 'true'
    state['serverBefore'] = started.group(1) if started else None
    state['serverNormallyClosed'] = started.group(3) if started else None
    report(ok, 'server mode listening', f"was running {state['serverBefore']}, debug service {state['debugBefore']}")
    shell(serial, f'mkdir -p {SAMPLES}')
    tmp = state_file.parent / 'device-samples'
    tmp.mkdir(exist_ok=True)
    for name, lines in DEVICE_SAMPLES.items():
        (tmp / name).write_bytes(('\n'.join(lines) + '\n').encode('utf-8'))
        adb(serial, 'push', str(tmp / name), f'{SAMPLES}/{name}')
    report(True, 'device samples pushed', f'{len(DEVICE_SAMPLES)} file(s) in {SAMPLES}')
    state_file.write_text(json.dumps(state, indent=2), encoding='utf-8')
    return 0


def server(args):
    """Starts the server mode again (after AutoJs6 was reinstalled). zh-CN: 重新开启服务端模式 (重装 AutoJs6 之后)."""
    state = json.loads(Path(args.state).read_text(encoding='utf-8'))
    bring_to_front(state['serial'], HOST)
    started = run_helper(state['serial'], 'server-start', SERVER)
    return 0 if report(bool(started) and not started.group(5) and started.group(2) == 'true', 'server mode listening') else 1


def lan(args):
    """The key and the record id go into the state file only. zh-CN: 密钥与记录 id 只写进状态文件."""
    state_file = Path(args.state)
    state = json.loads(state_file.read_text(encoding='utf-8'))
    serial = state['serial']
    out = shell(serial, f'am broadcast -n {E2E_RECEIVER} -a {E2E_SETTINGS} --es scope lan --ez tokenMode false')
    state['lanSettings'] = True
    state_file.write_text(json.dumps(state, indent=2), encoding='utf-8')
    if not report('ok saved' in out, 'plugin settings: LAN listener, no token mode'):
        return 1
    bring_to_front(serial, HOST)
    status = run_helper(serial, 'switch-off', STATUS)
    if not report(bool(status) and status.group(1) == 'stopped', 'debug service off (opens on the LAN next time)'):
        return 1
    out = shell(serial, f'am broadcast -n {E2E_RECEIVER} -a {E2E_PAIR} --es from {args.computer} --es clientId probe-vscode-itest')
    match = re.search(r'ok record=(\S+) key=([0-9a-f]{64})', out)
    if not report(bool(match), 'paired record stored without the phone', f'for {args.computer}' if match else 'no record'):
        return 1
    state['pairingRecord'] = match.group(1)
    state['pairingKey'] = match.group(2)
    state_file.write_text(json.dumps(state, indent=2), encoding='utf-8')
    return 0


def token(args):
    """The token itself stays on the phone. zh-CN: 令牌本身留在手机上."""
    state = json.loads(Path(args.state).read_text(encoding='utf-8'))
    serial = state['serial']
    on = args.mode == 'on'
    out = shell(serial, f'am broadcast -n {E2E_RECEIVER} -a {E2E_SETTINGS} --es scope lan --ez tokenMode {str(on).lower()}')
    if not report(f'tokenMode={str(on).lower()}' in out, f"plugin settings: LAN listener, token mode {args.mode}"):
        return 1
    bring_to_front(serial, HOST)
    status = run_helper(serial, 'switch-off', STATUS)
    return 0 if report(bool(status) and status.group(1) == 'stopped', 'debug service off (the next open uses it)') else 1


def restore(args):
    state_file = Path(args.state)
    state = json.loads(state_file.read_text(encoding='utf-8'))
    serial = state['serial']
    failures = 0
    for line in adb(serial, 'forward', '--list', check=False).splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[0] == serial and parts[2] in ('tcp:7347', 'tcp:8347', 'tcp:8348'):
            adb(serial, 'forward', '--remove', parts[1], check=False)
    bring_to_front(serial, HOST)
    if state.get('debugBefore') == 'stopped':
        status = run_helper(serial, 'switch-off', STATUS)
        failures += not report(bool(status) and status.group(1) == 'stopped', 'debug service back off', status.group(0).split(' ', 1)[1] if status else 'no answer')
    if state.get('serverBefore') == 'false':
        stopped = run_helper(serial, f"server-stop:{state.get('serverNormallyClosed') or 'true'}", SERVER)
        failures += not report(bool(stopped) and stopped.group(4) == 'false', 'server mode back off')
    if state.get('pairingRecord') and version_code(serial, PLUGIN) is not None:
        out = shell(serial, f"am broadcast -n {E2E_RECEIVER} -a {E2E_REVOKE} --es record {state['pairingRecord']}")
        failures += not report('ok revoked' in out, 'paired record of the run revoked')
    if state.get('lanSettings') and version_code(serial, PLUGIN) is not None:
        out = shell(serial, f'am broadcast -n {E2E_RECEIVER} -a {E2E_SETTINGS} --es scope loopback --ez tokenMode false')
        failures += not report('ok saved' in out, 'plugin settings back to loopback')
    if state.get('pluginChoiceBefore'):
        restored = run_helper(serial, f"plugin-restore:{state['pluginChoiceBefore']}", PLUGIN_LINE)
        failures += not report(bool(restored), 'Plugin Center choice restored', state['pluginChoiceBefore'])
    adb(serial, 'shell', f'run-as {HOST} rm -f {HELPER}', check=False)
    if not state.get('pluginInstalledBefore'):
        out = adb(serial, 'uninstall', PLUGIN, check=False)
        failures += not report('Success' in out, 'uninstall 3-Probe Debugger')
    check = state_file.parent / 'device-backup' / 'check.apk'

    def installed_md5(package):
        paths = [l[8:].strip() for l in shell(serial, f'pm path {package}').splitlines() if l.startswith('package:')]
        if not paths:
            return None
        adb(serial, 'pull', paths[0], str(check))
        value = md5(check)
        check.unlink()
        return value

    for package, info in state.get('backups', {}).items():
        if not info:
            continue
        # A package the run did not replace (no --host / --node) stays as it is: reinstalling it would only change its
        # update time. zh-CN: 本次没有替换的包 (未给 --host / --node) 保持原样: 重装只会改变它的更新时间.
        if installed_md5(package) == info['md5']:
            report(True, f'{package} unchanged', f"md5 {info['md5'][:8]}, not reinstalled")
            continue
        ok, line = install(serial, info['apk'])
        same = ok and installed_md5(package) == info['md5']
        failures += not report(same, f'reinstall {package}', f"md5 {info['md5'][:8]} {'matches' if same else 'differs'}")
    shell(serial, f'rm -rf {SAMPLES}')
    report(True, 'device samples removed', SAMPLES)
    return 1 if failures else 0


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('prepare')
    p.add_argument('--serial', required=True)
    p.add_argument('--state', required=True)
    p.add_argument('--host')
    p.add_argument('--plugin')
    p.add_argument('--node')
    v = sub.add_parser('server')
    v.add_argument('--state', required=True)
    n = sub.add_parser('lan')
    n.add_argument('--state', required=True)
    n.add_argument('--computer', required=True)
    t = sub.add_parser('token')
    t.add_argument('--state', required=True)
    t.add_argument('mode', choices=['on', 'off'])
    r = sub.add_parser('restore')
    r.add_argument('--state', required=True)
    args = parser.parse_args()
    return {'prepare': prepare, 'server': server, 'lan': lan, 'token': token, 'restore': restore}[args.command](args)


if __name__ == '__main__':
    sys.exit(main())
