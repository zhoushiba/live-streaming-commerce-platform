import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Knex } from 'knex';

import { BizErrors } from '../../common/errors/business.exception';
import { toIso } from '../../common/utils/time.util';
import { KNEX } from '../../database/knex.factory';
import { TABLES, ensureLiveStateSchema } from '../../database/schema';
import {
  AvatarState,
  INITIAL_AVATAR_STATE,
  assertTransition,
  isAvatarState,
} from './room-state.machine';
import {
  ROOM_EVENT_BUS,
  RoomEventBus,
  WsEnvelope,
  createEnvelope,
} from './event-bus';

/** resume 回退 DB 时最多补发的事件条数（设计约定） */
export const RESUME_DB_LIMIT = 100;

/** 房间状态快照：对外协议字段（state.snapshot 的 data） */
export interface RoomSnapshot {
  roomId: number;
  state: AvatarState;
  ownerId: string;
  seq: number;
  stateUpdatedAt: string | null;
}

export interface TransitionOptions {
  ownerId?: string;
  reason?: string;
}

export interface TransitionResult {
  from: AvatarState;
  to: AvatarState;
  snapshot: RoomSnapshot;
  event: WsEnvelope<{
    from: string;
    to: string;
    ownerId: string;
    reason: string;
    stateUpdatedAt: string | null;
  }>;
}

interface RoomRow {
  id?: number | string;
  avatar_state?: string | null;
  state_seq?: number | string | null;
  state_updated_at?: unknown;
}

interface EventRow {
  seq: number | string;
  type: string;
  payload_json: string | null;
}

/**
 * 房间状态与事件服务（V1.1）。
 *
 * 职责：
 *  - 数字人状态机迁移：内存 Map 缓存当前状态 + 每次迁移写 live_room 并追加一条 live_room_events；
 *  - 房间级 seq：live_room.state_seq 是唯一发号器，事务内 read-modify-write（MySQL 用 forUpdate 行锁，
 *    SQLite 单连接天然串行），保证同一房间 seq 单调递增且 UNIQUE(room_id, seq)；
 *  - 事件历史：写 live_room_events，resume 时 DB 兜底；
 *  - 权限判定：只有房间所属主播或 admin 可以操作数字人状态。
 *
 * 前端/网关只通过本服务改状态，不直接写表；事件均返回统一信封，由网关负责广播。
 */
@Injectable()
export class RoomStateService implements OnModuleInit {
  private readonly logger = new Logger(RoomStateService.name);
  /** 房间状态内存缓存：roomId -> 最新快照（迁库成功后才更新，失败不污染缓存） */
  private readonly cache = new Map<number, RoomSnapshot>();

  constructor(
    @Inject(KNEX) private readonly db: Knex,
    @Inject(ROOM_EVENT_BUS) private readonly eventBus: RoomEventBus,
  ) {}

  async onModuleInit(): Promise<void> {
    // migrate() 已包含这些 DDL；这里再 ensure 一次，兼容「已有 sqlite 但没跑新迁移」的部署
    try {
      await ensureLiveStateSchema(this.db);
    } catch (error) {
      this.logger.warn(`房间状态表 ensure 失败（不影响启动，请检查数据库迁移）：${(error as Error).message}`);
    }
  }

  /** 清理内存缓存（测试与运维排查用） */
  clearCache(roomId?: number): void {
    if (roomId === undefined) this.cache.clear();
    else this.cache.delete(roomId);
  }

  private async ensureRoom(roomId: number): Promise<RoomRow> {
    const row = (await this.db(TABLES.liveRoom)
      .where({ id: roomId })
      .first('id', 'avatar_state', 'state_seq', 'state_updated_at')) as RoomRow | undefined;
    if (!row) throw BizErrors.notFound('直播间不存在');
    return row;
  }

  private toSnapshot(row: RoomRow): RoomSnapshot {
    const state = isAvatarState(row.avatar_state) ? row.avatar_state : INITIAL_AVATAR_STATE;
    return {
      roomId: Number(row.id),
      state,
      ownerId: '',
      seq: Number(row.state_seq ?? 0),
      stateUpdatedAt: toIso(row.state_updated_at),
    };
  }

  /** 当前状态快照：先读内存缓存，未命中回源 DB 并填充缓存 */
  async snapshot(roomId: number): Promise<RoomSnapshot> {
    const cached = this.cache.get(roomId);
    if (cached) return cached;
    const snapshot = this.toSnapshot(await this.ensureRoom(roomId));
    this.cache.set(roomId, snapshot);
    return snapshot;
  }

  /** 当前房间事件序号（不含缓冲未落库事件；正常都在事务提交后进缓冲） */
  async currentSeq(roomId: number): Promise<number> {
    const cached = this.cache.get(roomId);
    if (cached) return cached.seq;
    return (await this.snapshot(roomId)).seq;
  }

