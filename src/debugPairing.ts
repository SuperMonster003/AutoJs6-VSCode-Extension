/**
 * Pairing keys of 3-Probe Debugger (roadmap Q122 B, decision T144), the parts without `vscode`: a phone that the
 * person allowed and remembered hands out a key in the custom event `autojs6.pairingKey`; the extension keeps it in
 * VS Code's secret storage per phone and brings it back in every later `launch` / `attach` to that phone, so the phone
 * no longer asks, whatever address the computer has. The key never goes into launch.json, settings or logs.
 * zh-CN: 3-Probe Debugger 的配对密钥 (路线图 Q122 B, 决策 T144) 中不依赖 `vscode` 的部分: 用户在手机上 "允许并记住" 后, 手机经自定义事件
 * `autojs6.pairingKey` 下发密钥; 扩展按手机把它存进 VS Code 的机密存储, 之后对这台手机的每个 `launch` / `attach` 都带回它, 手机不再询问,
 * 电脑换了地址也一样. 密钥从不写进 launch.json, 设置或日志.
 */

export const PAIRING_KEY_EVENT = 'autojs6.pairingKey';
export const PAIRING_KEY_ARGUMENT = 'pairingKey';
export const SAVES_PAIRING_KEY_ARGUMENT = 'savesPairingKey';
const SECRET_PREFIX = 'autojs6.debug.pairingKey/';

/** What 3-Probe Debugger asks of the client. zh-CN: 3-Probe Debugger 要求客户端做的事. */
export type PairingKeyAction =
    | { action: 'store'; key: string; deviceName?: string }
    | { action: 'forget' };

/**
 * The phone a key belongs to: the device id of the development connection when there is one (it stays the same across
 * addresses), else the address of a configuration with `host` and `port`.
 * zh-CN: 密钥所属的手机: 有开发连接时用其设备 id (不随地址变化), 否则用带 `host` 与 `port` 的配置里的地址.
 */
export function pairingIdentity(deviceId: string | undefined, host: string | undefined): string | undefined {
    if (deviceId) {
        return `device:${deviceId}`;
    }
    return host ? `address:${host.toLowerCase()}` : undefined;
}

export function pairingSecretName(identity: string): string {
    return SECRET_PREFIX + identity;
}

/** Reads the body of an `autojs6.pairingKey` event; null for anything malformed. zh-CN: 读取事件体; 格式不对时为 null. */
export function readPairingKeyEvent(body: any): PairingKeyAction | null {
    if (!body || typeof body !== 'object') {
        return null;
    }
    if (body.action === 'forget') {
        return { action: 'forget' };
    }
    if (body.action === 'store' && typeof body.key === 'string' && /^[0-9a-f]{16,256}$/i.test(body.key)) {
        const deviceName = typeof body.deviceName === 'string' ? body.deviceName.slice(0, 200) : undefined;
        return { action: 'store', key: body.key, deviceName };
    }
    return null;
}

/**
 * Adds the pairing arguments to a `launch` / `attach` request: `savesPairingKey: true` always (this extension keeps the
 * key itself, so 3-Probe Debugger prints no copy of it), and [key] when there is one and the configuration has neither
 * its own `pairingKey` nor a `token` (token mode does not look at keys). Returns whether a key was added.
 * zh-CN: 给 `launch` / `attach` 请求补上配对参数: 总是带 `savesPairingKey: true` (本扩展自己保存密钥, 3-Probe Debugger 不再打印可抄写的密钥);
 * 有 [key] 且配置里既没有自己的 `pairingKey` 也没有 `token` (令牌模式不看密钥) 时带上 [key]. 返回是否带上了密钥.
 */
export function addPairingArguments(message: any, key: string | undefined): boolean {
    if (!message || message.type !== 'request' || (message.command !== 'launch' && message.command !== 'attach')) {
        return false;
    }
    const args = message.arguments && typeof message.arguments === 'object' ? message.arguments : (message.arguments = {});
    args[SAVES_PAIRING_KEY_ARGUMENT] = true;
    if (!key || typeof args[PAIRING_KEY_ARGUMENT] === 'string' || typeof args.token === 'string') {
        return false;
    }
    args[PAIRING_KEY_ARGUMENT] = key;
    return true;
}

/** An entry of the list of saved keys (no key in it). zh-CN: 已保存密钥列表的一项 (不含密钥本身). */
export interface PairingKeyEntry {
    identity: string;
    deviceName: string;
    savedAt: number;
}

export function upsertPairingEntry(entries: PairingKeyEntry[], entry: PairingKeyEntry): PairingKeyEntry[] {
    return [ ...entries.filter(e => e.identity !== entry.identity), entry ].sort((a, b) => b.savedAt - a.savedAt);
}

export function removePairingEntry(entries: PairingKeyEntry[], identity: string): PairingKeyEntry[] {
    return entries.filter(e => e.identity !== identity);
}
