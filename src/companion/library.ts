/*
 * The autojs6-companion library (the `inspect`, `deploy` and `build` of the companion pack command line, companion
 * roadmap P9.2) inside the extension. It is bundled into `dist/extension.js` (companion roadmap Q41 A, T47) and loaded
 * on first use, so activating the extension costs nothing. It needs the global `fetch` of Node.js 18 (VS Code 1.82 or
 * newer) to read the official plugin index; on older VS Code the commands work without the index (`hasFetch`).
 * zh-CN: 扩展内的 autojs6-companion 库 (伴生包命令行的 inspect / deploy / build, 伴生包路线图 P9.2). 它被打进
 * `dist/extension.js` (伴生包路线图 Q41 A, T47), 首次使用时才加载, 不增加激活开销. 读取官方插件索引需要 Node.js 18 的全局
 * `fetch` (VS Code 1.82 或更高); 更早的 VS Code 上命令在不读索引的前提下照常可用 (`hasFetch`).
 */

import type * as Companion from 'autojs6-companion';

export type CompanionLibrary = typeof Companion;

let loading: Promise<CompanionLibrary> | null = null;

/** The library, loaded once. zh-CN: 库 (只加载一次). */
export function loadCompanion(): Promise<CompanionLibrary> {
    if (!loading) {
        loading = import('autojs6-companion');
        loading.catch(() => {
            loading = null;
        });
    }
    return loading;
}

/** Whether this extension host can read the official index (global fetch). zh-CN: 当前扩展宿主能否读取官方索引 (全局 fetch). */
export function hasFetch(): boolean {
    return typeof (globalThis as { fetch?: unknown }).fetch === 'function';
}

export interface EnvironmentOptions {
    /** The adb executable the extension uses, or `adb` for the one on PATH. zh-CN: 扩展使用的 adb, `adb` 表示 PATH 中的. */
    adb?: string;
    onEvent?: (event: Companion.CompanionEvent) => void;
    progress?: (serial: string, line: string) => void;
}

/**
 * The environment of `deploy` and `build`, as the command line makes it, with the adb of the extension
 * (`autojs6.adb.path`, the bundled one, the Android SDK, PATH).
 * zh-CN: deploy 与 build 的环境 (与命令行相同), adb 用扩展自己的 (`autojs6.adb.path`, 自带的, Android SDK, PATH).
 */
export function companionEnvironment(lib: CompanionLibrary, options: EnvironmentOptions): Companion.CompanionEnvironment {
    return lib.companionEnvironment({
        adb: options.adb && options.adb !== 'adb' ? options.adb : undefined,
        onEvent: options.onEvent,
        progress: options.progress,
    });
}
