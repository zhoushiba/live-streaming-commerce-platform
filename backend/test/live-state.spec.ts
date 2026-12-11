import { AuthUser } from '../src/common/decorators/auth.decorators';
import { ErrorCode } from '../src/common/errors/error-code';
import { TABLES } from '../src/database/schema';
import { LiveGateway } from '../src/modules/danmaku/live.gateway';
import { ROOM_EVENT_BUS, RoomEventBus, WsEnvelope } from '../src/modules/live/event-bus';
import { InvalidTransitionError, canTransition } from '../src/modules/live/room-state.machine';
import { RoomStateService } from '../src/modules/live/room-state.service';
import { TestContext } from './helpers/test-app';

/** 假 socket：只为单测网关的事件处理逻辑，不建立真实 socket.io 连接 */
interface FakeSocket {
  id: string;
  data: { user?: AuthUser; rooms: Set<number>; lastSeen?: number };
  handshake: { auth: Record<string, unknown>; query: Record<string, unknown> };
  joined: string[];
  emitted: Array<{ event: string; payload: any }>;
  emit: jest.Mock;
  join: jest.Mock;
  leave: jest.Mock;
  disconnect: jest.Mock;
  use: jest.Mock;
  conn: { on: jest.Mock };
}

type GatewaySocket = Parameters<LiveGateway['onJoin']>[0];
type SocketArg = Parameters<LiveGateway['onStateSet']>[0];

function createFakeSocket(id: string, user?: AuthUser): FakeSocket {
  const emitted: Array<{ event: string; payload: any }> = [];
  const joined: string[] = [];
  return {
    id,
    data: { user, rooms: new Set<number>(), lastSeen: Date.now() },
    handshake: { auth: {}, query: {} },
    joined,
    emitted,
    emit: jest.fn((event: string, payload: any) => {
      emitted.push({ event, payload });
    }),
    join: jest.fn(async (room: string) => {
      joined.push(room);
    }),
    leave: jest.fn(async (room: string) => {
      const index = joined.indexOf(room);
      if (index >= 0) joined.splice(index, 1);
    }),
    disconnect: jest.fn(),
    use: jest.fn(),
    conn: { on: jest.fn() },
  };
}

interface RoomEmit {
  room: string;
  event: string;
  payload: any;
}

interface FakeServer {
  to: (room: string) => { emit: (event: string, payload: any) => void };
  sockets: { sockets: Map<string, any> };
}

/** 替换网关持有的 socket.io Server，记录房间广播，便于断言 */
function installFakeServer(gateway: LiveGateway): { records: RoomEmit[]; server: FakeServer } {
  const records: RoomEmit[] = [];
  const sockets = new Map<string, any>();
  const server: FakeServer = {
    to: (room: string) => ({
      emit: (event: string, payload: any) => {
        records.push({ room, event, payload });
      },
    }),
    sockets: { sockets },
  };
  (gateway as unknown as { server: FakeServer }).server = server;
  return { records, server };
}

let ctx: TestContext;
let gateway: LiveGateway;
let roomState: RoomStateService;
let eventBus: RoomEventBus;
let rooms: Record<string, number>;
let adminUser: AuthUser;
let anchorUser: AuthUser;
let viewerUser: AuthUser;

beforeAll(async () => {
  ctx = await TestContext.create('live');
  gateway = ctx.app.get(LiveGateway);
  roomState = ctx.app.get(RoomStateService);
  eventBus = ctx.app.get<RoomEventBus>(ROOM_EVENT_BUS);

  const ids: Record<string, string> = {
    demoRoom1: 'demo-room-1',
    demoRoom2: 'demo-room-2',
    demoRoom3: 'demo-room-3',
    demoRoom4: 'demo-room-4',
    demoRoom5: 'demo-room-5',
  };
  rooms = {};
  for (const [key, streamKey] of Object.entries(ids)) {
    const row = await ctx.db(TABLES.liveRoom).where({ stream_key: streamKey }).first();
    if (!row) throw new Error(`seed 直播间缺失：${streamKey}`);
    rooms[key] = Number(row.id);
  }

  const toAuthUser = (row: any): AuthUser => ({
    id: Number(row.id),
    username: String(row.username),
    nickname: String(row.nickname),
    role: row.role,
    jti: `test-${row.username}`,
  });
  adminUser = toAuthUser(await ctx.db(TABLES.user).where({ username: 'admin' }).first());
  anchorUser = toAuthUser(await ctx.db(TABLES.user).where({ username: 'anchor' }).first());
  viewerUser = toAuthUser(await ctx.db(TABLES.user).where({ username: 'viewer' }).first());
});

