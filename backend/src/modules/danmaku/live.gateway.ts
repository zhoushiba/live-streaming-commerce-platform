import { Inject, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';

import { AuthUser } from '../../common/decorators/auth.decorators';
import { BizError } from '../../common/errors/business.exception';
import { ErrorCode } from '../../common/errors/error-code';
import { TokenService } from '../auth/token.service';
import { ROOM_EVENT_BUS, RoomEventBus, WsEnvelope, createEnvelope } from '../live/event-bus';
import { InvalidTransitionError, isAvatarState } from '../live/room-state.machine';
import { RoomSnapshot, RoomStateService } from '../live/room-state.service';
import { DanmakuService } from './danmaku.service';

/** 30s 没有任何心跳（应用层 ping/heartbeat 或 engine.io 传输层心跳）即认为连接已死 */
export const LIVE_HEARTBEAT_TIMEOUT_MS = 30_000;
/** 后台扫描清理间隔 */
export const LIVE_HEARTBEAT_SWEEP_INTERVAL_MS = 15_000;

interface AuthedSocket extends Socket {
  data: {
    user?: AuthUser;
    rooms: Set<number>;
    /** 最近一次收到客户端任何消息/心跳的毫秒时间戳（连接级） */
    lastSeen?: number;
  };
}

/** 客户端 emit 的 ack：保持旧版 { code, message?, data? } 形状，不套信封 */
interface WsAck {
  code: number;
  message?: string;
  data?: unknown;
}

interface JoinRoomBody {
  roomId?: number;
}

interface LeaveRoomBody {
  roomId?: number;
}

interface DanmakuBody {
  roomId?: number;
  content?: string;
  color?: string;
}

interface ResumeBody {
  roomId?: number;
  afterSeq?: number;
  lastSeq?: number;
}

interface StateSetBody {
  roomId?: number;
  state?: string;
  ownerId?: string;
  reason?: string;
  meta?: { reason?: string };
}

/**
 * 实时网关（socket.io，命名空间 /ws）。
 *
 * V1.1 起是「有状态长连接」：
 *  - 所有服务端推送都带统一信封 { v: 1, type, roomId, seq, ts, data }（旧事件名保持不变，
 *    同时把旧 payload 字段平铺到信封顶层，方便前端渐进迁移）；
 *  - 房间状态机 state.set 由主播/管理员触发，状态变更写库并广播 state.changed；
 *  - join 后立即推 state.snapshot，断线重连可用 resume { afterSeq } 补齐事件；
 *  - ping / pong / heartbeat 应用层心跳 + engine.io 传输层心跳，30s 无心跳由后台 sweep 踢出，
 *    踢出前推 session.expired。
 *
 * 客户端事件（ack 仍是 { code, message?, data? }）：
 *  join / leave / danmaku:send / ping / heartbeat / resume / state.set / state.snapshot（别名 state:get）
 * 服务端推送（信封）：
 *  system / danmaku:new / gift:new / presence / live:status / state.snapshot / state.changed /
 *  event.replay / resume.done / heartbeat:ack / pong / error / session.expired
 */
@WebSocketGateway({
  namespace: '/ws',
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
})
export class LiveGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveGateway.name);
  /** roomId -> socketId -> nickname */
  private readonly presence = new Map<number, Map<string, string>>();

  @WebSocketServer()
  server!: Server;

  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly tokenService: TokenService,
    private readonly danmakuService: DanmakuService,
    private readonly roomState: RoomStateService,
    @Inject(ROOM_EVENT_BUS) private readonly eventBus: RoomEventBus,
  ) {}

  // ───────────────────────────── 生命周期 ─────────────────────────────

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => this.sweepExpiredSessions(), LIVE_HEARTBEAT_SWEEP_INTERVAL_MS);
    // 后台心跳扫描不应阻止进程/测试退出
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  async handleConnection(socket: AuthedSocket): Promise<void> {
    socket.data.rooms = new Set<number>();
    socket.data.lastSeen = Date.now();
    this.installHeartbeatTouch(socket);

    const roomId = this.handshakeRoomId(socket);
    const raw =
      (socket.handshake.auth?.token as string | undefined) ??
      (socket.handshake.query?.token as string | undefined) ??
      '';
    const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw;
    if (!token) {
      this.emitSystem(socket, { type: 'anonymous', message: '游客模式：可观看，登录后可发弹幕/送礼' }, roomId);
      return;
    }
    try {
      const payload = await this.tokenService.verifyAccess(token);
      socket.data.user = {
        id: payload.sub,
        username: payload.username,
        role: payload.role,
        jti: payload.jti,
      };
      this.emitSystem(socket, { type: 'authed', user: socket.data.user }, roomId);
    } catch {
      this.emitSystem(socket, { type: 'token_invalid', message: '登录已过期，请重新登录' }, roomId);
      socket.disconnect(true);
      return;
    }

    // 握手直接带了 roomId 时，连上即给快照（重连场景无需再等 join）
    if (roomId > 0) {
      try {
        this.pushSnapshot(socket, await this.roomState.snapshot(roomId));
      } catch (error) {
        this.logger.warn(`连接快照失败 room=${roomId}: ${(error as Error).message}`);
      }
    }
  }

  async handleDisconnect(socket: AuthedSocket): Promise<void> {
    for (const roomId of Array.from(socket.data.rooms ?? [])) {
      await this.leaveRoom(socket, roomId, false);
    }
  }

  // ───────────────────────────── 心跳 ─────────────────────────────

  /**
   * 刷新 lastSeen 的两条通道：
   *  1) engine.io 传输层心跳（socket.io 客户端默认 25s 一次 ping/pong，服务端 engine.io 会 emit 'heartbeat'）；
   *  2) 每条业务消息的 socket.use 中间件（客户端主动发 ping/heartbeat/其它事件时）。
   * 这样即使前端暂时没接应用层心跳，也不会被 sweep 误杀。
   */
  private installHeartbeatTouch(socket: AuthedSocket): void {
    const conn = (socket as unknown as { conn?: { on?: (event: string, listener: () => void) => void } }).conn;
    conn?.on?.('heartbeat', () => {
      socket.data.lastSeen = Date.now();
    });
    if (typeof socket.use === 'function') {
      socket.use((_packet, next) => {
        socket.data.lastSeen = Date.now();
        next();
      });
    }
  }

  /** 扫描并清理 30s 无心跳连接；返回本次踢出的连接数（public 便于单测直接驱动） */
  sweepExpiredSessions(now: number = Date.now()): number {
    const sockets = this.server?.sockets?.sockets;
    if (!sockets) return 0;

    const expired: AuthedSocket[] = [];
    sockets.forEach((client) => {
      const socket = client as unknown as AuthedSocket;
      const lastSeen = Number(socket.data?.lastSeen ?? 0);
      if (lastSeen > 0 && now - lastSeen > LIVE_HEARTBEAT_TIMEOUT_MS) expired.push(socket);
    });

    for (const socket of expired) {
      const roomId = this.currentRoomId(socket) || this.handshakeRoomId(socket);
      const envelope = createEnvelope('session.expired', roomId, this.eventBus.lastSeq(roomId), {
        code: 408,
        message: '心跳超时，连接已断开',
        timeoutMs: LIVE_HEARTBEAT_TIMEOUT_MS,
      });
      socket.emit('session.expired', envelope);
      socket.disconnect(true);
    }
    return expired.length;
  }

  // ───────────────────────────── 事件处理 ─────────────────────────────

  @SubscribeMessage('join')
  async onJoin(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body: JoinRoomBody): Promise<WsAck> {
    this.touch(socket);
    const roomId = Number(body?.roomId);
    if (!Number.isFinite(roomId) || roomId <= 0) {
      return { code: ErrorCode.ROOM_NOT_FOUND, message: 'roomId 不合法' };
    }
    await socket.join(`room:${roomId}`);
    socket.data.rooms.add(roomId);
    const nickname = socket.data.user?.nickname ?? socket.data.user?.username ?? '游客';
    if (!this.presence.has(roomId)) this.presence.set(roomId, new Map());
    this.presence.get(roomId)!.set(socket.id, nickname);
    await this.emitPresence(roomId);

    const history = await this.danmakuService.history(roomId, 30);
    let snapshot: RoomSnapshot | null = null;
    try {
      snapshot = await this.roomState.snapshot(roomId);
      // 加入/重连即返回当前状态 + seq
      this.pushSnapshot(socket, snapshot);
    } catch (error) {
      this.logger.warn(`join 状态快照失败 room=${roomId}: ${(error as Error).message}`);
    }
    return { code: 0, data: { roomId, online: this.onlineCount(roomId), history, snapshot } };
  }

  @SubscribeMessage('leave')
  async onLeave(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body: LeaveRoomBody): Promise<WsAck> {
    this.touch(socket);
    const roomId = Number(body?.roomId);
    if (Number.isFinite(roomId)) await this.leaveRoom(socket, roomId);
    return { code: 0, data: { roomId } };
  }

  @SubscribeMessage('danmaku:send')
  async onDanmaku(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body: DanmakuBody): Promise<WsAck> {
    this.touch(socket);
    const user = socket.data.user;
    if (!user) return { code: ErrorCode.INVALID_CREDENTIALS, message: '请先登录后再发送弹幕' };
    const roomId = Number(body?.roomId);
    if (!Number.isFinite(roomId)) return { code: ErrorCode.ROOM_NOT_FOUND, message: 'roomId 不合法' };
    try {
      const result = await this.danmakuService.send(user, roomId, String(body?.content ?? ''), body?.color);
      // 消息事件也分配 seq 并落库，resume 时客户端能拿到漏掉的弹幕
      const event = await this.roomState.appendEvent(roomId, 'danmaku:new', result.danmaku);
      this.emitToRoom('danmaku:new', roomId, event, result.danmaku as unknown as Record<string, unknown>);
      return { code: 0, message: 'ok', data: result };
    } catch (error) {
      if (error instanceof BizError) {
        await this.emitError(socket, roomId, error.bizCode, error.message);
        return { code: error.bizCode, message: error.message };
      }
      this.logger.error(`发送弹幕失败: ${(error as Error).message}`);
      await this.emitError(socket, roomId, ErrorCode.INTERNAL_ERROR, '服务器开小差了');
      return { code: ErrorCode.INTERNAL_ERROR, message: '服务器开小差了' };
    }
  }

  /** 房间状态快照（入房/重连/控制台手动刷新） */
  @SubscribeMessage('state.snapshot')
  async onStateSnapshot(@ConnectedSocket() socket: AuthedSocket, @MessageBody() _body?: unknown): Promise<WsAck> {
    this.touch(socket);
    const roomId = this.currentRoomId(socket);
    if (!roomId) return { code: ErrorCode.ROOM_NOT_FOUND, message: '请先加入直播间' };
    try {
      const snapshot = await this.roomState.snapshot(roomId);
      this.pushSnapshot(socket, snapshot);
      return { code: 0, data: snapshot };
    } catch (error) {
      if (error instanceof BizError) {
        await this.emitError(socket, roomId, error.bizCode, error.message);
        return { code: error.bizCode, message: error.message };
      }
      return { code: ErrorCode.INTERNAL_ERROR, message: '获取房间状态失败' };
    }
  }

  /** 兼容设计文档里的 state:get 命名 */
  @SubscribeMessage('state:get')
  onStateGet(@ConnectedSocket() socket: AuthedSocket): Promise<WsAck> {
    return this.onStateSnapshot(socket);
  }

  /**
   * 设置房间数字人状态：仅房间所属主播或 admin 可操作。
   * 合法转换广播 state.changed；非法转换/无权限/参数错误都推送 error 事件并返回对应 ack。
   */
  @SubscribeMessage('state.set')
  async onStateSet(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body: StateSetBody): Promise<WsAck> {
    this.touch(socket);
    const roomId = Number(body?.roomId) || this.currentRoomId(socket);
    if (!roomId) {
      return { code: ErrorCode.INVALID_PARAMETER, message: '缺少 roomId 或尚未加入直播间' };
    }
    const nextState = body?.state;
    if (!isAvatarState(nextState)) {
      const message = 'state 必须是 idle / thinking / speaking / interrupted';
      await this.emitError(socket, roomId, ErrorCode.INVALID_PARAMETER, message);
      return { code: ErrorCode.INVALID_PARAMETER, message };
    }

    const allowed = await this.roomState.isOperator(roomId, socket.data.user);
    if (!allowed) {
      const message = '只有主播或管理员可以设置数字人状态';
      await this.emitError(socket, roomId, ErrorCode.FORBIDDEN, message);
      return { code: ErrorCode.FORBIDDEN, message };
    }

    try {
      const result = await this.roomState.transition(roomId, nextState, {
        ownerId: body?.ownerId ?? (socket.data.user ? String(socket.data.user.id) : ''),
        reason: body?.reason ?? body?.meta?.reason,
      });
      this.emitToRoom('state.changed', roomId, result.event);
      return { code: 0, message: 'ok', data: result.snapshot };
    } catch (error) {
      if (error instanceof InvalidTransitionError) {
        await this.emitError(socket, roomId, error.code, error.message);
        return { code: error.code, message: error.message };
      }
      if (error instanceof BizError) {
        await this.emitError(socket, roomId, error.bizCode, error.message);
        return { code: error.bizCode, message: error.message };
      }
      this.logger.error(`设置房间状态失败: ${(error as Error).message}`);
      return { code: ErrorCode.INTERNAL_ERROR, message: '服务器开小差了' };
    }
  }

  /**
   * 断线重连补发：从内存环形缓冲取 seq > afterSeq 的事件；
   * 缓冲缺档或为空时回退 DB 最近 100 条。先推 event.replay，再推 resume.done。
   */
  @SubscribeMessage('resume')
  async onResume(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body: ResumeBody): Promise<WsAck> {
    this.touch(socket);
    const roomId = Number(body?.roomId) || this.currentRoomId(socket);
    if (!roomId) return { code: ErrorCode.INVALID_PARAMETER, message: '缺少 roomId 或尚未加入直播间' };

    const afterSeq = Math.max(0, Math.floor(Number(body?.afterSeq) || 0));
    let events = this.eventBus.since(roomId, afterSeq);
    let source: 'memory' | 'db' = 'memory';

    const firstBuffered = this.eventBus.firstSeq(roomId);
    const hasGap = events.length > 0 && firstBuffered !== null && firstBuffered > afterSeq + 1;
    if (events.length === 0 || hasGap) {
      try {
        const fromDb = await this.roomState.eventsAfter(roomId, afterSeq);
        if (fromDb.length > 0 || events.length === 0) {
          events = fromDb;
          source = 'db';
        }
      } catch (error) {
        this.logger.warn(`resume 查询事件失败 room=${roomId}: ${(error as Error).message}`);
      }
    }

    const lastSeq = events.length > 0 ? events[events.length - 1].seq : await this.seqFor(roomId);
    if (events.length > 0) {
      socket.emit('event.replay', createEnvelope('event.replay', roomId, lastSeq, { events, source, afterSeq }));
    }
    socket.emit('resume.done', createEnvelope('resume.done', roomId, lastSeq, { lastSeq, replayed: events.length, source }));
    return { code: 0, data: { lastSeq, replayed: events.length, source } };
  }

  /** 应用层心跳：刷新 lastSeen + 回 heartbeat:ack 信封 */
  @SubscribeMessage('heartbeat')
  async onHeartbeat(@ConnectedSocket() socket: AuthedSocket, @MessageBody() _body?: unknown): Promise<WsAck> {
    this.touch(socket);
    const roomId = this.currentRoomId(socket);
    const seq = await this.seqFor(roomId);
    const serverTs = Date.now();
    socket.emit('heartbeat:ack', createEnvelope('heartbeat:ack', roomId, seq, { serverTs }));
    return { code: 0, data: { serverTs } };
  }

  /** 旧版延迟探测：保留 ack 形状，同时补一条 pong 信封 */
  @SubscribeMessage('ping')
  async onPing(@ConnectedSocket() socket: AuthedSocket, @MessageBody() body?: { t?: number }): Promise<WsAck> {
    this.touch(socket);
    const roomId = this.currentRoomId(socket);
    const seq = await this.seqFor(roomId);
    const serverTime = Date.now();
    socket.emit('pong', createEnvelope('pong', roomId, seq, { t: body?.t ?? null, serverTime }));
    return { code: 0, data: { t: body?.t ?? null, serverTime } };
  }

  // ───────────────────────────── 广播 ─────────────────────────────

  /** 礼物广播（gift 模块调用）：写事件 + 广播；写入失败降级为无 seq 广播，不阻断送礼主流程 */
  async broadcastGift(roomId: number, payload: Record<string, unknown>): Promise<void> {
    try {
      const event = await this.roomState.appendEvent(roomId, 'gift:new', payload);
      this.emitToRoom('gift:new', roomId, event, payload);
    } catch (error) {
      this.logger.warn(`礼物事件写入失败（降级广播） room=${roomId}: ${(error as Error).message}`);
      const seq = await this.seqFor(roomId).catch(() => 0);
      this.emitToRoom('gift:new', roomId, createEnvelope('gift:new', roomId, seq, payload), payload);
    }
  }

  /** 开播/下播状态广播 */
  async broadcastLiveStatus(roomId: number, status: string): Promise<void> {
    const data = { status, at: new Date().toISOString() };
    try {
      const event = await this.roomState.appendEvent(roomId, 'live:status', data);
      this.emitToRoom('live:status', roomId, event, { roomId, ...data });
    } catch (error) {
      this.logger.warn(`开播状态事件写入失败（降级广播） room=${roomId}: ${(error as Error).message}`);
      const seq = await this.seqFor(roomId).catch(() => 0);
      this.emitToRoom('live:status', roomId, createEnvelope('live:status', roomId, seq, data), { roomId, ...data });
    }
  }

  onlineCount(roomId: number): number {
    return this.presence.get(roomId)?.size ?? 0;
  }

  // ───────────────────────────── 内部工具 ─────────────────────────────

  private async leaveRoom(socket: AuthedSocket, roomId: number, leaveSocketRoom = true): Promise<void> {
    if (leaveSocketRoom) await socket.leave(`room:${roomId}`);
    socket.data.rooms?.delete(roomId);
    const members = this.presence.get(roomId);
    if (!members) return;
    members.delete(socket.id);
    if (members.size === 0) this.presence.delete(roomId);
    await this.emitPresence(roomId);
  }

  private async emitPresence(roomId: number): Promise<void> {
    const online = this.onlineCount(roomId);
    const seq = await this.seqFor(roomId);
    const envelope = createEnvelope('presence', roomId, seq, { online, members: this.listMembers(roomId) });
    this.emitToRoom('presence', roomId, envelope, { roomId, online });
  }

  private listMembers(roomId: number): string[] {
    const sockets = this.server?.sockets?.sockets;
    if (!sockets) return [];
    const members: string[] = [];
    sockets.forEach((client) => {
      const socket = client as unknown as AuthedSocket;
      if (socket.data?.rooms?.has(roomId)) {
        members.push(socket.data.user?.nickname ?? socket.data.user?.username ?? '游客');
      }
    });
    return members;
  }

  private emitSystem(socket: AuthedSocket, payload: Record<string, unknown>, roomId: number): void {
    // 连接级提示没有房间 seq，复用 0；旧字段平铺到顶层方便老前端读取
    socket.emit('system', { ...payload, ...createEnvelope('system', roomId, 0, payload) });
  }

  private pushSnapshot(socket: AuthedSocket, snapshot: RoomSnapshot): void {
    socket.emit('state.snapshot', createEnvelope('state.snapshot', snapshot.roomId, snapshot.seq, snapshot));
  }

  private async emitError(socket: AuthedSocket, roomId: number, code: number, message: string): Promise<void> {
    const seq = await this.seqFor(roomId);
    socket.emit('error', createEnvelope('error', roomId, seq, { code, message }));
  }

  /** 广播信封：同时平铺旧 payload 字段（信封字段优先），兼容旧前端监听 */
  private emitToRoom(event: string, roomId: number, envelope: WsEnvelope, legacy?: Record<string, unknown>): void {
    if (!this.server) return;
    const payload = legacy ? { ...legacy, ...envelope } : envelope;
    this.server.to(`room:${roomId}`).emit(event, payload);
  }

  /** 当前房间事件序号：内存缓冲 + 状态缓存取大者 */
  private async seqFor(roomId: number): Promise<number> {
    if (!Number.isFinite(roomId) || roomId <= 0) return 0;
    const buffered = this.eventBus.lastSeq(roomId);
    try {
      return Math.max(buffered, await this.roomState.currentSeq(roomId));
    } catch {
      return buffered;
    }
  }

  private touch(socket: AuthedSocket): void {
    socket.data.lastSeen = Date.now();
  }

  private currentRoomId(socket: AuthedSocket): number {
    for (const roomId of socket.data.rooms ?? []) return roomId;
    return 0;
  }

  private handshakeRoomId(socket: AuthedSocket): number {
    const value = socket.handshake?.auth?.roomId ?? socket.handshake?.query?.roomId;
    const roomId = Number(value);
    return Number.isFinite(roomId) && roomId > 0 ? roomId : 0;
  }
}