  /**
   * 状态机迁移：校验 from -> to，更新 live_room 并追加 state.changed 事件。
   * 非法迁移抛 InvalidTransitionError（不会写任何表）。
   */
  async transition(roomId: number, to: AvatarState, options: TransitionOptions = {}): Promise<TransitionResult> {
    const ownerId = options.ownerId ?? '';
    const reason = options.reason ?? '';

    const result = await this.db.transaction(async (trx) => {
      const row = (await trx(TABLES.liveRoom)
        .where({ id: roomId })
        .forUpdate()
        .first('id', 'avatar_state', 'state_seq', 'state_updated_at')) as RoomRow | undefined;
      if (!row) throw BizErrors.notFound('直播间不存在');

      const from = isAvatarState(row.avatar_state) ? row.avatar_state : INITIAL_AVATAR_STATE;
      assertTransition(from, to);

      const now = new Date();
      const seq = Number(row.state_seq ?? 0) + 1;
      const snapshot: RoomSnapshot = {
        roomId,
        state: to,
        ownerId,
        seq,
        stateUpdatedAt: now.toISOString(),
      };
      const event = createEnvelope('state.changed', roomId, seq, {
        from,
        to,
        ownerId,
        reason,
        stateUpdatedAt: snapshot.stateUpdatedAt,
      });

      await trx(TABLES.liveRoom).where({ id: roomId }).update({
        avatar_state: to,
        state_seq: seq,
        state_updated_at: now,
        updated_at: now,
      });
      await trx(TABLES.liveRoomEvent).insert({
        room_id: roomId,
        seq,
        type: 'state.changed',
        payload_json: JSON.stringify(event),
        created_at: now,
      });
      return { from, to, snapshot, event };
    });

    this.cache.set(roomId, result.snapshot);
    this.eventBus.append(result.event);
    return result;
  }

  /**
   * 追加一条房间事件（弹幕/礼物/开播状态等消息事件）。
   * 与 transition 共用同一个 seq 发号器，保证所有房间事件全局有序。
   */
  async appendEvent<T>(roomId: number, type: string, data: T): Promise<WsEnvelope<T>> {
    const event = await this.db.transaction(async (trx) => {
      const row = (await trx(TABLES.liveRoom)
        .where({ id: roomId })
        .forUpdate()
        .first('id', 'state_seq')) as RoomRow | undefined;
      if (!row) throw BizErrors.notFound('直播间不存在');

      const seq = Number(row.state_seq ?? 0) + 1;
      const now = new Date();
      const envelope = createEnvelope(type, roomId, seq, data);
      await trx(TABLES.liveRoom).where({ id: roomId }).update({
        state_seq: seq,
        updated_at: now,
      });
      await trx(TABLES.liveRoomEvent).insert({
        room_id: roomId,
        seq,
        type,
        payload_json: JSON.stringify(envelope),
        created_at: now,
      });
      return envelope;
    });

    this.eventBus.append(event);
    const cached = this.cache.get(roomId);
    if (cached) this.cache.set(roomId, { ...cached, seq: event.seq });
    return event;
  }

  /** 读 DB 中 seq > afterSeq 的事件（升序，最多 limit 条），resume 的兜底路径 */
  async eventsAfter(roomId: number, afterSeq: number, limit = RESUME_DB_LIMIT): Promise<WsEnvelope[]> {
    const rows = (await this.db(TABLES.liveRoomEvent)
      .where('room_id', roomId)
      .andWhere('seq', '>', afterSeq)
      .orderBy('seq', 'asc')
      .limit(limit)
      .select('seq', 'type', 'payload_json')) as EventRow[];
    return rows.map((row) => this.parseEventRow(roomId, row));
  }

  private parseEventRow(roomId: number, row: EventRow): WsEnvelope {
    const seq = Number(row.seq);
    const type = String(row.type ?? '');
    if (row.payload_json) {
      try {
        const parsed = JSON.parse(row.payload_json) as Partial<WsEnvelope> | null;
        if (parsed && typeof parsed === 'object' && parsed.v === 1) {
          return {
            v: 1,
            type: type || String(parsed.type ?? ''),
            roomId: Number(parsed.roomId ?? roomId),
            seq,
            ts: Number(parsed.ts ?? Date.now()),
            data: parsed.data,
          };
        }
      } catch {
        // 历史脏数据：降级成空负载，保证 resume 不整体失败
      }
    }
    return createEnvelope(type, roomId, seq, null);
  }

  /** 是否允许该用户操作房间数字人状态：admin 全量放行，主播仅限自己的房间 */
  async isOperator(roomId: number, user?: { id: number; role: string }): Promise<boolean> {
    if (!user) return false;
    if (user.role === 'admin') return true;
    const row = (await this.db(`${TABLES.liveRoom} as r`)
      .leftJoin(`${TABLES.anchor} as a`, 'a.id', 'r.anchor_id')
      .where('r.id', roomId)
      .first('a.user_id as anchor_user_id', 'r.id as room_id')) as { anchor_user_id?: number | string } | undefined;
    if (!row) return false;
    return Number(row.anchor_user_id) === Number(user.id);
  }
}
