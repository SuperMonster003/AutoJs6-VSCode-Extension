import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as net from 'net';
import { Duplex } from 'stream';
import { once as onceEvent } from 'events';
import { Worker } from 'worker_threads';
import { CLOSE_REASON, ConnectionOptions, ConnectionTarget, ConnectionType, DEFAULT_CONNECTION_OPTIONS, Device, Devices } from '../device';
import { encodeBytesFrame, encodeJsonFrame, FRAME_TYPE_JSON, FrameParser, HEADER_SIZE, Message, MessageType } from '../protocol';

/*
 * The heartbeat while large frames are on their way (3-Probe Q240): a device that is still taking or sending one on a slow
 * network stays connected, one that stopped is dropped as before. The device is at the other end of a link in memory,
 * because the buffers of real sockets hide when it takes the bytes.
 * zh-CN: 传输大帧期间的心跳 (3-Probe Q240): 在慢速网络上仍在收走或发送大帧的设备保持连接, 已停止的设备照旧断开. 设备位于一条内存链路的另一端,
 * 因为真实套接字的缓冲会掩盖它何时收走字节.
 */

const OPTIONS: ConnectionOptions = {
    ...DEFAULT_CONNECTION_OPTIONS,
    heartbeatInterval: 120,
    heartbeatTimeout: 400,
    autoReconnect: false,
};

/** The pings are sent every 200 ms at most (the tick of the heartbeat). zh-CN: ping 最多每 200 ms 一次 (心跳的轮询间隔). */
const TICK = 200;

const MIB = 1024 * 1024;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A socket with AutoJs6 at its other end. zh-CN: 另一端为 AutoJs6 的套接字. */
class Link extends Duplex {

    readonly remoteAddress = '127.0.0.1';
    /** Bytes per second the device takes. zh-CN: 设备每秒收走的字节数. */
    rate = Infinity;
    /** Takes nothing any more. zh-CN: 不再收走任何字节. */
    stopped = false;
    answersPings = true;
    readonly slices: number[] = [];
    readonly messages: Message[] = [];
    readonly bytesFrames: Buffer[] = [];
    readonly order: string[] = [];
    taken = 0;
    ended = false;
    private readonly parser = new FrameParser();
    private free = 0;

    constructor() {
        super({ allowHalfOpen: true });
        setImmediate(() => this.say({ type: MessageType.HELLO, data: { device_name: 'Fake', device_id: 'fake', app_version: '6.8.1', app_version_code: 6642, protocol_version: 2 } }));
    }

    setKeepAlive() {
        return this;
    }

    setNoDelay() {
        return this;
    }

    say(message: Message) {
        this.push(encodeJsonFrame(message));
    }

    override _read() {
        // Pushed by the device. zh-CN: 由设备推送.
    }

    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (e?: Error | null) => void) {
        if (this.stopped) return;
        this.free = Math.max(this.free, performance.now()) + chunk.length / this.rate * 1_000;
        const take = () => {
            if (this.stopped || this.destroyed) return;
            this.slices.push(chunk.length);
            this.taken += chunk.length;
            done();
            for (const frame of this.parser.push(chunk)) this.onFrame(frame.type, frame.payload);
        };
        const delay = this.free - performance.now();
        if (delay < 1) setImmediate(take); else setTimeout(take, delay);
    }

    override _final(done: (e?: Error | null) => void) {
        this.ended = true;
        this.push(null);
        done();
    }

    private onFrame(type: number, payload: Buffer) {
        if (type !== FRAME_TYPE_JSON) {
            this.bytesFrames.push(payload);
            this.order.push('bytes');
            return;
        }
        const message = JSON.parse(payload.toString('utf8')) as Message;
        this.messages.push(message);
        this.order.push(String(message.type));
        if (message.type === MessageType.PING && this.answersPings) {
            this.say({ type: MessageType.PONG, data: message.data });
        }
    }

    count(type: string): number {
        return this.messages.filter(m => m.type === type).length;
    }
}

interface Connected {
    link: Link;
    device: Device;
    /** Why and when (ms) the connection ended. zh-CN: 连接结束的原因与时刻 (毫秒). */
    closed: { reason: string, at: number } | null;
}

async function connect(): Promise<Connected> {
    const link = new Link();
    const device = new Device(link as unknown as net.Socket, ConnectionType.SERVER_LAN, null, () => OPTIONS);
    const result: Connected = { link, device, closed: null };
    device.on('disconnect', (reason: string) => result.closed = { reason, at: performance.now() });
    await onceEvent(device, 'attach');
    return result;
}

