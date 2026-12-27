# 外部应用接入 Muscovado

| 你的目标 | 谁发起 HTTP 请求 | 从哪里开始 |
| --- | --- | --- |
| 让已有的联系人、群聊或 Agent 会话出现在左侧列表 | 网关调用你提供的适配器 | 第一节，配置 `type: app` |
| 输入一段内容，交给自己的模型或工作流处理，由 Muscovado 保存历史 | 网关向你的处理器发一次 POST | 第二节，配置 `type: http` |
| 用脚本读取会话、发消息，或者单独调用语音转写与校对 | 你的程序调用 Muscovado 网页服务 | 第三节，登录后调用公开 API |
| 给指定会话推送图片、进度、待确认操作，并接收按钮回调 | 应用推送给网关，网关向应用回传操作 | 第四节，配置 `panel_token` |

## 一、把已有会话接入左侧列表

假设你的适配器监听 `127.0.0.1:9101`，已有会话的本地 ID 是 `room-1`。在现有 `server/config.json` 的 `applications` 中添加一项，保留其他配置：

```json
{"applications":{"team":{"type":"app","url":"http://127.0.0.1:9101"}}}
```

`team` 是稳定的来源名，匹配 `[a-z][a-z0-9_-]{0,31}`，其中 `default` 已保留。多个应用可同时注册。本地开发在不同终端运行 `python3 server/gateway.py` 和 `python3 server/authd.py`。修改来源配置后重启网关；systemd 安装使用 `systemctl --user restart muscovado-gateway`。

### 适配器实现的三个接口

以下路径都拼在适配器配置的 URL 后。成功返回 HTTP 200 和一个 UTF-8 JSON 对象。网关读取列表和历史的超时设置为 5 秒，发送为 30 秒，每个响应体最多 1 MiB。这三个接口使用 JSON，不附带浏览器 Cookie、平台令牌或自定义鉴权头。示例使用同机回环地址，第三方平台的登录和凭据由适配器管理。

| 接口 | 示例响应 | 实现约定 |
| --- | --- | --- |
| `GET /sessions` | `{"sessions":[{"id":"room-1","title":"项目讨论","at":1700000000000}]}` | `id` 在本来源内稳定且唯一，1–512 个可打印字符；`title` 是显示名，`at` 是最近活动的 Unix 毫秒时间。空列表返回 `{"sessions":[]}`。 |
| `GET /history?id=room-1` | `{"messages":[{"role":"assistant","text":"大家早"},{"role":"user","text":"早！"}]}` | URL 解码后取得本地 ID。按从旧到新返回消息；`user` 表示当前用户发出，`assistant` 表示对方或 Agent 发来。空历史返回 `{"messages":[]}`。 |
| `POST /send` | `{"accepted":true}` 或 `{"output":"收到"}` | 请求体为 `{"session_id":"room-1","input":"早！"}`。网页输入是字符串，使用通用 API 的客户端也能提交其他 JSON 值。异步应用在接受发送后返回 `accepted`，同步应用可以直接返回 `output`。 |

**历史由适配器维护。** 已发送的内容、同步回复和之后收到的消息都应能从 `/history` 读到，并更新会话的 `at`。网页可见且空闲时约每 8 秒刷新列表和当前外部会话的历史。聊天消息通过轮询接收，面板另有独立推送接口，见第四节。`accepted: true` 表示适配器接受了请求，最终送达状态取决于平台。发送协议没有幂等键；连接中断时先核对平台记录，再决定是否重发。

**会话 ID 有两种表示。** 适配器始终使用本地 ID，如 `room-1`。网页服务返回带来源的公开 ID，如 `team:room-1`。调用网页 API 时原样传回公开 ID；调用适配器时使用本地 ID。不同来源可以有同名会话。新建会话可在首次 `POST /api/io` 传 `{"source":"team","input":"你好"}`，网关会生成本地 ID。支持新建的适配器需要保存这个 ID，或者维护它与平台会话 ID 的映射。只支持回复既有房间的应用请从会话列表选取目标。

### 先单测适配器，再验收网页链路

以下发送命令会产生一条真实消息，请选择测试会话。根据适配器实际监听地址和会话 ID 替换参数。

