# LX Music Sync Server

LX Music 和 Nyatune 的数据同步服务端，可以部署到自己的服务器上，在多台设备之间同步歌单和屏蔽列表、合计听歌时间，也能和朋友一起听。

## 功能

| 功能 | 支持范围 |
| --- | --- |
| 歌单和歌曲 | 试听列表、我的收藏、自建／导入歌单；创建、删除、改名、排序、歌曲增删改、移动、合并和覆盖 |
| 歌单资料 | 默认关闭，在 `config.js` 中设置 `'listProfile.enabled': true` 或设置环境变量 `LIST_PROFILE_ENABLED=true` 即可开启。支持 `listProfile:1` 的客户端之间可同步“我的／外部”分组、HTTP(S) 封面链接、简介和创建时间。列表及歌曲顺序继续使用 `list:1`。 |
| 屏蔽列表 | 屏蔽规则及快照同步 |
| 听歌时间 | 默认开启，把各设备的总时长、每天的时长、每首歌的时长和播放次数合在一起。需要支持 `listeningTime:1` 的客户端。 |
| 一起听 | 房间、密码和成员，同步播放／暂停／进度／速率，共享队列，仅房主控制或全员控制，断线重连和房主接替 |
| 数据管理 | 多用户隔离、设备连接码和密钥、离线合并、快照及保留上限 |

