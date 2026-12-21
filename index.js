/**
 * 火山方舟 Seedream 生图插件（DSH Host 插件）。
 * 调用 Ark Images API，将结果保存到会话工作区并写入 DSH 附件库。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'ark-image'
export const inject = ['tools', 'attachments', 'credentials', 'workingDirectory']

export const DEFAULT_MODEL = 'doubao-seedream-5-5-261028'
export const Config = z.object({
  defaultModel: z.string().default(DEFAULT_MODEL)
    .description('调用 generate_image 且未指定 model 时使用的默认模型 ID 或 Endpoint ID。')
    .volatile(),
})
const API_URL = 'https://ark.cn-beijing.volces.com/api/v3/images/generations'
const CREDENTIAL_REF = 'ARK_API_KEY'
const MAX_REFERENCE_IMAGES = 14
const MAX_REFERENCE_IMAGE_BYTES = 30 * 1024 * 1024
const MAX_RESPONSE_BYTES = 512 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 570_000
const TOOL_TIMEOUT_MS = 600_000
const PREVIEW_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const TOOL_DESCRIPTION = '使用火山方舟 Seedream 模型按提示词生成图片，或参考已有图片生成、编辑新图。'
  + '生成成功后图片保存到会话工作区，并在结果中作为图片附件显示。'
  + '可用模型：Seedream-5.5（doubao-seedream-5-5-261028，单图，最多 10 张参考图，1K–2K 或自定义尺寸，支持透明背景）；'
  + 'Seedream-5.0-pro / flash（doubao-seedream-5-0-pro-260628、doubao-seedream-5-0-flash-260915，单图，最多 10 张参考图）；'
  + 'Seedream-4.0（doubao-seedream-4-0-20260415，单图或组图，最多 14 张参考图，组图见 max_images）。也可传方舟 Endpoint ID。'
  + '未指定 model 时使用插件设置页中配置的默认模型（出厂为 Seedream-5.5）。'
  + '请在提示词中直接写明需要的宽高比、构图与用途（例如“竖版 9:16 海报”）。'
  + '调用会把提示词与参考图发送到火山方舟；输出图按成功生成的张数计费，Seedream-5.5 的输入参考图与 5.0-pro 第 2 张起的参考图另行计费（以方舟控制台为准）。'

export const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: {
      type: 'string',
      description: '图片内容描述。请把宽高比、构图、风格与文字要求写清楚；建议中文不超过 300 字、英文不超过 600 词。',
    },
    model: {
      type: 'string',
      description: '模型 ID 或 Endpoint ID；省略时使用插件设置页中配置的默认模型（出厂为 ' + DEFAULT_MODEL + '）。',
    },
    images: {
      type: 'array',
      items: { type: 'string' },
      description: '参考图列表（可选）：本地图片路径、http(s) URL 或 data:image/...;base64,...。'
        + '相对路径以会话工作目录为基准；本地文件会编码为 data URL 后发送。'
        + '5.5/5.0 最多 10 张，4.0 最多 14 张；单张不超过 30MB。',
    },
    size: {
      type: 'string',
      description: '输出尺寸。分辨率档位（5.5/5.0：1K、1.5K、2K；4.0：1K、2K、4K）或“宽x高”像素值；'
        + '具体像素与宽高比限制由所选模型决定。省略时使用方舟默认值（5.5/5.0 为 2K，4.0 为 2048x2048）。',
    },
    output_format: {
      type: 'string',
      enum: ['png', 'jpeg'],
      description: '图片格式；仅 5.5/5.0 支持，5.5 默认 png、5.0 默认 jpeg。background=transparent 时请省略本参数或传 png；显式传 jpeg 会报错。',
    },
    background: {
      type: 'string',
      enum: ['auto', 'transparent', 'opaque'],
      description: '透明通道模式（仅 5.5/5.0）：5.5 默认 auto，5.0 默认 opaque。auto（仅 5.5）、transparent（输出 RGBA，需使用 png；省略 output_format 时自动用 png）或 opaque。'
        + '5.0 的透明图仅支持恰好 1 张带透明通道的参考图，不支持文生 RGBA；5.5 支持文生透明图与最多 10 张参考图。',
    },
    watermark: {
      type: 'boolean',
      description: '是否在右下角添加“AI生成”水印；方舟 API 默认 true，本插件默认 false（不添加，调用时会显式发送 false）。',
      default: false,
    },
    max_images: {
      type: 'integer',
      description: '组图最多生成张数，1–15，默认 1；仅 Seedream-4.0 支持大于 1。'
        + '4.0 的参考图数量 + max_images 不能超过 15。',
      default: 1,
    },
    output_dir: {
      type: 'string',
      description: '结果保存目录，默认 generated-images（相对会话工作目录）；也可以传绝对路径。',
      default: 'generated-images',
    },
  },
}

export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['model', 'images', 'failed'],
  properties: {
    model: { type: 'string' },
    images: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'name', 'mediaType', 'bytes'],
        properties: {
          path: { type: 'string', description: '本地原图的绝对路径。' },
          name: { type: 'string', description: '本地原图文件名。' },
          mediaType: { type: 'string', enum: [...PREVIEW_MEDIA_TYPES], description: '会话附件预览的媒体类型（DSH 可能归一化为 WebP/JPEG）；附件保存失败时为本地原图媒体类型。' },
          bytes: { type: 'integer', description: '会话附件预览的字节数；附件保存失败时为本地原图字节数。' },
          width: { type: 'integer', description: '会话附件预览的宽度（像素）；附件保存失败时不返回。' },
          height: { type: 'integer', description: '会话附件预览的高度（像素）；附件保存失败时不返回。' },
          originalBytes: { type: 'integer', description: '本地原图的字节数（不受附件归一化影响）。' },
          originalWidth: { type: 'integer', description: '本地原图的宽度（像素），来自方舟返回的 size。' },
          originalHeight: { type: 'integer', description: '本地原图的高度（像素），来自方舟返回的 size。' },
          attachmentId: { type: 'string', description: '会话附件引用 ID。' },
          size: { type: 'string', description: '方舟返回的原始尺寸字符串，例如 2048x2048。' },
          outputFormat: { type: 'string', enum: ['png', 'jpeg'] },
          background: { type: 'string', enum: ['transparent', 'opaque'] },
          previewError: { type: 'string' },
        },
      },
    },
    failed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'message'],
        properties: {
          index: { type: 'integer' },
          code: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
    usage: {
      type: 'object',
      additionalProperties: false,
      properties: {
        generated_images: { type: 'integer' },
        input_images: { type: 'integer' },
        output_tokens: { type: 'integer' },
        total_tokens: { type: 'integer' },
      },
    },
    created: { type: 'integer' },
  },
}

/** 判断官方模型 ID 所属的能力代际；Endpoint ID 等未知值返回 undefined。 */
export function modelFamily(model) {
  const value = String(model).toLowerCase()
  if (/seedream[-_. ]?5[-_. ]?5/.test(value)) return '5.5'
  if (/seedream[-_. ]?5[-_. ]?0/.test(value)) return '5.0'
  if (/seedream[-_. ]?4[-_. ]?0/.test(value)) return '4.0'
  return undefined
}

