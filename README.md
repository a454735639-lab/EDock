<p align="center">
  <img src="client/public/icons/edock-logo.jpg" alt="EDock" width="120" />
</p>

<h1 align="center">EDock · Easy Docker</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://hub.docker.com/r/stark324/edock"><img src="https://img.shields.io/docker/v/stark324/edock/1.6.0?label=Docker%20Hub&logo=docker&logoColor=white" alt="Docker Hub"></a>
  <img src="https://img.shields.io/badge/Docker-20.10%2B-2496ED?logo=docker&logoColor=white" alt="Docker">
  <img src="https://img.shields.io/badge/Platform-NAS%20%7C%20Linux%20%7C%20Windows-7A8C99" alt="Platform">
</p>

一个**通用**的自托管 Docker 应用商店：内置 **AI 助手**，输入项目名或一句需求，自动检索 Docker Hub / GitHub 的官方镜像与 Compose，生成可部署方案并经真实隔离试跑验证；也支持粘贴 Compose 或直接挑现成模板。像手机装 App 一样一键安装、管理容器。可运行在 NAS、普通 Linux 服务器、Windows Docker Desktop 等任何支持 Docker 的主机上。

## 界面预览

| 应用首页 · 亮色 | 应用首页 · 深色 |
| --- | --- |
| ![EDock 亮色首页](docs/screenshots/home-light.png) | ![EDock 深色首页](docs/screenshots/home-dark.png) |

| AI 自定义添加 | 多容器项目详情 |
| --- | --- |
| ![AI 自定义添加](docs/screenshots/ai-add.png) | ![多容器详情](docs/screenshots/multicontainer-detail.png) |

---

## 亮点特性

- **像装手机 App 一样装 Docker**：100 款内置模板覆盖 AI、影音、下载、数据库、工具等分类，选一个、改改端口和目录，一键安装。
- **AI 帮你找应用、验应用**：输入项目名或一句需求，自动检索 Docker Hub / GitHub 的镜像与 Compose，给出可选方案；再经静态校验、AI 复核和**目标主机上的真实隔离试跑**，通过后才允许入库。
- **多容器项目也能一键起**：WordPress + MariaDB、Gitea + PostgreSQL，以及 11 个服务的 ERPNext（含一次性初始化任务），自动处理内部网络、启动顺序和密钥互通。
- **看得见的部署过程**：实时步骤与日志、镜像拉取进度；错误事件立即中止，不会把拉失败的镜像记成「已就绪」。安装中可关掉窗口转后台，刷新页面还能找回任务。
- **粘贴 Compose 即可入库，AI 帮忙修格式与补全**：把现成 YAML 转换成 EDock 模板，端口与 TCP/UDP 协议逐项保留，不信任的原始 YAML 不会直接交给 Docker 执行。YAML 缩进/引号写错可由 AI **仅修语法**再严格重解析；残缺或格式错误的模板 JSON 也能一键 **AI 补全**，而你显式填的镜像、端口、挂载始终原样锁定。
- **装前可控、装后可管**：安装前可改主机端口、白名单内路径、环境变量值和镜像版本；装完支持打开 / 启动 / 停止 / 重启，卸载可选保留数据或彻底清除（外部媒体与下载目录永不删除）。
- **不碰系统与 Docker 配置**：镜像加速只作用于 EDock 发起的拉取，不改 `daemon.json`；不修改系统文件、hosts、防火墙或网络栈。
- **配置可迁移、界面够顺手**：自定义应用与设置可导出 / 导入，换设备直接复用；明暗主题一键切换，左下角随时看到版本号。
- **安全边界明确**：密码登录 + HttpOnly Cookie + CSRF，目录白名单，默认丢弃全部 capabilities 并禁止提权。

---

## 1. 通用快速部署（Docker Compose）

前置条件：Docker 20.10+ 与 Docker Compose v2。先准备宿主机目录（容器以 uid 1000 运行、根文件系统只读，配置目录必须允许该用户写入）：

```bash
sudo mkdir -p /opt/docker /opt/edock
sudo chown -R 1000:1000 /opt/edock
```

把下面内容保存为 `compose.yml`，改好密码后即可 `docker compose up -d`（Windows Docker Desktop 把两处 `/opt/...` 换成 `C:/docker/...` 等本地路径）：

