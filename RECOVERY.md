# 预案：DSH 因本插件不兼容而无法启动

> 这份文件就是为"DSH 起不来、你打不开 GUI、也问不了我"那一刻写的。它不依赖 DSH，
> 用记事本或任何编辑器都能看。**先做「三步恢复」，原因之后再查。**

---

## 0. 先别慌，你可能什么都没丢

本插件的数据在一个**独立文件**里，和 DSH 自身的会话、工作区数据都不相干：

```
$env:DSH_HOME\storages\inline_annotations.json
```

下面任何一条恢复操作**都不会碰它**。DSH 更新也不会损坏它：插件读取时会逐行校验，
校验不过就**关掉自己**（见第 5 节），不会连累 DSH 启动。

---

## 1. 三十秒判断：是不是本插件

`dsh` 启动失败时会在终端打印一段错误。看这段错误里**有没有下面的字样**：

| 错误里出现的字样 | 含义 | 是否本插件 |
|---|---|---|
| `plugin tree failed to load` | 有插件挡住了启动 | 是（继续看下一行） |
| `failed to import loader entry <id> (dsh-inline-annotations)` | 它 import 的某个 harness 包改名/消失了 | **是** |
| `failed to apply loader entry <id> (dsh-inline-annotations)` | 它 `apply` 时抛错 | **是**（已硬化，理论上不再出现） |
| `1 entry did not activate` + `pending (waiting for service: …)` | 它依赖的某个 harness 服务改名了 | **是**，且这是**目前唯一剩下的**失败路径 |
| 错误里只有 `dsh-vision-router`、`@deepseek-ai/…` 之类，没有 `inline-annotations` | 与本插件无关 | 否——去查那个包 |
| 页面或接口返回 `401 authentication required` | 不是插件问题：DSH 0.2 起 GUI 需要 URL 里的 token | **否**——见第 8 节 |
| `user patch-layer watching requires the Cordis HMR service` | 这是 **DSH 0.1.x 自身**在 Node 24 上起不了服务（不装任何插件也一样） | **否**——0.1.x 不受支持，升级到 0.2.x |

**一个不需要 DSH 健康的命令**（`--dump-config` 只组合配置、不启动）：

```sh
dsh --profile web --dump-config
```

`dsh` 不在 PATH 上时，用当前安装的 bin：`<npm 前缀>\node_modules\@deepseek-ai\dsh\lib\bin.js`。
⚠️ **升级后先确认你跑的是哪一份**：本机曾同时存在两处安装（旧的
`C:\Users\<you>\AppData\Roaming\npm\...`、新的 `<npm 前缀>\...`），预案里写死的旧路径会去
组合一个已经过期的 harness。`where dsh` 与 `npm config get prefix` 两个命令就能对齐。

- **能正常输出**清单 → 配置文件没坏，是某个插件加载不了 → 按下面的方案禁用。
- **这里就报错**（例如 `failed to parse patches`）→ 是 patch 层或 profile manifest 坏了，不属于本插件（本插件唯一的 patch 层是 `cordis.patch.yml`，见第 6 节的手改要点）。

顺带一条有用的信息：**`--dump-config` 永远可用**，所以即使 DSH 完全起不来，你也能看到完整的插件树。

---

## 2. 首选方案：用 `--patch` 禁用这一行（已实测）

**不要卸载任何东西。** 启动时多带一个参数即可：

```sh
dsh web --patch "<path-to-plugin>\disable-plugin.yml"
```

- 这个文件已经存在，内容是 `- id: inline-annotations` / `disabled: true`。
- 它**只禁用这一行**：包还在、其它插件全不受影响、数据不动。
- 想去掉就**把 `--patch` 参数删掉**再启动，批注就回来了。

> **实测依据**：用一个"import 时故意抛错"的插件复现——不带 patch 时 `dsh` 以退出码 1 打印
> `plugin tree failed to load: failed to import loader entry …`；带上等价的
> `disabled: true` patch 后，**同样的 profile 无任何报错、插件树正常落定**。
> 机制上：`--patch` 覆盖层排在 bundle 层之后，而本插件的行正是由自己的 patch 层 `insert`
> 进去的，后应用的同 id patch 能命中它。

如果 `dsh web` 是从快捷方式启动、加不了参数，用方案 B。

