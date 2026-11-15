/**
 * Project launches (roadmap P5.3, decision T156): the project is saved to the device with the usual `save_project`
 * flow, which AutoJs6 does not acknowledge, so the extension waits until the device copy matches the local files
 * (size and md5 from `fs.list { hash: true }`) before it launches the device copy.
 * zh-CN: 项目启动 (路线图 P5.3, 决策 T156): 项目按现有 `save_project` 流程保存到设备, AutoJs6 对此没有应答, 所以扩展等设备副本与本地文件一致
 * (大小与 `fs.list { hash: true }` 给出的 md5) 后再启动设备副本.
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

import * as path from 'path';
import { Device, DeviceError, Devices } from './device';
import { FileFilter } from './diff';
import { t } from './i18n';
import { logDebug } from './logger';
import { joinRemotePath, RemoteRoots } from './protocol';
import { listLocalFiles, listRemoteFiles, md5File } from './pullCore';

export interface ProjectSyncResult {
    /** The device directory of the project copy. zh-CN: 设备上项目副本的目录. */
    remoteDir: string;
    /** Local files compared. zh-CN: 比较过的本地文件数. */
    files: number;
}

export interface ProjectSyncOptions {
    timeoutMs?: number;
    intervalMs?: number;
    /** Sends the project; defaults to `devices.sendProjectCommand(..., 'save_project', [device])`. zh-CN: 发送项目. */
    send?: () => Promise<unknown>;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The device directory `save_project` writes [localDir] to: `<workingDir>/<folder name>`. zh-CN: `save_project` 写入的设备目录. */
export async function remoteProjectDir(device: Device, localDir: string): Promise<string> {
    const roots = await device.request<RemoteRoots>('fs.roots', {});
    return joinRemotePath(roots.workingDir, path.basename(localDir));
}

/**
 * Saves [localDir] to [device] and waits for the copy. Throws `DeviceError` when the device does not catch up within
 * the timeout (30 s by default).
 * zh-CN: 把 [localDir] 保存到 [device] 并等待副本完成. 超时 (默认 30 s) 仍未一致时抛出 `DeviceError`.
 */
export async function syncProjectForDebug(devices: Devices, device: Device, localDir: string, filter: FileFilter | null, options: ProjectSyncOptions = {}): Promise<ProjectSyncResult> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const intervalMs = options.intervalMs ?? 400;
    const remoteDir = await remoteProjectDir(device, localDir);
    const local = await listLocalFiles(localDir, filter);
    const expected = new Map<string, { size: number; md5: string }>();
    for (const [ relativePath, info ] of local) {
        expected.set(relativePath, { size: info.size, md5: await md5File(info.path) });
    }
    await (options.send ? options.send() : devices.sendProjectCommand(localDir, 'save_project', [ device ]));
    const started = Date.now();
    let pending = expected.size;
    for (;;) {
        try {
            const remote = await listRemoteFiles(device, remoteDir, localDir, filter);
            pending = 0;
            for (const [ relativePath, want ] of expected) {
                const have = remote.get(relativePath);
                if (!have || have.size !== want.size || (have.md5 && have.md5.toLowerCase() !== want.md5)) {
                    pending += 1;
                }
            }
            if (pending === 0) {
                logDebug(`project ${localDir} matches its copy ${remoteDir} on ${device} after ${Date.now() - started} ms (${expected.size} files)`);
                return { remoteDir, files: expected.size };
            }
        } catch (e) {
            // The directory may not exist yet right after the first save. zh-CN: 首次保存后目录可能尚未出现.
            logDebug(`project copy not readable yet: ${(e as Error).message}`);
        }
        if (Date.now() - started > timeoutMs) {
            throw new DeviceError(t('The copy of project {0} on {1} did not finish within {2} s ({3} of {4} files differ)', path.basename(localDir), device.name, Math.round(timeoutMs / 1000), pending, expected.size), device);
        }
        if (!device.isConnected) {
            throw new DeviceError(t('Device not connected ({0})', String(device)), device);
        }
        await sleep(intervalMs);
    }
}
