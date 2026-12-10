# 独立同步服务：本地歌单完整列表同步

日期：2026-09-16。状态：方案已获用户确认，实现、协议回归、代码审查及两端构建已完成；尚未部署线上服务。

以下“当前功能核查／两端现状”记录修改前基线。最终使用说明和验证范围见 [歌单完整列表同步说明](../../playlist-profile-sync.md)。

## 用户确认的范围

同步本地歌单的完整列表，包括顺序、我的／外部分组、封面和简介。歌单里的歌曲继续参与现有列表同步。两端连接同一个独立服务账号后，任一端的修改都应传到其他设备，并在断线重连、服务重启后保留。

“歌单列表”在本次指本地列表，不包含平台账号下独立缓存的云歌单目录。创建时间沿用两端已有的可移植资料协议一起传递。

## 当前功能核查

检查对象为三个工作区的当前源码，包含已有未提交改动；不是仅检查 Git HEAD，也不是对线上部署版本的确认。

| 功能 | 独立服务当前状态 | 源码依据 |
| --- | --- | --- |
| 歌单和歌曲 | `list:1`；试听列表、我的收藏、自建／导入歌单；歌单创建、删除、改名、排序；歌曲添加、移动、删除、更新、排序、覆盖、清空 | `src/types/list_sync.d.ts`、`src/modules/list/sync/handler.ts`、`src/modules/list/listDataManage.ts` |
| 首次同步和离线合并 | 双向合并、单向覆盖、完全覆盖；保存每台设备的共同快照，重连时处理离线增删改 | `src/modules/list/sync/sync.ts`、`src/modules/list/snapshotDataManage.ts` |
| 屏蔽列表 | `dislike:1`；规则同步、合并／覆盖、快照 | `src/modules/dislike/` |
| 自定义音源 | 已有 `userApi:1`；以桌面拥有者为发布源，服务端保存脚本与资料、分发给其他设备，手机不能上传覆盖 | `src/modules/userApi/sync/sync.ts`、`src/modules/userApi/sync/handler.ts` |
| 一起听 | `party:1`；房间、密码、成员、房主／全员控制、播放状态和进度、速率、队列、房主转移、移除成员、断线恢复 | `src/modules/party/`、`docs/party-sync-api.md` |
| 账号和连接 | 多用户数据空间、连接码、设备密钥、加密认证握手、心跳、失败连接限制；同步消息为 JSON／gzip，HTTPS 由反向代理提供 | `src/server/auth.ts`、`src/server/server.ts`、`src/utils/tools.ts`、`src/user/` |
| 数据保存和运行 | 歌单／屏蔽规则快照、快照保留上限与恢复说明；配置文件和环境变量；Node、PM2、Docker 启动方式 | `src/constants.ts`、`src/modules/list/snapshotDataManage.ts`、`Readme.md` |
| 歌单分组、封面、简介、创建时间 | 独立服务没有 `listProfile` 模块、能力声明、RPC 或存储 | `src/modules/index.ts`、`src/constants.ts`、`src/types/ws.d.ts` |

音源存在明确的版本差异：当前桌面和手机声明 `userApi:2`，能力协商要求服务版本至少为 2，因此连接这个 v1 独立服务时不会启用音源同步。不能因源码里存在音源模块就认为当前三端音源链路已经可用；升级音源协议不纳入本次歌单改动。

## 两端现状与缺口

- 桌面作为服务器已经支持 `listProfile:1`，使用共同快照逐字段合并资料。
- 手机作为客户端已经支持 `listProfile:1`，已有资料存储、RPC、变更通知和关闭连接清理。
- 桌面作为客户端没有注册资料模块、创建资料 RPC 队列或声明资料能力。
- 独立服务只有 `list / dislike / party / userApi` 四项能力。

依据：

- 桌面 `src/main/modules/sync/server/modules/listProfile/index.ts`
- 桌面 `src/main/modules/sync/client/modules/index.ts`
- 桌面 `src/main/modules/sync/client/client.ts`
- 桌面 `src/main/modules/sync/client/sync/handler.ts`
- 桌面 `src/main/modules/sync/listProfileEvent.ts`
- 手机 `src/plugins/sync/client/modules/listProfile/index.ts`
- 手机 `src/plugins/sync/client/modules/index.ts`

## 方案比较与选择

1. **推荐：扩展可选 `listProfile:1`。** 歌单身份、名字、顺序和歌曲继续走 `list:1`；资料单独交换。复用手机已实现的协议及桌面已有的合并／存储入口，兼容旧设备。
2. 把资料直接加入 `list:1`。看似少一个模块，但旧设备会忽略或裁剪未知字段，影响快照哈希和合并，不能可靠保护资料。
3. 设计新的整包歌单协议。需要三端重新实现协商、存储、合并和迁移，当前需求没有必要承担这项成本。

采用方案 1。

## 数据和协议

资料快照保持两端现有结构：

```ts
interface ProfileSnapshot {
  version: 1
  listIds: string[]
  profiles: Record<string, {
    description?: string
    coverUrl?: string
    group?: 'mine' | 'external'
    createdAt?: number
  }>
}
```

