# OpenAI 账号池

`magpie-openai-pool` 是 Magpie 官方 Codex Provider 的补充插件。订阅账号在官方 Provider 手动登录和导入。插件提供按账号设置出口、查看额度缓存、记录失效账号和管理本地 Free 生图池的功能。

本项目是第三方插件，与 OpenAI 无隶属关系。<img src="gui/chatgpt.png" width="24" height="24" alt="ChatGPT"> 仅标识所管理的服务。图标取自 [OpenAI 帮助中心](https://help.openai.com/en/articles/20001723)，图标和商标归 OpenAI 所有，不在本项目 MIT 许可范围内。

本项目基于 [yang0/magpie-gptfree](https://github.com/yang0/magpie-gptfree) 二次开发，保留上游历史和 [MIT 许可证](LICENSE)。

## 开始使用

在 Magpie 的插件安装入口填入 `github:Yeats33/magpie-openai-pool`，启用插件，打开侧栏的「OpenAI账号池」。默认服务端口为 `37986`，只监听本机回环。远程使用请通过受保护的 Magpie 页面访问，不要公开这个端口。

## 出口管理

1. 在 Magpie 网络设置中保存需要的代理。在官方 Codex Provider 添加账号。
2. 打开「出口管理」。为主号选择「直连」，其他账号分别选择已保存的代理。选择「继承默认」可清除账号覆盖。
3. 点击「保存」，核对后再次确认。出口设置仅修改 `providers.json` 中 Codex 的 `accountProxies`。账号无法唯一匹配或页面数据已变化时会拒绝写入。请避免同时在多个窗口修改配置。
4. 按需点击「检测出口」。插件用 `curl` 请求 Cloudflare Trace，显示 IP、地区和首字节耗时。检测不发送 Codex 登录信息。不同配置测出相同 IP 时会提示。SSH 和 Magpie 原生代理组请在 Magpie 中测试。

插件保存时每个代理出口最多绑定 3 个官方 Codex 账号，主备组整体占一个出口。已停用但仍在官方列表中绑定的账号也占名额。直连和未配置代理的系统默认不计。上限按配置统计，无法限制从 Magpie 其他入口直接写入的配置，也无法保证不同节点拥有不同公网 IP。

模型级设置优先，其次依次为账号、Provider、全局和系统设置。检测只验证当前账号配置的网络出口，系统代理与实际模型请求可能不同。页面只读官方账号列表和已缓存的额度，打开或重读页面不会要求官方刷新登录或探测额度。

### 官方 Codex 调度和账号顺序

在「出口管理 → 官方账号调度」选择策略并点击「保存调度策略」。启用账号行的「上移」「下移」即时交换相邻的启用账号，跳过停用位置。选择 `order` 后，可在个人 Pro Lite 行点击「移至启用账号末位」，其余启用账号保持相对顺序。策略和排序相互独立，加载或重读页面不会自动修改。顺序编号包含停用和在本插件隐藏的账号。实际调度仍受会话绑定、模型、额度和健康状态影响。

`smart` 对应官方默认策略（空字符串）。`pace` 按剩余额度和重置时间调度，排在末位也可能先使用。另可选择 `drain`、`pace-drain`、`rotate`、`usage`、`weight`、`free`、`fast`。额度、重置、健康状态、限流与会话亲和仍由 Magpie 处理。

选择 `weight` 后，插件页面会显示“账号权重”管理区。每个账号可设置 1–1000 的整数权重，权重按比例参与分配。插件配置项 `newAccountWeight` 控制此前未配置账号首次纳入权重配置时的默认值，默认是 99，范围为 1–1000。可在 Magpie 的插件设置中修改，例如 `magpie plugin options github:Yeats33/magpie-openai-pool '{"newAccountWeight":123}'`，重载插件后生效。已有账号的配置保持不变。页面只写入非默认值，并通过 Magpie 官方 Provider route 接口保存，保留账号顺序、登录状态和出口配置。低权重账号仍可能收到请求，因此权重模式适合均衡消耗和降低兜底账号的使用比例，不提供严格的“其他账号全部用尽后才使用”保证。

插件在服务端访问本机 Magpie Web，默认地址为 `127.0.0.1:3430`，可通过 `MAGPIE_WEB_ADDR` 指定回环地址。宿主需提供 `MAGPIE_WEB_KEY` 或 `MAGPIE_WEB_RUNKEY`。无法连接或鉴权失败时，只显示本地策略，禁止修改调度和顺序。密钥不会传到插件页面。

插件通过 `GET /api/providers` 核对账号列表，通过 `POST /api/provider/route` 保存策略，通过 `POST /api/provider/arrange` 提交完整顺序。排序不写 `providers.json` 或 `logins.json`，不修改账号出口映射或 OAuth 凭据。若变更首位会触发官方切换登录，请先在 Magpie 固定当前登录账号，再重读并重试。若配置过期、账号无法唯一匹配或接口未确认结果，请重读后核对，不要重复提交。

安装和升级时使用 Magpie 的插件安装入口，填入 `github:Yeats33/magpie-openai-pool`，然后重载插件。已安装的 GitHub 来源可在插件页单独更新，更新后刷新 Magpie 窗口，以重新载入常驻页面。升级会替换插件代码，不会自动重排账号或改变官方 Provider 配置。升级前建议备份插件目录和 `providers.json`、`logins.json`。回滚时停用插件并恢复上一版插件目录，必要时用备份恢复这两个配置文件，然后重载 Magpie。生产环境请先在副本工作区验证本功能，不要把工作区源码直接覆盖正在运行的安装目录。

### Clash / Mihomo

接入后，在「出口管理」按地区或节点名称搜索，在账号的下拉框中选择 Clash 节点并确认保存。每个节点独占一个本机 HTTP 入口，账号可以并行使用不同节点。插件不切换共享策略组。内核健康检查和延迟只供参考，保存后可再检测实际出口 IP。节点消失时对应入口拒绝连接，已有账号配置不会被改成直连。

Linux 部署可参考 `tools/` 内的 systemd 示例。需要 Python 3、PyYAML、支持 `listeners.proxy` 和 `empty-fallback` 的 Mihomo（已验 v1.19.35）、受密钥保护的 `127.0.0.1` 控制器及已加载的 `proxy-providers`。插件本身不读取内核配置或控制密钥。

1. 备份原配置。以运行内核的用户在其工作目录执行 `python3 /path/to/tools/mihomo_exits.py render config.yaml candidate.yaml`。候选文件含原配置的秘密，请勿上传。工具会重新序列化 YAML，应用前请检查差异并用 `mihomo -t` 校验候选配置。
2. 为此功能预留 `25000–25999`。入口仅监听 `127.0.0.1`，本机其他用户也可能访问，多用户环境请另设访问控制。应用候选配置并重载内核。新增节点需从当前含入口的配置重新生成，保留已分配端口，避免旧账号误连新节点。
3. 把工具安装到服务用户可读的目录。示例 unit 使用 `User=mihomo`，请按实际服务用户调整。预先创建可写的状态目录，设置组继承，使插件用户可读取 0640 的状态文件（例如 `install -d -o mihomo -g magpie -m 2750 /var/lib/magpie-mihomo`），并从 `tools/magpie-mihomo-exits.env.example` 复制环境文件到主机的 `/etc/magpie/mihomo-exits.env`。填写脚本、Mihomo 配置和状态文件路径，确保运行插件的用户通过 `MAGPIE_MIHOMO_EXITS_FILE` 使用同一个状态文件。默认检查所有本机回环监听；多用户主机可填写 `MAGPIE_MIHOMO_LISTENER_UID`，只接受指定服务用户的监听。安装两个 unit 后执行 `systemctl daemon-reload` 和 `systemctl enable --now magpie-mihomo-exits.timer`。服务每分钟读一次内核状态，将节点标签、标识、端口和健康信息发布到受限文件。超过 150 秒未更新时插件拒绝新绑定。
4. 撤回前请先在插件里解除相关账号绑定，再停止计时器并还原内核配置。

要配置同国主备组，先分别实测四个独立节点的出口国家。为 Mihomo 添加 `fallback` 组，名称如 `mp-ha-JP-01`，`proxies` 依次填入主节点和三个备用节点的 `mp-exit-…` 名称。配置 `url` 为 `https://cp.cloudflare.com/generate_204`，`expected-status` 为字符串 `204`，`interval` 为 60，`lazy` 为 false。添加同名 HTTP listener，`proxy` 指向该组，使用上述范围内独立的回环端口。用新版 `mihomo_exits.py` 发布目录后，插件显示组内当前选中的位置，隐藏独立成员并阻止单独绑定。首轮检查可能早于订阅加载，等待下一轮即可。健康检查只验证连通性，线路变更后需复核实际国家。故障切换作用于新连接。

## 账号墓场

在「出口管理」点击「标记失效」并确认。只有主动标记的账号会进入墓场。普通停用、额度耗尽、登录报错均不会自动入墓。标记不会停用或删除官方账号，仍启用的账号在墓场中会有提示。

墓场按官方账号名及工作区匹配。记录在本地独立加密，包含账号标识、套餐、标记时间和随机记录 ID。即使官方列表移除了账号，也能在「账号墓场」查看脱敏记录和撤销标记。撤销不会修改官方登录或启停状态。标记期间本地生图池会排除同邮箱的记录，并跳过该邮箱的导入。

标记和打开墓场时读取本机 Magpie 的 Codex 全时段汇总，按完整账号和工作区匹配。终生 Token 为输入加输出，含缓存总量另加缓存读写。USD 为有定价调用的估算，单独提示未计价次数。统计仅覆盖网关留存历史。加密快照在网关离线、账号移除或历史缩减时保留，缺少可靠数据会提示暂无记录。

## 免费生图和本地归档

- 「导入免费账号」只用于你有权管理的 Free 账号。导入前请检查文件，未知套餐可能需要登录才能判别。只有明确验证为 Free 才会入池。订阅账号和套餐不明的账号不会进入本地生图调度。
- 已归档邮箱在登录前跳过。原有四要素归档保留在「我的账号池」，不参与续期、额度巡检或调度。请在私密环境中查看，注意系统剪贴板可能保留复制内容。
- 数据默认位于运行 Magpie 的用户目录 `~/.magpie-openai-pool/`。保护整个目录，尤其是 `master.key`。`pool.enc.json`、`archive.enc.json` 和 `graveyard.enc.json` 共用本机密钥。不要同时用多个进程修改本地数据。Mihomo 状态文件通过 `MAGPIE_MIHOMO_EXITS_FILE` 配置，未设置时使用 `XDG_STATE_HOME` 下的 `magpie/mihomo/exits.json`（未设置 XDG 时为 `~/.local/state/magpie/mihomo/exits.json`）。仅在未指定文件且默认文件不存在时兼容旧路径 `/var/lib/magpie-mihomo/exits.json`。

## 开发验证

使用 Node.js 20 或更高版本及 Python 3。依次运行 `npm run check`、`npm test`、`npm run test:python`。测试使用合成账号，不需要真实登录信息。
