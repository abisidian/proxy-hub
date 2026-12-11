# Proxy Hub

Proxy Hub 是一套自托管的代理配置和订阅管理工具。它将手动前置节点、远程订阅和住宅代理编排为链式代理，并按网站规则生成客户端配置。日常流量由客户端按订阅配置转发，部署机负责生成和分发订阅，也可按需运行节点测速。

## 功能

- **配置编排**：管理前置节点、住宅出口和网站分流规则。每套配置可以从账号的共享节点池选择所需节点，并使用独立的订阅密钥。
- **订阅分发**：生成适用于 Clash Verge、Stash 和 FlClash 的聚合订阅，支持 Stash 覆写和住宅节点 Provider。二维码在浏览器本地生成。
- **账号与备份**：管理员可以创建成员账号，各账号的配置和订阅相互隔离。用户可以自行改密，并导入或导出当前配置的 JSON 备份。
- **节点监控**：管理员可使用本机 Mihomo 内核测延迟、速率和链式出口，支持为手动节点绑定 KiwiVM 流量监控。

## 快速开始

建议使用 Node.js 22.12 或更高版本和 npm。

```bash
git clone https://github.com/abisidian/proxy-hub.git
cd proxy-hub
npm ci
npm run build
HOST=127.0.0.1 npm start
```

打开 [http://127.0.0.1:3801](http://127.0.0.1:3801)，使用用户名 `admin` 登录：

- 首次启动时，若未设置 `PROXY_HUB_ADMIN_KEY`，服务会生成初始密码并保存在 `~/.config/proxy-hub/admin-key.txt`。
- 如果设置了 `PROXY_HUB_ADMIN_KEY`，首次登录使用该环境变量的值。通过「账号菜单 → 修改密码」改密后，请用新密码重新登录。
- 默认数据文件为 `~/.config/proxy-hub/data.json`。使用 `PROXY_HUB_DATA_PATH` 自定义位置时，初始密码文件会生成在数据文件所在目录。

## 生成和使用订阅

1. 在「前置节点管理」中导入手动节点或远程订阅。
2. 在「住宅 IP 管理」中添加出口，并在「网站分流规则」中配置走住宅出口的网站。
3. 在「总览与订阅」中选择客户端能访问的地址，然后复制链接或扫描二维码。

| 输出 | 用途 |
| --- | --- |
| 完整聚合订阅 | 在 Clash Verge、Stash 或 FlClash 中直接导入完整配置 |
| Stash 覆写（`.stoverride`） | 把住宅节点、前置中转和分流规则叠加到现有 Stash 配置 |
| 仅住宅节点集合 | 将住宅节点作为 Proxy Provider 使用。若节点绑定了链式前置，主配置须包含对应的前置中转组或节点 |

## 页面截图

以下截图使用示例数据。

### 总览与订阅

![总览与订阅页面，显示链式代理流程和三种订阅输出](docs/screenshots/overview.png)

### 配置方案

![配置方案页面，显示日常浏览、移动设备和工作环境三套配置](docs/screenshots/profiles.png)

### 住宅 IP 管理

![住宅 IP 管理页面，显示批量导入和节点前置绑定](docs/screenshots/residential.png)

### 网站分流规则

![网站分流规则页面，显示常用网站预设、出口选择和自定义域名规则](docs/screenshots/rules.png)

## 部署配置

| 环境变量 | 用途 |
| --- | --- |
| `HOST`、`PORT` | 监听地址和端口，服务默认使用 `0.0.0.0:3801`。仅供本机或同机反向代理访问时，设置 `HOST=127.0.0.1` |
| `PROXY_HUB_DATA_PATH` | 指定数据文件路径 |
| `PROXY_HUB_ADMIN_KEY` | 指定管理员初始密码，也可通过更换此值并重启服务恢复管理员访问 |
| `PROXY_HUB_ALLOWED_HOSTS` | 额外允许的访问主机名，多个值用逗号分隔。使用自定义域名时填入域名 |
| `TLS_CERT_PATH`、`TLS_KEY_PATH` | 同时设置证书和私钥路径以启用原生 HTTPS |
| `TRUST_PROXY` | 使用同机反向代理终止 TLS 时设为 `1`，由反向代理设置 `X-Forwarded-Proto` |
| `MIHOMO_BIN` | 指定可执行的 Mihomo 内核绝对路径，用于节点测速 |

远程使用时，为管理台和订阅链接配置 HTTPS。同机反向代理应覆盖客户端传来的转发头。订阅链接和备份可能包含凭据，请避免公开分享，并对反向代理日志中的订阅路径脱敏。如订阅链接泄露，可在总览页重置对应配置的订阅密钥，再更新客户端链接。

## 开发

先运行 `npm start` 启动 API 服务（端口 `3801`），再在另一个终端运行 `npm run dev:web` 启动 Vite（默认端口 `5173`）。

```bash
npm run typecheck
npm run build
npm test
```

测试套件包含本机 Mihomo 可执行文件探测。若默认路径没有可用的内核，请安装 Mihomo 并通过 `MIHOMO_BIN` 指定其绝对路径。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