```bash
curl -fsS http://127.0.0.1:9101/sessions
curl -fsS -H 'Content-Type: application/json' \
  -d '{"session_id":"room-1","input":"接入测试"}' http://127.0.0.1:9101/send
curl -fsSG --data-urlencode 'id=room-1' http://127.0.0.1:9101/history
```

登录 Muscovado 后，在左侧选「项目讨论」，从输入框发第二条测试消息。适配器应收到 `session_id: room-1`。再从平台另一端发一条消息，保持网页在前台，确认它出现在同一会话。重新打开该会话，两条消息都应保留。

## 二、接一个无会话列表的 HTTP 处理器

将 `{"backend":"http","handler_url":"http://127.0.0.1:9000/process"}` 合并进配置并重启网关。也可作为命名来源注册，例如 `{"applications":{"translate":{"type":"http","url":"http://127.0.0.1:9000/process"}}}`。网关向配置的**完整 URL** POST：

```json
{"session_id":"aipanel-123abc","input":{"text":"你好","language":"en"}}
```

处理器返回 `{"output":{"text":"Hello"}}`，其中 `output` 可以是任意 JSON 值，包括 `false` 和 `null`。网关超时设置为 60 秒，响应体最多 1 MiB。成功的输入输出由网关写入 SQLite；同一会话的下次请求带相同 ID，处理器每次只收到当前输入。

## 三、从其他程序调用 Muscovado

调用面向浏览器的 HTTP 地址。以下标准库 Python 示例可在终端保存为脚本运行；输入的是 Muscovado 访问密码。先按第一节接好测试适配器。若经反向代理挂载在 `https://panel.example.com/ai/`，将 `base` 改为 `https://panel.example.com/ai`。`Origin` 始终只含协议、主机和可选端口，必须在 `allowed_origins` 中。本机 HTTP 根路径测试需配置相应 Origin、`cookie_path: "/"`、`cookie_secure: false`。

```python
import json
from getpass import getpass
from http.cookiejar import CookieJar
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, Request, build_opener

base = "http://127.0.0.1:9120"
url = urlsplit(base)
headers = {"Origin": f"{url.scheme}://{url.netloc}", "Content-Type": "application/json"}
client = build_opener(HTTPCookieProcessor(CookieJar()))

def request(path, payload=None):
    body = None if payload is None else json.dumps(payload).encode()
    return client.open(Request(base + path, data=body, headers=headers), timeout=90)

with request("/login", {"password": getpass("Muscovado password: ")}) as res:
    assert json.load(res)["ok"]
with request("/api/session") as res:
    headers["X-CSRF"] = json.load(res)["csrf"]
with request("/api/sessions") as res:
    listing = json.load(res)
    print("离线来源", listing["unavailable"])
    print([(s["id"], s.get("title")) for s in listing["sessions"]])

sid = input("输入列表中的测试会话 ID: ").strip()
with request("/api/io", {"session_id": sid, "input": "接入测试"}) as res:
    for line in res:
        event = json.loads(line)
        if event["type"] == "error":
            raise RuntimeError(event["error"])
        if event["type"] == "output":
            print(event["output"])
        if event["type"] == "done":
            break
    else:
        raise RuntimeError("连接在 done 之前结束")
with request("/api/history?" + urlencode({"id": sid})) as res:
    print(json.load(res)["messages"])
```

登录后读取接口携带 Cookie，写入接口还需 `Origin` 和 `X-CSRF`。通用接口使用单用户密码会话，第四节的应用令牌仅用于面板推送和操作回调。JSON 调用使用 `Content-Type: application/json`。

| 网页服务接口 | 请求与响应要点 |
| --- | --- |
| `GET /api/status` | 查看默认后端和配置的 `sources`；要确认具体适配器在线，请检查 `/api/sessions` 的 `unavailable`。 |
| `POST /api/io` | 发送 `{"input":...,"session_id":"team:room-1"}`。新会话可省略 ID。返回 NDJSON，每行一个事件。成功以 `done` 结束，异步确认可以没有 `output`。JSON 请求体上限 64 KiB。 |
| `POST /api/chat` | 网页文本入口使用 `{"message":"你好","rid":"team:room-1"}`。文本上限 4000 字符。文本增量在 `delta.text`，错误在 `error.error`。 |
| `POST /api/asr` | 请求体是原始音频字节，例如 `Content-Type: audio/wav`，上限 8 MiB。成功响应含 `text`、`seconds`、`ms` 和 `correction_enabled`。 |
| `POST /api/asr/correct` | 在 ASR 完成后提交 `{"text":"识别原文"}`，最多 4000 字符。成功返回 `{"text":"校对后的文字"}`。这两个语音接口都不会将文字发到聊天平台。 |