```yaml
services:
  edock:
    image: stark324/edock:latest
    container_name: edock
    restart: unless-stopped
    ports:
      - "23100:8000"                       # 左侧为对外端口，可自行修改
    environment:
      NODE_ENV: "production"
      EDOCK_PORT: "8000"
      EDOCK_VERSION: "1.6.0"
      EDOCK_PASSWORD: "换成你的强密码"       # ≥8 位，建议 20 位以上
      EDOCK_SESSION_SECRET: ""             # 留空则首次启动自动生成并持久化
      EDOCK_DATA_DIR: "/data"
      EDOCK_HOST_DATA_ROOT: "/opt/docker"  # ① 应用默认数据目录（宿主机绝对路径）
      EDOCK_DOCKER_SOCKET: "/var/run/docker.sock"
      EDOCK_PUBLIC_HOST: ""
      EDOCK_CONTAINER_PREFIX: "edock-"
      EDOCK_ALLOWED_HOST_PATHS: "/opt/docker"
      TZ: "Asia/Shanghai"
    volumes:
      - /opt/edock:/data:rw                # ② EDock 自身配置目录（宿主机绝对路径）
      - /var/run/docker.sock:/var/run/docker.sock:rw
    group_add:
      - "0"                                # docker.sock 属组 GID（stat -c %g /var/run/docker.sock 查看），非 0 改这里
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    tmpfs:
      - /tmp:size=64m,mode=1777
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
```

打开 `http://<主机IP>:23100`，输入 `EDOCK_PASSWORD`。

### 两个宿主机目录（改 compose 的哪一处）

| 用途 | 在 compose 里改哪里 | 示例 |
| --- | --- | --- |
| **应用默认数据目录** | `environment` 的 `EDOCK_HOST_DATA_ROOT` 与 `EDOCK_ALLOWED_HOST_PATHS`（两者保持一致）；一键安装自动建 `<容器名>/<数据目录>`，也可在 Web 设置页改 | `/opt/docker` |
| **EDock 自身配置目录** | `volumes` 第一行左侧宿主路径（容器内固定为 `/data`），只放 settings.json 等；提前 `chown 1000:1000` | `/opt/edock` |

两者**不要求存在父子关系**。EDock 通过 `docker.sock` 让 Docker daemon 在宿主机上创建 bind mount，因此 EDock 容器内部看不到 `EDOCK_HOST_DATA_ROOT` 也没关系。

---

## 2. 默认数据目录与路径映射

### 2.1 一键安装的默认行为

在 **设置 → 默认数据目录** 填一个宿主机绝对路径，例如 `/share/Container`，点「保存全部设置」。之后安装任何应用，都会自动创建：

```
/share/Container/
└── edock-litedock/          # <容器名前缀><应用ID>
    ├── config/              # 模板里定义的相对目录
    └── data/
```

修改这个值**立即生效**，不影响已经装好的容器；不需要重建 EDock。

### 2.2 单个应用改路径

应用详情页每个端口、每个数据目录都能改：

- 填写**相对路径**（如 `config/custom`）：落在 `<默认数据目录>/<容器名>/` 下，界面会实时显示最终宿主机路径。
- 填写**绝对路径**（如 `/srv/media/movies`）：必须位于白名单内。
- 点「恢复默认」可撤销这一项修改。
- 「查看 Compose」生成标准 YAML，可直接复制走自己部署，不被 EDock 锁定。

### 2.3 白名单怎么加

- 部署参数 `EDOCK_ALLOWED_HOST_PATHS` 是基础白名单（逗号分隔），**始终生效、不能在网页里删除**。
- 设置页保存默认数据目录时，会自动把该目录加入白名单。
- 需要额外目录（媒体库、下载目录）时，直接在 **设置 → 外部宿主机目录白名单** 里新增/删除并「保存全部设置」，无需重建容器。
- 从白名单移除目录**不会删除文件，也不改变已有容器的挂载**，只影响之后的路径校验。
- 系统根目录（`/`、`/etc`、`C:/Windows` 等）被硬性禁止；Windows 路径大小写不敏感。

---

## 3. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EDOCK_PASSWORD` | 必填 | Web 登录密码 |
| `EDOCK_SESSION_SECRET` | 留空自动生成 | 会话签名密钥（长度 <16 视为未填，自动生成并持久化到 `/data/.session-secret`） |
| `EDOCK_PORT` | `8000` | 容器内监听端口，一般不用改 |
| `EDOCK_DATA_DIR` | `/data` | 容器内 EDock 配置目录（一般不用改） |
| `EDOCK_HOST_DATA_ROOT` | 建议显式设置 | 应用默认数据目录（**宿主机绝对路径**；不填代码默认 `/data/apps`） |
| `EDOCK_ALLOWED_HOST_PATHS` | 空 | 额外允许挂载的宿主机目录，逗号分隔 |
| `EDOCK_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker API 套接字 |
| `EDOCK_CONTAINER_PREFIX` | `edock-` | 由 EDock 创建的容器名前缀 |
| `EDOCK_PUBLIC_HOST` | 空 | 反代或域名访问时填主机名，用于生成「打开应用」链接 |
| `TZ` | `Asia/Shanghai` | 容器时区；应用模板里的 `{TZ}` 会替换成它 |

> 上表是**容器内服务端真正读取的环境变量**。宿主机对外端口、socket 属组 GID、自身配置目录在宿主机上的位置，分别改 compose 的 `ports`、`group_add`、`volumes` 左侧——它们不是容器环境变量。若使用 `deploy/docker-compose.yml`，这三处分别由 `.env` 的 `EDOCK_LISTEN_PORT`、`DOCKER_GID`、`EDOCK_DATA_PATH` 自动插值（见 `.env.example`）。

---

## 4. AI 自定义添加

1. 设置 → AI 自定义添加 → 填写兼容 OpenAI 的接口地址、模型名和 API Key。
   - OpenAI：`https://api.openai.com/v1` / `gpt-4o-mini`
   - DeepSeek：`https://api.deepseek.com/v1` / `deepseek-chat`
   - 本地 Ollama：`http://<主机IP>:11434/v1` / `qwen3:8b`
