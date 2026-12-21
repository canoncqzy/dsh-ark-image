import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as plugin from '../index.js'

const API_URL = 'https://ark.cn-beijing.volces.com/api/v3/images/generations'
const DEFAULT_MODEL = 'doubao-seedream-5-5-261028'
const REAL_FETCH = globalThis.fetch
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const PNG_B64 = PNG.toString('base64')

function makeHarness(cwd, options = {}) {
  let tool
  let toolRegistered = false
  const saved = []
  const registered = []
  const disposers = []
  let effectsDisposed = 0
  const ctx = {
    effect(fn) {
      const cleanup = fn()
      const dispose = () => {
        effectsDisposed += 1
        if (typeof cleanup === 'function') cleanup()
      }
      disposers.push(dispose)
      return dispose
    },
    tools: {
      register(definition) {
        tool = definition
        toolRegistered = true
        registered.push(definition.name)
        return () => { toolRegistered = false }
      },
    },
    workingDirectory: {
      defaultDirectory: cwd,
      async ensure(agent) {
        assert.equal(agent.id, 'session-test')
        return cwd
      },
    },
    credentials: {
      async resolve(ref) {
        assert.equal(ref, 'ARK_API_KEY')
        if (options.missingKey) return undefined
        return { value: options.apiKey ?? 'unit-test-key', source: 'test' }
      },
    },
    attachments: {
      async saveImage(input) {
        if (options.rejectAttachment) throw new Error('附件校验失败：模拟拒绝')
        if (typeof options.saveImage === 'function') return options.saveImage(input, saved)
        saved.push(input)
        const savedRef = {
          attachmentId: 'att-' + saved.length,
          mediaType: options.attachmentMediaType ?? input.mediaType,
          bytes: options.attachmentBytes ?? input.data.byteLength,
          width: 1536,
          height: 1024,
          name: input.name,
        }
        return savedRef
      },
    },
  }
  plugin.apply(ctx, options.config ?? {}, {
    request: options.request ?? ((url, init) => globalThis.fetch(url, init)),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {}),
  })
  assert.ok(tool, 'apply() 应注册工具')
  return {
    tool,
    ctx,
    saved,
    registered,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
    get effectsDisposed() { return effectsDisposed },
    get toolRegistered() { return toolRegistered },
  }
}

function makeExec(signal) {
  return { agent: { id: 'session-test' }, signal: signal ?? new AbortController().signal }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const fetchCleanupRegistered = new WeakSet()

function installFetch(t, handler) {
  globalThis.fetch = handler
  if (!fetchCleanupRegistered.has(t)) {
    fetchCleanupRegistered.add(t)
    t.after(() => {
      globalThis.fetch = REAL_FETCH
    })
  }
}

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-ark-image-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function successPayload(overrides = {}) {
  return {
    created: 1766000000,
    model: DEFAULT_MODEL,
    data: [{ b64_json: PNG_B64, size: '1024x1024', output_format: 'png', background: 'opaque' }],
    usage: { generated_images: 1, input_images: 0, output_tokens: 4096, total_tokens: 4096 },
    ...overrides,
  }
}

test('注册 generate_image：参数、输出 schema 与展示调用符合 DSH 工具契约', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)

  assert.deepEqual(harness.registered, ['generate_image'])
  const tool = harness.tool
  assert.equal(tool.name, 'generate_image')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['prompt'])
  assert.equal(tool.parameters.additionalProperties, false)
  // 默认模型来自可热更新的插件设置，不能写进静态 schema 的 default，否则会诱导模型显式传入旧值。
  assert.equal(Object.hasOwn(tool.parameters.properties.model, 'default'), false)
  assert.equal(tool.parameters.properties.watermark.default, false)
  assert.match(tool.description, /Seedream-5\.5/)
  assert.equal(tool.output.schema.type, 'object')
  assert.deepEqual(tool.output.schema.required, ['model', 'images', 'failed'])
  assert.equal(tool.output.schema.additionalProperties, false)
  assert.equal(tool.timeoutMs, 600_000)
  assert.equal(tool.isConcurrencySafe(), true)
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.presentCall, 'function')

  const call = tool.presentCall({ prompt: '一只橘猫', model: 'endpoint-x', images: ['a.png', 'b.png'] })
  assert.equal(call.card, 'generic')
  assert.equal(call.kind, 'other')
  assert.match(call.title, /endpoint-x/)
  assert.match(call.title, /2 张参考图/)
  assert.equal(call.rawInput.references, 2)

  // 没有 model 时展示默认模型；非法输入不应抛错。
  const fallbackCall = tool.presentCall(null)
  assert.match(fallbackCall.title, /Seedream-5\.5/)
  assert.equal(fallbackCall.rawInput.model, DEFAULT_MODEL)
  assert.equal(fallbackCall.rawInput.watermark, false)
  const detailedCall = tool.presentCall({
    prompt: '透明背景贴纸',
    size: '1K',
    output_format: 'png',
    background: 'transparent',
    watermark: true,
    max_images: 2,
    output_dir: 'out',
    model: 'doubao-seedream-4-0-20260415',
  })
  assert.equal(detailedCall.rawInput.size, '1K')
  assert.equal(detailedCall.rawInput.output_format, 'png')
  assert.equal(detailedCall.rawInput.background, 'transparent')
  assert.equal(detailedCall.rawInput.watermark, true)
  assert.equal(detailedCall.rawInput.max_images, 2)
  assert.equal(detailedCall.rawInput.output_dir, 'out')

  harness.dispose()
  assert.equal(harness.effectsDisposed, 1)
  assert.equal(harness.toolRegistered, false)
})

