# lx-music-script change log

All notable changes to this project will be documented in this file.

Project versioning adheres to [Semantic Versioning](http://semver.org/).
Commit convention is based on [Conventional Commits](http://conventionalcommits.org).
Change log format is based on [Keep a Changelog](http://keepachangelog.com/).

## [2.2.1](https://github.com/starkyYourEyes/lx-music-sync-server/compare/v2.2.0...v2.2.1) - 2026-12-26

### 升级说明

从 2.2.0 升级，按 [Readme 的「升级新版本」](https://github.com/starkyYourEyes/lx-music-sync-server#升级新版本)操作，配置和数据都不用改。有两种情况，操作前要先多做一步：

- 从 2.1.2 升到 2.2.0 后，设备一直连不上的：先照下面两条改好 `config.js`。升级以后，在设备上重新启用同步
- 用 Git 更新源码，又执行过 `npm audit fix` 的：先执行 `git checkout package-lock.json`，不然更新会中止

从 2.1.2 可以直接升到 2.2.1，先看 [2.2.0 的升级说明](https://github.com/starkyYourEyes/lx-music-sync-server/releases/tag/v2.2.0)。最要紧的有两条，都是在启动新版服务前改 `config.js`（用 Docker 的，构建镜像前就要改好）：

- 听歌时间同步默认开启，客户端连上后会自动上传听歌记录，包括以前的。不想上传的，在 `users: [` 的上面加一行 `'listeningTime.enabled': false,`
- 用户是在 `config.js` 里用 `'env.LX_USER_名字'` 设置的，要改成 `'env.LX_USER_env.名字'`，才能接着用原来的数据。不改的话，设备要重新输入连接码（2.2.0 是一直连不上），服务端的歌单也从空的开始

### 修复

- 给用户改名后，配对过的设备一直连不上，也不会再要求输入连接码。更新服务端后，重新启用同步，或者重新打开软件，就会要求输入（手机上在设置的「数据同步」里）。改名前先看 [Readme 的「改用户名或连接码」](https://github.com/starkyYourEyes/lx-music-sync-server#改用户名或连接码)
- 更新 `ws` 和 `flatted`，修复这两个依赖已知的漏洞。从源码安装时，npm 还会提示构建工具有漏洞，服务运行时用不到它们，不用处理

## [2.2.0](https://github.com/starkyYourEyes/lx-music-sync-server/compare/91a1205...v2.2.0) - 2026-12-25

### 升级说明

可以从 2.1.2 直接升级，步骤见 [Readme 的「升级新版本」](https://github.com/starkyYourEyes/lx-music-sync-server#升级新版本)。保留 `config.js` 和 `data` 目录，不改配置也能用，歌单会原样沿用。先更新服务端，再更新客户端。旧版客户端照常同步歌单。

例外：用户是在 `config.js` 里用 `'env.LX_USER_名字'` 设置的，要改这一行。2.1.2 把用户名存成了 `env.名字`，现在存成 `名字`，不改的话，配对过的设备会一直连不上，也不会再让你输入连接码。改成 `'env.LX_USER_env.名字'`，就能接着用原来的数据，不用重新配对。

听歌时间同步默认开启。不想上传听歌记录的，启动新版服务前，先按下面「听歌时间」一条关掉。

更新后写入的数据文件只有运行服务的账号能读。用别的账号备份 `data` 的，要换成这个账号或者 root，不然会漏掉这些文件。

新增的三项功能要配合 Nyatune [桌面版 3.1.0](https://github.com/starkyYourEyes/lx-music-desktop/releases)、[手机版 3.5.0](https://github.com/starkyYourEyes/lx-music-mobile/releases) 或更新的版本使用。

2.1.2 及更早的版本来自原项目 [lyswhut/lx-music-sync-server](https://github.com/lyswhut/lx-music-sync-server)。

### 新增

- 一起听：几台设备进同一个房间，一起播放、暂停和切歌，共用一个待播队列。房主可以设密码和人数上限，也可以只让自己控制播放。重启服务后，房间会消失
- 听歌时间：把各台设备的听歌时长和播放次数合在一起。**默认开启，客户端连上后会自动上传听歌记录，包括以前的**。不需要的话，启动前在 `config.js` 里把 `'listeningTime.enabled'` 设为 `false`；从旧版升级的没有这一行，在 `users: [` 上面加一行 `'listeningTime.enabled': false,`。也可以设置环境变量 `LISTENING_TIME_ENABLED=false`，但 `pm2 restart` 不会读取新设的环境变量，用 PM2 的请改 `config.js`
- 歌单资料：同步歌单的分组、封面（只限网络图片）、简介和创建时间。默认关闭，把 `'listProfile.enabled'` 设为 `true` 后开启（没有这一行的，加法同上）

### 优化

- 从音乐平台账号自动载入的歌单不再同步，留在各自的设备上
- 启动时只显示用户名，不再显示连接密码。PM2 或 Docker 以前记下的日志里可能还留着密码（`logs` 目录里没有）
- 已经同步好的设备没有回应时（比如电脑睡眠了），其他设备不用再等它

### 修复

- 磁盘写满或突然断电后，歌单文件可能损坏，服务会当它是空的，把连上来的设备也清空。现在改用最近一份能读出来的备份；备份也全坏了时，各台设备像第一次连接那样重新同步，问到同步方式时选「合并」就不会丢歌单
- 一台设备正在同步时，其他设备的修改会丢失：新建的歌单消失，删掉的又出现，改名被还原
- 一个连接发来异常数据，会让整个服务停掉
- 手机上新建的歌单改名后，桌面端会断开连接
- 移动或排序服务端没有的歌曲后，这个用户的歌单再也同步不了

## [2.1.2](https://github.com/lyswhut/lx-music-sync-server/compare/v2.1.1...v2.1.2) - 2023-10-26

### 修复

- 修复绑定IP为IPv6时，连接用户时会导致服务报错的问题（#55）

## [2.1.1](https://github.com/lyswhut/lx-music-sync-server/compare/v2.1.0...v2.1.1) - 2023-10-03

### 优化

- 在控制台显示所有创建的用户名及密码

## [2.1.0](https://github.com/lyswhut/lx-music-sync-server/compare/v2.0.3...v2.1.0) - 2023-09-14

### 新增

- 添加armv7l docker 镜像构建

## [2.0.3](https://github.com/lyswhut/lx-music-sync-server/compare/v2.0.2...v2.0.3) - 2023-09-12

### 修复

- 修复两边设备的数据为空时快照没有被创建的问题

## [2.0.2](https://github.com/lyswhut/lx-music-sync-server/compare/v2.0.1...v2.0.2) - 2023-09-10

### 修复

- 修复同步数据字段顺序不一致导致两边列表数据相同时会出现MD5不匹配进而导致多余的同步流程问题

## [2.0.1](https://github.com/lyswhut/lx-music-sync-server/compare/v2.0.0...v2.0.1) - 2023-09-10

### 修复

- v1 -> v2的数据迁移时跳过对空数据的用户文件夹处理

## [2.0.0](https://github.com/lyswhut/lx-music-sync-server/compare/v1.3.1...v2.0.0) - 2023-09-09

### 不兼容性变更

该版本修改了同步协议逻辑，同步功能至少需要PC端v2.4.0或移动端v1.1.0或同步服务v2.0.0版本才能连接使用
这个版本涉及 data 文件夹内的数据迁移，首次运行该版本时会自动将旧版本数据迁移到新版本，数据迁移完毕后不要再降级到v2.0.0之前的版本，否则会出现意料之外的问题，所以在升级前建议备份一下 data 目录

### 新增

- 新增自动压缩数据机制，要传输的数据过大时自动压缩数据以减少传输流量
- 新增对“不喜欢歌曲”列表的同步

### 优化

- 添加重复的客户端连接检测
- 为socket连接添加IP阻止名单校验
- 优化数据传输逻辑，列表同步指令使用队列机制，保证列表同步操作的顺序
- 重构代码，使其易于后续功能扩展

### 修复

- 修复潜在导致列表数据不同步的问题
- 修复密码长度缺陷问题

### 变更

socket的连接地址从原来的 `/` 改为 `/socket`，这意味着不用再像之前那样配置两条规则，可以使用类似以下的方式合并配置：

```conf
location /xxx/ {
    proxy_set_header X-Real-IP $remote_addr;  # 该头部与config.js文件的 proxy.header 对应
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Host  $http_host;
    proxy_pass http://127.0.0.1:9527;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
}
```

## [1.3.1](https://github.com/lyswhut/lx-music-sync-server/compare/v1.3.0...v1.3.1) - 2023-03-31

### 优化

- 添加重复的客户端连接检测
- 为socket连接添加IP阻止名单校验

### 修复

- 修复潜在导致列表数据不同步的问题

## [1.3.0](https://github.com/lyswhut/lx-music-sync-server/compare/v1.2.3...v1.3.0) - 2023-03-27

### 新增

- 新增从配置文件读取环境变量的功能，在配置文件中，所有以`env.`开头的配置将视为环境变量配置，例如想要在配置文件中指定端口号，可以添加`'env.PORT': '9527'`

## [1.2.3](https://github.com/lyswhut/lx-music-sync-server/compare/v1.2.2...v1.2.3) - 2023-03-27

### 优化

- 添加用户空间管理延迟销毁

### 修复

- 修复在环境变量使用简写方式创建用户的数据解析问题（#6）

## [1.2.2](https://github.com/lyswhut/lx-music-sync-server/compare/v1.2.1...v1.2.2) - 2023-03-26

### 修复

- 修复默认绑定IP被意外绑定到`0.0.0.0`的问题

## [1.2.1](https://github.com/lyswhut/lx-music-sync-server/compare/v1.2.0...v1.2.1) - 2023-03-17

### 其他

- 移除多余的日志输出

## [1.2.0](https://github.com/lyswhut/lx-music-sync-server/compare/v1.1.0...v1.2.0) - 2023-03-16

该版本配置文件数据结构已更改，更新时请注意更新配置文件

### 优化

- 修改配置文件数据结构

## [1.1.0](https://github.com/lyswhut/lx-music-sync-server/compare/v1.0.0...v1.1.0) - 2023-03-16

该版本配置文件格式已更改，更新时请注意更新配置文件

### 新增

- 新增多用户支持
- 允许使用环境变量配置更多设置项

## 1.0.0 - 2023-03-10

v1.0.0发布~
