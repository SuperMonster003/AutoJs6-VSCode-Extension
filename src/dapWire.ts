/**
 * Base protocol of the Debug Adapter Protocol (DAP): `Content-Length` framed UTF-8 JSON messages, as spoken on the
 * TCP port of 3-Probe Debugger (roadmap P5.2).
 * zh-CN: 调试适配器协议 (DAP) 的基础协议: 以 `Content-Length` 分帧的 UTF-8 JSON 消息, 即 3-Probe Debugger 的 TCP 端口所用的格式 (路线图 P5.2).
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试.
 */

/** The body limit of 3-Probe Debugger (16 MiB); the limit itself is accepted. zh-CN: 3-Probe Debugger 的消息体上限 (16 MiB), 恰好等于上限时接受. */
export const MAX_DAP_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Header lines are short; a longer header means the stream is not DAP. zh-CN: 头部很短, 过长的头部说明数据流不是 DAP. */
const MAX_HEADER_BYTES = 16 * 1024;

const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');

/** A DAP message (request, response or event) as a plain object. zh-CN: 以普通对象表示的 DAP 消息 (请求, 应答或事件). */
export interface DapMessage {
    seq?: number;
    type: string;
    [key: string]: any;
}

export class DapWireError extends Error {
}

/** Frames one message: `Content-Length: <bytes>\r\n\r\n<json>`. zh-CN: 为一条消息分帧. */
export function encodeDapMessage(message: object): Buffer {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    if (body.length > MAX_DAP_MESSAGE_BYTES) {
        throw new DapWireError(`DAP message of ${body.length} bytes exceeds ${MAX_DAP_MESSAGE_BYTES} bytes`);
    }
    return Buffer.concat([ Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body ]);
}

/**
 * Incremental reader of framed messages. `push` returns the complete messages found so far and throws `DapWireError`
 * when the stream cannot be DAP (bad header, oversized body, body that is not a JSON object).
 * zh-CN: 分帧消息的增量读取器. `push` 返回目前已完整的消息; 数据流不可能是 DAP 时 (头部错误, 消息体过大, 消息体不是 JSON 对象) 抛出 `DapWireError`.
 */
export class DapReader {
    private buffer: Buffer = Buffer.alloc(0);
    private bodyLength = -1;

    push(chunk: Buffer): DapMessage[] {
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([ this.buffer, chunk ]);
        const messages: DapMessage[] = [];
        for (;;) {
            if (this.bodyLength < 0) {
                const end = this.buffer.indexOf(HEADER_END);
                if (end < 0) {
                    if (this.buffer.length > MAX_HEADER_BYTES) {
                        throw new DapWireError('DAP header too long');
                    }
                    break;
                }
                this.bodyLength = DapReader.parseHeader(this.buffer.subarray(0, end).toString('ascii'));
                this.buffer = this.buffer.subarray(end + HEADER_END.length);
            }
            if (this.buffer.length < this.bodyLength) {
                break;
            }
            const body = this.buffer.subarray(0, this.bodyLength);
            this.buffer = this.buffer.subarray(this.bodyLength);
            this.bodyLength = -1;
            messages.push(parseDapBody(body.toString('utf8')));
        }
        return messages;
    }

    private static parseHeader(header: string): number {
        let length = -1;
        for (const line of header.split('\r\n')) {
            const colon = line.indexOf(':');
            if (colon <= 0) {
                throw new DapWireError(`malformed DAP header line "${line.slice(0, 64)}"`);
            }
            if (line.slice(0, colon).trim().toLowerCase() !== 'content-length') {
                continue;
            }
            const value = line.slice(colon + 1).trim();
            if (!/^\d+$/.test(value) || length >= 0) {
                throw new DapWireError('invalid Content-Length');
            }
            length = Number(value);
        }
        if (length < 0) {
            throw new DapWireError('missing Content-Length');
        }
        if (length > MAX_DAP_MESSAGE_BYTES) {
            throw new DapWireError(`DAP message of ${length} bytes exceeds ${MAX_DAP_MESSAGE_BYTES} bytes`);
        }
        return length;
    }
}

/** Parses the text of one DAP message (also the payload of a tunnel frame). zh-CN: 解析一条 DAP 消息的文本 (也用于隧道帧的负载). */
export function parseDapBody(text: string): DapMessage {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (e) {
        throw new DapWireError('DAP body is not JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as DapMessage).type !== 'string') {
        throw new DapWireError('DAP body is not a message object');
    }
    return value as DapMessage;
}

/**
 * A short description of a message for logs: kind, command or event, sequence numbers and size, never arguments or
 * bodies (they may hold script sources, evaluated expressions, variable values or tokens).
 * zh-CN: 供日志使用的消息简述: 种类, 命令或事件, 序号与大小, 从不包含参数或消息体 (可能含脚本源码, 被求值的表达式, 变量值或令牌).
 */
export function describeDapMessage(message: DapMessage, bytes?: number): string {
    const what = message.type === 'event' ? message.event : message.command;
    const parts = [ message.type, String(what ?? '?'), `seq ${message.seq ?? '?'}` ];
    if (message.type === 'response') {
        parts.push(`request_seq ${message.request_seq ?? '?'}`, message.success ? 'ok' : `failed ${String(message.message ?? '')}`.slice(0, 80));
    }
    if (bytes !== undefined) {
        parts.push(`${bytes} bytes`);
    }
    return parts.join(' | ');
}