test('默认 Seedream-5.5 文生图：请求体、文件落盘、附件与渲染', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  const calls = []
  installFetch(t, async (url, init) => {
    calls.push({ url, init })
    return jsonResponse(successPayload())
  })

  const result = await harness.tool.execute({ prompt: '  一只橘猫坐在窗台上，暖色阳光，方形构图  ' }, makeExec())

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, API_URL)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer unit-test-key')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(body, {
    model: DEFAULT_MODEL,
    prompt: '一只橘猫坐在窗台上，暖色阳光，方形构图',
    response_format: 'b64_json',
    watermark: false,
  })
  assert.equal('sequential_image_generation' in body, false)
  assert.equal('sequential_image_generation_options' in body, false)

  assert.equal(result.model, DEFAULT_MODEL)
  assert.equal(result.failed.length, 0)
  assert.equal(result.images.length, 1)
  assert.equal(result.created, 1766000000)
  assert.deepEqual(result.usage, {
    generated_images: 1,
    input_images: 0,
    output_tokens: 4096,
    total_tokens: 4096,
  })
  const image = result.images[0]
  assert.equal(image.mediaType, 'image/png')
  assert.equal(image.bytes, PNG.length)
  assert.equal(image.originalBytes, PNG.length)
  assert.equal(image.originalWidth, 1024)
  assert.equal(image.originalHeight, 1024)
  assert.equal(image.width, 1536)
  assert.equal(image.height, 1024)
  assert.equal(image.size, '1024x1024')
  assert.equal(image.outputFormat, 'png')
  assert.equal(image.background, 'opaque')
  assert.equal(image.attachmentId, 'att-1')
  assert.equal(path.dirname(image.path), path.join(cwd, 'generated-images'))
  assert.match(path.basename(image.path), /^seedream-5-5-\d{14}-[0-9a-f]{6}\.png$/)
  assert.deepEqual(await readFile(image.path), PNG)
  assert.equal(harness.saved.length, 1)
  assert.equal(harness.saved[0].name, path.basename(image.path))
  assert.deepEqual(harness.saved[0].data, PNG)
  assert.equal(harness.saved[0].mediaType, 'image/png')

  const rendered = harness.tool.output.render({}, result)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /已生成 1 张图片/)
  assert.ok(rendered[0].text.includes(image.path))
  assert.match(rendered[0].text, /1024×1024/)
  assert.match(rendered[0].text, /会话预览 1536×1024/)
  assert.deepEqual(rendered[1], {
    type: 'image',
    attachment: {
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: PNG.length,
      width: 1536,
      height: 1024,
      name: path.basename(image.path),
    },
  })
  assert.equal(JSON.stringify(result).includes('unit-test-key'), false)
  assert.equal(JSON.stringify(rendered).includes('unit-test-key'), false)
})

