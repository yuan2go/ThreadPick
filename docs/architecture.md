# ThreadPick 0.4 架构

## 三个模块

| 模块 | 运行与构建 | 数据范围 |
|---|---|---|
| frontend | React、TypeScript、Ant Design、Vite，生产由 Nginx 提供静态资源 | 浏览器 Worker 分段处理 ZIP 与 JSON，主线程负责选择、预览、下载和核对 |
| backend | Rust、Axum、Tokio，独立 API 进程 | 解析一份选中的会话，按 current_node 构造主线，输出预览、Markdown 或对照数据 |
| extension | Manifest V3，免编译加载，也可下载 ZIP | 用户主动选择的单个页面、手动保存的断点与检查文件 |

~~~mermaid
flowchart TD
    A[会话页] --> B[浏览器扩展]
    B --> C[网页 Markdown]
    B --> D[本地断点]
    D --> B
    E[备份 ZIP 或 JSON] --> F[浏览器 Worker]
    F --> G[React 会话选择]
    G -->|单会话 JSON| H[Nginx]
    H --> I[Rust API]
    I --> J[备份 Markdown]
    I -->|主线基准| K[浏览器核对]
    C --> K
    C --> L[本地接力 Worker]
    I -->|主线基准| L
    L --> M[编辑、复制或下载交接稿]
~~~

扩展不需要 Web 服务。Vite 在开发和构建时从 extension 的固定文件清单生成下载包，并直接提供 scan.js 作为书签。网页和扩展复用 reader.js，读取 v0.2 引入的索引。前端没有 Rust 编译依赖，后端也不嵌入前端。Web 页面不接触 ChatGPT 的登录凭据。

## 会话接力的数据流

Web 与扩展选项页使用同一份 `extension/handoff-worker.js` 和 `handoff.js`。Web 和扩展版本为 0.4.0，Rust API 保持 0.3.0，未增加接口、权限、远端模型或持久存储。

- 网页文件用 `reader.js` 检查末尾索引、范围和作者。备份使用原有 `reference` 响应并核对会话 ID。两个入口只处理当前分支的有序正文。断点和任意非索引 Markdown 不作为输入。
- 按消息切分标题、列表、复选框和语句。跳过未分类消息、围栏代码、引用行、表格行及命中常见凭据模式的行。明确标记建议或疑问的助手文本不作为决策。保留作者和消息序号以便核实。
- 按规范化文本去重。对前端、后端、数据库等明确指名的选型，识别用户直接提出的改用指令。完成或取消时仅移除去掉状态词后同名的待办，后续可以重新打开。其余变更按时间倒序呈现，需人工核对。
- 每类最多显示 8 条，单条正文节选 180 个 UTF-16 代码单元，保留早期目标与最近交流。每类最多暂存 256 个候选项，超长单行只取首尾。文档提示节选和源文件风险，未匹配项用「未识别」标记。规则无法保证语义完整或彻底脱敏。
- 输入更换时终止旧 Worker 并清空旧稿，用请求序号屏蔽较晚返回的旧结果。编辑框以纯文本显示，历史原句包在 Markdown 行内代码中。复制、下载都读取编辑后的文本。

## 部署和接口

Compose 仅在宿主机回环地址发布 web 的 8080 端口。api 通过容器网络访问。容器以非 root 用户运行，根文件系统只读，Nginx 临时目录使用 tmpfs。开发代理和生产反向代理都保留浏览器的原始 Host。默认允许 localhost 与回环地址，可另设一个公开源。服务校验 Host、Origin、Sec-Fetch-Site 与 X-ThreadPick，不向跨站请求开放 CORS。随机 nonce 用于防止跨站误调用，不能替代部署层的认证。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | /healthz | 进程健康检查，Web 容器转发给 API |
| GET | /api/v1/status | 应用版本、随机 nonce、请求大小上限 |
| GET | /api/v1/openapi.json | OpenAPI 3.1 契约 |
| POST | /api/v1/conversations/{id}/preview | 主线首尾、计数和结构警告 |
| POST | /api/v1/conversations/{id}/markdown | UTF-8 Markdown |
| POST | /api/v1/conversations/{id}/reference | 当前分支的消息 ID、作者、正文及警告数 |

POST 使用 application/json，X-ThreadPick 取自 status。X-Archive-Gap 为 1 表示疑似缺卷。X-Include-Branches 为 0 时只输出主线。会话 ID 必须与请求体匹配。API 重启时 Web 页面会重新获取一次 nonce 并重试。v0.2 的远程终止接口已移除，进程生命周期由 Compose 或操作系统管理。

应用不保存用户会话和任务历史。每个实例最多同时处理两个转换请求，超限返回 503。先限制并发再读取正文，最多 24 MiB，接收超时 90 秒。JSON 解析和树遍历在阻塞线程池执行。网关关闭访问日志与代理缓冲。部署者还需检查外部代理、系统和浏览器的日志与下载目录。

## 导出与恢复

1. 页面扫描使用正反两个独立日志，以稳定消息 ID、页面编号、相邻关系和顺序定位。共有 ID 单调时线性合并，其他情况使用 Hirschberg 对齐。最坏时间随两轮消息数的乘积增长。遇到空白、缺号、折叠或内容差异时最多定点补查 55 个位置。
2. 手动断点保存普通扫描前缀，格式为 ThreadPick/2，最多 100,000 条。导入时校验网址、字段、位置与重复标识。扫描中导入会先注销旧监听器。恢复后由新慢扫逐条确认原前缀，分支变化触发回退。
3. 备份以对象自身的 ID 匹配会话。主线从 current_node 回溯再逆序排列，过滤隐藏、工具和非面向用户的消息。可选附录按时间列出其他分支。相同 ID 对应不同快照时停止合并。
4. 网页 Markdown 末行 HTML 注释含会话 ID、消息 ID、角色、正文区间和警告数。位置按 LF 换行后的 UTF-16 代码单元计算。核对时从实际文件读取各区间。索引用于分段与截断检测，不提供文件真实性证明。DOM、备份均有各自的覆盖边界。