function optionalString(value, field) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(field + ' 必须是字符串。')
  const trimmed = value.trim()
  if (!trimmed) throw new Error(field + ' 不能为空字符串。')
  return trimmed
}

function requiredString(value, field) {
  const trimmed = optionalString(value, field)
  if (trimmed === undefined) throw new Error('缺少必填参数 ' + field + '。')
  return trimmed
}

function sniffReferenceMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp'
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) return 'image/tiff'
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('hevc') || brand.startsWith('hevx')) return 'image/heic'
    if (brand.startsWith('mif1') || brand.startsWith('msf1') || brand.startsWith('heif')) return 'image/heif'
  }
  return undefined
}

const DATA_URL_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/i
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

function normalizeBase64(value) {
  const normalized = String(value)
    .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
    .replace(/\s+/g, '')
  if (!normalized || normalized.length % 4 !== 0 || !BASE64_PATTERN.test(normalized)) return undefined
  return normalized
}

function base64ByteLength(normalized) {
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return (normalized.length / 4) * 3 - padding
}

function parseReferenceDataUrl(raw) {
  const prefix = DATA_URL_PREFIX.exec(raw)
  if (!prefix) {
    throw new Error('data URL 参考图必须采用 data:image/<格式>;base64,<数据> 的格式。')
  }
  const base64 = normalizeBase64(raw.slice(prefix[0].length))
  if (base64 === undefined) throw new Error('data URL 参考图不是合法的 Base64 图片数据。')
  const byteLength = base64ByteLength(base64)
  if (byteLength > MAX_REFERENCE_IMAGE_BYTES) throw new Error('参考图超过 30MB 上限：data URL')
  return { base64, byteLength }
}