test('导出可热更新的插件配置 schema，默认模型可在运行时切换', async (t) => {
  const schema = plugin.Config.toJSON()
  const field = Object.values(schema.refs).find(ref => ref.type === 'string' && ref.meta?.default === DEFAULT_MODEL)
  assert.ok(field, 'Config 应包含带出厂默认值的 defaultModel 字段')
  assert.equal(field.meta.volatile, true)
  const resolved = plugin.Config({})
  assert.equal(typeof resolved.defaultModel.get, 'function')
  assert.equal(resolved.defaultModel.get(), DEFAULT_MODEL)

  const cwd = await makeTempDir(t)
  let current = 'doubao-seedream-5-0-pro-260628'
  const harness = makeHarness(cwd, { config: { defaultModel: { get: () => current } } })
  const bodies = []
  installFetch(t, async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return jsonResponse(successPayload())
  })

  await harness.tool.execute({ prompt: '使用设置里的默认模型' }, makeExec())
  assert.equal(bodies[0].model, 'doubao-seedream-5-0-pro-260628')
  assert.equal(harness.tool.presentCall({ prompt: '卡片预览' }).rawInput.model, 'doubao-seedream-5-0-pro-260628')
  assert.match(harness.tool.presentCall({ prompt: '卡片预览' }).title, /Seedream-5\.0/)

  // 配置热更新后，下一次调用和展示卡片立即使用新模型。
  current = 'doubao-seedream-4-0-20260415'
  await harness.tool.execute({ prompt: '切换后的默认模型' }, makeExec())
  assert.equal(bodies[1].model, 'doubao-seedream-4-0-20260415')
  assert.equal(harness.tool.presentCall({ prompt: '卡片预览' }).rawInput.model, 'doubao-seedream-4-0-20260415')
  assert.equal(harness.tool.presentCall({ prompt: '卡片预览' }).title, '生成图片 · Seedream-4.0')

  // 显式传入的 model 仍然优先于设置。
  current = 'doubao-seedream-5-5-261028'
  await harness.tool.execute({ prompt: '显式指定', model: 'doubao-seedream-5-0-flash-260915' }, makeExec())
  assert.equal(bodies[2].model, 'doubao-seedream-5-0-flash-260915')
  assert.equal(harness.tool.presentCall({ prompt: '显式指定', model: 'ep-custom' }).rawInput.model, 'ep-custom')

  // 空白或非法配置回退到出厂默认模型，不发出空 model。
  current = '   '
  await harness.tool.execute({ prompt: '空白配置回退' }, makeExec())
  assert.equal(bodies[3].model, DEFAULT_MODEL)
  assert.equal(harness.tool.presentCall(null).rawInput.model, DEFAULT_MODEL)
  current = 42
  await harness.tool.execute({ prompt: '非字符串配置回退' }, makeExec())
  assert.equal(bodies[4].model, DEFAULT_MODEL)

  // 兼容非 volatile 的普通字符串配置（例如直接调用 apply 的测试或旧配置）。
  let plainBody
  const plain = makeHarness(cwd, {
    config: { defaultModel: ' ep-plain-123 ' },
    async request(_url, init) {
      plainBody = JSON.parse(init.body)
      return jsonResponse(successPayload())
    },
  })
  await plain.tool.execute({ prompt: '自定义 Endpoint' }, makeExec())
  assert.equal(plainBody.model, 'ep-plain-123')
})

test('附件服务把预览归一化为 WebP 时，保留本地原图并原样渲染附件', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd, { attachmentMediaType: 'image/webp', attachmentBytes: 777 })
  installFetch(t, async () => jsonResponse(successPayload()))

  const result = await harness.tool.execute({ prompt: '透明背景的贴纸' }, makeExec())
  const image = result.images[0]
  assert.equal(image.mediaType, 'image/webp')
  assert.equal(image.bytes, 777)
  assert.equal(image.originalBytes, PNG.length)
  assert.equal(image.originalWidth, 1024)
  assert.equal(image.originalHeight, 1024)
  assert.equal(image.attachmentId, 'att-1')
  assert.equal(await readFile(image.path).then(bytes => bytes.equals(PNG)), true)

  const rendered = harness.tool.output.render({}, result)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[1].type, 'image')
  assert.equal(rendered[1].attachment.mediaType, 'image/webp')
  assert.equal(rendered[1].attachment.bytes, 777)
  assert.equal(rendered[1].attachment.attachmentId, 'att-1')
  assert.match(rendered[0].text, /1024×1024（会话预览 1536×1024）/)
})

test('本地参考图编码、URL 原样透传、显式尺寸/格式/目录与布尔水印', async (t) => {
  const cwd = await makeTempDir(t)
  await writeFile(path.join(cwd, 'reference.bin'), PNG)
  await writeFile(path.join(cwd, 'reference.png'), PNG)
  const harness = makeHarness(cwd)
  let sentBody
  installFetch(t, async (_url, init) => {
    sentBody = JSON.parse(init.body)
    return jsonResponse(successPayload())
  })

  const result = await harness.tool.execute({
    prompt: '参考这两张图，合成一张海报',
    model: 'doubao-seedream-5-5-261028',
    images: ['reference.bin', 'https://example.com/remote.jpg'],
    size: '1K',
    output_format: 'jpeg',
    watermark: true,
    output_dir: 'custom/out',
  }, makeExec())

  assert.ok(Array.isArray(sentBody.image))
  assert.equal(sentBody.image.length, 2)
  assert.equal(sentBody.image[0], 'data:image/png;base64,' + PNG_B64)
  assert.equal(sentBody.image[1], 'https://example.com/remote.jpg')
  assert.equal(sentBody.size, '1K')
  assert.equal(sentBody.output_format, 'jpeg')
  assert.equal(sentBody.watermark, true)
  assert.equal(path.dirname(result.images[0].path), path.join(cwd, 'custom/out'))
  // 用扩展名兜底识别失败时，按 PNG 魔数识别出真实格式，并按真实媒体类型保存。
  assert.equal(result.images[0].mediaType, 'image/png')
  assert.match(path.basename(result.images[0].path), /\.png$/)

  const single = await harness.tool.execute({
    prompt: '单图',
    images: ['reference.png'],
  }, makeExec())
  assert.equal(typeof sentBody.image, 'string')
  assert.ok(sentBody.image.startsWith('data:image/png;base64,'))
  assert.equal(single.images.length, 1)

  const absoluteDir = path.join(cwd, 'abs-output')
  const absoluteResult = await harness.tool.execute({ prompt: '绝对目录', output_dir: absoluteDir }, makeExec())
  assert.equal(path.dirname(absoluteResult.images[0].path), absoluteDir)
  assert.ok((await stat(absoluteResult.images[0].path)).isFile())
})