## 四、让应用主动更新会话面板

每个应用的每个会话独立保存一份最新面板。推送不写入聊天记录，也不创建会话列表项。先让适配器在 `GET /sessions` 返回目标会话。应用可以在没有聊天请求、浏览器离线或用户正在看其他会话时推送。用户切回这个会话时能看到最新内容。

### 用示例应用跑通

1. 在本机执行 `python3 -c "import secrets; print(secrets.token_urlsafe(32))"` 生成一个专用令牌。把下面的 `paneldemo` 合入 `server/config.json` 的 `applications`，将占位符替换成令牌。不同应用必须用不同的令牌。保留原有配置，不要提交密钥。

```json
{
  "applications": {
    "paneldemo": {
      "type": "app",
      "url": "http://127.0.0.1:9107",
      "panel_token": "<replace-with-generated-token>"
    }
  }
}
```

2. 更新代码后重启网页服务和网关。以后只修改应用配置时重启网关即可。在另一个 Bash 终端从项目根目录启动[本地示例](../examples/panel_app.py)。示例默认使用 `http://127.0.0.1:9120`。若使用反向代理，将 `MUSCOVADO_URL` 设为包含挂载路径的完整地址，如 `https://example.org/ai`。

```bash
read -r -s -p 'Panel token: ' MUSCOVADO_PANEL_TOKEN
export MUSCOVADO_PANEL_TOKEN
python3 examples/panel_app.py
```

3. 在左侧选择 **Panel demo**，上滑琥珀色横线，点击 **Run demo**。收起面板后横线会先呼吸，约 7 秒后变紫。再次展开可看到进度和结果。若面板一直展开，收到结果后会直接标记已读。发送 `confirm` 可以重置示例，也可以发送 `running`、`ready`、`new`、`error` 或 `clear`。示例只模拟本地任务，聊天记录保存在内存。

### 应用向网关推送

调用网页服务的 `POST /api/panel/push`。请求带 `Authorization: Bearer <panel_token>`，无需登录 Cookie。网页服务把请求转给网关，网关通过令牌确定应用。令牌是 32 到 128 个英文字母、数字、下划线或短横线，只有配置令牌的 `type: app` 接入才启用推送。请求中的 `session_id` 是应用自己的本地 ID。不要加来源前缀，不传 `source`。即使 ID 包含冒号，也只在该应用内生效。

```bash
curl -fsS "${MUSCOVADO_URL:-http://127.0.0.1:9120}/api/panel/push" \
  -H "Authorization: Bearer $MUSCOVADO_PANEL_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"session_id":"sample","panel":{"state":"confirm","title":"Run a sample task?","actions":[{"id":"clear","label":"Clear"},{"id":"run","label":"Run demo","style":"primary"}]}}'
```

成功返回 `{"ok":true,"version":1}`。每次推送替换整份内容。按需传入顶层 `expected_version`，仅当版本相符时写入。初始版本为 0。清空、已读和执行操作也会推进版本。过期时返回 409，应用应停止旧任务更新，避免覆盖新内容。

| `panel.state` | 收起时的横线 | 用途 |
| --- | --- | --- |
| 传 `"panel":null` | 灰色 | 清空当前会话的面板 |
| `ready` | 青色常亮 | 有内容，已查看 |
| `running` | 青色呼吸 | 任务进行中，可传 `progress` |
| `new`（默认） | 紫色 | 新结果，完全展开并载入后变为 `ready` |
| `confirm` | 琥珀色闪烁 | 等待用户选择，至少提供一个按钮 |
| `error` | 红色 | 任务异常 |

启用系统减少动态效果时只变色。除状态外，面板还支持以下字段。