async function loadReference(reference, cwd) {
  const raw = typeof reference === 'string' ? reference.trim() : ''
  if (!raw) throw new Error('images 中的每一项都必须是非空字符串。')
  if (/^data:/i.test(raw)) {
    parseReferenceDataUrl(raw)
    return { url: raw }
  }
  if (/^https?:\/\//i.test(raw)) return { url: raw }

  const expanded = raw.startsWith('~/') ? path.join(homedir(), raw.slice(2)) : raw
  const absolute = path.resolve(cwd, expanded)
  let info
  try {
    info = await stat(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('参考图不存在：' + absolute)
    throw new Error('无法读取参考图 ' + absolute + '：' + (error?.message ?? String(error)))
  }
  if (!info.isFile()) throw new Error('参考图不是普通文件：' + absolute)
  if (info.size > MAX_REFERENCE_IMAGE_BYTES) throw new Error('参考图超过 30MB 上限：' + absolute)
  if (info.size === 0) throw new Error('参考图是空文件：' + absolute)
  const bytes = await readFile(absolute)
  const mime = sniffReferenceMime(bytes)
  if (!mime) {
    throw new Error('参考图的文件内容不是受支持的图片格式（支持 jpeg/png/webp/bmp/tiff/gif/heic/heif）：' + absolute)
  }
  return { url: 'data:' + mime + ';base64,' + bytes.toString('base64'), bytes }
}

/** 将本地图片路径转换为 data URL；URL 与 data URL 校验后原样传给方舟。 */
export async function loadImageReference(reference, cwd) {
  const loaded = await loadReference(reference, cwd)
  return loaded.url
}

function normalizeError(error) {
  const code = typeof error?.code === 'string' && error.code.trim() ? error.code.trim() : undefined
  const message = typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : undefined
  return { code, message }
}

function responseErrorSummary(json, rawText) {
  const nested = normalizeError(json?.error)
  if (nested.code || nested.message) return nested
  const direct = normalizeError(json)
  if (direct.code || direct.message) return direct
  const raw = typeof rawText === 'string' ? rawText.replace(/\s+/g, ' ').trim() : ''
  return { code: undefined, message: raw ? raw.slice(0, 300) : '服务未返回错误详情' }
}

function apiHint(status) {
  if (status === 401 || status === 403) {
    return '。请确认 DSH 中的 ARK_API_KEY 凭据有效，并已在火山方舟控制台开通对应生图模型。'
  }
  return ''
}

function pickUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const usage = {}
  for (const key of ['generated_images', 'input_images', 'output_tokens', 'total_tokens']) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) usage[key] = Math.trunc(raw[key])
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function sniffOutputMediaType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return undefined
}

function decodeBase64Image(value) {
  const normalized = normalizeBase64(value)
  if (!normalized) throw new Error('b64_json 不是合法的 Base64 图片数据。')
  const bytes = Buffer.from(normalized, 'base64')
  if (bytes.length === 0) throw new Error('b64_json 内容为空。')
  return bytes
}

export function parseImageSize(value) {
  const match = typeof value === 'string' ? /^(\d{1,5})x(\d{1,5})$/i.exec(value.trim()) : null
  if (!match) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  return width > 0 && height > 0 ? { width, height } : undefined
}