歌单资料、听歌时间和一起听从 2.2.0 开始提供，要配合 Nyatune [桌面版 3.1.0](https://github.com/starkyYourEyes/lx-music-desktop/releases)、[手机版 3.5.0](https://github.com/starkyYourEyes/lx-music-mobile/releases) 或更新的版本使用。版本号写在 `package.json` 里，各版本的改动见[更新日志](CHANGELOG.md)。

自定义音源不再通过本服务同步。旧版本留在数据目录中的 `users/<用户目录>/userApi.json` 不再使用，可以手动删除。

歌单资料同步的连接方法、版本要求、保存位置和验证范围见 [歌单完整列表同步说明](docs/playlist-profile-sync.md)。听歌时间的计数方式和文件位置见 [听歌时间同步](docs/listening-time-sync.md)，一起听的接口见 [一起听接口说明](docs/party-sync-api.md)。这里说的是最新源码的功能，更新代码后要重新构建并重启服务才会生效。

本项目需要有一些服务器操作经验的人使用，若遇到问题欢迎反馈。

**由于服务本身不提供 HTTPS 协议支持，若将服务部署在公网，请务必使用 Nginx 之类的服务做反向代理（SSL 证书需可信且[证书链完整](https://stackoverflow.com/a/60020493)），实现客户端到服务器之间的 HTTPS 连接。**


## 环境要求

- Node.js 16+

## 使用方法

### 安装 Node.js

Cent OS 可以运行以下命令安装：

```bash
sudo yum install -y gcc-c++ make
curl -sL https://rpm.nodesource.com/setup_16.x | sudo -E bash  -
sudo yum install nodejs -y
```

基于 Debian、Ubuntu 发行版的系统使用以下命令安装：

```bash
sudo apt-get install -y build-essential
curl -fsSL https://deb.nodesource.com/setup_16.x | sudo -E bash -
sudo apt-get install -y nodejs
```

安装完毕后输入以下命令，正常情况下会显示 Node.js 的版本号。

```bash
node -v
```

### 安装 PM2（非必须）

PM2 是一个 Node.js 服务管理工具，可以在服务崩溃时自动重启，更多使用方式请自行百度。

```bash
npm i -g pm2
```

*注：若安装失败，则可能需要以管理员权限安装。*

若没有安装 PM2，则后面 `pm2` 开头的命令都可以跳过。

### 安装依赖

*若因为 `bufferutil` 或 `utf-8-validate` 包编译失败，依赖装不上，在下面的安装命令后面加上 `--ignore-scripts` 重新运行即可，不影响使用。*

如果你是在 GitHub Releases 下载的压缩包，则解压后在项目目录执行以下命令安装依赖：

```bash
npm ci --omit=dev
```

如果你是直接克隆的源码，则在本目录中运行以下命令：

```bash
npm ci
npm run build
```

### 配置 `config.js`

按照文件中的说明配置好本目录下的 `config.js` 文件。公共配置项 `'listProfile.enabled'` 控制所有用户的歌单资料同步，默认值为 `false`。设为 `true` 并重启服务后开启。`'listeningTime.enabled'` 控制听歌时间同步，默认值为 `true`，客户端连上后会自动上传听歌记录，包括以前的。不需要时，启动服务前设为 `false`。

服务默认只能从本机连接，由 Nginx 之类的反向代理转发。只在局域网里用、不装 Nginx 的，去掉 `'env.BIND_IP': '0.0.0.0',` 前面的 `//`。

以后要改用户名或连接码的，先看[改用户名或连接码](#改用户名或连接码)。

### 配置 `ecosystem.config.js` 中的 `env_production`

可以在这里配置 PM2 的启动配置，具体根据你的需求配置

### 启动服务器

```bash
npm run prd
```

若你没有安装 PM2，则可以用 `npm start` 启动。

### 查看启动日志

```bash
pm2 logs
```

若无报错相关的日志，则说明服务启动成功。

### 设置服务开机启动

***注意：该命令对 Windows 系统无效，Windows 需用批处理的方式设置。***

```bash
pm2 save
pm2 startup
```

到这里服务已搭建完成，但是为了你的数据安全，我们**强烈建议**使用 Nginx 之类的服务为同步服务添加 TLS 保护！

### 配置 Nginx

<!-- 看官网安装文档完成：<https://www.nginx.com/resources/wiki/start/topics/tutorials/install/> -->

#### 说明

代理需要配置两条规则：

1. 代理链接 URL 根路径下所有子路径的 **WebSocket** 请求到 LX Sync 服务；
2. 代理链接 URL 根路径下所有子路径的 **HTTP** 请求到 LX Sync 服务。

#### 配置

编辑 Nginx 配置文件，在 `server` 下添加代理规则，如果你当前 `server` 块下只打算配置 LX Sync 服务，那么可以使用以下配置：

```conf
map $http_upgrade $connection_upgrade{
    default upgrade;
    '' close;
}
server {
    # ...
    location / {
        proxy_set_header X-Real-IP $remote_addr;  # 该头部与config.js文件的 proxy.header 对应
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Host  $http_host;
        proxy_pass http://127.0.0.1:9527;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

如果你当前 `server` 块下存在其他服务，那么可以配置路径前缀转发：

```conf
map $http_upgrade $connection_upgrade{
    default upgrade;
    '' close;
}
server {
    # ...
    location /xxx/ {
        proxy_set_header X-Real-IP $remote_addr;  # 该头部与config.js文件的 proxy.header 对应
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Host  $http_host;
        proxy_pass http://127.0.0.1:9527;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

*注：上面的 `xxx` 是你想要代理的路径前缀（可以多级）。*

注意 `$remote_addr` 的转发名字与 `config.js` 中的 `proxy.header` 对应，并同时启用 `proxy.enabled`（或与环境变量的 `PROXY_HEADER` 对应），这用于校验相同 IP 多次使用错误连接码连接时的封禁。

## 升级新版本

若更新日志无特别说明，注意保留**你修改过**的 `config.js`、`ecosystem.config.js` 或 `Dockerfile` 之类的配置文件，以及 `data`、`logs` 目录即可，其他的都可以删除后再将新版本的文件复制进去，以下是更新日志无特别说明的更新流程：

使用在 GitHub Releases 下载的压缩包运行的服务（[本仓库的 Releases](https://github.com/starkyYourEyes/lx-music-sync-server/releases) 里没有新版本的压缩包时，请下载本仓库的源码，按下面「使用源码编译运行的服务」的步骤更新）：

1. 删除项目目录下的 `server`、`node_modules` 目录以及 `index.js`、`package.json`、`package-lock.json` 文件；
2. 将新版本的 `server` 目录以及 `index.js`、`package.json`、`package-lock.json` 文件复制进去；
3. 执行 `npm ci --omit=dev`；
4. 重启服务，执行 `pm2 restart <服务名称/ID>` 重启服务（可以先执行 `pm2 list` 查看服务 ID 或名称）。改过 `ecosystem.config.js` 里的环境变量的，要执行 `pm2 restart ecosystem.config.js --env production` 才会生效。

使用源码编译运行的服务：

1. 重新下载本仓库的源码，或使用 Git 将代码更新到最新版本（从原项目克隆的，先执行 `git remote set-url origin https://github.com/starkyYourEyes/lx-music-sync-server.git`）。Git 提示 `config.js` 之类的配置文件会被覆盖时，先把它们复制到别处，用 `git checkout <文件名>` 还原，更新后再复制回来；
2. 执行 `npm ci` 与 `npm run build`；
3. 重启你的服务。

使用 Docker 运行的服务：将代码更新到最新，重新构建镜像，再用新镜像重建容器，保留 `/server/data` 里的数据。原来用 Docker Hub 镜像的，也要改用自己构建的镜像。

## 改用户名或连接码

用户写在 `config.js` 里的，改完重启服务就生效。写在 `ecosystem.config.js` 里的，要先执行 `pm2 delete <服务名称/ID>`，再执行 `npm run prd`；设置过开机启动的，最后再执行一次 `pm2 save`。

用 Docker 的，改了环境变量要重建容器，改了 `config.js` 还要先重新构建镜像。重建时保留 `/server/data` 里的数据，不然等于全新安装。

改连接码（`password`）不影响配对过的设备。

用户名只用来在服务端区分不同的用户，没有必要就不要改。改名等于换成一个新用户：

- 配对过的设备要重新输入连接码。在设备上重新启用同步，或者重新打开软件，就会要求输入（手机上在设置的「数据同步」里）；
- 歌单和听歌时间会由设备重新上传，问到同步方式时选「合并」。已经不用的设备，还有重装软件以前的听歌时间，一般不会再算进合计；
- 原来的数据留在 `data/users` 里，不影响使用，不用删。

连接码输错多次后，同一个 IP 的设备两天内都连不上，重启服务可以解除。

## 从快照文件恢复数据

方式一：

使用快照文件转换工具将其转换成列表备份文件后再导入备份：https://lyswhut.github.io/lx-music-sync-snapshot-transform/

方式二：

1. 停止同步服务；
2. 修改 `data/users/<用户名>/list/snapshotInfo.json` 里面的 `latest` 为你那个备份文件的 key 名（即 `snapshot` 文件夹下去掉 `snapshot_` 前缀后的名字）；
3. 删除 `snapshotInfo.json` 文件内 `clients` 内的所有设备信息，删除后的内容类似于：`{...其他内容,"clients":{}}`；
4. 启用同步服务，连接后选择用服务端的歌单完全覆盖本机：Nyatune 桌面版勾选「完全覆盖」，再点「用对方覆盖本机」；手机版选「用服务器的替换本机的」，再打开「删除另一边的全部歌单」；LX Music 勾选「完全覆盖」，再选「远程列表」覆盖「本机列表」。

## 附录

### 可用的环境变量

| 变量名称 | 说明 |
| --- | --- |
| `PORT` | 绑定的端口号，默认为 `9527`。 |
| `BIND_IP` | 绑定的 IP 地址，默认为 `127.0.0.1`，使用 `0.0.0.0` 将接受所有 IPv4 请求，使用 `::` 将接受所有 IP 请求。 |
| `PROXY_HEADER` | 代理转发的请求头 原始 IP，如果设置，则自动启用。 |
| `CONFIG_PATH` | 配置文件路径，默认使用项目目录下的 `config.js`。 |
| `LOG_PATH` | 服务日志保存路径，默认保存在服务目录下的 `logs` 文件夹内。 |
| `DATA_PATH` | 同步数据保存路径，默认保存在服务目录下的 `data` 文件夹内。 |
| `MAX_SNAPSHOT_NUM` | 公共最大备份快照数。 |
| `SERVER_NAME` | 同步服务名称。 |
| `LIST_ADD_MUSIC_LOCATION_TYPE` | 公共添加歌曲到我的列表时的方式，可用值为 `top` 和 `bottom`。 |
| `LIST_PROFILE_ENABLED` | 歌单资料同步开关。`true` 或 `1` 开启，`false` 或 `0` 关闭。这四个值优先于配置文件中的 `'listProfile.enabled'`。 |
| `LISTENING_TIME_ENABLED` | 听歌时间同步开关，默认开启。可用值同上，优先于配置文件中的 `'listeningTime.enabled'`。 |
| `LX_USER_` | 以 `LX_USER_` 开头的环境变量将被识别为用户配置，可用的配置语法为：<br />1. `LX_USER_user1='xxx'`；<br />2. `LX_USER_user1='{"password":"xxx"}'`。<br />其中 `LX_USER_` 会被去掉，剩下的 `user1` 为用户名，`xxx` 为用户密码（**连接码**）。<br />配置方式 1 为简写模式，只指定用户名及密码（链接码），其他配置使用公共配置。<br />配置方式 2 为 JSON 字符串格式，配置内容参考 `config.js`，由于该方式在变量名指定了用户名，所以 JSON 里的用户名是可选的。 |

### PM2 常用命令

- 查看服务列表：`pm2 list`。
- 服务控制台的输出日志：`pm2 logs`。
- 重启服务：`pm2 restart <服务名称/ID>`。
- 停止服务：`pm2 stop <服务名称/ID>`。

### Docker

可以使用以下方式构建 docker 镜像（Dockerfile 用的是源码构建）：

```bash
docker build -t lx-music-sync-server .
```

`config.js` 会打包进镜像，构建后再改它，要重新构建镜像、重建容器才生效。

或者使用已发布到 Docker Hub 的镜像：<https://hub.docker.com/r/lyswhut/lx-music-sync-server>。这是原项目的镜像，停在 2.1.2，没有歌单资料、听歌时间和一起听。

也可以看此 Issue 提供的解决方案：<https://github.com/lyswhut/lx-music-sync-server/issues/4>
