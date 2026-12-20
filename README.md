# 火山方舟生图（dsh-ark-image）

让 DSH 会话直接生成或编辑图片。插件在 Host 侧注册 `generate_image` 工具，调用火山方舟的 `POST /api/v3/images/generations`（Seedream），把生成结果保存到当前会话工作区，并作为图片附件显示在对话中；同时在插件设置中提供默认生图模型的选择。

## 使用

安装并启用插件后，直接用自然语言告诉 DSH 想画什么即可，例如：

- “生成一张 16:9 的赛博朋克雨夜街景，用作桌面壁纸。”
- “以 `./references/chair.png` 为参考，把它改成原木色并换成浅灰背景。”
- “用 Seedream-4.0 生成 3 张同一角色的不同表情头像。”
- “做一张透明背景的贴纸，PNG 格式。”

模型会在合适的时候调用 `generate_image`。如果当前已打开的会话还没刷新工具列表，新开一个会话再试。

## 插件设置（默认模型）

在 DSH 左侧「插件」页点开 **火山方舟生图**，在插件详情底部「包含的组件」中点击 **配置 火山方舟生图**，就能在 **默认生图模型** 中：

- 选择预置的 Seedream-5.5（出厂默认）、Seedream-5.0 Pro、Seedream-5.0 Flash、Seedream-4.0；
- 或选择「自定义模型 / Endpoint ID…」，填写任意模型 ID 或方舟 Endpoint ID；
- 点击「保存」后立即生效，无需重启插件；点击「恢复默认」会清除用户设定并回到插件默认（出厂 Seedream-5.5）。

这个设置只在调用 `generate_image` **没有显式传入 `model`** 时生效；对话中临时指定的模型仍然优先。设置页只保存默认模型，不保存 API Key（仍使用下方的 `ARK_API_KEY` 凭据）。

## 凭据与前置条件

- 插件通过 DSH 凭据服务读取名为 `ARK_API_KEY` 的 API Key，**不需要把密钥写进插件配置或对话**。可以任选一种方式配置：在 `~/.dsh/.credentials.yaml` 的 `refs` 下设置 `ARK_API_KEY`；启动 DSH 前设置同名环境变量 `ARK_API_KEY`；或在“设置 → 模型”中新增使用该凭据的自定义 Ark 路由。当前插件不保存 API Key。
- 需要先在火山方舟控制台开通所选生图模型；不同模型的开通状态、限流与价格以方舟控制台为准。
- 调用会把提示词、参考图与生成参数发送到火山方舟。输出图按成功生成的张数计费；Seedream-5.5 的输入参考图（0.05 元/张）与 Seedream-5.0-pro 第 2 张起的参考图（0.02 元/张）另行计费；5.0-flash / 4.0 的输入参考图不另计费，审核等未成功输出不计费。以上为 2026-12-19 方舟价格页口径，实际以方舟控制台为准。

## 参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 必填 | 图片内容描述。宽高比、构图、风格和画面中的文字请直接写进提示词。建议中文 ≤ 300 字、英文 ≤ 600 词。 |
| `model` | 插件设置中的默认模型（出厂 `doubao-seedream-5-5-261028`） | 模型 ID 或方舟 Endpoint ID。内置建议：`doubao-seedream-5-0-pro-260628`、`doubao-seedream-5-0-flash-260915`、`doubao-seedream-4-0-20260415`。显式传入时优先于插件设置。 |
| `images` | 无 | 参考图数组。支持本地路径（相对路径基于会话工作目录）、`http(s)` URL、`data:image/...;base64,...`。5.5 / 5.0 最多 10 张；4.0 最多 14 张；单张 ≤ 30MB。 |
| `size` | 模型默认值 | 分辨率档位（5.5 / 5.0：`1K`、`1.5K`、`2K`；4.0：`1K`、`2K`、`4K`）或 `宽x高` 像素值。5.5 / 5.0 默认 `2K`，4.0 默认 `2048x2048`。具体范围见下方限制。 |
| `output_format` | 5.5 `png`；5.0 `jpeg` | 仅 5.5 / 5.0 支持。`background: transparent` 时请省略本参数或传 `png`；显式传 `jpeg` 会报错。 |
| `background` | 5.5 `auto`；5.0 `opaque` | `auto`（仅 5.5）、`transparent` 或 `opaque`，仅 5.5 / 5.0 支持。`transparent` 输出 RGBA；省略 `output_format` 时插件自动改用 `png`，显式传 `jpeg` 会报错。 |
| `watermark` | `false` | 是否在右下角添加“AI生成”水印。方舟 API 默认 `true`；本插件默认显式发送 `false`。 |
| `max_images` | `1` | 组图最多生成张数，1–15；仅 Seedream-4.0 支持大于 1。4.0 的参考图数量 + `max_images` 不能超过 15。 |
| `output_dir` | `generated-images` | 结果保存目录。相对路径基于会话工作目录，也支持绝对路径。 |

