/**
 * The inline debug adapter of the extension (decision T153): it only forwards DAP messages between VS Code and the DAP
 * server of 3-Probe Debugger, over a TCP socket (`adb forward`, LAN) or the tunnel of the development connection. The
 * only change on the way is the device file path of decision T156 (`debugPaths.ts`). 3-Probe Debugger is the debug
 * adapter; nothing here interprets requests.
 * zh-CN: 扩展的内联调试适配器 (决策 T153): 只在 VS Code 与 3-Probe Debugger 的 DAP 服务端之间转发 DAP 消息, 经 TCP 套接字 (`adb forward`, 局域网)
 * 或开发连接的隧道. 途中唯一的改动是决策 T156 的设备文件路径 (`debugPaths.ts`). 调试适配器是 3-Probe Debugger, 这里不解释任何请求.
 *
 * This module must stay free of `vscode` imports so it can be unit-tested with plain Node.js; the class fits the
 * `vscode.DebugAdapter` interface structurally.
 * zh-CN: 本模块不得依赖 `vscode`, 以便使用纯 Node.js 进行单元测试; 该类在结构上符合 `vscode.DebugAdapter` 接口.
 */

import * as events from 'events';
import * as net from 'net';
import { DapMessage, DapReader, DapWireError, describeDapMessage, encodeDapMessage } from './dapWire';
import { DevicePathRewriter } from './debugPaths';
import { closeFrame, DAP_MESSAGE_TYPE, describeTunnelFrame, messageFrame, openFrame, readTunnelFrame, TunnelFrameData, TunnelFrameError, TUNNEL_CLOSE } from './debugTunnel';
import { t } from './i18n';

/** A connection that carries DAP messages. zh-CN: 承载 DAP 消息的连接. */
export interface DapTransport {
    /** Sends one message; throws when it cannot be sent (too large, closed). zh-CN: 发送一条消息; 无法发送 (过大, 已关闭) 时抛出. */
    send(message: DapMessage): void;
    onMessage(listener: (message: DapMessage, bytes: number) => void): void;
    /** Called once when the connection is gone; [reason] is empty for a close this side asked for. zh-CN: 连接结束时调用一次; 本端主动关闭时 [reason] 为空. */
    onClose(listener: (reason: string) => void): void;
    close(): void;
    readonly isClosed: boolean;
    /** For logs. zh-CN: 供日志使用. */
    readonly description: string;
}

abstract class BaseTransport implements DapTransport {
    protected readonly emitter = new events.EventEmitter();
    private closed = false;

    abstract readonly description: string;

    abstract send(message: DapMessage): void;

    protected abstract shutdown(): void;

    get isClosed(): boolean {
        return this.closed;
    }

    onMessage(listener: (message: DapMessage, bytes: number) => void) {
        this.emitter.on('message', listener);
    }

    onClose(listener: (reason: string) => void) {
        this.emitter.on('close', listener);
    }

    protected deliver(message: DapMessage, bytes: number) {
        if (!this.closed) {
            this.emitter.emit('message', message, bytes);
        }
    }

    protected finish(reason: string) {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.emitter.emit('close', reason);
        this.emitter.removeAllListeners();
    }

    close() {
        if (this.closed) {
            return;
        }
        this.shutdown();
        this.finish('');
    }
}

/** DAP over a connected TCP socket. zh-CN: 经已连接的 TCP 套接字传输 DAP. */
export class TcpTransport extends BaseTransport {
    private readonly reader = new DapReader();

    constructor(private readonly socket: net.Socket, readonly description: string) {
        super();
        socket.setNoDelay(true);
        socket.on('data', (chunk: Buffer) => {
            let messages: DapMessage[];
            try {
                messages = this.reader.push(chunk);
            } catch (e) {
                this.socket.destroy();
                this.finish(e instanceof DapWireError ? e.message : String(e));
                return;
            }
            messages.forEach(m => this.deliver(m, -1));
        });
        socket.on('error', (e: Error) => this.finish(e.message));
        socket.on('close', () => this.finish(t('the connection closed')));
    }

    send(message: DapMessage) {
        if (this.isClosed || this.socket.destroyed) {
            throw new Error(t('the connection closed'));
        }
        this.socket.write(encodeDapMessage(message));
    }

    protected shutdown() {
        this.socket.end();
        setTimeout(() => this.socket.destroy(), 1_000).unref();
    }
}

/** Connects a TCP socket within [timeoutMs]. zh-CN: 在 [timeoutMs] 内建立 TCP 连接. */
export function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(t('no answer from {0}:{1} within {2} ms', host, port, timeoutMs)));
        }, timeoutMs);
        socket.once('connect', () => {
            clearTimeout(timer);
            socket.removeAllListeners('error');
            resolve(socket);
        });
        socket.once('error', (e: Error) => {
            clearTimeout(timer);
            socket.destroy();
            reject(e);
        });
    });
}

