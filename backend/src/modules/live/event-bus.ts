import { Injectable } from '@nestjs/common';

/**
 * 房间事件总线（V1.1 多实例预留）。
 *
 * 现状：默认 InMemoryRoomEventBus，每个后端进程维护「每房间最近 200 条事件」的环形缓冲，
 * 供断线重连 resume 时快速补发；缓冲缺失（进程重启 / 超出 200 条 / 多实例）时回退 DB
 * 的 live_room_events 最近 100 条，因此正确性不依赖缓冲。
 *
 * 多实例部署时的扩展点（本轮不引入依赖，只保留接口与注释）：
 *  1) 广播层：给 socket.io 挂 @socket.io/redis-adapter，`server.to(room).emit()` 即可跨实例；
 *  2) 事件缓冲层：实现 RedisRoomEventBus（同一接口）：
 *       - append：LPUSH room:events:{roomId} <payload> + LTRIM 0 199 + EXPIRE；
 *       - since ：LRANGE 后过滤 seq，或 ZRANGEBYSCORE（score=seq）；
 *       - lastSeq：从 Redis 读，未命中回源 DB；
 *  3) 不需要强一致时也可以不接 Redis：DB 兜底已能保证 seq 单调与补发正确，只是多一次查询。
 *
 * 约定：seq 由 RoomStateService 统一分配（live_room.state_seq），event-bus 只做缓冲，不生成 seq。
 */
export const ROOM_EVENT_BUS = Symbol('ROOM_EVENT_BUS');

/** 每房间内存环形缓冲上限 */
export const ROOM_EVENT_BUFFER_SIZE = 200;

/** 统一的 WebSocket 推送信封：所有服务端推送都带这个结构 */
export interface WsEnvelope<T = unknown> {
  /** 协议版本，后续不兼容升级时 +1 */
  v: 1;
  /** 事件名，和 socket.io 事件名一致，如 state.changed / danmaku:new */
  type: string;
  /** 房间 ID（连接级事件为 0） */
  roomId: number;
  /** 房间级单调递增序号（连接级事件/控制事件可能复用当前值） */
  seq: number;
  /** 服务端生成时间戳（毫秒） */
  ts: number;
  /** 业务负载 */
  data: T;
}

export function createEnvelope<T>(type: string, roomId: number, seq: number, data: T, ts = Date.now()): WsEnvelope<T> {
  return { v: 1, type, roomId, seq, ts, data };
}

export interface RoomEventBus {
  /** 追加一条已分配 seq 的事件到缓冲 */
  append(event: WsEnvelope): void;
  /** 取 seq > afterSeq 的缓冲事件（升序） */
  since(roomId: number, afterSeq: number): WsEnvelope[];
  /** 缓冲里最早一条事件的 seq；没有缓冲返回 null（用于识别断档） */
  firstSeq(roomId: number): number | null;
  /** 缓冲里最后一条事件的 seq；没有缓冲返回 0 */
  lastSeq(roomId: number): number;
  /** 清空缓冲（房间可指定；测试/重启场景用） */
  clear(roomId?: number): void;
}

/**
 * 单进程默认实现：Map<roomId, WsEnvelope[]>，只保留最近 ROOM_EVENT_BUFFER_SIZE 条。
 * 注意：按 seq 严格升序追加（RoomStateService 在事务内分配 seq，天然有序）。
 */
@Injectable()
export class InMemoryRoomEventBus implements RoomEventBus {
  private readonly buffers = new Map<number, WsEnvelope[]>();

  append(event: WsEnvelope): void {
    const list = this.buffers.get(event.roomId) ?? [];
    list.push(event);
    if (list.length > ROOM_EVENT_BUFFER_SIZE) {
      list.splice(0, list.length - ROOM_EVENT_BUFFER_SIZE);
    }
    this.buffers.set(event.roomId, list);
  }

  since(roomId: number, afterSeq: number): WsEnvelope[] {
    return (this.buffers.get(roomId) ?? []).filter((event) => event.seq > afterSeq);
  }

  firstSeq(roomId: number): number | null {
    const list = this.buffers.get(roomId);
    return list && list.length > 0 ? list[0].seq : null;
  }

  lastSeq(roomId: number): number {
    const list = this.buffers.get(roomId);
    return list && list.length > 0 ? list[list.length - 1].seq : 0;
  }

  clear(roomId?: number): void {
    if (roomId === undefined) this.buffers.clear();
    else this.buffers.delete(roomId);
  }
}