afterAll(async () => {
  if (ctx) await ctx.close();
});

describe('房间状态机（V1.1）', () => {
  it('只允许白名单内的状态迁移', () => {
    expect(canTransition('idle', 'thinking')).toBe(true);
    expect(canTransition('thinking', 'speaking')).toBe(true);
    expect(canTransition('thinking', 'idle')).toBe(true);
    expect(canTransition('speaking', 'interrupted')).toBe(true);
    expect(canTransition('speaking', 'idle')).toBe(true);
    expect(canTransition('interrupted', 'thinking')).toBe(true);
    expect(canTransition('interrupted', 'idle')).toBe(true);

    expect(canTransition('idle', 'speaking')).toBe(false);
    expect(canTransition('speaking', 'thinking')).toBe(false);
    expect(canTransition('interrupted', 'speaking')).toBe(false);
    expect(canTransition('idle', 'idle')).toBe(false);
  });

  it('非法迁移抛 InvalidTransitionError，且不改库、不写事件', async () => {
    const roomId = rooms.demoRoom2;
    await expect(roomState.transition(roomId, 'speaking')).rejects.toBeInstanceOf(InvalidTransitionError);

    const snapshot = await roomState.snapshot(roomId);
    expect(snapshot.state).toBe('idle');
    expect(snapshot.seq).toBe(0);

    const room = await ctx.db(TABLES.liveRoom).where({ id: roomId }).first();
    expect(room.avatar_state).toBe('idle');
    expect(Number(room.state_seq)).toBe(0);
    const events = await ctx.db(TABLES.liveRoomEvent).where('room_id', roomId);
    expect(events).toHaveLength(0);
  });
});

describe('房间级 seq 与事件落库（V1.1）', () => {
  it('状态变更/消息事件共用同一个发号器，seq 单调递增且事件可回放', async () => {
    const roomId = rooms.demoRoom3;

    const first = await roomState.transition(roomId, 'thinking');
    const second = await roomState.transition(roomId, 'speaking');
    const third = await roomState.transition(roomId, 'interrupted');
    expect([first.event.seq, second.event.seq, third.event.seq]).toEqual([1, 2, 3]);
    expect(first.event).toMatchObject({
      v: 1,
      type: 'state.changed',
      roomId,
      seq: 1,
      data: { from: 'idle', to: 'thinking' },
    });

    // 弹幕这类消息事件也分配 seq：断线重连时能和状态事件一起补发
    const message = await roomState.appendEvent(roomId, 'danmaku:new', { content: 'hello' });
    expect(message).toMatchObject({ v: 1, type: 'danmaku:new', roomId, seq: 4, data: { content: 'hello' } });

    const rows = await ctx.db(TABLES.liveRoomEvent).where('room_id', roomId).orderBy('seq', 'asc');
    expect(rows.map((row: any) => Number(row.seq))).toEqual([1, 2, 3, 4]);
    expect(rows.map((row: any) => row.type)).toEqual(['state.changed', 'state.changed', 'state.changed', 'danmaku:new']);

    const room = await ctx.db(TABLES.liveRoom).where({ id: roomId }).first();
    expect(room.avatar_state).toBe('interrupted');
    expect(Number(room.state_seq)).toBe(4);

    const snapshot = await roomState.snapshot(roomId);
    expect(snapshot.seq).toBe(4);
    expect(await roomState.currentSeq(roomId)).toBe(4);

    const replayed = await roomState.eventsAfter(roomId, 2);
    expect(replayed.map((event) => event.seq)).toEqual([3, 4]);
  });
});