/** 判断参考图是否带透明通道；无法判断时返回 undefined，由方舟 API 最终校验。 */
export function detectReferenceAlpha(bytes) {
  if (!bytes || bytes.length < 3) return undefined
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return false
  if (bytes.length < 12) return undefined
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    if (bytes.length < 33 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') return undefined
    const colorType = bytes[25]
    if (colorType === 4 || colorType === 6) return true
    if (colorType !== 0 && colorType !== 2 && colorType !== 3) return undefined
    let offset = 8
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset)
      const type = bytes.subarray(offset + 4, offset + 8).toString('ascii')
      if (type === 'tRNS') return true
      if (type === 'IDAT' || type === 'IEND') return false
      offset += 12 + length
    }
    return false
  }
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = bytes.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X') return bytes.length >= 21 && (bytes[20] & 0x10) !== 0
    if (chunk === 'ALPH') return true
    if (chunk === 'VP8 ') return false
    if (chunk === 'VP8L') {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return undefined
      return (bytes.readUInt32LE(21) & 0x10000000) !== 0
    }
  }
  return undefined
}

function assertReferenceSupportsTransparency(reference) {
  let bytes = reference.bytes
  if (!bytes) {
    const match = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]*)$/i.exec(reference.url)
    if (!match) return
    bytes = Buffer.from(match[1].replace(/\s+/g, ''), 'base64')
  }
  if (detectReferenceAlpha(bytes) === false) {
    throw new Error('Seedream-5.0 的透明背景要求参考图本身带透明通道；当前参考图不含透明通道，请换一张带透明通道的图片或改用 Seedream-5.5。')
  }
}

function abortReason(signal) {
  const reason = signal.reason
  if (reason && typeof reason === 'object' && typeof reason.name === 'string') return reason
  const error = new Error(typeof reason === 'string' && reason ? reason : '操作已取消')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal)
}

function makeSecretRedactor(secret) {
  return text => String(text ?? '').split(secret).join('[REDACTED]')
}

/** 用 node:https 发请求，避开内置 fetch 的隐式 300 秒超时；由传入的 signal 统一控制超时与取消。 */
export function httpsPostJson(url, { headers = {}, body = '', signal, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  const responseLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : MAX_RESPONSE_BYTES
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const request = httpsRequest(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(body),
        'Accept': 'application/json',
      },
      signal,
    }, (response) => {
      const chunks = []
      let receivedBytes = 0
      response.on('data', (chunk) => {
        if (settled) return
        receivedBytes += chunk.length
        if (receivedBytes > responseLimit) {
          const error = new Error('方舟生图响应超过大小上限（' + Math.ceil(responseLimit / (1024 * 1024)) + ' MB）')
          error.code = 'ARK_IMAGE_RESPONSE_TOO_LARGE'
          finish(reject, error)
          response.destroy()
          return
        }
        chunks.push(chunk)
      })
      response.on('error', (error) => finish(reject, error))
      response.on('end', () => {
        if (!response.complete) {
          finish(reject, signal?.aborted ? abortReason(signal) : new Error('方舟生图响应未完整接收'))
          return
        }
        const status = response.statusCode ?? 0
        const text = Buffer.concat(chunks).toString('utf8')
        finish(resolve, { status, ok: status >= 200 && status < 300, text: async () => text })
      })
      response.on('close', () => {
        if (!settled && !response.complete) {
          finish(reject, signal?.aborted ? abortReason(signal) : new Error('方舟生图连接提前关闭'))
        }
      })
    })
    request.on('error', (error) => finish(reject, signal?.aborted ? abortReason(signal) : error))
    request.end(body)
  })
}

function outputFileStem(model) {
  const family = modelFamily(model)
  const modelPart = family ? 'seedream-' + family.replace('.', '-') : 'ark-image'
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return modelPart + '-' + stamp + '-' + randomBytes(3).toString('hex')
}

function buildRequestBody({ model, prompt, images, size, outputFormat, background, watermark, maxImages }) {
  const body = {
    model,
    prompt,
    response_format: 'b64_json',
    watermark,
  }
  if (images.length === 1) body.image = images[0]
  else if (images.length > 1) body.image = images
  if (size !== undefined) body.size = size
  if (outputFormat !== undefined) body.output_format = outputFormat
  if (background !== undefined) body.background = background
  if (maxImages > 1) {
    body.sequential_image_generation = 'auto'
    body.sequential_image_generation_options = { max_images: maxImages }
  }
  return body
}

async function resolveCwd(ctx, exec) {
  if (exec.agent) return ctx.workingDirectory.ensure(exec.agent, exec.signal)
  return ctx.workingDirectory.defaultDirectory
}

function readConfigValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