test('参数校验失败时不发请求：参考图上限、组图上限、透明背景与必填项', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  installFetch(t, () => {
    throw new Error('参数校验失败时不应调用 fetch')
  })

  const refs = (count) => Array.from({ length: count }, (_, index) => 'https://example.com/' + index + '.png')
  const cases = [
    [{}, /缺少必填参数 prompt/],
    [{ prompt: '   ' }, /prompt 不能为空字符串/],
    [{ prompt: 'x', model: '   ' }, /model 不能为空字符串/],
    [{ prompt: 'x', images: 'a.png' }, /images 必须是字符串数组/],
    [{ prompt: 'x', images: null }, /images 必须是字符串数组/],
    [{ prompt: 'x', images: [''] }, /每一项都必须是非空字符串/],
    [{ prompt: 'x', images: ['data:image/png;base64,abc'] }, /不是合法的 Base64 图片数据/],
    [{ prompt: 'x', images: ['data:image/png,AAAA'] }, /必须采用 data:image\/<格式>;base64,<数据> 的格式/],
    [{ prompt: 'x', images: refs(15) }, /参考图最多 14 张/],
    [{ prompt: 'x', images: refs(11) }, /Seedream 5\.5 最多支持 10 张参考图/],
    [{ prompt: 'x', model: 'doubao-seedream-5-0-pro-260628', images: refs(11) }, /Seedream 5\.0 最多支持 10 张参考图/],
    [{ prompt: 'x', max_images: 0 }, /max_images 必须是 1–15 的整数/],
    [{ prompt: 'x', max_images: 16 }, /max_images 必须是 1–15 的整数/],
    [{ prompt: 'x', max_images: 1.5 }, /max_images 必须是 1–15 的整数/],
    [{ prompt: 'x', max_images: 2 }, /组图仅支持 Seedream-4\.0/],
    [{ prompt: 'x', model: 'doubao-seedream-4-0-20260415', images: refs(13), max_images: 3 }, /参考图数量 \+ max_images 不能超过 15/],
    [{ prompt: 'x', output_format: 'webp' }, /output_format 只能是 png 或 jpeg/],
    [{ prompt: 'x', output_format: 'png', model: 'doubao-seedream-4-0-20260415' }, /output_format 仅受 Seedream-5\.5 \/ 5\.0 支持/],
    [{ prompt: 'x', background: 'transparent', model: 'doubao-seedream-4-0-20260415' }, /background 仅受 Seedream-5\.5 \/ 5\.0 支持/],
    [{ prompt: 'x', model: 'doubao-seedream-5-0-flash-260915', background: 'auto' }, /Seedream-5\.0 不支持 background="auto"/],
    [{ prompt: 'x', background: 'transparent', output_format: 'jpeg' }, /不兼容/],
    [{ prompt: 'x', model: 'doubao-seedream-5-0-pro-260628', background: 'transparent' }, /仅支持恰好 1 张带透明通道的参考图/],
    [{ prompt: 'x', watermark: 'no' }, /watermark 必须是布尔值/],
    [{ prompt: 'x', output_dir: '  ' }, /output_dir 不能为空字符串/],
    [{ prompt: 'x', images: ['missing-file.png'] }, /参考图不存在：/],
  ]

  for (const [args, expected] of cases) {
    await assert.rejects(() => harness.tool.execute(args, makeExec()), expected, JSON.stringify(args))
  }
  // 参数校验失败必须在产生任何副作用之前返回。
  assert.equal(harness.saved.length, 0)
  await assert.rejects(() => stat(path.join(cwd, 'generated-images')), { code: 'ENOENT' })
})

