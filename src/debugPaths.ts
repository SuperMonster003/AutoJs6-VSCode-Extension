/**
 * Device files in the editor (decision T156): VS Code names the source of a document of the remote file system
 * `autojs6fs://<device>/<path>` in DAP messages, percent-encoded. The forwarding adapter turns such a source of the
 * session's device into its device path before 3-Probe Debugger sees it, and turns device paths that come back
 * unmapped into the same URI, so breakpoints and frames of device files land in the device file's editor. Nothing
 * else in a message changes.
 * zh-CN: 编辑器里的设备文件 (决策 T156): VS Code 在 DAP 消息里把远程文件系统文档的源写成百分号编码的 `autojs6fs://<设备>/<路径>`.
 * 转发适配器在 3-Probe Debugger 看到之前把会话所属设备的这类源换成设备路径, 并把未被换算回来的设备路径换成同样的 URI, 使设备文件的断点与栈帧落在
 * 设备文件的编辑器里. 消息的其他部分不变.
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

import { deviceFileUri, parseDeviceFileUri } from './debugConfig';

export interface DevicePathRewriter {
    /** Client -> adapter. zh-CN: 客户端 -> 适配器. */
    toAdapter(message: any): void;
    /** Adapter -> client. zh-CN: 适配器 -> 客户端. */
    toClient(message: any): void;
}

/** Visits every DAP `Source` object (`source` properties and `sources` lists) below [value]. zh-CN: 访问 [value] 之下的每个 DAP `Source` 对象. */
export function forEachSource(value: any, visit: (source: { path?: string; [key: string]: any }) => void, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12) {
        return;
    }
    if (Array.isArray(value)) {
        value.forEach(item => forEachSource(item, visit, depth + 1));
        return;
    }
    for (const [ key, child ] of Object.entries(value)) {
        if (key === 'source' && child && typeof child === 'object' && !Array.isArray(child)) {
            visit(child as any);
            forEachSource(child, visit, depth + 1);
        } else if (key === 'sources' && Array.isArray(child)) {
            child.forEach((item) => {
                if (item && typeof item === 'object') {
                    visit(item);
                    forEachSource(item, visit, depth + 1);
                }
            });
        } else if (child && typeof child === 'object') {
            forEachSource(child, visit, depth + 1);
        }
    }
}

/**
 * The rewriter of the device [deviceId]. [isLocalPath] tells paths of this computer apart from device paths on a
 * POSIX computer (a device path never is a local path on Windows).
 * zh-CN: 设备 [deviceId] 的换算器. [isLocalPath] 在 POSIX 电脑上区分本机路径与设备路径 (在 Windows 上设备路径不可能是本机路径).
 */
export function devicePathRewriter(deviceId: string, isLocalPath: (p: string) => boolean): DevicePathRewriter {
    return {
        toAdapter(message: any) {
            if (!message || message.type !== 'request') {
                return;
            }
            forEachSource(message.arguments, (source) => {
                if (typeof source.path !== 'string') {
                    return;
                }
                const remote = parseDeviceFileUri(source.path);
                if (remote && remote.deviceId === deviceId) {
                    source.path = remote.path;
                }
            });
        },
        toClient(message: any) {
            if (!message || (message.type !== 'response' && message.type !== 'event')) {
                return;
            }
            forEachSource(message.body, (source) => {
                if (typeof source.path !== 'string' || !source.path.startsWith('/') || source.path.startsWith('//')) {
                    return;
                }
                if (typeof source.sourceReference === 'number' && source.sourceReference > 0) {
                    return;
                }
                if (isLocalPath(source.path)) {
                    return;
                }
                source.path = deviceFileUri(deviceId, source.path);
            });
        },
    };
}