function createDefaultModelGetter(config) {
  return () => {
    const value = readConfigValue(config?.defaultModel)
    return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_MODEL
  }
}

async function generate(ctx, args, exec, request = httpsPostJson, requestTimeoutMs = REQUEST_TIMEOUT_MS, getDefaultModel = () => DEFAULT_MODEL, maxResponseBytes = MAX_RESPONSE_BYTES) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('generate_image 的参数必须是一个对象。')
  }
  const prompt = requiredString(args.prompt, 'prompt')
  const model = optionalString(args.model, 'model') ?? getDefaultModel()
  const family = modelFamily(model)

  const rawImages = args.images === undefined ? [] : args.images
  if (!Array.isArray(rawImages)) throw new Error('images 必须是字符串数组。')
  for (const image of rawImages) {
    if (typeof image !== 'string' || !image.trim()) throw new Error('images 中的每一项都必须是非空字符串。')
  }
  if (rawImages.length > MAX_REFERENCE_IMAGES) throw new Error('参考图最多 14 张。')
  if ((family === '5.5' || family === '5.0') && rawImages.length > 10) {
    throw new Error('Seedream ' + family + ' 最多支持 10 张参考图；' + rawImages.length + ' 张超过上限，请减少参考图或改用 Seedream-4.0。')
  }

  let maxImages = 1
  if (args.max_images !== undefined) {
    if (!Number.isInteger(args.max_images) || args.max_images < 1 || args.max_images > 15) {
      throw new Error('max_images 必须是 1–15 的整数。')
    }
    maxImages = args.max_images
  }
  if (maxImages > 1) {
    if (family === '5.5' || family === '5.0') {
      throw new Error('组图仅支持 Seedream-4.0；Seedream ' + family + ' 每次只能生成单图，请把 max_images 设为 1 或改用 Seedream-4.0。')
    }
    if (family === '4.0' && rawImages.length + maxImages > 15) {
      throw new Error('Seedream-4.0 的参考图数量 + max_images 不能超过 15（当前 ' + rawImages.length + ' + ' + maxImages + '）。')
    }
  }

  const requestedFormat = optionalString(args.output_format, 'output_format')
  if (requestedFormat !== undefined && requestedFormat !== 'png' && requestedFormat !== 'jpeg') {
    throw new Error('output_format 只能是 png 或 jpeg。')
  }
  const background = optionalString(args.background, 'background')
  if (background !== undefined && !['auto', 'transparent', 'opaque'].includes(background)) {
    throw new Error('background 只能是 auto、transparent 或 opaque。')
  }
  if (family === '4.0' && requestedFormat !== undefined) {
    throw new Error('output_format 仅受 Seedream-5.5 / 5.0 支持，Seedream-4.0 请省略该参数。')
  }
  if (family === '4.0' && background !== undefined) {
    throw new Error('background 仅受 Seedream-5.5 / 5.0 支持，Seedream-4.0 请省略该参数。')
  }
  if (family === '5.0' && background === 'auto') {
    throw new Error('Seedream-5.0 不支持 background="auto"，请使用 transparent 或 opaque。')
  }
  if (background === 'transparent' && requestedFormat === 'jpeg') {
    throw new Error('background="transparent" 与 output_format="jpeg" 不兼容，请改用 png 或省略 output_format。')
  }
  if (family === '5.0' && background === 'transparent' && rawImages.length !== 1) {
    throw new Error('Seedream-5.0 的透明背景仅支持恰好 1 张带透明通道的参考图（不支持文生 RGBA）；请提供 1 张参考图或改用 Seedream-5.5。')
  }
  // 透明背景必须使用 PNG；包装器替调用方自动选择，避免方舟对 jpeg + transparent 报错。
  const outputFormat = background === 'transparent' ? 'png' : requestedFormat

  let watermark = false
  if (args.watermark !== undefined) {
    if (typeof args.watermark !== 'boolean') throw new Error('watermark 必须是布尔值。')
    watermark = args.watermark
  }
  const size = optionalString(args.size, 'size')
  const outputDir = optionalString(args.output_dir, 'output_dir') ?? 'generated-images'

  const cwd = await resolveCwd(ctx, exec)
  const loadedReferences = await Promise.all(rawImages.map(reference => loadReference(reference, cwd)))
  const images = loadedReferences.map(reference => reference.url)
  if (family === '5.0' && background === 'transparent') {
    assertReferenceSupportsTransparency(loadedReferences[0])
  }

  let credential
  try {
    credential = await ctx.credentials.resolve(CREDENTIAL_REF)
  } catch (error) {
    throw new Error('读取火山方舟 API Key 失败：' + (error?.message ?? String(error)))
  }
  const apiKey = typeof credential?.value === 'string' ? credential.value.trim() : ''
  if (!apiKey) {
    throw new Error('未找到火山方舟 API Key。请为 DSH 配置名为 ARK_API_KEY 的凭据（可在 ~/.dsh/.credentials.yaml 的 refs 下添加，或在启动 DSH 前设置同名环境变量），然后重试 generate_image；不要把密钥发到对话里。')
  }
  const redactSecret = makeSecretRedactor(apiKey)

  const body = buildRequestBody({ model, prompt, images, size, outputFormat, background, watermark, maxImages })
  const timeoutMessage = '方舟生图请求超时（超过 ' + Math.round(requestTimeoutMs / 1000) + ' 秒）。请稍后重试，或降低 size / max_images。'
  const timeoutSignal = AbortSignal.timeout(requestTimeoutMs)
  const signal = exec.signal ? AbortSignal.any([exec.signal, timeoutSignal]) : timeoutSignal
  let response
  try {
    response = await request(API_URL, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
      maxBytes: maxResponseBytes,
    })
  } catch (error) {
    if (exec.signal?.aborted) throw abortReason(exec.signal)
    if (error?.code === 'ARK_IMAGE_RESPONSE_TOO_LARGE') throw new Error(redactSecret(error.message))
    if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError'
      || error?.cause?.name === 'TimeoutError' || error?.code === 'UND_ERR_HEADERS_TIMEOUT'
      || error?.code === 'UND_ERR_BODY_TIMEOUT') {
      throw new Error(timeoutMessage)
    }
    throw new Error('无法连接方舟生图服务：' + redactSecret(error?.message ?? String(error)))
  }

  let rawText
  try {
    rawText = await response.text()
  } catch (error) {
    if (exec.signal?.aborted) throw abortReason(exec.signal)
    if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error(timeoutMessage)
    }
    throw new Error('读取方舟生图响应失败：' + redactSecret(error?.message ?? String(error)))
  }
  let json
  try {
    json = rawText ? JSON.parse(rawText) : {}
  } catch {
    json = undefined
  }
  if (!response.ok) {
    const summary = responseErrorSummary(json, rawText)
    const label = redactSecret('HTTP ' + response.status + (summary.code ? '，' + summary.code : ''))
    throw new Error('方舟生图请求失败（' + label + '）：' + redactSecret(summary.message ?? '未知错误') + apiHint(response.status))
  }
  if (json === undefined || json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('方舟生图返回了无法解析的响应。')
  }
  const items = Array.isArray(json.data) ? json.data : []
  if (items.length === 0) {
    const summary = responseErrorSummary(json, rawText)
    throw new Error('方舟生图未返回图片：' + (summary.code ? '[' + redactSecret(summary.code) + '] ' : '') + redactSecret(summary.message ?? '响应中没有 data 字段'))
  }

  throwIfAborted(exec.signal)
  const outputDirAbs = path.resolve(cwd, outputDir)
  try {
    await mkdir(outputDirAbs, { recursive: true })
  } catch (error) {
    throw new Error('无法创建输出目录 ' + outputDirAbs + '：' + (error?.message ?? String(error)))
  }

  const fileStem = outputFileStem(model)
  const useIndex = items.length > 1 || maxImages > 1
  const savedImages = []
  const failed = []

  for (let index = 0; index < items.length; index++) {
    throwIfAborted(exec.signal)
    const item = items[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      failed.push({ index, message: '响应项为空或格式不正确' })
      continue
    }
    if (item.error) {
      const summary = normalizeError(item.error)
      failed.push({
        index,
        ...(summary.code ? { code: redactSecret(summary.code) } : {}),
        message: redactSecret(summary.message ?? '单张图片生成失败'),
      })
      continue
    }
    if (typeof item.b64_json !== 'string' || !item.b64_json.trim()) {
      failed.push({ index, message: '响应项缺少 b64_json 图片数据' })
      continue
    }
    try {
      const data = decodeBase64Image(item.b64_json)
      const mediaType = sniffOutputMediaType(data)
      if (!mediaType) throw new Error('返回的数据不是有效的 PNG 或 JPEG 图片')
      const format = mediaType === 'image/png' ? 'png' : 'jpeg'
      const extension = format === 'png' ? 'png' : 'jpg'
      const fileName = fileStem + (useIndex ? '-' + (index + 1) : '') + '.' + extension
      const filePath = path.join(outputDirAbs, fileName)
      throwIfAborted(exec.signal)
      try {
        await writeFile(filePath, data, { flag: 'wx' })
      } catch (error) {
        if (exec.signal?.aborted) throw abortReason(exec.signal)
        throw new Error('保存图片到 ' + filePath + ' 失败：' + (error?.message ?? String(error)))
      }
      throwIfAborted(exec.signal)
      const record = { path: filePath, name: fileName, mediaType, bytes: data.byteLength, originalBytes: data.byteLength }
      if (typeof item.size === 'string' && item.size.trim()) {
        record.size = item.size.trim()
        const parsed = parseImageSize(record.size)
        if (parsed) {
          record.originalWidth = parsed.width
          record.originalHeight = parsed.height
        }
      }
      if (typeof item.output_format === 'string') {
        const normalized = item.output_format.trim().toLowerCase() === 'jpg' ? 'jpeg' : item.output_format.trim().toLowerCase()
        if (normalized === 'png' || normalized === 'jpeg') record.outputFormat = normalized
      }
      if (item.background === 'transparent' || item.background === 'opaque') record.background = item.background
      try {
        throwIfAborted(exec.signal)
        const saved = await ctx.attachments.saveImage({ data, mediaType, name: fileName })
        const savedMediaType = saved?.mediaType
        if (typeof saved?.attachmentId === 'string'
          && PREVIEW_MEDIA_TYPES.includes(savedMediaType)
          && Number.isFinite(saved.width) && Number.isFinite(saved.height)
          && Number.isFinite(saved.bytes)) {
          record.attachmentId = saved.attachmentId
          record.mediaType = savedMediaType
          record.bytes = saved.bytes
          record.width = saved.width
          record.height = saved.height
          if (record.originalWidth === undefined && Number.isFinite(saved.originalDimensions?.width)
            && Number.isFinite(saved.originalDimensions?.height) && saved.originalDimensions.width > 0
            && saved.originalDimensions.height > 0) {
            record.originalWidth = saved.originalDimensions.width
            record.originalHeight = saved.originalDimensions.height
          }
        } else {
          record.previewError = '附件服务未返回完整的图片元数据'
        }
      } catch (error) {
        if (exec.signal?.aborted) throw abortReason(exec.signal)
        const message = String(error?.message ?? error).replace(/\s+/g, ' ').trim()
        record.previewError = message ? message.slice(0, 240) : '附件服务拒绝了该图片'
      }
      throwIfAborted(exec.signal)
      savedImages.push(record)
    } catch (error) {
      if (exec.signal?.aborted) throw abortReason(exec.signal)
      failed.push({ index, message: redactSecret(error?.message ?? error) })
    }
  }

  if (savedImages.length === 0) {
    const details = failed.map(entry => '#' + (entry.index + 1) + ' '
      + (entry.code ? '[' + entry.code + '] ' : '') + entry.message).join('；')
    throw new Error('方舟没有生成可用图片：' + (details || '响应为空'))
  }

  const value = {
    model: typeof json.model === 'string' && json.model.trim() ? json.model.trim() : model,
    images: savedImages,
    failed,
  }
  const usage = pickUsage(json.usage)
  if (usage !== undefined) value.usage = usage
  if (typeof json.created === 'number' && Number.isFinite(json.created)) value.created = Math.trunc(json.created)
  return value
}