test('Seedream-5.0 透明背景：仅 1 张带透明通道的参考图，省略格式时改用 PNG', async (t) => {
  const cwd = await makeTempDir(t)
  await writeFile(path.join(cwd, 'alpha.png'), PNG)
  const harness = makeHarness(cwd)
  const bodies = []
  installFetch(t, async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return jsonResponse(successPayload({
      model: 'doubao-seedream-5-0-pro-260628',
      data: [{ b64_json: PNG_B64, size: '1024x1024', output_format: 'png', background: 'transparent' }],
    }))
  })

  const result = await harness.tool.execute({
    prompt: '把主体抠出来，输出透明背景贴纸',
    model: 'doubao-seedream-5-0-pro-260628',
    images: ['alpha.png'],
    background: 'transparent',
  }, makeExec())

  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].output_format, 'png')
  assert.equal(bodies[0].background, 'transparent')
  assert.ok(bodies[0].image.startsWith('data:image/png;base64,'))
  assert.equal(result.images[0].background, 'transparent')
  assert.equal(result.images[0].outputFormat, 'png')
})

test('Seedream-5.5 透明背景：文生图自动使用 PNG，也允许 background=auto', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  const bodies = []
  installFetch(t, async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return jsonResponse(successPayload({
      data: [{ b64_json: PNG_B64, size: '1024x1024', output_format: 'png', background: 'transparent' }],
    }))
  })

  const result = await harness.tool.execute({ prompt: '透明背景的星球贴纸', background: 'transparent' }, makeExec())
  assert.equal(bodies[0].output_format, 'png')
  assert.equal(bodies[0].background, 'transparent')
  assert.equal('image' in bodies[0], false)
  assert.equal(result.images[0].background, 'transparent')

  await harness.tool.execute({ prompt: '自动背景', background: 'auto', output_format: 'jpeg' }, makeExec())
  assert.equal(bodies[1].output_format, 'jpeg')
  assert.equal(bodies[1].background, 'auto')
})

test('Seedream-4.0 组图：auto + max_images，部分失败仍保留成功图与失败明细', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  let sentBody
  installFetch(t, async (_url, init) => {
    sentBody = JSON.parse(init.body)
    return jsonResponse({
      created: 1766000100,
      model: 'doubao-seedream-4-0-20260415',
      data: [
        { b64_json: PNG_B64, size: '2048x2048' },
        { error: { code: 'OutputImageSensitiveContentDetected', message: '图片审核未通过' } },
        { size: '2048x2048' },
      ],
      usage: { generated_images: 1, output_tokens: 16384, total_tokens: 16384 },
    })
  })

  const args = {
    prompt: '同一个角色的三种表情头像',
    model: 'doubao-seedream-4-0-20260415',
    max_images: 3,
    size: '2K',
  }
  const result = await harness.tool.execute(args, makeExec())
  assert.equal(sentBody.sequential_image_generation, 'auto')
  assert.deepEqual(sentBody.sequential_image_generation_options, { max_images: 3 })
  assert.equal('output_format' in sentBody, false)
  assert.equal('background' in sentBody, false)
  assert.equal(sentBody.size, '2K')

  assert.equal(result.model, 'doubao-seedream-4-0-20260415')
  assert.equal(result.images.length, 1)
  assert.match(path.basename(result.images[0].path), /^seedream-4-0-\d{14}-[0-9a-f]{6}-1\.png$/)
  assert.deepEqual(result.failed, [
    { index: 1, code: 'OutputImageSensitiveContentDetected', message: '图片审核未通过' },
    { index: 2, message: '响应项缺少 b64_json 图片数据' },
  ])
  assert.deepEqual(result.usage, { generated_images: 1, output_tokens: 16384, total_tokens: 16384 })
  const rendered = harness.tool.output.render(args, result)
  assert.equal(rendered.length, 2)
  assert.match(rendered[0].text, /另有 2 张失败/)
  assert.match(rendered[0].text, /#2 \[OutputImageSensitiveContentDetected\] 图片审核未通过/)
  assert.match(rendered[0].text, /#3 响应项缺少 b64_json 图片数据/)
})

test('组图全部失败时抛出带错误码的聚合错误', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  installFetch(t, async () => jsonResponse({
    model: 'doubao-seedream-4-0-20260415',
    data: [
      { error: { code: 'OutputImageSensitiveContentDetected', message: '图片审核未通过' } },
      { error: { code: 'InternalServiceError', message: '内部服务异常' } },
    ],
  }))

  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x', model: 'doubao-seedream-4-0-20260415', max_images: 2 }, makeExec()),
    (error) => {
      assert.match(error.message, /方舟没有生成可用图片/)
      assert.match(error.message, /#1 \[OutputImageSensitiveContentDetected\] 图片审核未通过/)
      assert.match(error.message, /#2 \[InternalServiceError\] 内部服务异常/)
      return true
    },
  )
})

test('附件服务拒绝时仍保存本地文件，记录 previewError 并在文本中提示', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd, { rejectAttachment: true })
  installFetch(t, async () => jsonResponse(successPayload()))

  const result = await harness.tool.execute({ prompt: '附件失败测试' }, makeExec())
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].attachmentId, undefined)
  assert.match(result.images[0].previewError, /附件校验失败/)
  assert.ok((await stat(result.images[0].path)).isFile())
  const rendered = harness.tool.output.render({}, result)
  assert.equal(rendered.length, 1)
  assert.match(rendered[0].text, /预览不可用：附件校验失败/)
})