/** A local TCP pipe (see [startTcpPipe]). zh-CN: 本机 TCP 管道 (见 [startTcpPipe]). */
export interface TcpPipe {
    readonly port: number;
    close(): void;
}

/**
 * Listens on 127.0.0.1 (a free port) and pipes every connection to [host]:[port], e.g. the Node.js Inspector relay of
 * 3-Probe Debugger on a LAN address. js-debug then talks to 127.0.0.1 as over ADB: the extension host of VS Code sends
 * HTTP requests through the proxy of `HTTP_PROXY` / `http.proxy` unless the address is excluded, and such a proxy
 * usually cannot reach LAN addresses (gap G5); the Inspector builds `webSocketDebuggerUrl` from the `Host` header, so
 * the WebSocket goes through the pipe as well. [close] stops listening and ends the open connections.
 * zh-CN: 在 127.0.0.1 (空闲端口) 上监听, 把每个连接转接到 [host]:[port], 例如局域网地址上 3-Probe Debugger 的 Node.js Inspector 中继. 这样
 * js-debug 像经 ADB 时一样连接 127.0.0.1: VS Code 的扩展宿主会让 HTTP 请求走 `HTTP_PROXY` / `http.proxy` 的代理 (地址被排除时除外), 而这类代理
 * 通常到不了局域网地址 (缺口 G5); Inspector 按 `Host` 头生成 `webSocketDebuggerUrl`, 所以 WebSocket 也经过管道. [close] 停止监听并结束已打开的连接.
 */
export function startTcpPipe(host: string, port: number, connectTimeoutMs = 10_000): Promise<TcpPipe> {
    const open = new Set<net.Socket>();
    const server = net.createServer((client) => {
        client.setNoDelay(true);
        open.add(client);
        const upstream = net.connect({ host, port });
        upstream.setNoDelay(true);
        open.add(upstream);
        upstream.setTimeout(connectTimeoutMs, () => upstream.destroy());
        upstream.once('connect', () => upstream.setTimeout(0));
        const end = () => {
            client.destroy();
            upstream.destroy();
        };
        client.on('error', end).on('close', () => {
            open.delete(client);
            end();
        });
        upstream.on('error', end).on('close', () => {
            open.delete(upstream);
            end();
        });
        client.pipe(upstream);
        upstream.pipe(client);
    });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve({
                port: (server.address() as net.AddressInfo).port,
                close: () => {
                    server.close();
                    open.forEach(socket => socket.destroy());
                    open.clear();
                },
            });
        });
    });
}

/**
 * The part of a development connection a tunnel needs (`device.ts` `Device`): sending `dap` frames and hearing its
 * `dap` frames and its end.
 * zh-CN: 隧道需要的开发连接能力 (`device.ts` 的 `Device`): 发送 `dap` 帧, 接收 `dap` 帧与连接结束.
 */
export interface TunnelLink {
    sendDap(data: TunnelFrameData): boolean;
    on(event: 'dap', listener: (data: unknown) => void): unknown;
    on(event: 'disconnect', listener: (reason: string) => void): unknown;
    off(event: 'dap', listener: (data: unknown) => void): unknown;
    off(event: 'disconnect', listener: (reason: string) => void): unknown;
    readonly isConnected: boolean;
}

/** The text for a `close` frame of AutoJs6 or 3-Probe Debugger. zh-CN: AutoJs6 或 3-Probe Debugger 的 `close` 帧对应的说明. */
export function tunnelCloseText(errorCode?: string, errorMessage?: string): string {
    switch (errorCode) {
        case undefined:
            return t('the tunnel closed');
        case TUNNEL_CLOSE.NOT_RUNNING:
            return t('the debug service of 3-Probe Debugger is not running (not_running)');
        case TUNNEL_CLOSE.NOT_SUPPORTED:
            return t('this AutoJs6 build has no remote debugging (not_supported)');
        case TUNNEL_CLOSE.MESSAGE_TOO_LARGE:
            return t('a DAP message was larger than 16 MiB (message_too_large)');
        case TUNNEL_CLOSE.TOO_MANY_SESSIONS:
            return t('3-Probe Debugger has no free session (too_many_sessions)');
        case TUNNEL_CLOSE.HOST_DIED:
        case TUNNEL_CLOSE.HOST_SHUTDOWN:
            return t('AutoJs6 went away ({0})', errorCode);
        default:
            return errorMessage ? `${errorMessage} (${errorCode})` : errorCode;
    }
}