2. 点击「测试连接」可测试当前填写的配置，测试结果会显示在该卡片内；测试不会自动保存，确认可用后点击「保存 AI 设置」。
3. 侧边栏「AI 添加应用」可直接输入项目名或镜像名，例如 `litepan`、`ponphil/litepan`，也可以描述部署需求。服务端会检索 Docker Hub、GitHub 仓库元数据和 README；`raw.githubusercontent.com` 不可达时会尝试 GitHub Repository README API，项目名没有命名空间时还会通过 Docker Hub 搜索发现真实镜像。网络错误、限流或服务端临时故障会重试一次，多个 GitHub 仓库并行读取，避免单一来源抖动清空整轮证据。
4. 有多个合理方案时，界面返回候选供选择。公开 Compose 是镜像、Web 入口和 TCP/UDP 端口的硬证据：完整方案补齐官方端口，精简方案只保留明确声明的官方端口子集，仅 Web 方案只保留 Web 入口；不会因为镜像相同就省略完整官方候选。检索不到公开依据时不会猜测镜像 owner 或端口。
5. 选择候选后**人工核对并修改**端口、镜像、目录 → 「完整验证」。服务端依次执行：确定性安全校验（禁绝对路径 / `..` / 危险 capabilities / Docker socket / 任意命令）→ AI 复核 → **在目标主机隔离真实试跑并跑服务探针**。报告展示静态检查、AI 结论、真实探针结果、镜像与耗时。
6. 只有真实试跑通过、AI 未判 critical、临时资源清理干净，才会签发一次性验证令牌；此时点「确认加入 EDock」才真正入库。修改任何字段、切换 AI/手动模式、服务重启都会作废旧报告，需重新验证。
7. 新应用出现在「自定义」分类，之后可一键安装。

也可选择「粘贴 Compose」模式：粘贴完整 YAML 后，服务端只解析服务、镜像、端口、挂载和环境变量键，并转换成受限模板；原始端口及协议逐项保留，`container_name` 由 EDock 统一管理，宿主绝对挂载须改用安全的相对目录或白名单路径。**不可信原始 YAML 不会直接交给 Docker 执行**，转换后仍需通过同一套真实验证和一次性令牌入库流程。

**三种输入方式都能借力 AI，但底线不变**：粘贴的 YAML 若只是缩进、Tab、引号等语法错误，AI 会修好格式再重新严格解析，镜像、端口、路径与变量值不动；「手动 JSON」的「AI 补全」能把残缺 JSON 补成完整模板或修复 JSON 语法，你显式填写的镜像与端口原样锁定。验证失败时，报告还会附上 AI 结合真实试跑日志给出的排障建议与下一步操作——仅作参考，**不改变「通过真实验证才能入库」的结论**，未配置 AI 时自动跳过。

隔离验证使用随机临时 ID、随机宿主端口、`127.0.0.1` 绑定、独立网络和专属临时目录；EDock 临时接入该网络后直接访问容器 IP/端口。成功、失败和进程异常重启都会回收本次临时容器、网络、EDock 附加端点与目录，不影响正式应用。

**AI 的判断不替代真实运行**。AI 不可用时报告会明确显示 `unavailable`，不会伪装成审核通过；若公开 Compose 证据充分，可使用确定性转换结果，否则返回失败。真实试跑失败或临时资源清理失败都不会签发令牌。没有配置 AI 也能用「手动 JSON」模式添加模板，但同样必须走完整真实验证。导入配置时自定义模板一律跳过，必须在目标主机逐个重新验证。

## 5. 安装与卸载细节

### 5.1 安装时编辑 Compose

