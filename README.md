# ThreadPick · 拾谈 0.4

把指定的 ChatGPT 会话保存为 Markdown，用官方备份检查是否漏掉消息，或生成可直接粘贴到新聊天的交接稿。包含独立的 React Web 应用、Rust API 和可单独使用的 Chrome / Edge 扩展。可在 Windows、macOS 或 Linux 上用 Docker Compose 部署。

## 快速部署

安装 Docker Engine 和 Compose v2，或启动 Docker Desktop。在终端运行以下命令。

~~~sh
git clone https://github.com/yuan2go/ThreadPick.git
cd ThreadPick
docker compose up -d --build --wait
~~~

打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)，点击「试用示例」体验备份导出。首次构建会下载镜像和依赖。已克隆的仓库在更新后重新执行最后一条命令即可。无需安装 Node、Rust 或桌面客户端。

- 查看状态用 `docker compose ps`，查看日志用 `docker compose logs --tail 100`。
- 端口被占用时，在仓库根目录的 .env 写入 `THREADPICK_PORT=8181`，重新启动后使用对应端口。
- 停止并移除容器用 `docker compose down`。下载文件及断点由浏览器管理，停止服务不会删除它们。
- 默认仅发布本机的 Web 端口。若部署在另一台主机，推荐通过 SSH 隧道访问。在自己的电脑上运行 `ssh -N -L 8080:127.0.0.1:8080 user@your-server`，然后访问上面的本机地址。
- 服务没有用户账号体系。若需域名访问，请在前置代理配置 HTTPS 和身份认证，保留原始 Host，并将 `THREADPICK_PUBLIC_ORIGIN` 设为完整外部源，例如 `https://pick.example.org`，不带末尾斜线。不要将未认证服务直接暴露到公网。

## 立即导出网页

1. 打开 Web 应用的「浏览器扩展」，下载并解压 ZIP。也可直接使用仓库中的 [extension](extension) 文件夹。两种方式任选其一。只用扩展时无需部署服务。
2. 进入 Chrome 的 `chrome://extensions/` 或 Edge 的 `edge://extensions/`，开启开发者模式，选择「加载已解压的扩展程序」，选中含 manifest.json 的目录。固定拾谈图标。
3. 在 Web 应用中输入会话链接或 ID，点击「打开会话」，也可以直接打开已登录的 ChatGPT 会话页。链接只用于定位会话。
4. 等回复生成完毕，展开需要保留的折叠正文，点击浏览器工具栏中的拾谈图标。默认快捷键为 Alt + Shift + Y，Mac 使用 Option。保持页面在前台，期间不要切换分支或手动滚动。
5. 扩展自动执行普通扫描、反向慢扫、顺序比对和定点补扫，下载一份 Markdown。若下载被阻止，可在面板中再次保存。未识别出消息结构时，可选中少量正文，再点「按选区定位」。

扩展仅使用 activeTab 和 scripting 权限，不读取登录凭据，不访问非公开聊天接口，不遍历其他标签页。扩展选项页可离线检查 Markdown 或断点的结构和计数。Web 应用也提供可拖入书签栏的导出书签。

## 会话接力

当旧聊天达到长度上限时，只要仍能查看原文或有备份，就能整理上下文，无须再向旧聊天发送消息。

| 已有材料 | 如何生成 |
|---|---|
| 扩展或书签导出的原始网页 Markdown | 在 Web 的「会话接力」选择或拖入 .md 文件。支持 v0.2 起带索引的网页原稿，最大 64 MiB |
| 不部署 Web，只使用扩展 | 右键拾谈图标打开「选项」，在「会话接力与文件检查」选择同一份网页原稿 |
| 官方 ZIP、JSON 或 JSONL | 在「备份导出」选中会话，在预览中点「生成交接文档」。只提取当前分支，即使勾选了其他分支附录也一样 |

核对「需求与约束」「关键决策」「当前进度」「未完成的任务」和末次交流摘录。M1 指当前分支第一条消息，对应网页原稿的 001 或备份导出的 M1。部分稿、来源警告、未分类消息或节选会在文档中提示。没有识别到待办时，仍要核实工作是否已完成。

直接在编辑框中修订，点「复制交接稿」粘贴到新聊天，或下载 `ThreadPick-…-HANDOFF.md` 作为附件。复制受限时按 Ctrl+C 或 ⌘C。切换输入或刷新前请保存编辑。交接稿只含选取的上下文，重要附件和代码需另行提供。保留原稿用于核对，交接稿无法作为完整性校验文件或扫描断点。