export function renderToolResult(_args, value) {
  const model = value && typeof value.model === 'string' ? value.model : 'unknown'
  const images = Array.isArray(value?.images) ? value.images : []
  const failed = Array.isArray(value?.failed) ? value.failed : []
  const lines = [
    '已生成 ' + images.length + ' 张图片（' + model + '）'
      + (failed.length > 0 ? '，另有 ' + failed.length + ' 张失败' : '') + '。图片已保存到工作区：',
  ]
  for (const image of images) {
    const preview = Number.isFinite(image.width) && Number.isFinite(image.height)
      ? image.width + '×' + image.height
      : undefined
    let original
    if (Number.isFinite(image.originalWidth) && Number.isFinite(image.originalHeight)) {
      original = image.originalWidth + '×' + image.originalHeight
    } else if (typeof image.size === 'string' && image.size) {
      original = image.size
    }
    let dimensions = ''
    if (original) {
      dimensions = '，' + original
      if (preview && preview !== original) dimensions += '（会话预览 ' + preview + '）'
    } else if (preview) {
      dimensions = '，' + preview
    }
    lines.push('- ' + image.path + dimensions)
    if (typeof image.previewError === 'string' && image.previewError) lines.push('  预览不可用：' + image.previewError)
  }
  if (failed.length > 0) {
    lines.push('失败项：')
    for (const entry of failed) {
      lines.push('- #' + (Number.isFinite(entry.index) ? entry.index + 1 : '?')
        + (entry.code ? ' [' + entry.code + ']' : '') + ' ' + entry.message)
    }
  }
  const blocks = [{ type: 'text', text: lines.join('\n') }]
  for (const image of images) {
    const canShow = typeof image.attachmentId === 'string' && image.attachmentId
      && Number.isFinite(image.width) && Number.isFinite(image.height) && Number.isFinite(image.bytes)
      && PREVIEW_MEDIA_TYPES.includes(image.mediaType)
    if (!canShow) continue
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: image.attachmentId,
        mediaType: image.mediaType,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
        ...(typeof image.name === 'string' && image.name ? { name: image.name } : {}),
      },
    })
  }
  return blocks
}

