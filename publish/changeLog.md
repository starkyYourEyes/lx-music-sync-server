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