---

## 3. 备选方案 B：从 profile 清单里摘掉它

```sh
cd <path-to-plugin>
node scripts\profile-plugin.mjs off
```

然后正常启动 `dsh web`。恢复：

```sh
node scripts\profile-plugin.mjs on
```

`status` 可以随时查看当前在不在列表里。这个脚本已测试：幂等、**不写 BOM**、
只会改 `dsh.profile.bundles` 这一个字段、遇到已经损坏的 JSON 会**拒绝写入**并退出。

### ⚠️ 一个反直觉的点：**只删 junction 是不够的**

```
C:\Users\<you>\.dsh\profiles\web\node_modules\dsh-inline-annotations   ← junction
```

如果你只删这个链接、却把清单里的条目留着，DSH **仍然起不来**——只是换成另一个错误：

```
dsh: cannot resolve profile bundle "dsh-inline-annotations" from the dsh installation or …
```

（`loadProfile` 会对清单里每个 bundle 名做解析，两条锚点都找不到就直接抛错。）
所以要么删条目（方案 B）、要么留着包只用 patch 禁行（方案 A）。

---

## 4. 手改 profile 清单（最后手段）

文件：`C:\Users\<you>\.dsh\profiles\web\package.json`

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-vision-router",
        "dsh-inline-annotations"      ← 删掉这一行（注意同时删掉上一行末尾的逗号）
      ]
    }
  }
}
```

**两个必须避免的坑**：

1. **不要留下 BOM**（文件开头那三个不可见字节 `EF BB BF`）。PowerShell 的
   `Set-Content -Encoding utf8` 会**加上** BOM，DSH 解析就会失败——这是本项目真实踩过的坑。
   用 VSCode 保存为 "UTF-8"（不是 "UTF-8 with BOM"），或用方案 B 的脚本。
2. **JSON 不允许尾逗号**。删掉数组最后一项后，前一项末尾的逗号也要删。

改完可以先自检：

```sh
node -e "const b=require('fs').readFileSync(process.env.DSH_HOME+'/profiles/web/package.json');console.log('BOM:',b[0]===0xEF);console.log(JSON.parse(b.toString('utf8')).dsh.profile.bundles)"
```

---

## 5. 另一种情况：DSH **能**启动，但批注没了

这是硬化之后**更可能**发生的结果，而且不是崩溃。看这个文件：

```sh
node -e "console.log(require('./.smoke/host-loaded.json'))"
```

或者跑：

```sh
cd <path-to-plugin>
npm run runtime
```

| `stage` | 含义 | 怎么办 |
|---|---|---|
| `ready` | 正常 | 不用管 |
| `inert` | **加载了但主动停用**：它依赖的某个 harness 缝隙变了。`seam` 和 `error` 字段写明是哪一处 | DSH 本身没事，只是批注功能关掉了。把 `seam`/`error` 发给我即可修 |
| `failed` | 初始化失败 | 同上，把 `error` 发我 |
| 文件不存在 | 插件根本没被加载 | 查 profile 清单、junction 是否还在 |
| 界面能开但没有下划线 | 客户端半的问题 | 按 F5 硬刷新；仍不行则跑 `npm run runtime` 看第二项 |
| 按钮会弹、点了没反应，诊断卡写「没有打开的会话，无法追问」 | **客户端拿不到当前会话 id**（0.2.1 真实踩过：`sessions.list.current` 被移除，改到了 `uiWorkspace.selection`） | 已在 0.2 时代修好（新旧两种形状都读）。若再现，把诊断卡「会话: …」那一行发我 |

`npm run runtime` 会逐项报告，其中 `browser half served` 会显示客户端 bundle 的 rev——
**rev 变了说明热重载生效了**。

一条通用判据：**按钮是由 DOM 选区算出来的，小窗是由 Host 会话算出来的**。按钮弹得出来而
小窗不出来，说明问题在"会话/锚点"这一侧，不在选区这一侧——所以诊断卡里的「会话:」和
「解析:」两行，比任何截图都有用。

---

## 6. 已经做过的硬化，以及仍然存在的残余

**已经不可能再让 DSH 起不来的**（每条都有单测守着）：

1. **import 期不解析任何东西**——`buildRuntime()` 移进了 `apply`。所以 `zod`、
   `dsh-storage-domain`、`dsh-llm` 改名只会让插件失效，不会让模块 import 失败。
2. **`apply` 永不抛错**——解析包、开存储域、取表句柄、注册路由四处各自捕获，失败则记录
   `stage: inert` 后**正常返回**。
3. **`inject` 只剩 `['storageDomain', 'webServer']`**——`sessions` 和 `llm` 改成调用时读取，
   所以它们改名只会让"提问"失败，不会影响启动。

**仍然存在的残余（诚实说）**：

> **`storageDomain` 或 `webServer` 被改名，仍然会让 DSH 起不来。**
> 因为 `inject` 是 Cordis 唯一受支持的"等服务就绪"机制，而提前读取它们会让插件在**正常**的
> 环境中变成失效状态——那是更糟的交换。这种失败的报错会点名缺哪个服务：
> `pending (waiting for service: storageDomain)`，照第 2 节禁用即可。

---

## 7. 恢复之后

```sh
cd <path-to-plugin>
npm test          # 265 项离线测试；不需要 DSH 启动
npm run verify    # 安装门（20 项）+ 组合树门（不需要重启）
npm run runtime   # 重启后：两半是否真的加载了
```

`npm run verify` **在重启之前**跑最有价值：它专门抓"会让 `dsh web` 启动即崩"的两类配置问题
（坏的 patch 层、坏掉的 profile manifest）。

把 `npm run runtime` 或 `.smoke/host-loaded.json` 的输出发我，我就能定位并给出改动——
**不需要你自己读代码。**

---

## 8. DSH 0.2 起多了一层门禁：URL 里的 token

这是**升级后最容易误判的一件事**，所以单独写一节。DSH 0.2 给 GUI 和**插件资源本身**加了
签名 cookie 鉴权：

- 直接访问 `http://127.0.0.1:3080` → **401** `dsh web authentication required`；
- 未鉴权访问 `/plugins/dsh-inline-annotations/client.js` → **404**（不暴露资源是否存在）。