## 输出与保存

- 插件使用 `response_format: "b64_json"` 获取图片，因此不依赖 24 小时后失效的临时 URL；图片会立即写入 `output_dir`，并保存到 DSH 附件库供对话展示。
- 默认文件名形如 `seedream-5-5-20261220123456-a1b2c3.png`；组图会在末尾追加 `-1`、`-2` 等序号。工具结果返回每张图片的绝对路径、方舟原始尺寸 `size`（以及 `originalWidth` / `originalHeight`）和本地原图字节数 `originalBytes`，模型可直接引用。
- 本地文件保持模型返回的原始格式与内容；为适配会话展示，DSH 附件服务可能把预览转码为 WebP 或 JPEG（例如带透明通道或超出限额时）。此时工具结果中的 `mediaType`、`bytes`、`width`、`height` 描述的是会话附件预览，`originalBytes` 与 `size` 仍是本地原图；对话结果文本优先显示原图尺寸，预览尺寸不同时另括注。`originalWidth` / `originalHeight` 优先取方舟返回的 `size`，没有时才回退到附件服务的 `originalDimensions`。
- 若组图里只有部分图片生成失败，成功项照常返回，失败项列在结果中；全部失败时工具报错。
- 使用非流式请求；单次调用工具超时 10 分钟，网络请求超时 9 分 30 秒。4K 或 15 张组图可能较慢，可降低 `size` 或 `max_images`。

## 模型差异与限制

- **Seedream-5.5**：单图，最多 10 张参考图；支持 `1K` / `1.5K` / `2K` 或自定义像素尺寸；支持文生透明图与参考图透明图；支持 `background: auto`。
- **Seedream-5.0-pro / 5.0-flash**：单图，最多 10 张参考图；支持 `1K` / `1.5K` / `2K` 或自定义像素尺寸。透明背景只支持恰好 1 张带透明通道的参考图，不支持文生 RGBA，也不支持 `background: auto`。
- 对本地文件或 Base64 的 5.0 透明背景参考图，插件会先检查常见图片头（PNG / JPEG / WebP）是否带透明通道；明显不含透明通道时在发请求前报错。远端 URL 或无法预检的格式交由方舟校验。
- **Seedream-4.0**：支持单图与组图（`max_images` > 1 时启用组图），最多 14 张参考图；支持 `1K` / `2K` / `4K` 或自定义像素尺寸；不支持 `output_format`、`background` 参数。
- 5.5 / 5.0 的像素范围：总像素 921600–8294400（5.5）或 921600–4624220（5.0），宽高比 1/16–16；4.0：总像素 921600–16777216，宽高比 1/16–16。尺寸不合法时由方舟 API 返回错误，插件会原样带回错误信息。
- 当前版本只封装图片生成 / 参考图生成与 4.0 组图；**未提供**图层拆分（`layer_decomposition`）、富文本 OCR、流式输出与 `safety_identifier` 参数。
- 参考图会以 Base64（本地文件）或 URL 原样传给方舟，单次请求体可能较大。

## 开发与验证

```bash
# 安装插件自身的依赖（@deepseek-ai/schemastery，用于 Host 设置 schema）
pnpm install

# 本地单元测试（全部使用模拟的请求 transport 与附件服务，不产生方舟费用）
node --test test/plugin.test.mjs

# 可选的在线冒烟验证：会真实调用方舟并产生费用
ARK_API_KEY="..." node test/smoke.mjs
```

在线冒烟脚本会生成一张 1K 测试图到系统临时目录，并在输出中给出路径，便于人工查看；API Key 只从环境变量读取，不会打印。
