# 更新日志

本项目遵循语义化版本（SemVer），日期使用 UTC+8。

## V1.1.0（2026-12-11）

本轮为「有状态长连接」增量升级：不重写既有电商链路、不新增第三方依赖、不改变既有事件名与 HTTP 行为。

### 新增

- **直播间状态机**：`idle → thinking → speaking → interrupted → thinking`（另允许回到 `idle`）。非法转换被拒绝并返回 `error` 事件，不写库、不推进序号。
- **房间级事件序号 seq**：新增 `live_room_events(id, room_id, seq, type, payload_json, created_at)`，`UNIQUE(room_id, seq)`；状态变更与弹幕、礼物、直播状态等推送共用同一个房间发号器。
- **统一事件信封**：所有服务端推送均为 `{ v: 1, type, roomId, seq, ts, data }`，旧事件名（`danmaku:new` / `gift:new` / `live:status` / `presence` 等）的原有字段仍平铺在顶层以兼容旧前端。
- **状态相关事件**：`state.set`（主播/管理员设置状态）、`state.snapshot`（加入/重连返回当前状态与 seq）、`state.changed`（状态变更广播）、`state:get`（查询别名）。
- **断线补齐**：`resume { afterSeq }` 优先从内存环形缓冲（每房间 200 条）补发 `event.replay`，缓冲缺失时回退数据库最近 100 条，并返回 `resume.done`。
- **心跳与超时清理**：`ping` / `heartbeat` 刷新连接活跃时间，后台 sweep 每 15s 清理超过 30s 无心跳的连接；踢出前推送 `session.expired`。
- **多实例预留**：广播抽象为 `RoomEventBus` 接口，默认 `InMemoryRoomEventBus`；后续可替换为 Redis 实现 + socket.io Redis adapter（仅注释说明，本轮不引入依赖）。

### 变更

- `live_room` 表新增列：`avatar_state`（默认 `idle`）、`state_seq`（默认 0）、`state_updated_at`；启动时通过 `ensureLiveStateSchema()` 自动兼容已有 SQLite 数据库。
- `GiftService` / `AdminService` 的广播调用改为 `await`，以保证礼物与直播状态事件先落库拿到 seq 再推送。
- Swagger 文档版本号更新为 `1.1.0`。

### 兼容

- 既有事件名、ack 结构与全部 HTTP 接口保持不变；前端 `DanmakuPanel` 无需修改即可工作（旧字段平铺在信封顶层）。
- 数据库迁移为幂等增量（`hasTable` / `hasColumn` 判断），不破坏已有数据。

### 测试

- 基线 V1.0.0：6 个测试套件 / 73 个用例全部通过；`npm.cmd run build` 通过。
- V1.1.0：7 个测试套件 / 82 个用例全部通过（新增 `backend/test/live-state.spec.ts`，覆盖状态机合法/非法、seq 单调、resume 补齐、snapshot、心跳超时清理等 9 例）；`npm.cmd run build` 通过。