- `title` 和 `text` 分别最多 100 和 2000 字符，按纯文本显示。内置面板提示和示例按钮使用英文。
- `progress` 为 0 至 100 的整数。示例为 `{"session_id":"sample","panel":{"state":"running","title":"Rendering","progress":42}}`。
- `image` 为单张 PNG、JPEG、GIF 或 WebP 的 Base64 数据 URI，例如 `data:image/png;base64,...`。整个推送 JSON 最大 1 MiB。不能传任意外部 URL、HTML 或脚本。Hermes 返回的本地图片仍走原有 `api/image` 读取路径。
- `actions` 最多 4 个按钮。每项包含唯一的 `id`（1–48 个英文字母、数字、下划线或短横线）和 `label`（1–40 字符）。可选 `style` 为 `default`、`primary` 或 `danger`。
- `ready` 和 `new` 至少带一项实际内容。字段缺失或格式错误返回 400，凭据错误返回 401，请求体过大返回 413。

### 接收用户操作

应用在配置的基础 URL 下实现 `POST /panel/action`。网关附带同一应用的 `Authorization: Bearer <panel_token>`。应用必须校验令牌和会话内允许执行的操作。示例请求如下。

```json
{"session_id":"sample","action_id":"run","version":1,"pending_version":2}
```

网关在调用前检查按钮和版本，先把面板切换到等待状态。同一版本只能认领一次。适配器可以按 `session_id`、`version` 记录已处理操作。请在 30 秒内返回 HTTP 200 和 JSON。

| 返回值 | 结果 |
| --- | --- |
| `{"panel":{"state":"ready","title":"Completed"}}` | 立即更新面板 |
| `{"panel":null}` | 清空面板 |
| `{"accepted":true}` | 已接收，后续可以主动推送进度或结果 |

回调期间主动推送时可以将 `pending_version` 作为第一次推送的 `expected_version`，后续使用推送响应中的版本。如果回调结束前已有新版本，网关保留新内容。超时或无有效响应时，网关显示操作未确认，不自动重试。应用核对结果后可重新推送。请把令牌保留在服务端，仅使用本机回环地址或受信任的 HTTPS 服务。令牌无法读取聊天、代替用户点击按钮或写入其他应用。

### 自定义网页客户端

| 接口 | 行为 |
| --- | --- |
| `GET /api/panel?id=paneldemo%3Asample` | 用带来源的公开会话 ID 获取 `{ok,version,panel}` |
| `GET /api/panel?id=paneldemo%3Asample&since=1` | 当前版本不同时立即返回，否则最多等待 18 秒，未变化时返回 `{ok:true,version:1,unchanged:true}` |
| `POST /api/panel/read` | 传 `session_id` 和 `version`，只把该版 `new` 标为 `ready` |
| `POST /api/panel/action` | 传 `session_id`、`version` 和 `action_id`，由网关路由到该会话所属应用 |

这四个接口都需要用户登录，POST 还需合法 Origin 与 X-CSRF。网页只在前台持续等待当前会话的面板变化，切换会话时取消等待并读取新会话。当前为单用户服务，已读状态在登录设备间共享。网关按来源名和本地 ID 将最新面板存入 SQLite，重新部署时保留 `server/state/`。请保持来源名稳定，避免给其他应用复用旧名称。

## 联调时如何定位问题

| 现象 | 检查位置 |
| --- | --- |
| 登录成功，下一次请求返回 401 | 确认客户端保存并发送了 Cookie，检查访问路径与 `cookie_path`，以及 HTTP/HTTPS 配置。 |
| POST 返回 403 | 检查 Origin 是否在白名单内，`X-CSRF` 是否来自当前 Cookie 对应的 `GET /api/session`。 |
| 列表返回 200，但缺少某个应用 | 读取 `unavailable`，从网关所在机器直接调用该适配器的 `/sessions`。 |
| 历史返回 400 或 502 | 400 时检查公开 ID 和 URL 编码。502 时用本地 ID 请求适配器的 `/history`，检查可达性和响应结构。 |
| 发送返回 HTTP 200，但没有结果 | 继续逐行读 NDJSON，检查末尾的 `done` 或 `error`。对于异步确认，到后续历史中读取对方回复。 |
| 会话相关 API 返回 503 | 检查 `muscovado-gateway` 进程和私有 Unix 套接字。语音校对单独返回 503 时，检查主服务的模型地址与模型名。 |