提取在浏览器内按中英文规则进行，不需要模型密钥。网页原稿不会上传。备份沿用下文的单会话 API。隐含决定、同义改写、撤销和复杂否定有可能漏判，助手报告的结果也需要核实。部分疑似凭据会被跳过，仍须检查隐私。程序不自动发送消息或执行聊天中的命令。

## 超长会话和断点恢复

- **暂停和继续**保留当前页面的扫描进度。关闭面板、刷新或导航会清除内存进度。
- **保存断点**将已确认的普通扫描前缀下载为 .threadpick.json。断点含明文，需在关页前主动保存。顶部未确认或顺序有冲突时，请先等候或保存部分稿。
- **导入断点**时在同一会话页点击扩展，直接选择自己保存的断点。支持 v0.2 文件。扩展会核对地址、位置与已读内容，继续普通扫描，完整重做反向慢扫。若无法确认原位置或分支发生变化，会舍弃旧记录并重新扫描。反向慢扫和补扫的临时结果不写入断点。
- **停止或出错**后不会自动下载成功稿。若已有记录，可选择「保存部分稿」或「从断点继续」。未完成稿和待核对稿都有明确标记。
- **保存诊断**只记录阶段、计数与结构信息。请勿在公开 Issue 中上传备份、断点、会话正文或未脱敏的截图。

## 备份导出与完整性校验

1. 在「备份导出」选择 [官方备份](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) 的 ZIP、会话 JSON、JSONL 或同一批次的全部分卷。输入原会话链接或 ID，留空时可按标题搜索。同名会话按 ID 区分，分享链接 ID 可能不同。
2. 检查首尾、提问数、回复数和警告。下载 Markdown，可选附加分支，也可保存单会话原始 JSON。如果无法确定当前路径，仍允许保存匹配的 JSON。
3. 点击「核对网页文件」，或从「完整性校验」选择备份。上传由 v0.2 至 v0.4 扩展或书签生成的原始网页 .md。程序对照备份当前分支的消息 ID、作者、顺序及正文。旧版无索引文件、手动改写文件和从备份生成的 .md 不适用于网页核对。
4. 报告中的未匹配、正文或作者差异、弱匹配和顺序变化按备份序号定位，多出和重复标识按网页序号定位，均从 1 开始。可保存不含正文和标识的核对报告。

网页只覆盖当前分支能加载的内容，附件保留说明或链接。两轮均未显示的消息可能漏掉。只有双方没有警告、全部 ID 匹配、顺序与正文一致且非部分稿时，才报告与该份备份主线一致。仅统一换行和去除首尾空白。公式、表格、附件和快照时间差异都可能影响比对。详见[长会话验收步骤](docs/acceptance.md)。

## 数据边界

网页扫描、断点、网页 Markdown 和备份筛选在浏览器内处理。选中的单会话 JSON 会发送给当前部署的 Rust API，用于预览、转换和生成核对基准。服务不持久化聊天正文，未配置数据库。若运行在远程服务器，请只使用可信部署。单会话 API 上限 24 MiB，消息树上限 100,000 个节点，网页核对和断点文件上限 64 MiB。使用禁用不可信 HTML 与远程资源的阅读器打开导出文件。

## 开发

使用 Node.js 24 和 Rust stable。两个终端分别在仓库根目录启动后端和前端。

~~~sh
cargo run --locked
~~~

~~~sh
npm --prefix frontend ci --ignore-scripts
npm --prefix frontend run dev
~~~

访问 [http://127.0.0.1:5173](http://127.0.0.1:5173)。Vite 将 API 请求转发给 127.0.0.1:8787。生产前端可用 `npm --prefix frontend run build` 单独构建，输出包含扩展 ZIP 和书签。后端由 `cargo build --release --locked` 独立构建。

~~~sh
npm ci --ignore-scripts
npm test
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
npm run smoke
~~~

浏览器联调需先启动 API、构建前端并运行 `npm --prefix frontend run preview`。另开终端运行 `npx --no-install playwright-core install chromium --no-shell` 和 `npm run ui`。也可将环境变量 THREADPICK_BASE_URL 指向已启动的 Compose 入口。参阅 [架构](docs/architecture.md)、[OpenAPI 契约](backend/openapi.json) 和 [CI](https://github.com/yuan2go/ThreadPick/actions/workflows/ci.yml)。