/**
 * DAP through the tunnel of a development connection (P2.4 / P3.6): one tunnel per connection, opened by `start`.
 * zh-CN: 经开发连接隧道传输 DAP (P2.4 / P3.6): 每条连接一条隧道, 由 `start` 打开.
 */
export class TunnelTransport extends BaseTransport {
    private readonly onDap = (data: unknown) => this.onFrame(data);
    private readonly onDisconnect = (reason: string) => this.finish(t('the development connection closed ({0})', reason || '?'));
    private peerClosed = false;

    constructor(private readonly link: TunnelLink, readonly description: string, private readonly log: (text: string) => void = () => undefined) {
        super();
        link.on('dap', this.onDap);
        link.on('disconnect', this.onDisconnect);
    }

    /** Sends `open`; [clientName] defaults to the name of the connection's hello. zh-CN: 发送 `open`. */
    start(clientName?: string) {
        if (!this.link.isConnected || !this.link.sendDap(openFrame(clientName))) {
            this.finish(t('the development connection closed ({0})', 'open'));
        }
    }

    private onFrame(data: unknown) {
        let frame;
        try {
            frame = readTunnelFrame(data);
        } catch (e) {
            this.log(`tunnel frame dropped: ${(e as TunnelFrameError).message}`);
            this.link.sendDap(closeFrame());
            this.peerClosed = true;
            this.finish((e as Error).message);
            return;
        }
        if (frame.kind === 'message') {
            this.deliver(frame.message, frame.bytes);
        } else if (frame.kind === 'close') {
            this.peerClosed = true;
            this.finish(tunnelCloseText(frame.errorCode, frame.errorMessage));
        } else {
            this.log(`tunnel frame ignored: ${frame.reason}`);
        }
    }

    send(message: DapMessage) {
        if (this.isClosed) {
            throw new Error(t('the tunnel closed'));
        }
        const frame = messageFrame(message);
        if (!this.link.sendDap(frame)) {
            this.finish(t('the development connection closed ({0})', 'send'));
            throw new Error(t('the tunnel closed'));
        }
    }

    protected finish(reason: string) {
        if (!this.isClosed) {
            this.link.off('dap', this.onDap);
            this.link.off('disconnect', this.onDisconnect);
        }
        super.finish(reason);
    }

    protected shutdown() {
        if (!this.peerClosed && this.link.isConnected) {
            this.link.sendDap(closeFrame());
        }
    }
}

export interface ForwardingOptions {
    rewriter?: DevicePathRewriter;
    /** Debug log, never with message contents. zh-CN: 调试日志, 从不含消息内容. */
    log?: (text: string) => void;
    /** Sees every message from 3-Probe Debugger after the rewrite, before VS Code. zh-CN: 在 VS Code 之前看到 3-Probe Debugger 的每条消息 (已换算). */
    observe?: (message: DapMessage) => void;
    /**
     * Takes a message from 3-Probe Debugger out of the stream (it never reaches VS Code or other extensions), e.g. one
     * carrying a pairing key; called before [observe].
     * zh-CN: 把 3-Probe Debugger 的某条消息从流中取走 (不到达 VS Code 与其他扩展), 例如携带配对密钥的消息; 在 [observe] 之前调用.
     */
    consume?: (message: DapMessage) => boolean;
    /**
     * Sees every message from VS Code before it is sent and may add arguments, which then never show in the session's
     * configuration (e.g. a pairing key).
     * zh-CN: 在发送前看到 VS Code 的每条消息, 可以补充参数, 这些参数不会出现在会话配置里 (例如配对密钥).
     */
    beforeSend?: (message: DapMessage) => void;
    /** Called once when the connection is gone. zh-CN: 连接结束时调用一次. */
    onEnd?: (reason: string) => void;
}

type Listener<T> = (e: T) => any;

/**
 * Forwards messages between VS Code and a transport. When the transport ends while VS Code still talks, the adapter
 * says why (`output`, category `important`), answers the requests 3-Probe Debugger left unanswered (e.g. `initialize`
 * when the phone closes a blocked address at once) and ends the session (`terminated`); `disconnect` and `terminate`
 * after that are answered here so VS Code does not wait.
 * zh-CN: 在 VS Code 与传输之间转发消息. 传输在 VS Code 仍在通信时结束, 适配器说明原因 (`output`, 类别 `important`), 应答 3-Probe Debugger
 * 未应答的请求 (例如手机立即关闭被封锁地址的连接时的 `initialize`) 并结束会话 (`terminated`); 之后的 `disconnect` 与 `terminate` 由这里应答,
 * VS Code 不必等待.
 */
