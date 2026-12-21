/**
 * 在线冒烟验证：真实调用火山方舟生图接口。
 * 用法：ARK_API_KEY="..." node test/smoke.mjs
 * 会产生少量方舟费用；生成图写入系统临时目录并在结束时打印路径。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from '../index.js'

function jpegDimensions(bytes) {
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = bytes[offset + 1]
    while (marker === 0xff) {
      offset += 1
      marker = bytes[offset + 1]
    }
    offset += 2
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) break
    if (offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) break
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) }
    }
    offset += length
  }
  throw new Error('无法从 JPEG 文件头解析尺寸')
}

function readImageDimensions(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return jpegDimensions(bytes)
  }
  throw new Error('生成文件既不是 PNG 也不是 JPEG')
}

async function main() {
  const apiKey = process.env.ARK_API_KEY
  if (!apiKey) {
    console.error('请通过环境变量 ARK_API_KEY 提供火山方舟 API Key（仅用于本次冒烟测试）。')
    process.exitCode = 2
    return
  }

  const cwd = await mkdtemp(path.join(tmpdir(), 'dsh-ark-image-smoke-'))
  let tool
  const ctx = {
    effect(fn) {
      fn()
    },
    tools: {
      register(definition) {
        tool = definition
        return () => {}
      },
    },
    workingDirectory: {
      defaultDirectory: cwd,
      async ensure() {
        return cwd
      },
    },
    credentials: {
      async resolve(ref) {
        assert.equal(ref, 'ARK_API_KEY')
        return { value: apiKey, source: 'env:ARK_API_KEY' }
      },
    },
    attachments: {
      async saveImage(input) {
        // 冒烟测试不依赖 GUI 的附件库；读取真实 PNG/JPEG 尺寸，避免伪造元数据。
        const dimensions = readImageDimensions(input.data)
        return {
          attachmentId: 'smoke-' + dimensions.width + 'x' + dimensions.height,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: dimensions.width,
          height: dimensions.height,
          name: input.name,
        }
      },
    },
  }
  plugin.apply(ctx)
  assert.ok(tool, 'apply() 应注册 generate_image 工具')
  assert.equal(tool.name, 'generate_image')
  assert.equal(Object.hasOwn(tool.parameters.properties.model, 'default'), false)

  const args = {
    prompt: '一张干净的矢量插画：一个圆角相框里有一轮橙色太阳和青绿色层叠山峰，浅蓝天空，构图居中，画面无文字，正方形 1:1',
    size: '1K',
    output_format: 'png',
    watermark: false,
    output_dir: cwd,
  }
  console.log('正在调用方舟生图（模型：' + plugin.DEFAULT_MODEL + '，尺寸：1K）…')
  const started = Date.now()
  const result = await tool.execute(args, { agent: { id: 'smoke-test' }, signal: new AbortController().signal })
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)

  assert.equal(result.failed.length, 0, '方舟返回了失败项：' + JSON.stringify(result.failed))
  assert.ok(result.images.length >= 1)

  const report = {
    model: result.model,
    elapsedSeconds: Number(elapsed),
    images: [],
    usage: result.usage ?? null,
  }
  for (let index = 0; index < result.images.length; index++) {
    const image = result.images[index]
    const bytes = await readFile(image.path)
    assert.equal(bytes.byteLength, image.originalBytes)
    if (image.size !== undefined) assert.match(image.size, /^\d+x\d+$/)
    const dimensions = readImageDimensions(bytes)
    if (image.originalWidth !== undefined && image.originalHeight !== undefined) {
      assert.equal(image.originalWidth, dimensions.width)
      assert.equal(image.originalHeight, dimensions.height)
    }
    report.images.push({
      path: image.path,
      name: image.name,
      mediaType: image.mediaType,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      originalBytes: image.originalBytes,
      originalWidth: image.originalWidth ?? null,
      originalHeight: image.originalHeight ?? null,
      size: image.size ?? null,
      outputFormat: image.outputFormat ?? null,
      background: image.background ?? null,
      attachmentId: image.attachmentId ?? null,
      previewError: image.previewError ?? null,
    })
  }

  const rendered = tool.output.render(args, result)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered.filter(block => block.type === 'image').length, result.images.length)

  // 为方便离线查看，把第一张图的副本写到测试脚本目录（不写入插件源码；.gitignore 会忽略）。
  const previewFile = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'smoke-last' + (path.extname(result.images[0].path) || '.png'),
  )
  await writeFile(previewFile, await readFile(result.images[0].path))
  report.previewFile = previewFile
  console.log(JSON.stringify(report, null, 2))
}

try {
  await main()
} catch (error) {
  console.error('冒烟测试失败：' + (error?.stack ?? String(error)))
  process.exitCode = 1
}
