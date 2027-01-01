# nana 图片描述批处理

在主人自己的电脑上本地跑一个视觉模型（Ollama + qwen2.5vl），给相册里的照片生成一句中文描述，写回 `description` 字段，让搜索（文件名 + 描述全文索引）能按内容搜到照片。

**没有本地词表时，原始描述模式无需服务端改动**：只用现有的接口，身份和设备端处理（`apps/device`）完全一样（`cloudflared` Access 登录）。

独立标签模式需要新版 Worker 和数据库迁移，详见文末。

## 生成描述时补打标签

部署迁移 0051 和新版 Worker 后，脚本在正式处理每张照片时主动用已有 CLIP 向量补算已绑定标签的主题。只处理范围内已训练且缺少评分的主题，保留人工判断和已有建议。达到自动阈值才会获得主题标签，待复核的建议可在主题页查看。没有有效向量时会打印提示，不会猜测主题。

普通描述模式会自动读取脚本同目录的 `annotation-tags.json.local`（若存在），在同一次 Qwen 推理里生成描述和普通标签，再合并已有普通标签写回。默认词表排除已由主题管理的标签。显式传入 `--tag-file` 时仍按指定词表判断，包括同名标签。旧版服务端没有主题接口时只能生成普通标签。

普通运行仍跳过已完成或已有描述的照片。要为这些照片补跑主题分类，可以单独执行以下命令，支持 `--folder`、`--limit` 和 `--dry-run`，不调用 Ollama，不改描述或普通标签。每次会重新枚举所选范围。

```bash
python caption.py --site https://<你的站点> --backfill-topics
```

预览和暂存不写入主题建议，正式写回时才补算。控制台和 JSONL 结果的 `tags` 合并本次模型选中的标签和命中的主题标签，按名称去重。命中主题时，`topicTags` 保留来源和确认状态，`modelTags` 单列模型选中的标签。主题标签随复核、阈值和绑定变化，JSONL 记录的是当时的快照。

## 工作原理

1. `cloudflared access token` 取 JWT，放在 `cf-access-token` 头里（唯一被允许的身份，见 `apps/device/client.mjs`）。
2. 枚举照片：
   - 默认全库：时间线按月（连拍展开成每一张）+ 归档页。
   - `--folder`：只枚举指定文件夹及其所有子文件夹（嵌套递归）。
3. 对每张「描述为空」的照片：下载预览 → 缩到 `--max-edge` → 交给本地 Ollama 生成一句中文描述 → `PATCH /api/assets/:id` 写回 `description`。
4. 进度存在本地 SQLite，随时中断，下次接着跑。

## 依赖（本机，非 Docker）

1. **Ollama**（原生 macOS，自动用 Metal GPU）：<https://ollama.com/download>
   ```bash
   ollama pull qwen2.5vl:7b        # 约 6 GB，16GB+ 内存的 Mac 较顺；要快用 qwen2.5vl:3b
   ```
2. **cloudflared** 并登录过站点（和设备端同一个身份，唯一被允许的方式）。

   安装（macOS，二选一）：
   - Homebrew：`brew install cloudflared`
   - 或免 sudo 下载到 `~/bin/cloudflared`（脚本会自动回退到它，见 `--cloudflared`）：
     ```bash
     mkdir -p ~/bin
     # Apple Silicon 用 arm64，Intel 用 amd64
     curl -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-arm64" -o ~/bin/cloudflared
     chmod +x ~/bin/cloudflared
     ```

   登录（把 Access 会话存进 `~/.cloudflared`）：
   ```bash
   cloudflared access login https://<你的站点>
   ```
   > `~/bin` 通常不在 PATH 里，如果提示 `command not found: cloudflared`，用全路径 `~/bin/cloudflared access login https://<你的站点>`；或者把 `~/bin` 加进 PATH：`echo 'export PATH="$HOME/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`。
   >
   > 跑 `caption.py` 不需要上面这一步：脚本在 PATH 里找不到 `cloudflared` 时会自动回退到 `~/bin/cloudflared`（见 `--cloudflared`）。
3. Python 依赖：
   ```bash
   cd scripts/caption
   python3 -m venv .venv && source .venv/bin/activate
   pip install -r requirements.txt
   ```
   （`requirements.txt`：`ollama>=0.4`、`httpx>=0.27`、`Pillow>=10.0`）

## 快速开始

先小批量试跑 20 张，确认描述质量：

```bash
python caption.py --site https://<你的站点> --limit 20
```

会先拉模型（如缺失）、枚举照片、处理 20 张。确认没问题后，放开跑全库：

```bash
python caption.py --site https://<你的站点>
```

只处理某个文件夹（含嵌套子文件夹）时，先列一下树、确认路径，再小批量试：

```bash
python caption.py --site https://<你的站点> --list-folders
python caption.py --site https://<你的站点> --folder rose --limit 20
```

配合 `--prompt` 追加约束，让同一个人/主题更稳定：

