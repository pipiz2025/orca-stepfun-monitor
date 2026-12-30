# StepFun Plan 额度监控（Orca 插件）

在 Orca 底部状态栏同时显示 **StepFun Plan 主套餐额度** 和 **DeepSeek 等专属模型池额度**，并在侧栏展示**新年赠送额度**，点击底栏即可在右侧边栏查看完整明细。

## 安装

确保已安装 StepCode 并使用 Plan 套餐登录（本机存在 `~/.stepcode/auth.json`；若需显示 DeepSeek 模型池与赠送额度还需存在 `~/.stepcode/step-login.json`）。

**方式一：Orca 插件市场（收录后推荐）**

打开 Orca **设置 → 插件（Settings → Plugins）**，在插件目录搜索 `StepFun` 或 `StepFun Plan 额度` 直接安装。目录页：[onorca.dev/plugins/pipiz2025/orca-stepfun-monitor](https://www.onorca.dev/plugins/pipiz2025/orca-stepfun-monitor)。

**方式二：通过 Git URL / 命令行直接安装**

```bash
# 安装最新版本标签（vX.Y.Z），首次安装需按提示加 --approve <fingerprint> 授权
orca plugin install pipiz2025/orca-stepfun-monitor

# 或固定安装指定版本
orca plugin install pipiz2025/orca-stepfun-monitor@v0.2.2
```

也可以在 **设置 → 插件 → 添加插件 → From a Git URL…** 粘贴 `https://github.com/pipiz2025/orca-stepfun-monitor` 安装。

首次运行 `orca plugin install` 会返回 `approval_required` 和权限指纹（fingerprint），核对插件申请的权限无误后，复制命令后追加 `--approve <fingerprint>` 重新执行即可完成安装并启用。之后在 Orca 底栏即可看到 `Step` 额度项，点击打开右侧面板。

卸载：`orca plugin uninstall <pluginKey>`（插件 key 可在 `orca plugin list` 中查看）。

## 隐私与安全

- 仓库**不包含任何密钥、Token、Cookie 或个人账号信息**。
- 所有凭证仅在插件运行时从你本机的 `~/.stepcode/` 读取，或经你在面板手动输入后加密保存在 Orca 自己的加密存储中。
- 网络请求只发往 StepFun 官方接口（`api.stepfun.com` / `api.stepfun.ai` 及对应控制台域名），不会上传到任何第三方服务。

![底栏效果](screenshots/statusbar-deepseek.png)
![右侧面板效果](screenshots/panel-deepseek.png)

## 功能

- **底栏监控**（`icon: gauge`）
  - Token Plan 主额度：默认 `Step 余74.9%`（也可切换为 `Step 剩59.91亿` 剩余数值或 `Step 用25.1%` 已用比例）
  - 专属模型池（如 DeepSeek）：自动拼接为 `Step 余74.9%·DeepSeek余77.9%`（随「剩余/已用」显示模式切换为 `DeepSeek用22.1%`）
  - Coding Plan：`Step 5h余25%·周余60%`（若套餐同时有模型池也会一并拼接）
  - 池数量超限自动折叠为 `+N`，悬停提示里展示每个池的剩余比例与重置时间
  - 状态着色：主额度或任一展示的模型池剩余比例低于告警阈值（默认 20%）变黄，低于危险阈值（默认 10%）或接口受限变红；401 凭证失效提示 `Step 凭证失效`，未登录提示 `Step 未登录`
- **详情面板**（点击底栏自动打开右侧边栏 `StepFun Plan`）
  - 主额度卡片：剩余大字摘要 + 进度条 + 套餐额度 / 加油包额度分桶明细 + 有效期
  - **「赠送与模型池额度」卡片列表**：模型池显示窗口标签、剩余/上限/已用、重置倒计时与适用模型；赠送额度（如「元旦惊喜」）显示赠送总额、剩余、已用、有效期与可用时间规则，不进入底栏
  - 设置项：刷新间隔（默认 1 分钟）、底栏显示方式、底栏是否显示模型池、国内/海外站点切换、阈值、低额度桌面通知、手动 Token（加密存于 Orca Secrets）

## 专属模型池：不写死、可扩展

### 不写死池类型
- 模型池解析**不按 `pool_key` 过滤**：接口 `QueryStepPlanRateLimit` 返回的 `model_pool_rate_limits` 里有多少个池，就生成多少张卡片，以后官方新增其他专属池无需改代码即可自动显示。
- 池名称根据 `pool_key` 通用生成（首字母大写，保留连字符后缀，如 `deepseek` → `DeepSeek`）；也可以自定义简称，或用 `poolLabelsJson` 设置覆盖，例如：
  ```json
  { "deepseek": "DS专属", "my_pool": "我的池" }
  ```
- 底栏最多显示几个模型池由 `maxPoolsInStatusBar`（1~6，默认 3）控制。

### 凭证与自动会话续期
- 主套餐额度继续走 `~/.stepcode/auth.json` 中的 Step Plan OAuth Token，查询 `GET https://api.stepfun.com/step_plan/v1/usage`。
- 模型池 `QueryStepPlanRateLimit` 与赠送额度 `ListMyCreditGrants` 都是 StepCode 控制台内部接口，共用网页会话凭证：自动读取 `~/.stepcode/step-login.json`（也可通过 `sessionFilePath` 设置指定其他路径）。
  - access token 未过期（提前 300 秒余量）直接复用，不发刷新请求。
  - 过期时通过 StepCode 同款 `RefreshToken` 接口刷新，并带目录锁（`step-login.json.lock`）原子写回文件；如果其他 StepCode 进程已先行刷新（`refreshToken` 已轮换），直接复用新凭证，绝不重复刷新导致互相顶号。
  - 会话缺失或失效时，主套餐额度照常显示，模型池或赠送额度在面板中以非阻断提示说明，底栏不显示过期池数值。

### 失败隔离
- 主套餐、模型池与赠送额度并发请求、各来源独立结算：
  - 模型池接口失败/超时 → 主套餐照常更新；面板隐藏该来源的过期数值并显示黄色提示；其他成功来源照常展示，底栏只保留主额度和有效模型池。
  - 主套餐接口失败 → 已成功拉取的模型池与赠送额度依然在面板展示。
- 新增其他额度来源只需实现 `src/collectors/types.ts` 的 `ExtraQuotaCollector` 接口，并加入 `src/collectors/index.ts` 的 `collectors` 注册表。

### 相关设置项（`orca-plugin.json`）

| 设置 key | 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `showPoolsInStatusBar` | boolean，`true` | 底栏是否拼接专属模型池额度 |
| `maxPoolsInStatusBar` | integer，`3`（1~6） | 底栏最多展示几个模型池 |
| `poolLabelsJson` | string，`""` | 池简称覆盖 JSON，如 `{"deepseek":"DS"}` |
| `sessionFilePath` | string，`""` | 自定义 `step-login.json` 路径，留空自动查找 |

## 开发与本地调试

前置条件：本机已安装 Orca CLI（命令行可直接执行 `orca`）。

```bash
# 1. 校验 manifest
orca plugin validate .

# 2. 运行测试（覆盖解码、会话刷新与锁、赠送额度、模型池通用性、面板渲染、worker 失败隔离）
orca plugin test .

# 3. 面板场景渲染检查（含 deepseekPool、multiPoolsLight 等 7 个场景）
orca plugin check .

# 4. 以开发模式加载（链接当前目录，改代码自动热更新）
orca plugin dev load .
# 若首次加载提示 approval_required，复制返回的 fingerprint 再执行：
# orca plugin dev load . --approve <fingerprint>
```

命令面板支持：
- `StepFun Plan: 打开额度面板`（`stepfun.openPanel`）
- `StepFun Plan: 刷新额度`（`stepfun.refresh`）
- `StepFun Plan: 查看额度状态`（`stepfun.status`）

## 常见问题

- **提示「当前 StepCode 登录为按量 API Key」**：当前 `auth.json` 中存的是按量计费 Key，查询 Plan 套餐额度需要 OAuth 登录凭证。请在终端执行 `step login` 选择 Plan 套餐登录，或在面板「设置与凭证」中手动粘贴 Plan Token。
- **主额度正常但模型池提示会话缺失/失效**：在终端执行一次 `step login`（会自动生成/刷新 `~/.stepcode/step-login.json`），随后点击面板「刷新」即可。
- **凭证失效（401）**：OAuth access token 过期，重新运行 `step login` 后点击面板「刷新」。