async function until(condition: () => unknown, timeout: number): Promise<boolean> {
    const deadline = performance.now() + timeout;
    while (!condition()) {
        if (performance.now() > deadline) return false;
        await sleep(5);
    }
    return true;
}

test('a device that keeps taking a large frame stays connected', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        link.rate = 2 * MIB;
        const frame = Buffer.alloc(5 * MIB, 7);
        assert.ok(device.sendBytes(frame));
        assert.ok(await until(() => link.bytesFrames.length > 0 || connected.closed, 20_000));
        assert.equal(connected.closed, null);
        assert.ok(link.bytesFrames[0].equals(frame));
        assert.equal(device.pingsSent, 1, 'a ping waited behind the frame');
        assert.ok(link.slices.every(n => n <= 64 * 1024), `slices of at most 64 KiB, not ${Math.max(...link.slices)}`);
        await sleep(OPTIONS.heartbeatTimeout + TICK * 3);
        assert.equal(connected.closed, null, 'the pings after the frame are answered');
        assert.ok(link.count(MessageType.PING) >= 2);
    } finally {
        link.destroy();
    }
});

test('a device that stops taking a large frame is dropped', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        link.rate = 2 * MIB;
        device.sendBytes(Buffer.alloc(20 * MIB));
        assert.ok(await until(() => link.taken > 2 * MIB || connected.closed, 10_000));
        assert.equal(connected.closed, null);
        link.stopped = true;
        const stoppedAt = performance.now();
        assert.ok(await until(() => connected.closed, 10_000), 'dropped');
        assert.equal(connected.closed!.reason, CLOSE_REASON.HEARTBEAT);
        const after = connected.closed!.at - stoppedAt;
        assert.ok(after < OPTIONS.heartbeatTimeout + TICK * 4, `dropped after the timeout, not after ${after} ms`);
    } finally {
        link.destroy();
    }
});

test('a device that takes nothing at all is dropped after interval + timeout', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        link.stopped = true;
        const started = performance.now();
        device.sendBytes(Buffer.alloc(5 * MIB));
        assert.ok(await until(() => connected.closed, 10_000), 'dropped');
        assert.equal(connected.closed!.reason, CLOSE_REASON.HEARTBEAT);
        const after = connected.closed!.at - started;
        assert.ok(after < OPTIONS.heartbeatInterval + OPTIONS.heartbeatTimeout + TICK * 4, `not after ${after} ms`);
    } finally {
        link.destroy();
    }
});

test('a device that took a large frame but does not answer is dropped', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        link.rate = 2 * MIB;
        link.answersPings = false;
        device.sendBytes(Buffer.alloc(3 * MIB));
        assert.ok(await until(() => link.count(MessageType.PING) > 0 || connected.closed, 20_000));
        assert.equal(connected.closed, null, 'not before the ping is written');
        assert.equal(link.bytesFrames.length, 1);
        const writtenAt = performance.now();
        // Other messages still go out and are taken. zh-CN: 其他消息仍在发出并被收走.
        while (!connected.closed && performance.now() - writtenAt < 10_000) {
            device.sendCommand('stopAll');
            await sleep(20);
        }
        assert.equal(connected.closed?.reason, CLOSE_REASON.HEARTBEAT);
        const after = connected.closed!.at - writtenAt;
        assert.ok(after < OPTIONS.heartbeatTimeout + TICK * 4, `not after ${after} ms`);
    } finally {
        link.destroy();
    }
});

test('outgoing traffic does not hide a silent device', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        link.answersPings = false;
        const started = performance.now();
        while (!connected.closed && performance.now() - started < 10_000) {
            device.sendCommand('stopAll');
            await sleep(20);
        }
        assert.equal(connected.closed?.reason, CLOSE_REASON.HEARTBEAT);
        const after = connected.closed!.at - started;
        assert.ok(after < OPTIONS.heartbeatInterval + OPTIONS.heartbeatTimeout + TICK * 4, `not after ${after} ms`);
        assert.ok(link.count(MessageType.COMMAND) > 5, 'the messages were taken');
    } finally {
        link.destroy();
    }
});

