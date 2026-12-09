# allinone 同步服务（Cloudflare Worker 版）

GitHub Pages 只能托管静态文件，没有 `/api/sync`。这个 Worker 补上这一层：只按 id 存取密文和版本号，接口和本地 `server.mjs` 完全一致，前端不需要改协议。

- 加密在浏览器里做（AES-256-GCM，密钥由同步码 PBKDF2 派生），Worker 与 Cloudflare 都看不到明文；
- 免费额度：每天 10 万次读、1000 次写、1GB 存储，个人用量远低于此；
- 所有设备共用同一个同步码即可互相同步。

## 部署（网页版，不用装工具）

1. 注册/登录 <https://dash.cloudflare.com>，左侧 **Workers & Pages** → **Create** → **Worker**，命名如 `allinone-sync`。
2. 点 **Deploy** 建一个空 Worker，然后 **Edit code**，把本目录 `worker.js` 的内容整段粘进去，**Deploy**。
3. 左侧 **Storage & Databases → KV** → **Create a namespace**，名字随意，如 `allinone-sync`。
4. 回到这个 Worker → **Settings → Bindings → Add → KV namespace**：
   - Variable name 填 **`SYNC`**（必须一字不差）
   - KV namespace 选刚建的那个
   - 保存后 **Deploy** 一次让绑定生效。
5. 记下 Worker 地址，形如 `https://allinone-sync.<你的子域>.workers.dev`。

## 在 App 里填地址

打开 App → 设置 → 多端同步区域底部「同步服务器地址」，填：

```
https://allinone-sync.<你的子域>.workers.dev
```

只填域名即可，程序会自动补 `/api/sync`。保存后点「立即同步」，手机和电脑都填同一个地址、同一个同步码即可互通。

留空 = 用同源 `/api/sync`，即本地 `server.mjs`（`http://127.0.0.1:8788`）。

## 已知限制

- **KV 是最终一致性**：写入后其他地区节点最长约 60 秒才读到新值。表现是「刚在电脑同步完，立刻在手机点同步可能还看到旧数据」，过一会儿再同步就对了。别在两台设备上同时改同一批记录。
- 版本冲突检测基于最后一次读取的 rev，多设备几乎同时写入时可能后写覆盖先写。个人使用频率下影响很小。
- 想更强一致，可把 KV 换成 Durable Objects（每个同步码一个对象），代价是要改代码和计费模型。

## 自检

```bash
curl https://allinone-sync.<你的子域>.workers.dev/api/sync/00000000000000000000000000000000
# 期望：{"rev":0,"payload":null,"updatedAt":0}
```

返回 404 多半是路径不含 `/api/sync/<32位十六进制 id>`；返回 500 多半是 KV 绑定变量名不是 `SYNC`。