test('错误路径：凭据缺失、HTTP 错误、顶层 error、坏 JSON 与网络/超时错误', async (t) => {
  const cwd = await makeTempDir(t)

  // 凭据缺失：不发请求。
  {
    const harness = makeHarness(cwd, {
      missingKey: true,
      request() {
        throw new Error('缺少凭据时不应调用生图请求')
      },
    })
    await assert.rejects(() => harness.tool.execute({ prompt: 'x' }, makeExec()), /未找到火山方舟 API Key/)
  }

  const harness = makeHarness(cwd)

  // HTTP 401 JSON 错误：保留 code/message 并提示检查 ARK_API_KEY，不回显密钥。
  installFetch(t, async () => jsonResponse({
    error: { code: 'AuthenticationError', message: 'The API key is invalid' },
  }, 401))
  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x' }, makeExec()),
    (error) => {
      assert.match(error.message, /HTTP 401，AuthenticationError/)
      assert.match(error.message, /The API key is invalid/)
      assert.match(error.message, /ARK_API_KEY/)
      assert.equal(error.message.includes('unit-test-key'), false)
      return true
    },
  )

  // HTTP 500 非 JSON 响应：折叠空白、带上状态码与提示文本片段。
  installFetch(t, async () => new Response('<html>\n  <body>upstream failure</body>\n</html>', { status: 500 }))
  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x' }, makeExec()),
    /HTTP 500）：<html> <body>upstream failure<\/body> <\/html>/,
  )

  // 200 但无 data，带顶层 error。
  installFetch(t, async () => jsonResponse({ error: { code: 'InvalidParameter', message: 'size is invalid' } }))
  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x' }, makeExec()),
    /方舟生图未返回图片：\[InvalidParameter\] size is invalid/,
  )

  // 200 但不是合法 JSON。
  installFetch(t, async () => new Response('not-json', { status: 200 }))
  await assert.rejects(() => harness.tool.execute({ prompt: 'x' }, makeExec()), /无法解析的响应/)

  // 网络错误。
  installFetch(t, async () => {
    throw new TypeError('fetch failed')
  })
  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x' }, makeExec()),
    /无法连接方舟生图服务：fetch failed/,
  )

  // 请求超时。
  installFetch(t, async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  })
  await assert.rejects(() => harness.tool.execute({ prompt: 'x' }, makeExec()), /方舟生图请求超时/)
})

test('错误信息中的 API Key 在 HTTP、顶层 error、单图错误、坏 JSON 与网络错误中均被脱敏', async (t) => {
  const cwd = await makeTempDir(t)
  const secret = 'ark-secret-value-12345'
  const harness = makeHarness(cwd, { apiKey: secret })
  const cases = [
    {
      handler: async () => new Response('gateway echoed ' + secret, { status: 502 }),
      expected: /方舟生图请求失败（HTTP 502）：gateway echoed \[REDACTED\]/,
    },
    {
      handler: async () => jsonResponse({ error: { code: 'InvalidParameter', message: 'bad ' + secret } }),
      expected: /方舟生图未返回图片：\[InvalidParameter\] bad \[REDACTED\]/,
    },
    {
      handler: async () => jsonResponse({
        data: [{ error: { code: 'OutputImageSensitiveContentDetected', message: 'blocked ' + secret } }],
      }),
      expected: /\[OutputImageSensitiveContentDetected\] blocked \[REDACTED\]/,
    },
    {
      handler: async () => {
        throw new Error('connect failed with ' + secret)
      },
      expected: /无法连接方舟生图服务：connect failed with \[REDACTED\]/,
    },
    {
      handler: async () => new Response('not-json ' + secret, { status: 200 }),
      expected: /无法解析的响应/,
    },
  ]

  for (const { handler, expected } of cases) {
    installFetch(t, handler)
    await assert.rejects(
      () => harness.tool.execute({ prompt: '密钥脱敏' }, makeExec()),
      (error) => {
        assert.match(error.message, expected)
        assert.equal(error.message.includes(secret), false, '错误信息不能包含原始 API Key')
        return true
      },
    )
  }
})