- 歌单名字、全局顺序和歌曲由 `list:1` 管理，分组改变及组内排序最终由这两项能力共同反映。
- 只传 HTTP(S) 封面链接，不传本地图片文件。空字符串表示清空封面或简介；旧设备缺少字段不视为清空。
- `managed / provider / kind / accountKey` 等本机账号管理字段不进入资料快照；接收资料不改变本机账号权限。
- 保持现有协议上限：10,000 个列表／资料条目、256 字符 ID、4,000 字符简介、2,048 字符封面 URL；JSON 字符串长度不得超过 8 × 1024 × 1024（沿用现有字符计数，不是 UTF-8 字节计数）。拒绝危险对象键和不支持的版本。
- 显式选择的分组优先于显示时推导的默认分组；不会把界面推导值自动写回并覆盖其他设备的选择。

RPC 保持手机现有接口：服务调用客户端的 `profile_sync_get`、`profile_sync_apply(base, next)`、`profile_sync_finished`；客户端通过 `profile_sync_request` 请求下一轮同步。

## 独立服务改动

新增 `src/modules/listProfile/`，职责分为资料校验／合并、按用户保存状态、同步轮次和事件通知。

- 在用户数据目录新增版本化资料文件，保存当前资料及按设备区分的共同快照与冲突方向。
- 写入经过同一用户的顺序队列；临时文件完整写入并关闭后原子替换，写入失败保留上一份已提交状态并返回错误，不报告同步成功。
- 不同用户的数据、共同快照和广播互相隔离；移除设备时清理对应共同快照。
- 注册能力、RPC 队列、类型、用户空间和事件。首次连接及能力切换都先完成 `list`，再启动 `listProfile`。
- 列表同步失败、被取消或关闭时不得启动资料同步。关闭列表同步会同时停止资料同步，重开时按相同顺序恢复。
- 每台设备最多运行一个资料轮次，轮次中的新通知合并成后续处理；同一用户的存储变更按最新状态合并，避免多个设备覆盖彼此修改。
- 首次冲突方向沿用本次列表合并／覆盖选择，处理客户端与服务端视角的转换；已有共同快照时逐字段三方合并，保留不同字段的离线编辑。
- 对端确认资料应用后才推进该设备的共同快照。超时、断线或磁盘失败保留上次共同快照，重连可重试；不收敛的交换最多 20 轮后报错断开。
- 处理歌单创建、删除、整表覆盖和资料变化。资料先于歌单到达时可以暂存；经过列表同步确认的删除必须清除资料，旧设备重连不能使已删除资料复活。
- 同一用户的其他已就绪设备收到后续变更；不会把未完成的列表初始化当作删除依据。

旧版 `list:1` 的数据文件和 RPC 结构保持兼容，不向未协商 `listProfile` 的设备发送新增 RPC。

## 桌面客户端改动

新增客户端资料模块并注册能力、队列、就绪状态和连接清理。复用 `listProfileEvent.ts` 的 `getProfileSnapshot`、`applyProfileSnapshot` 和数据库写入入口，确保同步后界面能收到已提交资料通知。

本地资料或歌单变化触发资料请求；远程应用引发的通知需要去重／合并，避免无限互相通知。断开连接时移除监听，重新连接后只注册一次。桌面原有作为同步服务器的功能继续通过回归测试。

手机现有协议预计可直接连接；实施时用真实手机 RPC handlers 做兼容测试，若发现本次链路必需的缺口则仅补齐这些部分。

## 验收

1. 新建空歌单、改名、删除、移动歌单、组内排序、跨组移动，经过独立服务在两端一致。
2. 封面、简介、创建时间双向同步；空字符串清空有效；缺少资料字段的旧设备不会清空新资料。
3. 两台设备同时在线更新不同字段、同时编辑同字段，结果分别符合字段合并和冲突方向。
4. 首次连接、离线修改、重连、服务端重启后仍能合并，资料存储经实际文件读回验证。
5. 资料先到、歌单后到、删除后重连、同步过程中编辑和重复通知均能收敛。
6. 磁盘写入失败、对端应用失败、对端确认丢失不推进共同快照；重试可恢复。
7. 不同同步账号互不收到数据；移除设备后清理共同快照。
8. 老客户端只使用原能力；列表／资料开关顺序正确；重新连接不重复注册监听。
9. 用独立服务模块、桌面客户端模块、手机客户端模块及实际 RPC 编解码进行三端集成测试；加上服务类型检查、桌面相关类型检查和改动文件 lint。

测试使用临时数据目录，不接入用户实际歌单库。若没有真实设备运行验收，交付时明确区分自动化协议验证与设备验证。实现和构建完成不等于线上服务已更新。

## 本次已执行的基线验证

- 服务端：`./node_modules/.bin/tsc.cmd --noEmit`，退出码 0。
- 服务端：`node -r ts-node/register -r tsconfig-paths/register tests/userApiSync.test.ts`，退出码 0。
- 桌面：`node --test scripts/test-list-profile-sync.js scripts/test-sync-client-compatibility.js scripts/test-sync-rpc-wire-compatibility.js`，31 项通过，0 失败、0 跳过；其中包含实际手机资料 handlers 与桌面服务器资料模块的协议测试。

这些验证说明现有基线可运行；尚不证明待新增的独立服务资料同步链路已经实现。
