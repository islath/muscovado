# 外部应用接入 Muscovado

| 你的目标 | 谁发起 HTTP 请求 | 从哪里开始 |
| --- | --- | --- |
| 让已有的联系人、群聊或 Agent 会话出现在左侧列表 | 网关调用你提供的适配器 | 第一节，配置 `type: app` |
| 输入一段内容，交给自己的模型或工作流处理，由 Muscovado 保存历史 | 网关向你的处理器发一次 POST | 第二节，配置 `type: http` |
| 用脚本读取会话、发消息，或者单独调用语音转写与校对 | 你的程序调用 Muscovado 网页服务 | 第三节，登录后调用公开 API |

## 一、把已有会话接入左侧列表

假设你的适配器监听 `127.0.0.1:9101`，已有会话的本地 ID 是 `room-1`。在现有 `server/config.json` 的 `applications` 中添加一项，保留其他配置：

```json
{"applications":{"team":{"type":"app","url":"http://127.0.0.1:9101"}}}
```

`team` 是稳定的来源名，匹配 `[a-z][a-z0-9_-]{0,31}`，其中 `default` 已保留。多个应用可同时注册。本地开发在不同终端运行 `python3 server/gateway.py` 和 `python3 server/authd.py`。修改来源配置后重启网关；systemd 安装使用 `systemctl --user restart muscovado-gateway`。

### 适配器实现的三个接口

以下路径都拼在适配器配置的 URL 后。成功返回 HTTP 200 和一个 UTF-8 JSON 对象。网关读取列表和历史的超时设置为 5 秒，发送为 30 秒，每个响应体最多 1 MiB。网关到适配器的请求使用 JSON，不附带浏览器 Cookie、平台令牌或自定义鉴权头。示例使用同机回环地址，第三方平台的登录和凭据由适配器管理。

| 接口 | 示例响应 | 实现约定 |
| --- | --- | --- |
| `GET /sessions` | `{"sessions":[{"id":"room-1","title":"项目讨论","at":1700000000000}]}` | `id` 在本来源内稳定且唯一，1–512 个可打印字符；`title` 是显示名，`at` 是最近活动的 Unix 毫秒时间。空列表返回 `{"sessions":[]}`。 |
| `GET /history?id=room-1` | `{"messages":[{"role":"assistant","text":"大家早"},{"role":"user","text":"早！"}]}` | URL 解码后取得本地 ID。按从旧到新返回消息；`user` 表示当前用户发出，`assistant` 表示对方或 Agent 发来。空历史返回 `{"messages":[]}`。 |
| `POST /send` | `{"accepted":true}` 或 `{"output":"收到"}` | 请求体为 `{"session_id":"room-1","input":"早！"}`。网页输入是字符串，使用通用 API 的客户端也能提交其他 JSON 值。异步应用在接受发送后返回 `accepted`，同步应用可以直接返回 `output`。 |

**历史由适配器维护。** 已发送的内容、同步回复和之后收到的消息都应能从 `/history` 读到，并更新会话的 `at`。网页可见且空闲时约每 8 秒刷新列表和当前外部会话的历史。当前通过轮询接收新消息，没有入站 webhook。`accepted: true` 表示适配器接受了请求，最终送达状态取决于平台。发送协议没有幂等键；连接中断时先核对平台记录，再决定是否重发。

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

登录后读取接口携带 Cookie，写入接口还需 `Origin` 和 `X-CSRF`。目前使用单用户密码会话，没有面向每个应用的 API Key。JSON 调用使用 `Content-Type: application/json`。

| 网页服务接口 | 请求与响应要点 |
| --- | --- |
| `GET /api/status` | 查看默认后端和配置的 `sources`；要确认具体适配器在线，请检查 `/api/sessions` 的 `unavailable`。 |
| `POST /api/io` | 发送 `{"input":...,"session_id":"team:room-1"}`。新会话可省略 ID。返回 NDJSON，每行一个事件。成功以 `done` 结束，异步确认可以没有 `output`。JSON 请求体上限 64 KiB。 |
| `POST /api/chat` | 网页文本入口使用 `{"message":"你好","rid":"team:room-1"}`。文本上限 4000 字符。文本增量在 `delta.text`，错误在 `error.error`。 |
| `POST /api/asr` | 请求体是原始音频字节，例如 `Content-Type: audio/wav`，上限 8 MiB。成功响应含 `text`、`seconds`、`ms` 和 `correction_enabled`。 |
| `POST /api/asr/correct` | 在 ASR 完成后提交 `{"text":"识别原文"}`，最多 4000 字符。成功返回 `{"text":"校对后的文字"}`。这两个语音接口都不会将文字发到聊天平台。 |

## 联调时如何定位问题

| 现象 | 检查位置 |
| --- | --- |
| 登录成功，下一次请求返回 401 | 确认客户端保存并发送了 Cookie，检查访问路径与 `cookie_path`，以及 HTTP/HTTPS 配置。 |
| POST 返回 403 | 检查 Origin 是否在白名单内，`X-CSRF` 是否来自当前 Cookie 对应的 `GET /api/session`。 |
| 列表返回 200，但缺少某个应用 | 读取 `unavailable`，从网关所在机器直接调用该适配器的 `/sessions`。 |
| 历史返回 400 或 502 | 400 时检查公开 ID 和 URL 编码。502 时用本地 ID 请求适配器的 `/history`，检查可达性和响应结构。 |
| 发送返回 HTTP 200，但没有结果 | 继续逐行读 NDJSON，检查末尾的 `done` 或 `error`。对于异步确认，到后续历史中读取对方回复。 |
| 会话相关 API 返回 503 | 检查 `muscovado-gateway` 进程和私有 Unix 套接字。语音校对单独返回 503 时，检查主服务的模型地址与模型名。 |