```bash
python caption.py --site https://<你的站点> --folder rose --prompt "这个文件夹所有图片的主角都是娜娜"
```

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--site` | 必填 | 站点 origin，如 `https://xxx.example.com` |
| `--model` | `qwen2.5vl:7b` | Ollama 模型名 |
| `--max-edge` | `1024` | 发给模型前缩到的长边 |
| `--include-videos` | 关 | 也处理视频（默认跳过，视频预览只是一帧） |
| `--folder` | 无（全库） | 只处理这个文件夹及其所有子文件夹（从根开始的路径，如 `小学同学/张三`；`root` 表示根目录），嵌套会递归 |
| `--list-folders` | 关 | 打印完整文件夹树（路径 + id）后退出 |
| `--prompt` | 无 | 额外追加到每条提示词里的要求，例如“这个文件夹所有图片的主角都是娜娜” |
| `--limit` | `0`（全部） | 最多处理几张 |
| `--db` | `caption-progress.sqlite` | 进度库路径（可改名，多台/多轮互不影响） |
| `--log` | `caption-results.jsonl` | 结果文件路径（每行一个 JSON：id / 文件名 / 描述） |
| `--no-log` | 关 | 不写结果文件，只在控制台打印 |
| `--dry-run` | 关 | 只枚举并打印待处理数量，不生成、不写回 |
| `--no-pull` | 关 | 模型缺失时不自动 `ollama pull` |
| `--cloudflared` | `cloudflared` | cloudflared 可执行文件路径（默认从 PATH 找；PATH 里没有时自动回退到 `~/bin/cloudflared`） |
| `--clear-captions` | 关 | 清空本机进度库里 AI 写过的描述（只清 `status=captioned` 的） |
| `--clear-has-description` | 关 | 清空进度库里 `status=has_description` 的照片描述并移除记录，便于重跑 |
| `--sync` | 关 | 一次性把 D1 里现有描述同步进 AI Search 语义索引（只 upload 已有文本，不生成） |

## 指定文件夹（`--folder`）

- **路径从根开始**，用 `/` 分隔各级，例如 `--folder rose`、`--folder 小学同学/张三`；`root` 表示根目录（等同于全库）。
- 文件夹名本身不允许含 `/`（服务端 `cleanFolderName` 校验过），所以用 `/` 当分隔符不会有歧义。
- **嵌套会递归**：指定某个文件夹时，它和它下面所有子文件夹的照片都会处理。
- **同名文件夹要写全路径**：如果有两个不同父级下各有一个「张三」，只写 `张三` 会从根开始找、找不到就报错，必须写 `小学同学/张三` 之类完整路径区分。
- **归档照片也处理**：`--folder` 枚举时带 `?archived=1`，所以该文件夹（含子文件夹）里归档的照片也会一起生成描述；不加 `--folder` 时归档照片走归档页，同样覆盖。
- `--list-folders` 打印完整文件夹树（路径 + id）后退出，用来确认路径，不会触发拉模型。

## `--prompt` 与保护

- `--prompt` 会把你的话作为「必须遵守的补充要求」追加进每条提示词，例如 `"这个文件夹所有图片的主角都是娜娜"`，模型就会把「娜娜」当作主角来写，而不是自己认成别人。
- `--prompt` 作用于**本次运行的所有照片**，所以它天然应该和 `--folder` 搭配（一次只跑一个主角/主题）。
- 保护：当 `--prompt` 里包含「主角 / 主人公 / 主人翁 / 人物 / 都是 / 全是」任一关键词、又没有同时给 `--folder` 时，脚本会在拉模型之前停下来，问「确认要对全库跑这条约束吗？」（`y/N`）；不确认就退出，避免一句话带偏整库。`--dry-run`、`--clear-*`、`--sync`、`--list-folders` 不会触发这个确认。

## 结果怎么看

每张照片改完会**立刻**输出，两处都有：

1. **控制台**：一行「文件名 + 描述」，例如 `IMG_1234.jpg	一只金毛犬在草地上奔跑`。
2. **结果文件** `caption-results.jsonl`（可用 `--log` 改名）：每行一个 JSON `{"id": "...", "file": "IMG_1234.jpg", "caption": "..."}`，随时 `grep` 或翻看。

改过的描述同时也会出现在 nana 网页版的信息面板里（描述字段），并且立刻能被搜索命中。进度/计数打印在 stderr，所以想把纯结果重定向到文件也不影响：`python caption.py ... 2>/dev/null > results.txt`。

## 它会做什么 / 不会做什么

- **枚举**：默认全库——时间线按月（连拍里每一张都展开）+ 归档页，覆盖所有 `ready`、未删除的照片（含归档）。加 `--folder` 则只覆盖该文件夹整棵子树。
- **只写空描述**：每张先 `GET /api/assets/:id` 看 `description`，非空就跳过，绝不覆盖手写描述。
- **断点续跑**：进度存在本地 SQLite（`--db`），随时 Ctrl-C / 关机，下次重跑自动接着剩下的。
- **单张失败不中断**：失败的那张记日志跳过，下次重跑再试。

