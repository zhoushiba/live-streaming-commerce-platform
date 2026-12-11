import { Global, Module } from '@nestjs/common';

import { InMemoryRoomEventBus, ROOM_EVENT_BUS } from './event-bus';
import { RoomStateService } from './room-state.service';

/**
 * 实时状态模块（V1.1）：数字人房间状态机 + 房间级事件序号 + 断线重连补发。
 *
 * 多实例预留：
 *  - ROOM_EVENT_BUS 现在是进程内实现；换集群部署时只需提供一个新的 RoomEventBus 实现
 *    （如 RedisRoomEventBus）并在这里替换 useClass，业务代码不用动；
 *  - socket.io 跨实例广播通过 @socket.io/redis-adapter 完成，本轮不引入依赖；
 *  - 即使不接 Redis，resume 也会回退 DB（live_room_events），seq 与补发仍然正确。
 */
@Global()
@Module({
  providers: [
    RoomStateService,
    {
      provide: ROOM_EVENT_BUS,
      useClass: InMemoryRoomEventBus,
    },
  ],
  exports: [RoomStateService, ROOM_EVENT_BUS],
})
export class LiveModule {}