test('调用方取消时保留原始 AbortError，不误报为超时', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd)
  installFetch(t, async () => {
    throw new DOMException('This operation was aborted', 'AbortError')
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => harness.tool.execute({ prompt: 'x' }, makeExec(controller.signal)),
    (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    },
  )
})

test('模型代际识别与本地参考图校验', async (t) => {
  const cwd = await makeTempDir(t)
  assert.equal(plugin.modelFamily('doubao-seedream-5-5-261028'), '5.5')
  assert.equal(plugin.modelFamily('doubao-seedream-5-0-flash-260915'), '5.0')
  assert.equal(plugin.modelFamily('doubao-seedream-4-0-20260415'), '4.0')
  assert.equal(plugin.modelFamily('ep-20261220-abc'), undefined)

  assert.equal(
    await plugin.loadImageReference('data:image/webp;base64,AAAA', cwd),
    'data:image/webp;base64,AAAA',
  )
  assert.equal(await plugin.loadImageReference('https://example.com/a.png', cwd), 'https://example.com/a.png')
  await assert.rejects(() => plugin.loadImageReference('data:text/plain;base64,AAAA', cwd), /必须采用 data:image/)
  await assert.rejects(() => plugin.loadImageReference('data:image/png;base64,abc', cwd), /不是合法的 Base64 图片数据/)
  await writeFile(path.join(cwd, 'unknown.bin'), Buffer.from('not an image'))
  await assert.rejects(() => plugin.loadImageReference('unknown.bin', cwd), /不是受支持的图片格式/)
  await writeFile(path.join(cwd, 'fake.png'), Buffer.from('not an image'))
  await assert.rejects(() => plugin.loadImageReference('fake.png', cwd), /不是受支持的图片格式/)
  await assert.rejects(() => plugin.loadImageReference('missing.png', cwd), /参考图不存在：/)
  await assert.rejects(() => plugin.loadImageReference(cwd, cwd), /不是普通文件/)
  // 文件内容（魔数）优先，不因扩展名伪装而放行，也不因扩展名写错而拒绝真实图片。
  await writeFile(path.join(cwd, 'misnamed.png'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))
  assert.equal(
    await plugin.loadImageReference('misnamed.png', cwd),
    'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]).toString('base64'),
  )

  // 30MB 上限：用稀疏文件避免实际占用 30MB 内存/磁盘。
  const huge = path.join(cwd, 'huge.png')
  await writeFile(huge, '')
  await truncate(huge, 30 * 1024 * 1024 + 1)
  await assert.rejects(() => plugin.loadImageReference(huge, cwd), /超过 30MB 上限/)
})

test('data URL 参考图超过 30MB 上限时在发请求前拒绝', async (t) => {
  const cwd = await makeTempDir(t)
  let requestCalls = 0
  const harness = makeHarness(cwd, {
    request() {
      requestCalls += 1
      throw new Error('超限 data URL 不应调用生图请求')
    },
  })
  const base64 = 'A'.repeat(4 * (Math.floor((30 * 1024 * 1024) / 3) + 1))
  await assert.rejects(
    () => harness.tool.execute({ prompt: '超限参考图', images: ['data:image/png;base64,' + base64] }, makeExec()),
    /参考图超过 30MB 上限：data URL/,
  )
  assert.equal(requestCalls, 0)
  assert.equal(harness.saved.length, 0)
})

test('Seedream-5.0 透明背景拒绝不透明参考图；alpha 检测覆盖 PNG/JPEG/WebP', async (t) => {
  const cwd = await makeTempDir(t)
  assert.equal(plugin.detectReferenceAlpha(PNG), true)
  const opaquePng = Buffer.from(PNG)
  opaquePng[25] = 2
  assert.equal(plugin.detectReferenceAlpha(opaquePng), false)
  assert.equal(plugin.detectReferenceAlpha(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), false)
  const webp = Buffer.alloc(24)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  webp.write('VP8X', 12, 'ascii')
  webp[20] = 0x10
  assert.equal(plugin.detectReferenceAlpha(webp), true)
  webp[20] = 0x00
  assert.equal(plugin.detectReferenceAlpha(webp), false)
  assert.equal(plugin.detectReferenceAlpha(Buffer.from('unknown-format')), undefined)

  await writeFile(path.join(cwd, 'opaque.png'), opaquePng)
  const harness = makeHarness(cwd, {
    request() {
      throw new Error('不透明参考图应在发请求前被拒绝')
    },
  })
  await assert.rejects(
    () => harness.tool.execute({
      prompt: '输出透明贴纸',
      model: 'doubao-seedream-5-0-pro-260628',
      images: ['opaque.png'],
      background: 'transparent',
    }, makeExec()),
    /Seedream-5\.0 的透明背景要求参考图本身带透明通道/,
  )
})