describe('state.snapshot 快照（V1.1）', () => {
  it('join 后立即推送当前状态与 seq，ack 里也带回快照', async () => {
    const roomId = rooms.demoRoom5;
    const { records } = installFakeServer(gateway);
    const socket = createFakeSocket('sock-join');

    const ack = await gateway.onJoin(socket as unknown as GatewaySocket, { roomId });
    expect(ack.code).toBe(0);
    expect((ack.data as any).snapshot).toMatchObject({ roomId, state: 'idle', seq: 0 });
    expect((ack.data as any).online).toBe(1);

    const pushed = socket.emitted.find((item) => item.event === 'state.snapshot');
    expect(pushed).toBeDefined();
    expect(pushed!.payload).toMatchObject({
      v: 1,
      type: 'state.snapshot',
      roomId,
      seq: 0,
      data: { roomId, state: 'idle', seq: 0 },
    });
    expect(pushed!.payload.ts).toEqual(expect.any(Number));

    // presence 也带信封（旧 payload 字段平铺在顶层兼容老前端）
    const presence = records.find((item) => item.event === 'presence');
    expect(presence).toBeDefined();
    expect(presence!.payload).toMatchObject({ v: 1, type: 'presence', roomId, online: 1 });
  });
});

describe('resume 断线重连补齐（V1.1）', () => {
  it('内存环形缓冲命中：补发 afterSeq 之后的事件', async () => {
    const roomId = rooms.demoRoom1;
    await roomState.transition(roomId, 'thinking');
    await roomState.transition(roomId, 'speaking');
    await roomState.transition(roomId, 'interrupted');

    installFakeServer(gateway);
    const socket = createFakeSocket('sock-resume');
    const ack = await gateway.onResume(socket as unknown as GatewaySocket, { roomId, afterSeq: 1 });
    expect(ack.code).toBe(0);
    expect((ack.data as any).replayed).toBe(2);

    const replay = socket.emitted.find((item) => item.event === 'event.replay');
    expect(replay).toBeDefined();
    expect(replay!.payload).toMatchObject({ v: 1, type: 'event.replay', roomId, seq: 3 });
    const events = replay!.payload.data.events as WsEnvelope[];
    expect(events.map((event) => event.seq)).toEqual([2, 3]);
    expect(events.map((event) => event.type)).toEqual(['state.changed', 'state.changed']);
    expect(replay!.payload.data.source).toBe('memory');

    const done = socket.emitted.find((item) => item.event === 'resume.done');
    expect(done!.payload).toMatchObject({ v: 1, type: 'resume.done', data: { lastSeq: 3, replayed: 2 } });
  });

  it('缓冲为空时回退 DB 最近事件（模拟进程重启/多实例）', async () => {
    const roomId = rooms.demoRoom4;
    await roomState.transition(roomId, 'thinking');
    await roomState.transition(roomId, 'speaking');
    eventBus.clear(roomId);

    installFakeServer(gateway);
    const socket = createFakeSocket('sock-resume-db');
    const ack = await gateway.onResume(socket as unknown as GatewaySocket, { roomId, afterSeq: 0 });
    expect(ack.code).toBe(0);
    expect((ack.data as any).source).toBe('db');
    expect((ack.data as any).lastSeq).toBe(2);

    const replay = socket.emitted.find((item) => item.event === 'event.replay');
    expect(replay!.payload.data.source).toBe('db');
    expect((replay!.payload.data.events as WsEnvelope[]).map((event) => event.seq)).toEqual([1, 2]);
    expect(socket.emitted.find((item) => item.event === 'resume.done')!.payload.data.lastSeq).toBe(2);
  });
});