应用详情页点「查看 Compose」→「编辑」可改：主机端口、白名单内的数据路径、已有环境变量的值、主服务镜像版本。后端会重新把 YAML 安全解析成受限安装参数，**不会把编辑后的 YAML 直接交给 Docker**。校验时会对冲突的主机端口给出提醒（只提示、不拦截，安装阶段仍会硬性校验）。以下改动会被拒绝：

- 新增/删除/重命名服务，改变依赖、网络、容器端口、挂载点与读写模式；
- `privileged`、宿主 namespace、devices、任意 capabilities、危险 `security_opt`、任意 command/entrypoint、Docker socket 提权、未知字段；
- 篡改由端口自动生成的 `{HOST_PORT:n}` 变量。

**EDock 托管密钥**（`{RANDOM_PASSWORD}` / `{SECRET:...}`）：默认留空占位符即可，安装时自动生成并存入密钥库（详情页仅查看/复制，不显示明文来源）。如需指定自己的值，可直接在 YAML 中把占位符替换成明文——校验通过后该值会写入密钥库，保证详情页与容器实际值一致；其中 `{SECRET:*:hex}` / `{SECRET:*:hex16}` 分别要求 64 / 32 位十六进制字符串，空值会被拒绝。**注意：自定义密钥会以明文保留在 Compose 文本框中，请勿外传这段文本。**

---

### 5.2 卸载与数据

应用详情页「卸载」提供两种模式：

| 模式 | 行为 |
| --- | --- |
| 仅移除容器 | 只删容器，保留数据目录和托管密钥，可随时重装恢复 |
| 彻底清除 | 删除容器 + EDock 创建时登记的专属数据目录 + 托管密钥 |

彻底清除会先生成删除预览（列出将删容器、将永久删除目录、登记网络和**始终保留**的目录），计算 SHA-256；执行时重新生成并比对，资源变化后旧预览立即失效。用户在预览中明确选择「彻底清除」并确认后执行，不再要求重复输入应用 ID。**外部媒体库、下载目录、用户共享目录即使选彻底清除也永不删除**；没有安装时资源清单的老容器只能「仅移除容器」，不能猜测删除范围。删除部分失败会明确报错并保留清单供排查，不会静默当成成功。

多容器项目会在首个容器创建前保存资源清单。安装中途失败时，部分启动、停止和重启仍被禁止，但卸载预览可以按 EDock 管理标签清理已创建的残留容器；有清单时可继续彻底清除已登记网络和专属目录，没有清单的旧失败现场则只能移除容器，数据与网络一律保留。清理不会按名称前缀匹配 Docker Compose 旧容器。

---

## 6. 安全说明

- `docker.sock` 等价于宿主机 root 权限。EDock 只在可信内网使用，**不要直接映射到公网**；需要外网访问请放在反代 + HTTPS + 认证之后。
- 容器以非 root 用户运行，`read_only: true`、`no-new-privileges`、`cap_drop: ALL`，只有必要应用按白名单补 capabilities。
- 不修改 NAS / 服务器系统文件、daemon.json、网络栈、hosts、服务配置或防火墙规则。
- AI 接口地址与 API Key 只保存在数据目录的 `settings.json`（权限 600），API Key 不会返回到浏览器。
- 建议定期使用「导出配置」备份自定义应用。

---

## 7. 常见问题

**Q：应用列表拉不到底部？**
列表在内容区内部滚动；桌面端内容区有独立滚动条，窄屏下整页滚动。若浏览器缩放过大，试试 `Ctrl+0` 恢复 100%。

**Q：应用打不开 / 显示连接失败？**
检查容器状态与日志：`docker logs edock`。若 `docker.sock` 权限不足，用 `stat -c %g /var/run/docker.sock` 查看属组 GID，把 compose 里 `group_add` 改成该 GID 后 `docker compose up -d` 重建（使用 `deploy/docker-compose.yml` 的用户改 `.env` 里的 `DOCKER_GID`）。

**Q：安装时报「端口已被占用」？**
在应用详情页修改主机端口；或者用 `docker ps --format '{{.Names}} {{.Ports}}'` 查占用。

**Q：安装时报「目录不在允许范围内」？**
把该目录加入部署参数 `EDOCK_ALLOWED_HOST_PATHS`，或在设置页把默认数据目录改成它的父目录后保存。

**Q：换了 NAS，配置怎么迁？**
在原机「设置 → 导出配置」保存 JSON，在新机导入即可；应用数据目录需自行复制，并确认新机的默认数据目录已放行。

**Q：加速器测出来不可用，但拉取成功？**
部分加速器对 `/v2/` 探测返回 4xx 但镜像路径可用；延迟测试仅作参考，以实际拉取为准。

---

## License

[MIT License](LICENSE) © 2026 [Stark-C](https://github.com/chqmoon)