export class ForwardingDebugAdapter {
    private readonly listeners = new Set<Listener<DapMessage>>();
    private terminatedSent = false;
    private disposed = false;
    private seq = 1_000_000_000;
    /** Requests sent to 3-Probe Debugger and not answered yet, by `seq`. zh-CN: 已发给 3-Probe Debugger 尚未应答的请求, 按 `seq`. */
    private readonly pending = new Map<number, DapMessage>();

    constructor(private readonly transport: DapTransport, private readonly options: ForwardingOptions = {}) {
        transport.onMessage((message, bytes) => this.fromAdapter(message, bytes));
        transport.onClose(reason => this.onTransportClosed(reason));
    }

    /** `vscode.DebugAdapter#onDidSendMessage`. */
    readonly onDidSendMessage = (listener: Listener<DapMessage>, thisArgs?: any, disposables?: { dispose(): any }[]) => {
        const bound: Listener<DapMessage> = thisArgs ? listener.bind(thisArgs) : listener;
        this.listeners.add(bound);
        const disposable = { dispose: () => this.listeners.delete(bound) };
        disposables?.push(disposable);
        return disposable;
    };

    private emit(message: DapMessage) {
        this.listeners.forEach((listener) => {
            try {
                listener(message);
            } catch (e) {
                this.log(`listener failed: ${(e as Error).message}`);
            }
        });
    }

    private log(text: string) {
        this.options.log?.(`[dap ${this.transport.description}] ${text}`);
    }

    private fromAdapter(message: DapMessage, bytes: number) {
        this.log(`<< ${describeDapMessage(message, bytes >= 0 ? bytes : undefined)}`);
        if (message.type === 'response') {
            this.pending.delete(message.request_seq);
        }
        try {
            this.options.rewriter?.toClient(message);
        } catch (e) {
            this.log(`path rewrite failed: ${(e as Error).message}`);
        }
        if (message.type === 'event' && message.event === 'terminated') {
            this.terminatedSent = true;
        }
        try {
            if (this.options.consume?.(message)) {
                return;
            }
        } catch (e) {
            this.log(`consume failed: ${(e as Error).message}`);
        }
        this.options.observe?.(message);
        this.emit(message);
    }

    /** `vscode.DebugAdapter#handleMessage`. */
    handleMessage(message: DapMessage) {
        if (this.transport.isClosed) {
            this.answerLocally(message);
            return;
        }
        try {
            this.options.rewriter?.toAdapter(message);
        } catch (e) {
            this.log(`path rewrite failed: ${(e as Error).message}`);
        }
        try {
            this.options.beforeSend?.(message);
        } catch (e) {
            this.log(`beforeSend failed: ${(e as Error).message}`);
        }
        this.log(`>> ${describeDapMessage(message)}`);
        try {
            this.transport.send(message);
            if (message.type === 'request' && typeof message.seq === 'number') {
                this.pending.set(message.seq, message);
            }
        } catch (e) {
            if (message.type === 'request') {
                this.respond(message, false, (e as Error).message);
            }
        }
    }

    private answerLocally(message: DapMessage) {
        if (message.type !== 'request') {
            return;
        }
        const ok = message.command === 'disconnect' || message.command === 'terminate';
        this.respond(message, ok, ok ? undefined : t('the connection to 3-Probe Debugger closed'));
    }

    private respond(request: DapMessage, success: boolean, error?: string) {
        const response: DapMessage = { seq: this.seq++, type: 'response', request_seq: request.seq, command: request.command, success };
        if (!success) {
            response.message = error;
            response.body = { error: { id: 9000, format: `AutoJs6: ${String(error).replace(/[{}]/g, '')}`, showUser: true } };
        }
        this.emit(response);
    }

    private onTransportClosed(reason: string) {
        this.log(`closed${reason ? `: ${reason}` : ''}`);
        this.options.onEnd?.(reason);
        if (this.disposed || this.terminatedSent) {
            return;
        }
        if (reason) {
            this.emit({ seq: this.seq++, type: 'event', event: 'output', body: { category: 'important', output: t('AutoJs6: the connection to 3-Probe Debugger ended: {0}', reason) + '\n' } });
        }
        const unanswered = [ ...this.pending.values() ];
        this.pending.clear();
        unanswered.forEach(request => this.answerLocally(request));
        this.terminatedSent = true;
        this.emit({ seq: this.seq++, type: 'event', event: 'terminated', body: {} });
    }

    /** `vscode.DebugAdapter#dispose`. */
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.transport.close();
        this.listeners.clear();
    }
}

export { DAP_MESSAGE_TYPE };