function presentCall(args, getDefaultModel = () => DEFAULT_MODEL) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const configured = typeof getDefaultModel === 'function' ? getDefaultModel() : undefined
  const fallback = typeof configured === 'string' && configured.trim() ? configured.trim() : DEFAULT_MODEL
  const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : fallback
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  const references = Array.isArray(input.images) ? input.images.length : 0
  const family = modelFamily(model)
  const titleModel = family ? 'Seedream-' + family : model
  const rawInput = {
    ...(prompt ? { prompt: prompt.length > 160 ? prompt.slice(0, 160) + '…' : prompt } : {}),
    model,
    ...(references > 0 ? { references } : {}),
  }
  if (typeof input.size === 'string' && input.size.trim()) rawInput.size = input.size.trim()
  if (Number.isInteger(input.max_images) && input.max_images > 1) rawInput.max_images = input.max_images
  if (typeof input.output_format === 'string' && input.output_format) rawInput.output_format = input.output_format
  if (typeof input.background === 'string' && input.background) rawInput.background = input.background
  rawInput.watermark = input.watermark === true
  if (typeof input.output_dir === 'string' && input.output_dir.trim() && input.output_dir.trim() !== 'generated-images') {
    rawInput.output_dir = input.output_dir.trim()
  }
  return {
    card: 'generic',
    title: '生成图片 · ' + titleModel + (references > 0 ? '（' + references + ' 张参考图）' : ''),
    kind: 'other',
    rawInput,
  }
}

export function apply(ctx, config = {}, options = {}) {
  const request = typeof options?.request === 'function' ? options.request : httpsPostJson
  const requestTimeoutMs = Number.isFinite(options?.requestTimeoutMs) && options.requestTimeoutMs > 0
    ? options.requestTimeoutMs
    : REQUEST_TIMEOUT_MS
  const maxResponseBytes = Number.isFinite(options?.maxResponseBytes) && options.maxResponseBytes > 0
    ? Math.trunc(options.maxResponseBytes)
    : MAX_RESPONSE_BYTES
  const getDefaultModel = createDefaultModelGetter(config)
  const tool = {
    name: 'generate_image',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderToolResult,
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    presentCall: args => presentCall(args, getDefaultModel),
    async execute(args, exec) {
      return generate(ctx, args, exec, request, requestTimeoutMs, getDefaultModel, maxResponseBytes)
    },
  }
  ctx.effect(() => ctx.tools.register(tool))
}
