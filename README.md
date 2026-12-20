# ThreadPick · 拾谈

选择一个 ChatGPT 会话，导出为 Markdown。支持 macOS 和 Windows。浏览器扩展可独立使用，本机工具提供链接定位、备份检索、消息树核对和分支导出。

## 两种用法

| 场景 | 操作 | 可获得的内容 |
|---|---|---|
| 要立即保存打开的对话 | 在会话页点击扩展或书签 | 当前页面能加载的分支，含双轮扫描和差异提示 |
| 要核对旧分支或超长对话 | 在本机工具选择官方 ZIP 或会话 JSON，按链接、ID 或标题选择 | 当前路径、可选的分支附录、单会话 JSON |

输入链接用于定位会话。查看私人会话仍需在自己的浏览器登录。ThreadPick 不需要账号密码、Cookie、API Key 或付费 API。项目不调用聊天服务的非公开接口。

### 立即导出网页

1. 克隆本仓库或解压平台包，将其中的 **extension** 文件夹保留在固定位置。
2. 用 Chrome 或 Edge 打开扩展管理页，打开开发者模式，选择“加载已解压的扩展程序”，选中 extension 文件夹。将拾谈固定在工具栏。
3. 打开目标 ChatGPT 会话，等回复结束，手动展开需要保留的折叠正文。点击一次扩展图标。也可以用本机工具中的书签，两者任选其一。
4. 保持页面在前台，等待普通扫描、反向慢扫、按顺序比对和定点补扫。浏览器请求下载一份 Markdown。若未自动保存，点面板的“再次保存”。

每次只处理用户点击时的一个页面，不会遍历其他标签页。跳转到其他会话会停止扫描。没有找到消息时，可选中一小段正文，点击面板中的“按选区定位”。若需要反馈问题，请只提交脱敏后的结构诊断，不要公开私人原文。

### 使用本机工具

在 [GitHub Actions](https://github.com/yuan2go/ThreadPick/actions/workflows/ci.yml) 中打开成功的构建并下载对应平台的 Artifact。解压外层压缩包后再解压里面的平台包。

| 平台 | 任务 | 启动文件 |
|---|---|---|
| Windows x64 | windows-2025 | ThreadPick.exe |
| macOS Apple Silicon | macos-15 | ThreadPick.app |
| macOS Intel | macos-15-intel | ThreadPick.app |
| Linux x64 | ubuntu-24.04 | ThreadPick |

原生包是开发构建，未做发行商签名或 Apple 公证。如果系统拒绝运行，可以审阅源码后在本机编译。无需 Java、Node、数据库或额外的 Web 服务即可运行编译好的程序。

- 打开程序，系统浏览器会访问随机分配的本机端口。若未自动打开，可在终端启动程序，访问终端打印的地址。
- 首次使用可点“用示例会话试用”。示例数据完全合成。
- 网页模式下输入链接，打开目标会话，再点击扩展或书签。网页导出的内容不会回传本机服务。
- 备份模式下选择同一批次的 ZIP 或全部会话 JSON 分卷。链接可留空，先按标题搜索再选择 ID。分享链接可能使用另一套 ID，请用原始会话网址。备份获取方式见 [OpenAI 帮助中心](https://help.openai.com/zh-hans-cn/articles/7260999-exporting-your-chatgpt-history-and-data)。
- 检查首尾、提问数、回复数及警告，选择是否把分支作为附录。导出 Markdown，必要时另存单会话 JSON。
- 点右上角“退出服务”结束进程。单独关闭网页不会关闭本机服务。

## 完整性与隐私边界

网页会变化。虚拟滚动、折叠、代码编辑器、截断、两次扫描都未加载的消息均可能导致缺失。文内的自编序号不证明完整。两轮有差异时，程序尝试补录。未解决的正文差异会保留在附录，文件名带有“待核对”。界面推定的作者或分段需要核对。附件原文件不打包。

备份模式根据所选记录的 mapping 和 current_node 恢复主线，其他可读消息另列。无法确定当前分支时会阻止 Markdown 导出，仍可保存已匹配的 JSON。官方备份只代表导出当时的内容。单会话后端接收上限 24 MiB，消息树最多 100,000 个节点。ZIP 支持常规存储和 Deflate，若浏览器不支持解压，请选择已解压的 JSON。推荐当前版本的 Chrome 或 Edge。

完整备份在浏览器 Worker 中分段读取。只有选中的会话会发送给 127.0.0.1 上的本机服务。服务不写入聊天数据库，不记录请求正文。下载目录、浏览器历史和操作系统临时文件仍由本机环境管理。导出的 Markdown 保留原始文本，建议使用禁用不可信 HTML 和远程内容的阅读器打开。

## 开发

安装近期稳定版 Rust 和 Cargo。运行时资源在编译期嵌入，修改前端或扩展后请重新构建。前端与后端通过 HTTP 接口分离，构建后共用一个本机地址。

~~~sh
cargo run --locked
cargo build --locked --release
~~~

可用参数为 --no-open 和 --port=端口号。默认只绑定 IPv4 回环地址。单独测试扩展无需安装 Rust。

~~~sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node --test tests/web.test.mjs
cargo build --locked --release
node tests/smoke.mjs
python3 tools/package.py
~~~

测试使用 Node.js 24，打包脚本使用 Python 3。所有测试只使用合成数据。更多内容见 [架构与接口](docs/architecture.md)。