test('a frame that is still arriving counts as liveness', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        // The device is busy with its frame and answers no ping; a piece every 300 ms, longer than the interval.
        // zh-CN: 设备忙于发送该帧而不应答 ping; 每 300 ms 一片, 长于心跳间隔.
        link.answersPings = false;
        const line = 'x'.repeat(9_000);
        const frame = encodeJsonFrame({ type: MessageType.LOG, data: { log: line } });
        const logs: string[] = [];
        device.on('log', (text: string) => logs.push(text));
        for (let at = 0; at < frame.length; at += 1_000) {
            link.push(frame.subarray(at, at + 1_000));
            await sleep(300);
            assert.equal(connected.closed, null, `still arriving: ${at} of ${frame.length} bytes`);
        }
        assert.deepEqual(logs, [ line ]);
        assert.ok(device.pingsSent > 0, 'a ping went out meanwhile');
    } finally {
        link.destroy();
    }
});

test('a device that sends a large frame gets pings meanwhile', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        // Pieces come more often than the heartbeat interval, so the heartbeat itself has nothing to ask. The answers of the
        // device would wait behind its frame. zh-CN: 各片到达得比心跳间隔更密, 因此心跳本身没有可询问的. 设备的应答会排在它的帧之后.
        link.answersPings = false;
        const frame = encodeJsonFrame({ type: MessageType.LOG, data: { log: 'x'.repeat(100_000) } });
        const since = performance.now();
        for (let at = 0; at < frame.length; at += 1_000) {
            link.push(frame.subarray(at, at + 1_000));
            await sleep(5);
        }
        const pings = device.pingsSent;
        const atMost = (performance.now() - since) / (OPTIONS.heartbeatInterval / 3) + 1;
        assert.ok(pings >= 3 && pings <= atMost, `one every ${OPTIONS.heartbeatInterval / 3} ms at most (${atMost}), not ${pings}`);
        // Short frames do not cause any. zh-CN: 短帧不会引起 ping.
        link.answersPings = true;
        const started = performance.now();
        while (performance.now() - started < 1_000) {
            link.say({ type: MessageType.LOG, data: { log: 'short' } });
            await sleep(40);
        }
        assert.equal(device.pingsSent, pings);
        assert.equal(connected.closed, null);
    } finally {
        link.destroy();
    }
});

test('pings do not pile up behind a large frame', async () => {
    const connected = await connect();
    const { link, device } = connected;
    // AutoJs6 sends pings of its own meanwhile, which end the wait for the answer each time.
    // zh-CN: 其间 AutoJs6 自己也发送 ping, 每次都会结束对应答的等待.
    const pinging = setInterval(() => link.say({ type: MessageType.PING, data: {} }), 450);
    try {
        link.rate = 2 * MIB;
        device.sendBytes(Buffer.alloc(5 * MIB));
        assert.ok(await until(() => link.bytesFrames.length > 0 || connected.closed, 20_000));
        assert.equal(connected.closed, null);
        assert.equal(device.pingsSent, 1);
        await until(() => link.count(MessageType.PING) > 0, 2_000);
        assert.equal(link.count(MessageType.PING), 1);
    } finally {
        clearInterval(pinging);
        link.destroy();
    }
});

test('frames keep their order, and bye is the last one', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        const first = Buffer.alloc(3 * MIB, 1);
        const second = Buffer.alloc(10, 2);
        assert.ok(await until(() => link.order.length > 0, 5_000)); // hello
        link.order.length = 0;
        device.sendBytes(first);
        device.sendCommand('run', { id: 'a' });
        device.sendBytes(second);
        device.sendCommand('run', { id: 'b' });
        device.disconnect('user');
        assert.equal(device.sendCommand('run', { id: 'late' }), false, 'nothing is sent behind bye');
        assert.ok(await until(() => connected.closed, 5_000));
        assert.deepEqual(link.order, [ 'bytes', 'command', 'bytes', 'command', 'bye' ]);
        assert.ok(link.bytesFrames[0].equals(first));
        assert.ok(link.bytesFrames[1].equals(second));
        assert.ok(link.ended, 'ended after the last frame, not destroyed');
        assert.equal(connected.closed!.reason, CLOSE_REASON.USER);
    } finally {
        link.destroy();
    }
});

test('a closed connection drops what was waiting', async () => {
    const connected = await connect();
    const { link, device } = connected;
    link.stopped = true;
    device.sendBytes(Buffer.alloc(MIB));
    link.destroy(new Error('gone'));
    assert.ok(await until(() => connected.closed, 5_000));
    assert.equal(device.isConnected, false);
    assert.equal(device.sendBytes(Buffer.alloc(1)), false);
});

