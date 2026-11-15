/**
 * DAP tunnel frames on the development connection (AutoJs6 `docs/dev/debug-adapter-protocol-v1.md`, "Development
 * Connection Tunnel"; roadmap P2.4 / P5.2, decision D11): `{"type": "dap", "data": {"kind": "open" | "message" |
 * "close", ...}}`. Between the editor and AutoJs6 a `message` frame carries one whole DAP message of at most 16 MiB of
 * UTF-8; AutoJs6 itself cuts it into 64 KiB parts for 3-Probe Debugger and joins the parts coming back (Q103), so the
 * editor never splits.
 * zh-CN: 开发连接上的 DAP 隧道帧 (AutoJs6 协议文档 "Development Connection Tunnel"; 路线图 P2.4 / P5.2, 决策 D11). 编辑器与
 * AutoJs6 之间一个 `message` 帧承载一条完整的 DAP 消息, 至多 16 MiB UTF-8; 64 KiB 的切分与拼接由 AutoJs6 在它与 3-Probe Debugger 之间
 * 完成 (Q103), 编辑器不切分.
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

import { DapMessage, MAX_DAP_MESSAGE_BYTES, parseDapBody } from './dapWire';

export const DAP_MESSAGE_TYPE = 'dap';

export type TunnelKind = 'open' | 'message' | 'close';

export interface TunnelFrameData {
    kind: TunnelKind | string;
    clientName?: string;
    payload?: string;
    errorCode?: string;
    errorMessage?: string;
}

/** The UTF-8 size of a client name in an `open` frame (`MAX_CLIENT_NAME_BYTES`). zh-CN: open 帧中客户端名称的 UTF-8 大小上限. */
export const MAX_TUNNEL_CLIENT_NAME_BYTES = 256;

/** Close codes of AutoJs6 and 3-Probe Debugger. zh-CN: AutoJs6 与 3-Probe Debugger 的关闭码. */
export const TUNNEL_CLOSE = {
    NOT_RUNNING: 'not_running',
    NOT_OPEN: 'not_open',
    MESSAGE_TOO_LARGE: 'message_too_large',
    INVALID_FRAME: 'invalid_frame',
    NOT_SUPPORTED: 'not_supported',
    HANDSHAKE_REQUIRED: 'handshake_required',
    INTERNAL: 'internal',
    TOO_MANY_SESSIONS: 'too_many_sessions',
    HOST_DIED: 'host_died',
    HOST_SHUTDOWN: 'host_shutdown',
} as const;

export class TunnelFrameError extends Error {
}

/** Cuts [text] to at most [maxBytes] of UTF-8 without splitting a character. zh-CN: 把 [text] 截到至多 [maxBytes] 字节 UTF-8, 不拆字符. */
export function truncateUtf8(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
        return text;
    }
    let bytes = 0;
    let end = 0;
    for (const ch of text) {
        const size = Buffer.byteLength(ch, 'utf8');
        if (bytes + size > maxBytes) {
            break;
        }
        bytes += size;
        end += ch.length;
    }
    return text.slice(0, end);
}

export function openFrame(clientName?: string): TunnelFrameData {
    const name = clientName?.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return name ? { kind: 'open', clientName: truncateUtf8(name, MAX_TUNNEL_CLIENT_NAME_BYTES) } : { kind: 'open' };
}

/** One whole DAP message; throws `TunnelFrameError` above 16 MiB of UTF-8. zh-CN: 一条完整 DAP 消息; 超过 16 MiB UTF-8 时抛出. */
export function messageFrame(message: object): TunnelFrameData {
    const payload = JSON.stringify(message);
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes > MAX_DAP_MESSAGE_BYTES) {
        throw new TunnelFrameError(`DAP message of ${bytes} bytes exceeds ${MAX_DAP_MESSAGE_BYTES} bytes`);
    }
    return { kind: 'message', payload };
}

export function closeFrame(): TunnelFrameData {
    return { kind: 'close' };
}

export type IncomingTunnelFrame =
    | { kind: 'message'; message: DapMessage; bytes: number }
    | { kind: 'close'; errorCode?: string; errorMessage?: string }
    | { kind: 'ignored'; reason: string };

/**
 * Reads the `data` of a `dap` frame from AutoJs6. A `message` whose payload is not a DAP message, or above 16 MiB,
 * throws `TunnelFrameError`; unknown kinds (and `open`, which AutoJs6 never sends) are ignored.
 * zh-CN: 读取 AutoJs6 发来的 `dap` 帧的 `data`. 负载不是 DAP 消息或超过 16 MiB 的 `message` 抛出 `TunnelFrameError`; 未知种类 (以及 AutoJs6
 * 从不发送的 `open`) 忽略.
 */
export function readTunnelFrame(data: unknown): IncomingTunnelFrame {
    if (!data || typeof data !== 'object') {
        return { kind: 'ignored', reason: 'frame without data' };
    }
    const frame = data as TunnelFrameData;
    switch (frame.kind) {
        case 'message': {
            if (typeof frame.payload !== 'string') {
                throw new TunnelFrameError('a message frame needs a payload');
            }
            const bytes = Buffer.byteLength(frame.payload, 'utf8');
            if (bytes > MAX_DAP_MESSAGE_BYTES) {
                throw new TunnelFrameError(`DAP message of ${bytes} bytes exceeds ${MAX_DAP_MESSAGE_BYTES} bytes`);
            }
            try {
                return { kind: 'message', message: parseDapBody(frame.payload), bytes };
            } catch (e) {
                throw new TunnelFrameError((e as Error).message);
            }
        }
        case 'close':
            return {
                kind: 'close',
                errorCode: typeof frame.errorCode === 'string' && frame.errorCode ? frame.errorCode : undefined,
                errorMessage: typeof frame.errorMessage === 'string' && frame.errorMessage ? frame.errorMessage : undefined,
            };
        default:
            return { kind: 'ignored', reason: `unknown kind "${String(frame.kind)}"` };
    }
}

/** The tunnel frame without its payload, for logs. zh-CN: 去掉负载的隧道帧, 供日志使用. */
export function describeTunnelFrame(data: TunnelFrameData): string {
    const parts = [ `dap ${data.kind}` ];
    if (typeof data.payload === 'string') {
        parts.push(`${Buffer.byteLength(data.payload, 'utf8')} bytes`);
    }
    if (data.errorCode) {
        parts.push(data.errorCode);
    }
    return parts.join(' | ');
}
