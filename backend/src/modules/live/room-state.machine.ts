/**
 * 数字人房间状态机（V1.1）。
 *
 * 设计原则：
 *  - 状态只在白名单内迁移，任何非法迁移都必须显式拒绝（抛 InvalidTransitionError）；
 *  - 迁移表集中在一处，服务层 / 网关 / 单测共用同一份定义，避免三处各写一份 if；
 *  - 只做纯函数，不依赖数据库与框架，方便单测与后续固化为状态图。
 *
 * 合法迁移（设计文档 06-refactor-live-streaming.md）：
 *
 *   idle ──▶ thinking ──▶ speaking ──▶ interrupted
 *     ▲          │            │             │
 *     │          ▼            ▼             │
 *     └──────── idle ◀────── idle            │
 *                ▲                          │
 *                └──────── thinking ◀───────┘
 */
export const AVATAR_STATES = ['idle', 'thinking', 'speaking', 'interrupted'] as const;

export type AvatarState = (typeof AVATAR_STATES)[number];

/** 直播间初始数字人状态 */
export const INITIAL_AVATAR_STATE: AvatarState = 'idle';

/** 合法迁移白名单：from -> 允许的 to 列表 */
export const TRANSITIONS: Readonly<Record<AvatarState, readonly AvatarState[]>> = {
  idle: ['thinking'],
  thinking: ['speaking', 'idle'],
  speaking: ['interrupted', 'idle'],
  interrupted: ['thinking', 'idle'],
};

export function isAvatarState(value: unknown): value is AvatarState {
  return typeof value === 'string' && (AVATAR_STATES as readonly string[]).includes(value);
}

export function canTransition(from: AvatarState, to: AvatarState): boolean {
  const allowed = TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

/** 非法状态迁移：网关层映射成 error 事件（code=409），HTTP 层映射成 409 */
export class InvalidTransitionError extends Error {
  readonly code = 409;

  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`非法状态转换：${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function assertTransition(from: AvatarState, to: AvatarState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}