describe('state.set 权限与广播（V1.1）', () => {
  it('观众被拒绝（403），主播合法设置状态并广播 state.changed', async () => {
    const roomId = rooms.demoRoom5;
    const { records } = installFakeServer(gateway);

    // 观众：不允许操作数字人状态
    const viewerSocket = createFakeSocket('sock-viewer', viewerUser);
    const denied = await gateway.onStateSet(viewerSocket as unknown as SocketArg, { roomId, state: 'thinking' });
    expect(denied.code).toBe(ErrorCode.FORBIDDEN);
    expect((await roomState.snapshot(roomId)).state).toBe('idle');
    const errorEvent = viewerSocket.emitted.find((item) => item.event === 'error');
    expect(errorEvent!.payload).toMatchObject({
      v: 1,
      type: 'error',
      roomId,
      data: { code: ErrorCode.FORBIDDEN },
    });
    expect(records.some((item) => item.event === 'state.changed')).toBe(false);

    // 主播：合法迁移 idle -> thinking，广播 state.changed 信封
    const anchorSocket = createFakeSocket('sock-anchor', anchorUser);
    const ok = await gateway.onStateSet(anchorSocket as unknown as SocketArg, {
      roomId,
      state: 'thinking',
      reason: '开场问候',
    });
    expect(ok.code).toBe(0);
    expect((ok.data as any).state).toBe('thinking');
    const changed = records.find((item) => item.event === 'state.changed');
    expect(changed).toBeDefined();
    expect(changed!.room).toBe(`room:${roomId}`);
    expect(changed!.payload).toMatchObject({
      v: 1,
      type: 'state.changed',
      roomId,
      seq: 1,
      data: { from: 'idle', to: 'thinking', ownerId: String(anchorUser.id) },
    });
    const room = await ctx.db(TABLES.liveRoom).where({ id: roomId }).first();
    expect(room.avatar_state).toBe('thinking');
  });
});

describe('心跳与超时清理（V1.1）', () => {
  it('heartbeat / ping 刷新 lastSeen 并返回信封', async () => {
    installFakeServer(gateway);
    const socket = createFakeSocket('sock-hb', viewerUser);
    socket.data.lastSeen = Date.now() - 60_000;
    const before = Date.now();

    const ack = await gateway.onHeartbeat(socket as unknown as GatewaySocket);
    expect(ack.code).toBe(0);
    expect(socket.data.lastSeen!).toBeGreaterThanOrEqual(before);
    const heartbeatAck = socket.emitted.find((item) => item.event === 'heartbeat:ack');
    expect(heartbeatAck!.payload).toMatchObject({
      v: 1,
      type: 'heartbeat:ack',
      data: { serverTs: expect.any(Number) },
    });

    socket.data.lastSeen = Date.now() - 60_000;
    const pingAck = await gateway.onPing(socket as unknown as GatewaySocket, { t: 123 });
    expect(pingAck.data).toMatchObject({ t: 123, serverTime: expect.any(Number) });
    expect(socket.data.lastSeen!).toBeGreaterThanOrEqual(before);
    const pong = socket.emitted.find((item) => item.event === 'pong');
    expect(pong!.payload).toMatchObject({ v: 1, type: 'pong', data: { t: 123 } });
  });

  it('30s 无心跳的连接被踢出，踢出前收到 session.expired', async () => {
    const { server } = installFakeServer(gateway);
    const now = Date.now();
    const stale = createFakeSocket('sock-stale');
    stale.data.lastSeen = now - 31_000;
    const fresh = createFakeSocket('sock-fresh');
    fresh.data.lastSeen = now - 5_000;
    server.sockets.sockets.set(stale.id, stale);
    server.sockets.sockets.set(fresh.id, fresh);

    expect(gateway.sweepExpiredSessions(now)).toBe(1);
    expect(stale.disconnect).toHaveBeenCalledWith(true);
    expect(fresh.disconnect).not.toHaveBeenCalled();
    expect(fresh.emitted).toHaveLength(0);

    const expiredEvent = stale.emitted.find((item) => item.event === 'session.expired');
    expect(expiredEvent).toBeDefined();
    expect(expiredEvent!.payload).toMatchObject({
      v: 1,
      type: 'session.expired',
      data: { code: 408, timeoutMs: 30_000 },
    });
  });
});