## 清理 / 重做

- **`--clear-captions`**：清空本机进度库里 AI 写过的描述（`status=captioned`），用来换提示词后重做。它只清「当前描述仍等于 AI 写的那句」的：期间被你改过的会保留你的描述，只移除 AI 标记（下次跑会当“已有描述”跳过）。
- **`--clear-has-description`**：清空进度库里 `status=has_description` 的照片描述（这些是运行前就已经有非空描述、被跳过的），并移除记录，让它们重新进入候选。⚠️ 注意：这会把运行前就存在的描述（可能是手写的）也清空，用之前先确认。
- **换更好的模型推倒重来**：把 `--db` 换一个名字即可；但已经写进 `description` 的描述不会自动清空——需要先 `--clear-captions`（或手动清），否则只会补剩下空白的。

## 同步到语义搜索（`--sync`）

描述写进 D1 后，会被同步到 Cloudflare AI Search 语义索引（尽力而为）。`--sync` 一次性把 D1 里现有的描述搬运进语义索引（只 upload 已有文本，不生成），漏掉的靠它补：

```bash
python caption.py --site https://<你的站点> --sync
```

## 已知取舍（“复用 description”带来的）

- AI 描述和手写描述在同一个 `description` 字段里，无法从数据上区分。
- 写回会顺带置上 `meta_locked` 的描述位（第 4 位）：以后重新处理不会覆盖它；语义上等于“描述被锁定”，对单用户无害。

## 成本 / 时间（估算）

- 费用 ≈ 0：模型本地跑，R2 出口流量免费，云端只有读写请求，落在免费额度内。
- 耗时（Metal GPU，`qwen2.5vl:7b`）：约 4 秒/张 → 38 万张连续约 17 天；手动每天跑几小时则几周~两个月，可随时中断。
- 带宽：预览约 0.5–1 MB/张，全程约 200–400 GB 下载，家宽一次性可接受。

## 独立标签与安全重生成

服务端部署迁移 `0050_asset_tags.sql` 和新版 Worker 后，可一次推理同时生成中文描述及标签。标签与描述分别保存；信息面板可编辑标签，点击标签可精确搜索，也可在探索页输入标签。

词表由本机 JSON 字符串数组提供（例如 `["泳装", "棉袜"]`），建议使用以 `.local` 结尾的文件名，避免个人词表进入公开仓库。

先试跑 20 张，只在终端打印推理结果，不修改相册：

```bash
cd scripts/caption
source .venv/bin/activate
python caption.py --site https://<你的站点> --tag-file annotation-tags.json.local --preview-only --limit 20
```

确认结果后，移除 `--preview-only`；也可以先保留 `--limit 20` 对少量照片写回验证，确认后移除限制：

```bash
python caption.py --site https://<你的站点> --tag-file annotation-tags.json.local
```

- 继续使用原来的 `caption-progress.sqlite`，通过其中的原 AI 描述记录辨认可以安全重生成的照片。空描述也会生成；其他非空描述默认保留，但仍会生成标签。
- **不要先清空旧描述**。模型成功返回合法 JSON 后，通过同一个 PATCH 写入标签和新描述；如果推理期间有人改动描述或标签，服务器返回 409，保留已有内容，重跑可再次尝试。
- 固定词表之外的标签、错误 JSON、空描述都会判为失败，不写入。标签去重；已经存在的标签保留，新标签取并集。
- 同一模型、词表、尺寸、补充提示词和轮次会从本地进度库继续。改变 `--annotation-run`（例如 `v2`）可开启新一轮。换模型也会开启新一轮；已有标签不会自动删除。
- 默认跳过视频；`--folder` 缩小处理范围，`--model` 仍可切换支持图片及结构化输出的 Ollama 模型。`--overwrite-descriptions` 允许覆盖手写描述，仍会合并标签并按进度续跑。
- 图片推理在本机执行；生成的描述仍沿用现有服务端语义索引同步逻辑，独立标签不额外上传到该索引。

如需先离线保存推理结果，可加 `--stage-only`。脚本仍需联网读取图库，但只写本机 SQLite。移除此参数并保持其他标注配置一致即可写回，预览版本或目录改变的照片会重新推理。暂存记录在成功写回后删除。

对于词表中需要单独判断可见性的身体部位，模型需同时返回布尔字段。解析器以该字段决定是否加入相应标签。模型仍可能误判，建议抽查。

### 从头重新生成并覆盖描述和标签

```bash
python caption.py --site https://<你的站点> --tag-file annotation-tags.json.local --regenerate
```

每次带 `--regenerate` 都会忽略已完成记录和暂存结果，从头推理。**手写描述和所有旧标签都会被替换**，包括词表外标签。模型未选中任何标签时，原标签会被清空。推理失败或写回时检测到并发修改，则保留原内容。

可加 `--preview-only --limit 20` 预览，或用 `--folder` 限定范围。不能与 `--stage-only` 同用。
