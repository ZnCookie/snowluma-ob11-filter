# snowluma-ob11-filter

面向 **SnowLuma** 与远程 **OneBot v11** 服务器之间的反向 WebSocket（Reverse-WS）事件过滤中间件。

* **过滤语义对齐 go-cqhttp**：完整兼容 `filter.json` 语法（`.eq` / `.neq` / `.not` / `.and` / `.or` / `.in` / `.contains` / `.regex` 以及 GJSON 风格点路径与数组下标）。
* **支持热重载**：修改 `filter.json` 自动重新编译正则并生效，无需断开 WebSocket；若修改出错则保留上一份有效规则。
* **多账号 / 多路由**：支持按连接路径 `path` 与 `X-Self-ID` 请求头分别路由到不同上游与不同过滤规则。
* **API 响应无条件透传**：只过滤含 `post_type` 的上行事件，不含 `post_type` 的 API 响应与所有下行 API 调用均原样透传。

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 复制示例配置并按需修改
cp config.example.json config.json

# 3. 编译并启动（或使用 npm run dev 直接运行）
npm run build
npm start
```

也可以指定配置文件路径：

```bash
node dist/index.js --config /path/to/config.json
# 或
CONFIG_PATH=/path/to/config.json npm start
```

## 在 SnowLuma 中配置

在 SnowLuma 的反向 WebSocket 配置里，将原本指向远程服务器的地址改为中间件监听地址，例如：

```text
ws://127.0.0.1:8080/onebot/v11
```

中间件会自动将请求头（`X-Self-ID`、`X-Client-Role`、`Authorization` 等）转发给 `config.json` 中对应的 `upstream` 远程服务器。

## 配置说明 (`config.json`)

```json
{
  "listen": {
    "host": "127.0.0.1",
    "port": 8080
  },
  "logLevel": "info",
  "routes": [
    {
      "name": "bot-main",
      "path": "/onebot/v11",
      "selfId": "123456789",
      "upstream": "wss://remote-onebot-server.example.com/onebot/v11/ws",
      "accessToken": "",
      "filterFile": "./filters/example.json",
      "passThroughMetaEvent": false
    }
  ]
}
```

* `path`：监听路径，填 `*` 表示匹配任意路径。
* `selfId`：可选，按 SnowLuma 握手请求头 `X-Self-ID` 精准匹配账号；省略则作为该路径下的默认路由。
* `accessToken`：可选，填写后会在连接远端时覆盖 `Authorization: Bearer <token>`；留空则原样透传 SnowLuma 的 `Authorization`。
* `filterFile`：相对 `config.json` 所在目录的 `filter.json` 路径。与 go-cqhttp 一致，启动时若未配置、文件不存在或 JSON 解析失败，会打印警告并放行全部事件。
* `passThroughMetaEvent`：默认 `false`（严格对齐 go-cqhttp，元事件也走 `filter.json`）；若设为 `true`，则自动放行 `heartbeat`/`lifecycle` 等元事件。

## 运行测试

```bash
npm test
```