两者都**不是插件坏了**。cookie 是靠"打开 `dsh web` 打印的那个带 `?token=` 的 URL"兑换出来的
（`GET /?token=…` → 303 + `set-cookie` → 回到 `/`），所以：

**重启 `dsh web` 之后，请用终端里打印的那个完整 URL 打开页面**，不要用裸地址；换了新进程，
旧 token 也会失效。

| 现象 | 是不是插件的问题 | 怎么办 |
|---|---|---|
| 浏览器打开页面 401 | 否 | 用这次 `dsh web` 打印的 URL（带 `?token=`） |
| `npm run runtime` 报 `browser half served … answered 401` | 否（0.2 之前它确实是 FAIL，现在不是） | 现在它会把 401 识别为「被鉴权挡住」，并用 **Host 侧记录的客户端报到时间**作为正面证据；只有 5xx／连不上／页面能开但不含本插件才算 FAIL |
| `node scripts/probe-boot-graph.mjs` 说「页面里没有 `__DSH_BOOT__`」 | 否 | 现在它先判鉴权：没有 token 直接 `exit 2` 并说明；要看真图就把打印的 URL 传进去 |
| `node scripts/probe-browser.mjs` 直接失败 | 否 | 同上：把打印的 URL 传进去（`node scripts/probe-browser.mjs "<打印的URL>"`），token 会被浏览器自动兑换成 cookie |

**注意 RPC 路由不在这层门禁之后**：`POST /inline-annotations/rpc` 未鉴权也能用（这也是
`probe-rpc` 仍然能跑的验证方式）。所以"页面 401"不影响批注数据通路，更不影响已存数据。

---

## 附：一句话机制

DSH 的启动器在插件树落定后做一次审计：

- 有插件 import 失败 → `assertEntriesLoaded` 拒绝启动；
- 有插件 `apply` 抛错、或卡在等某个服务 → `assertEntriesActivated` 拒绝启动；
- 两者都会让 `dsh` 在**应用运行之前**以退出码 1 退出，没有任何隔离或降级。

所以一个离树插件的兼容性问题是**整机级**的。上面 1~2 节的两条路，就是把"整机起不来"
缩回"一个功能关掉"。