test('an empty bytes frame and one of exactly one slice arrive', async () => {
    const connected = await connect();
    const { link, device } = connected;
    try {
        device.sendBytes(Buffer.alloc(0));
        device.sendBytes(Buffer.alloc(64 * 1024 - HEADER_SIZE, 3));
        device.sendBytes(Buffer.alloc(64 * 1024 - HEADER_SIZE + 1, 4));
        assert.ok(await until(() => link.bytesFrames.length === 3, 5_000));
        assert.deepEqual(link.bytesFrames.map(b => b.length), [ 0, 64 * 1024 - HEADER_SIZE, 64 * 1024 - HEADER_SIZE + 1 ]);
    } finally {
        link.destroy();
    }
});

/* Real sockets, with the device in its own thread. zh-CN: 真实套接字, 设备在独立线程中. */

const DEVICE_THREAD = `
const { parentPort } = require('worker_threads');
const net = require('net');
const frame = (message) => {
    const payload = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(8);
    header.writeInt32BE(payload.length, 0);
    header.writeInt32BE(1, 4);
    return Buffer.concat([ header, payload ]);
};
const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
        buffer = Buffer.concat([ buffer, chunk ]);
        while (buffer.length >= 8 && buffer.length >= 8 + buffer.readInt32BE(0)) {
            const size = buffer.readInt32BE(0);
            const message = JSON.parse(buffer.subarray(8, 8 + size).toString());
            buffer = buffer.subarray(8 + size);
            if (message.type === 'ping') setTimeout(() => socket.write(frame({ type: 'pong', data: message.data })), 50);
            if (message.data && message.data.command === 'stopAll') socket.pause(); // The test asks it to stop reading.
        }
    });
    socket.write(frame({ type: 'hello', data: { device_name: 'Fake', device_id: 'fake', app_version: '6.8.1', app_version_code: 6642, protocol_version: 2 } }));
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

async function withDeviceThread(block: (device: Device, closed: () => string | null) => Promise<void>) {
    const worker = new Worker(DEVICE_THREAD, { eval: true });
    const devices = new Devices(() => OPTIONS);
    try {
        const [ port ] = await onceEvent(worker, 'message') as [ number ];
        const target: ConnectionTarget = { type: ConnectionType.SERVER_LAN, host: '127.0.0.1', port };
        let reason: string | null = null;
        devices.on('detach_device', (_device: Device, r: string) => reason = r);
        await block(await devices.connectTo(target), () => reason);
    } finally {
        devices.dispose();
        await worker.terminate();
    }
}

test('a device that answered while the event loop was busy stays connected', async () => {
    await withDeviceThread(async (device, closed) => {
        // Right after the ping, for longer than the timeout: the answer (after 50 ms) arrives, but nobody reads it meanwhile,
        // and the timer is due before the next look at the sockets.
        // zh-CN: 紧接在 ping 之后, 且长于时限: 应答 (50 ms 后) 已到达, 但其间无人读取, 而定时器在下一次查看套接字之前到期.
        const inner = device as unknown as { sendJson(message: Message, onWritten?: () => void): boolean };
        const sendJson = inner.sendJson;
        let blocked = 0;
        inner.sendJson = function (message: Message, onWritten?: () => void) {
            if (message.type === MessageType.PING && blocked++ === 0) {
                setImmediate(() => {
                    const end = performance.now() + OPTIONS.heartbeatTimeout * 2;
                    while (performance.now() < end) { /* busy */ }
                });
            }
            return sendJson.call(this, message, onWritten);
        };
        assert.ok(await until(() => blocked >= 3 || closed(), 10_000));
        assert.equal(closed(), null);
    });
});

test('a device that stops reading a large frame from a real socket is dropped', async () => {
    await withDeviceThread(async (device, closed) => {
        device.sendCommand('stopAll');
        await sleep(50);
        const started = performance.now();
        device.sendBytes(encodeBytesFrame(Buffer.alloc(60 * MIB)));
        assert.ok(await until(closed, 10_000), 'dropped');
        assert.equal(closed(), CLOSE_REASON.HEARTBEAT);
        const after = performance.now() - started;
        assert.ok(after < 4_000, `after interval + timeout, not after ${after} ms`);
    });
});