test('严格校验 b64_json 的 Base64 格式', async (t) => {
  const cwd = await makeTempDir(t)
  const harness = makeHarness(cwd, {
    request: async () => jsonResponse(successPayload({
      data: [{ b64_json: 'abc$', size: '1024x1024' }],
    })),
  })
  await assert.rejects(
    () => harness.tool.execute({ prompt: '坏 Base64' }, makeExec()),
    /b64_json 不是合法的 Base64 图片数据/,
  )
})

test('响应体字节上限会透传给 transport，超限错误不误报为连接失败或超时', async (t) => {
  const cwd = await makeTempDir(t)
  let seenMaxBytes
  const harness = makeHarness(cwd, {
    maxResponseBytes: 1234,
    request(_url, init) {
      seenMaxBytes = init.maxBytes
      const error = new Error('方舟生图响应超过大小上限（1 MB）')
      error.code = 'ARK_IMAGE_RESPONSE_TOO_LARGE'
      throw error
    },
  })
  await assert.rejects(
    () => harness.tool.execute({ prompt: '响应过大' }, makeExec()),
    (error) => {
      assert.equal(seenMaxBytes, 1234)
      assert.match(error.message, /方舟生图响应超过大小上限/)
      assert.equal(error.message.includes('无法连接'), false)
      assert.equal(error.message.includes('超时'), false)
      return true
    },
  )
})

test('调用方 AbortSignal 会透传给 transport；中途取消保留原始 AbortError 且不落盘', async (t) => {
  const cwd = await makeTempDir(t)
  let requestCalls = 0
  let seenSignal
  let requestStarted
  const started = new Promise(resolve => { requestStarted = resolve })
  const harness = makeHarness(cwd, {
    request(_url, init) {
      requestCalls += 1
      seenSignal = init.signal
      requestStarted()
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    },
  })
  const controller = new AbortController()
  const pending = harness.tool.execute({ prompt: '等待中的请求' }, makeExec(controller.signal))
  await started
  assert.equal(requestCalls, 1)
  assert.ok(seenSignal)
  assert.equal(seenSignal.aborted, false)
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')

  // 响应体读取完后、写盘前被取消：抛 AbortError，且不创建输出目录。
  const controller2 = new AbortController()
  const second = makeHarness(cwd, {
    request: async () => ({
      status: 200,
      ok: true,
      async text() {
        controller2.abort()
        return JSON.stringify(successPayload())
      },
    }),
  })
  await assert.rejects(
    () => second.tool.execute({ prompt: '读取后取消' }, makeExec(controller2.signal)),
    error => error.name === 'AbortError',
  )
  await assert.rejects(() => stat(path.join(cwd, 'generated-images')), { code: 'ENOENT' })
})

test('附件保存期间或刚完成时取消，仍保留 AbortError 而不是返回成功或 previewError', async (t) => {
  const cwd = await makeTempDir(t)

  // 附件服务已写入并抛出错误，同时调用方已取消：不能被记成可降级的 previewError。
  const rejected = new AbortController()
  const rejectedHarness = makeHarness(cwd, {
    request: async () => jsonResponse(successPayload()),
    saveImage() {
      rejected.abort()
      throw new Error('模拟附件服务取消时的写入异常')
    },
  })
  await assert.rejects(
    () => rejectedHarness.tool.execute({ prompt: '取消时附件失败' }, makeExec(rejected.signal)),
    error => {
      assert.equal(error.name, 'AbortError')
      assert.equal(error.message.includes('previewError'), false)
      return true
    },
  )

  // 附件保存成功返回前发生取消：最后必须按取消处理，不能返回已生成图片。
  const succeeded = new AbortController()
  const succeededHarness = makeHarness(cwd, {
    request: async () => jsonResponse(successPayload()),
    saveImage(input) {
      succeeded.abort()
      return {
        attachmentId: 'att-cancelled',
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1024,
        height: 1024,
        name: input.name,
      }
    },
  })
  await assert.rejects(
    () => succeededHarness.tool.execute({ prompt: '取消时附件保存成功' }, makeExec(succeeded.signal)),
    error => error.name === 'AbortError',
  )
})

test('transport 超过插件超时后 signal 被触发，并报可读超时错误', async (t) => {
  const cwd = await makeTempDir(t)
  let timeoutSeen = false
  const harness = makeHarness(cwd, {
    requestTimeoutMs: 100,
    request(_url, init) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          timeoutSeen = init.signal.aborted
          reject(init.signal.reason)
        }, { once: true })
      })
    },
  })
  await assert.rejects(
    () => harness.tool.execute({ prompt: '超时测试' }, makeExec()),
    /方舟生图请求超时/,
  )
  assert.equal(timeoutSeen, true)
})
