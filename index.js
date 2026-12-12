// index.js
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadContentFromMessage,
  downloadMediaMessage,
  getContentType,
    fetchLatestBaileysVersion,
  normalizeMessageContent
} from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'

const PREFIX = process.env.PREFIX || '.'
const AUTH_DIR = process.env.AUTH_DIR || './auth_info'
const DATA_DIR = './data'
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const STICKER_COMMANDS_FILE = path.join(DATA_DIR, 'sticker_commands.json')
const MAX_CACHE = 1000

const messageCache = new Map()
const messageCacheById = new Map()
const savedStatusKeys = new Set()
const activePresenceChats = new Set()
const contactNames = new Map()
fs.mkdirSync(DATA_DIR, { recursive: true })

let settings = {
  autoStatusView: true,
  saveViewedStatusToSelf: true,
  autoStatusLike: true,
  antiDelete: true,
  antiDeleteMode: 'p',
  alwaysOnline: true,
  autoTyping: false,
  autoRecording: false,
  autoViewOnce: true
}

try {
  if (fs.existsSync(SETTINGS_FILE)) {
    settings = {
      ...settings,
      ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    }
  }
} catch (error) {
  console.error('Settings error:', error.message)
}

// Force auto View Once ON (Operator requirement: no .vv command needed)
if (settings.autoViewOnce !== true) settings.autoViewOnce = true

const saveSettings = () =>
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))

let stickerCommands = {}
try {
  if (fs.existsSync(STICKER_COMMANDS_FILE)) {
    const stored = JSON.parse(fs.readFileSync(STICKER_COMMANDS_FILE, 'utf8'))
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      stickerCommands = stored
    }
  }
} catch (error) {
  console.error('Sticker commands load error:', error.message)
}

function saveStickerCommands() {
  fs.writeFileSync(STICKER_COMMANDS_FILE, JSON.stringify(stickerCommands, null, 2))
}

function getQuotedSticker(message) {
  const outer = unwrapMessage(message.message || {})
  const context =
    outer.extendedTextMessage?.contextInfo ||
    outer.imageMessage?.contextInfo ||
    outer.videoMessage?.contextInfo ||
    outer.audioMessage?.contextInfo ||
    outer.stickerMessage?.contextInfo
  const quoted = unwrapMessage(context?.quotedMessage || {})
  return quoted.stickerMessage || null
}

function getStickerHash(sticker) {
  if (!sticker?.fileSha256) return null
  return Buffer.from(sticker.fileSha256).toString('base64')
}

saveSettings()

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })

let onlineHeartbeat = null
let presenceHeartbeat = null

function unwrapMessage(message) {
  let current = message
  while (current) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message
    else break
  }
  return current
}

function getText(message) {
  const m = unwrapMessage(message.message || {})
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim()
}

function cacheMessage(message) {
  if (!message?.key?.id || !message.message) return
  const id = String(message.key.id)
  const key = `${message.key.remoteJid}:${id}`
  messageCache.set(key, message)
  messageCacheById.set(id, message)
  const isViewOnce = !!(
    findViewOnceMedia(message.message) || hasViewOnceWrapper(message.message)
  )
  console.log('📥 MESSAGE CACHED:', key, isViewOnce ? '[VIEW-ONCE]' : '')

  if (messageCache.size > MAX_CACHE) {
    let removed = false
    for (const [k, v] of messageCache) {
      if (k === key) continue
      const vo = !!(findViewOnceMedia(v?.message) || hasViewOnceWrapper(v?.message))
      if (!vo) {
        messageCache.delete(k)
        if (v?.key?.id) messageCacheById.delete(String(v.key.id))
        removed = true
        break
      }
    }
    if (!removed) {
      const oldestKey = messageCache.keys().next().value
      const oldest = messageCache.get(oldestKey)
      messageCache.delete(oldestKey)
      if (oldest?.key?.id) messageCacheById.delete(String(oldest.key.id))
    }
  }
}

function getCachedMessage(key) {
  if (!key?.id) return null
  const id = String(key.id)
  const exactKey = `${key.remoteJid}:${id}`
  const exact = messageCache.get(exactKey)
  if (exact?.message) return exact
  const byId = messageCacheById.get(id)
  if (byId?.message) return byId
  for (const cached of messageCache.values()) {
    if (cached?.key?.id === id && cached?.message) return cached
  }
  return null
}

function getSelfJid(sock) {
  const raw = sock.user?.id || ''
  const number = raw.split(':')[0]
  return number ? `${number}@s.whatsapp.net` : null
}

async function sendToSelf(sock, content, quotedMessage = null) {
  const jid = getSelfJid(sock)
  if (!jid) {
    console.log('❌ Self JID not available')
    return
  }
  await sock.sendMessage(
    jid,
    content,
    quotedMessage ? { quoted: quotedMessage } : {}
  )
}

async function sendAntiDelete(sock, protocolMessage) {
  const key = protocolMessage?.key
  if (!key?.id || !key.remoteJid || !settings.antiDelete) return
  const isGroup = key.remoteJid.endsWith('@g.us')
  if (settings.antiDeleteMode === 'p' && isGroup) return
  if (settings.antiDeleteMode === 'g' && !isGroup) return

  const cached = getCachedMessage(key)
  if (!cached?.message) return

  const body = unwrapMessage(cached.message)
  const type = getContentType(body)
  const sender =
    key.participant ||
    cached.key?.participant ||
    cached.key?.remoteJid ||
    key.remoteJid
  const label = `🗑️ Deleted message\nFrom: @${sender.split('@')[0]}`

  try {
    if (type === 'conversation' || type === 'extendedTextMessage') {
      const text = body.conversation || body.extendedTextMessage?.text || ''
      await sendToSelf(sock, { text: `${label}\n\n${text}`, mentions: [sender] })
    } else if (type && body[type]) {
      const media = body[type]
      const stream = await downloadContentFromMessage(media, type.replace('Message', '').toLowerCase())
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      const buffer = Buffer.concat(chunks)
      const caption = `${label}${media.caption ? `\n\n${media.caption}` : ''}`
      if (type === 'imageMessage') await sendToSelf(sock, { image: buffer, caption, mentions: [sender] })
      else if (type === 'videoMessage') await sendToSelf(sock, { video: buffer, caption, mentions: [sender] })
      else if (type === 'audioMessage') await sendToSelf(sock, { audio: buffer, mimetype: media.mimetype || 'audio/mpeg', ptt: !!media.ptt })
      else if (type === 'stickerMessage') await sendToSelf(sock, { sticker: buffer })
      else await sendToSelf(sock, { text: `${label}\nMedia type: ${type}` })
    }
    console.log('✅ DELETED MESSAGE SENT TO MESSAGE YOURSELF')
  } catch (error) {
    console.error('❌ ANTI DELETE RESTORE ERROR:', error)
  }
}

const MAX_RECOVERED_MEDIA_ENTRIES = 50
const MAX_RECOVERED_MEDIA_BYTES = 64 * 1024 * 1024
const recoveredMediaCache = new Map()
let recoveredMediaBytes = 0

function recoveredMediaKey(key) {
  return key?.remoteJid && key?.id ? `${key.remoteJid}:${key.id}` : ''
}

function getCachedRecoveredMedia(key) {
  const cacheKey = recoveredMediaKey(key)
  const entry = cacheKey && recoveredMediaCache.get(cacheKey)
  if (!entry) return null
  recoveredMediaCache.delete(cacheKey)
  recoveredMediaCache.set(cacheKey, entry)
  return entry.result
}

function rememberRecoveredMedia(key, result) {
  const cacheKey = recoveredMediaKey(key)
  const buffer = result?.buffer
  if (!cacheKey || !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_RECOVERED_MEDIA_BYTES) return
  const previous = recoveredMediaCache.get(cacheKey)
  if (previous) {
    recoveredMediaBytes -= previous.size
    recoveredMediaCache.delete(cacheKey)
  }
  recoveredMediaCache.set(cacheKey, { result, size: buffer.length })
  recoveredMediaBytes += buffer.length
  while (recoveredMediaCache.size > MAX_RECOVERED_MEDIA_ENTRIES || recoveredMediaBytes > MAX_RECOVERED_MEDIA_BYTES) {
    const oldestKey = recoveredMediaCache.keys().next().value
    const oldest = recoveredMediaCache.get(oldestKey)
    if (!oldest) break
    recoveredMediaBytes -= oldest.size
    recoveredMediaCache.delete(oldestKey)
  }
}

function hasViewOnceWrapper(message) {
  let current = message
  for (let depth = 0; current && depth < 12; depth += 1) {
    if (
      current.viewOnceMessage ||
      current.viewOnceMessageV2 ||
      current.viewOnceMessageV2Extension ||
      Object.keys(current).some(k => /viewOnceMessage/i.test(k))
    ) return true
    current =
      current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message ||
      null
  }
  return false
}

function findViewOnceMedia(content) {
  const visited = new Set()
  function search(node, insideViewOnce = false, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 15) return null
    if (visited.has(node)) return null
    visited.add(node)
    const wrappers = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
    for (const wrapper of wrappers) {
      if (node[wrapper]?.message) {
        const result = search(node[wrapper].message, true, depth + 1)
        if (result) return result
      }
    }
    if (node.ephemeralMessage?.message) {
      const result = search(node.ephemeralMessage.message, insideViewOnce, depth + 1)
      if (result) return result
    }
    if (node.documentWithCaptionMessage?.message) {
      const result = search(node.documentWithCaptionMessage.message, insideViewOnce, depth + 1)
      if (result) return result
    }
    for (const type of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage']) {
      const media = node[type]
      if (media && typeof media === 'object' && (insideViewOnce || media.viewOnce === true)) {
        console.log('🔐 VIEW ONCE MEDIA DETECTED:', type)
        return { type, media }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'message' && value && typeof value === 'object') {
        const result = search(value, insideViewOnce, depth + 1)
        if (result) return result
      }
    }
    return null
  }
  return search(content)
}

function getQuotedContext(message) {
  const queue = [message?.message || {}]
  const seen = new Set()
  const contextTypes = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']
  while (queue.length) {
    const node = queue.shift()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    for (const type of contextTypes) {
      const context = node[type]?.contextInfo
      if (context?.stanzaId || context?.quotedMessage) return context
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        if (value.message && typeof value.message === 'object') queue.push(value.message)
        else queue.push(value)
      }
    }
  }
  return null
}

function buildVvDebugReport(sock, message) {
  const context = getQuotedContext(message)
  const quoted = context?.quotedMessage || null
  const quotedKey = getQuotedKey(sock, message, context)
  const cached = quotedKey ? getCachedMessage(quotedKey) : null
  const found = quoted ? findViewOnceMedia(quoted) : null
  return [
    '🔎 VV DEBUG REPORT',
    `Reply context: ${context ? 'FOUND' : 'NOT FOUND'}`,
    `Quoted stanza ID: ${context?.stanzaId || 'missing'}`,
    `Quoted payload: ${quoted ? 'present' : 'missing'}`,
    `Message cache: ${cached ? 'FOUND' : 'NOT FOUND'}`,
    `Quoted wrapper detected: ${quoted ? (hasViewOnceWrapper(quoted) ? 'yes' : 'no') : 'n/a'}`,
    `Quoted media structure: ${found?.type || 'not identified'}`,
    '',
    'This report checks message structure only; it does not extract restricted View Once media.'
  ].join('\n')
}

function normalizeJidLocal(jid) {
  if (!jid) return ''
  return String(jid).replace(/:\d+@/, '@').split('@')[0] + '@' + String(jid).split('@')[1]
}

function getQuotedKey(sock, message, context) {
  if (!context?.stanzaId || !context?.quotedMessage) return null
  const participant = context.participant || ''
  const selfIds = [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(id => normalizeJidLocal(id))
  const participantNorm = participant ? normalizeJidLocal(participant) : ''
  const key = {
    remoteJid: String(message.key?.remoteJid || ''),
    id: String(context.stanzaId),
    fromMe: Boolean(participantNorm && selfIds.includes(participantNorm))
  }
  if (participant) key.participant = participant
  return key
}

function mediaHasDownloadKeys(media) {
  if (!media || typeof media !== 'object') return false
  return Boolean(media.url || media.directPath || media.mediaKey || media.fileEncSha256 || media.fileSha256)
}

async function downloadViewOnceBuffer(sock, key, quoted, media, type) {
  let messageForDownload = quoted
  if (key && typeof sock.updateMediaMessage === 'function') {
    try {
      const refreshed = await sock.updateMediaMessage({ key, message: quoted, messageTimestamp: Date.now() })
      if (refreshed?.message) messageForDownload = refreshed.message
    } catch {}
  }
  if (key && typeof downloadMediaMessage === 'function') {
    try {
      const buffer = await downloadMediaMessage(
        { key, message: messageForDownload, messageTimestamp: Date.now() },
        'buffer',
        {},
        { reuploadRequest: sock.updateMediaMessage }
      )
      if (Buffer.isBuffer(buffer) && buffer.length) return buffer
    } catch {}
  }
  const foundAgain = findViewOnceMedia(messageForDownload)
  const mediaToUse = foundAgain?.media || media
  const typeToUse = foundAgain?.type || type
  if (!mediaHasDownloadKeys(mediaToUse)) throw new Error('No valid media URL or directPath present in message')
  const stream = await downloadContentFromMessage(mediaToUse, typeToUse.replace('Message', '').toLowerCase())
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function recoverQuotedViewOnce(sock, message) {
  const context = getQuotedContext(message)
  const quotedStub = context?.quotedMessage
  if (!quotedStub) return { error: `View Once par reply karke ${PREFIX}vv ya ${PREFIX}vv2 bhejein.` }

  const key = getQuotedKey(sock, message, context)
  const recoveredCached = key && getCachedRecoveredMedia(key)
  if (recoveredCached) return recoveredCached

  let fullQuoted = quotedStub
  if (key) {
    const cachedMsg = getCachedMessage(key)
    if (cachedMsg?.message) fullQuoted = cachedMsg.message
  }

  if (!hasViewOnceWrapper(fullQuoted) && !findViewOnceMedia(fullQuoted)) {
    if (!hasViewOnceWrapper(quotedStub) && !findViewOnceMedia(quotedStub)) {
      return { error: '❌ Quoted message View Once media nahi hai.' }
    }
  }

  let found = findViewOnceMedia(fullQuoted) || findViewOnceMedia(quotedStub)
  if (!found) return { error: '❌ Is View Once message mein supported media nahi mila.' }

  let { type, media } = found

  if (!mediaHasDownloadKeys(media)) {
    const stubFound = findViewOnceMedia(quotedStub)
    if (stubFound && mediaHasDownloadKeys(stubFound.media)) {
      type = stubFound.type
      media = stubFound.media
      fullQuoted = quotedStub
    }
  }

  if (!mediaHasDownloadKeys(media)) {
    return { error: '❌ View Once media keys missing hain. Bot ko message aate hi receive karna chahiye.' }
  }

  try {
    const buffer = await downloadViewOnceBuffer(sock, key, fullQuoted, media, type)
    if (!Buffer.isBuffer(buffer) || !buffer.length) return { error: '❌ WhatsApp ne View Once media data return nahi kiya.' }
    const result = { type, media, buffer }
    if (key) rememberRecoveredMedia(key, result)
    return result
  } catch (error) {
    return { error: `❌ View Once media download nahi ho saka. (${String(error?.message || error).slice(0, 160)})` }
  }
}

function buildViewOnceCaption(media) {
  const original = String(media?.caption || '').trim().slice(0, 750)
  const lines = ['*Media extracted from View Once ✅*', '*FROM PROFESSOR 🚩*']
  if (original) lines.splice(1, 0, original)
  return lines.join('\n\n')
}

async function sendRecoveredViewOnce(sock, targetJid, result, quotedMessage = null) {
  const { type, media, buffer } = result
  const caption = buildViewOnceCaption(media)
  const opts = quotedMessage ? { quoted: quotedMessage } : {}
  if (type === 'imageMessage') {
    await sock.sendMessage(targetJid, { image: buffer, caption, mimetype: media.mimetype || 'image/jpeg' }, opts)
  } else if (type === 'videoMessage') {
    await sock.sendMessage(targetJid, { video: buffer, caption, mimetype: media.mimetype || 'video/mp4' }, opts)
  } else if (type === 'audioMessage') {
    await sock.sendMessage(targetJid, { audio: buffer, mimetype: media.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.ptt }, opts)
    await sock.sendMessage(targetJid, { text: caption }, opts)
  } else if (type === 'documentMessage') {
    await sock.sendMessage(targetJid, { document: buffer, mimetype: media.mimetype || 'application/octet-stream', fileName: String(media.fileName || 'view-once').slice(0, 180), caption }, opts)
  } else {
    throw new Error('Unsupported media type: ' + type)
  }
}

async function handleQuotedViewOnce(sock, message) {
  const result = await recoverQuotedViewOnce(sock, message)
  if (result.error) {
    await sock.sendMessage(message.key.remoteJid, { text: result.error }, { quoted: message })
    return
  }
  try {
    await sendRecoveredViewOnce(sock, message.key.remoteJid, result, message)
  } catch {
    await sock.sendMessage(message.key.remoteJid, { text: '❌ Media recover ho gaya lekin send nahi ho saka.' }, { quoted: message })
  }
}

async function handleQuotedViewOnceToSelf(sock, message) {
  const result = await recoverQuotedViewOnce(sock, message)
  if (result.error) {
    await sock.sendMessage(message.key.remoteJid, { text: result.error }, { quoted: message })
    return
  }
  const selfJid = getSelfJid(sock)
  if (!selfJid) {
    await sock.sendMessage(message.key.remoteJid, { text: '❌ Self JID resolve nahi ho saka.' }, { quoted: message })
    return
  }
  try {
    await sendRecoveredViewOnce(sock, selfJid, result)
    await sock.sendMessage(message.key.remoteJid, { text: '✅ View Once media aapke Message Yourself mein bhej di gayi hai.' }, { quoted: message })
  } catch {
    await sock.sendMessage(message.key.remoteJid, { text: '❌ Media recover hui lekin self chat mein send nahi ho saki.' }, { quoted: message })
  }
}

async function handleSticker(sock, message) {
  const body = unwrapMessage(message.message || {})
  const context =
    body.extendedTextMessage?.contextInfo ||
    body.imageMessage?.contextInfo ||
    body.videoMessage?.contextInfo ||
    body.stickerMessage?.contextInfo
  const quoted = unwrapMessage(context?.quotedMessage || {})
  const source = quoted.imageMessage
    ? { type: 'imageMessage', media: quoted.imageMessage }
    : body.imageMessage
      ? { type: 'imageMessage', media: body.imageMessage }
      : null
  if (!source) {
    await sock.sendMessage(message.key.remoteJid, { text: 'Photo par reply karke .sticker likhein.' }, { quoted: message })
    return
  }
  try {
    let sharpModule
    try { sharpModule = await import('sharp') }
    catch {
      await sock.sendMessage(message.key.remoteJid, { text: 'Sticker ke liye sharp install karein: npm install sharp' }, { quoted: message })
      return
    }
    const stream = await downloadContentFromMessage(source.media, 'image')
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)
    if (!buffer.length) throw new Error('Image download empty hai')
    const sharp = sharpModule.default || sharpModule
    const stickerBuffer = await sharp(buffer)
      .rotate()
      .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp({ quality: 82 })
      .toBuffer()
    await sock.sendMessage(message.key.remoteJid, { sticker: stickerBuffer }, { quoted: message })
  } catch (error) {
    console.error('STICKER CREATE FAILED:', error)
    await sock.sendMessage(message.key.remoteJid, { text: '❌ Sticker nahi ban saka.' }, { quoted: message })
  }
}

async function saveIncomingViewOnceToSelf(sock, message) {
  if (!settings.autoViewOnce || message.key?.fromMe) return false
  const found = findViewOnceMedia(message.message || {})
  if (!found) return false
  const { type, media } = found

  try {
    const buffer = await downloadViewOnceBuffer(sock, message.key, message.message, media, type)
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Downloaded media is empty')

    const senderJid = message.key?.participant || message.key?.remoteJid || ''
    const senderName = message.pushName || senderJid.split('@')[0] || 'Unknown contact'
    const originalCaption = String(media?.caption || '').trim()
    const caption = originalCaption
      ? `🔐 View Once from ${senderName}\n\n${originalCaption}`
      : `🔐 View Once received from ${senderName}`

    if (type === 'imageMessage') await sendToSelf(sock, { image: buffer, caption, mimetype: media.mimetype || 'image/jpeg' })
    else if (type === 'videoMessage') await sendToSelf(sock, { video: buffer, caption, mimetype: media.mimetype || 'video/mp4' })
    else if (type === 'audioMessage') {
      await sendToSelf(sock, { audio: buffer, mimetype: media.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.ptt })
      await sendToSelf(sock, { text: caption })
    } else if (type === 'documentMessage') {
      await sendToSelf(sock, { document: buffer, mimetype: media.mimetype || 'application/octet-stream', fileName: String(media.fileName || 'view-once').slice(0, 180), caption })
    } else return false

    if (message.key?.id) rememberRecoveredMedia(message.key, { type, media, buffer })
    console.log('✅ VIEW ONCE SAVED TO MESSAGE YOURSELF')
    return true
  } catch (error) {
    console.error('❌ VIEW ONCE AUTO-SAVE FAILED:', error.message)
    return false
  }
}

async function saveStatusToSelf(sock, message) {
  try {
    const body = unwrapMessage(message.message || {})
    const type = getContentType(body)
    const senderJid = message.key?.participantAlt || message.key?.participant || ''
    let senderNumber = ''
    if (senderJid.endsWith('@s.whatsapp.net')) {
      senderNumber = senderJid.split('@')[0].split(':')[0]
    } else if (senderJid.endsWith('@lid')) {
      try {
        const pnJid = await sock.signalRepository?.lidMapping?.getPNForLID(senderJid)
        if (pnJid?.endsWith('@s.whatsapp.net')) senderNumber = pnJid.split('@')[0].split(':')[0]
      } catch {}
    }
    const phoneJid = senderNumber ? `${senderNumber}@s.whatsapp.net` : ''
    const senderName =
      contactNames.get(senderJid) ||
      (phoneJid ? contactNames.get(phoneJid) : '') ||
      message.pushName ||
      'Unknown Contact'
    const caption = senderNumber
      ? `📲 Status from ${senderName} (+${senderNumber})`
      : `📲 Status from ${senderName} (Number unavailable)`

    if (type === 'imageMessage') {
      const stream = await downloadContentFromMessage(body.imageMessage, 'image')
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      await sendToSelf(sock, { image: Buffer.concat(chunks), caption }, message)
    } else if (type === 'videoMessage') {
      const stream = await downloadContentFromMessage(body.videoMessage, 'video')
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      await sendToSelf(sock, { video: Buffer.concat(chunks), caption }, message)
    } else if (type === 'extendedTextMessage' || type === 'conversation') {
      const text = body.conversation || body.extendedTextMessage?.text || ''
      await sendToSelf(sock, { text: `${caption}\n${text}` }, message)
    }
  } catch (error) {
    console.error('STATUS SAVE FAILED:', error)
  }
}

async function likeStatus(sock, message) {
  try {
    const participant = message.key?.participantAlt || message.key?.participant
    if (!participant) return
    await sock.sendMessage('status@broadcast', {
      react: { text: '🤍', key: message.key }
    }, { statusJidList: [participant] })
  } catch (error) {
    console.error('❌ STATUS LIKE FAILED:', error)
  }
}

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version, isLatest } = await fetchLatestBaileysVersion()
  console.log('🌐 WhatsApp Web version:', version.join('.'), '| Latest:', isLatest)

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async key => {
      const cached = getCachedMessage(key)
      return cached?.message || undefined
    }
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('contacts.upsert', contacts => {
    for (const contact of contacts) {
      if (contact.id && (contact.name || contact.notify)) {
        contactNames.set(contact.id, contact.name || contact.notify)
      }
    }
  })
  sock.ev.on('contacts.update', contacts => {
    for (const contact of contacts) {
      if (contact.id && (contact.name || contact.notify)) {
        contactNames.set(contact.id, contact.name || contact.notify)
      }
    }
  })

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered) {
      try {
        const qrCode = QRCode.create(qr, { errorCorrectionLevel: 'M' })
        const size = qrCode.modules.size
        const quiet = 4
        const total = size + quiet * 2
        const navy = [24, 39, 77]
        const white = [255, 255, 255]
        const fg = c => `\x1b[38;2;${c.join(';')}m`
        const bg = c => `\x1b[48;2;${c.join(';')}m`
        const reset = '\x1b[0m'
        const moduleAt = (x, y) =>
          x >= quiet && y >= quiet && x < quiet + size && y < quiet + size &&
          qrCode.modules.data[(y - quiet) * size + (x - quiet)] === 1
        const rows = []
        for (let y = 0; y < total; y += 2) {
          let row = '│'
          for (let x = 0; x < total; x++) {
            const top = moduleAt(x, y) ? navy : white
            const bottom = y + 1 < total && moduleAt(x, y + 1) ? navy : white
            row += `${fg(top)}${bg(bottom)}▀${reset}`
          }
          row += '│'
          rows.push(row)
        }
        console.log('\n📱 PROFESSOR BOT - SCAN QR CODE\n')
        console.log(`╭${'─'.repeat(total)}╮`)
        console.log(rows.join('\n'))
        console.log(`╰${'─'.repeat(total)}╯`)
        console.log('\nWhatsApp → Linked Devices → Link a Device\n')
      } catch (error) {
        console.error('QR GENERATION FAILED:', error.message)
      }
    }

    if (connection === 'open') {
      console.log('✅ PROFESSOR BOT CONNECTED')
      if (onlineHeartbeat) clearInterval(onlineHeartbeat)
      onlineHeartbeat = setInterval(() => {
        if (settings.alwaysOnline) sock.sendPresenceUpdate('available').catch(() => {})
      }, 25000)
      if (settings.alwaysOnline) sock.sendPresenceUpdate('available').catch(() => {})
      if (presenceHeartbeat) clearInterval(presenceHeartbeat)
      presenceHeartbeat = setInterval(() => {
        const presence = settings.autoTyping ? 'composing' : settings.autoRecording ? 'recording' : null
        if (!presence) return
        for (const jid of activePresenceChats) sock.sendPresenceUpdate(presence, jid).catch(() => {})
      }, 20000)
    }

    if (connection === 'close') {
      const error = lastDisconnect?.error
      const code = error?.output?.statusCode
      console.log('❌ WHATSAPP CONNECTION CLOSED', code, error?.message || '')
      if (code === DisconnectReason.loggedOut) return
      setTimeout(() => connect().catch(e => console.error('Reconnect failed:', e)), 5000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
    for (const message of messages) {
      if (!message) continue
      const chat = message.key?.remoteJid

      if (chat === 'status@broadcast') {
        const participant = message.key?.participantAlt || message.key?.participant || ''
        const statusId = `${participant}:${message.key?.id || ''}`
        if (!message.message || message.key?.fromMe || !message.key?.id) continue
        if (savedStatusKeys.has(statusId)) continue
        savedStatusKeys.add(statusId)
        if (savedStatusKeys.size > 500) savedStatusKeys.delete(savedStatusKeys.values().next().value)
        if (settings.autoStatusView) {
          if (settings.autoStatusLike) await likeStatus(sock, message)
          try { await sock.readMessages([message.key]) } catch {}
        }
        if (settings.saveViewedStatusToSelf) await saveStatusToSelf(sock, message)
        continue
      }

      if (!message.message) {
        if (!message.key?.fromMe && message.key) {
          try { await sock.readMessages([message.key]) } catch {}
        }
        continue
      }

      const unwrapped = unwrapMessage(message.message)
      const protocol = unwrapped?.protocolMessage
      if (protocol?.type === 0) {
        await sendAntiDelete(sock, protocol)
        continue
      }

      cacheMessage(message)

      const normalizedMsg = normalizeMessageContent(message.message)
const incomingVO = normalizedMsg
  ? findViewOnceMedia(normalizedMsg)
  : findViewOnceMedia(message.message)
      if (!message.key?.fromMe && incomingVO) {
        if (settings.autoViewOnce) {
          await saveIncomingViewOnceToSelf(sock, message)
        } else {
          try {
            const buffer = await downloadViewOnceBuffer(sock, message.key, message.message, incomingVO.media, incomingVO.type)
            if (Buffer.isBuffer(buffer) && buffer.length) {
              rememberRecoveredMedia(message.key, { type: incomingVO.type, media: incomingVO.media, buffer })
            }
          } catch {}
        }
      }

      if (type === 'notify' && !message.key.fromMe && chat && chat !== 'status@broadcast') {
        activePresenceChats.add(chat)
        const presence = settings.autoTyping ? 'composing' : settings.autoRecording ? 'recording' : null
        if (presence) sock.sendPresenceUpdate(presence, chat).catch(() => {})
      }

      if (!['notify', 'append'].includes(type) || !message.key.fromMe) continue

      let text = getText(message)
      if (!text.startsWith(PREFIX)) {
        const outgoingBody = unwrapMessage(message.message || {})
        const stickerHash = getStickerHash(outgoingBody.stickerMessage)
        const savedCommand = stickerHash ? stickerCommands[stickerHash] : null
        if (!savedCommand) continue
        text = `${PREFIX}${savedCommand}`
      }

      const [command, ...args] = text.slice(PREFIX.length).trim().split(/\s+/)
      const cmd = (command || '').toLowerCase()
      const value = (args[0] || '').toLowerCase()

      if (cmd === 'vvdebug') {
        await sock.sendMessage(chat, { text: buildVvDebugReport(sock, message) }, { quoted: message })
      } else if (cmd === 'vv') {
        await handleQuotedViewOnce(sock, message)
      } else if (cmd === 'vv2') {
        await handleQuotedViewOnceToSelf(sock, message)
      } else if (cmd === 'autovv') {
        if (value === 'on') settings.autoViewOnce = true
        else if (value === 'off') settings.autoViewOnce = false
        else {
          await sock.sendMessage(chat, { text: `Auto View Once: ${settings.autoViewOnce ? 'ON' : 'OFF'}\nUse: ${PREFIX}autovv on/off` }, { quoted: message })
          continue
        }
        saveSettings()
        await sock.sendMessage(chat, { text: `✅ Auto View Once: ${settings.autoViewOnce ? 'ON' : 'OFF'}` }, { quoted: message })
      } else if (cmd === 'sticker') {
        await handleSticker(sock, message)
      } else if (cmd === 'setcmd') {
        const sticker = getQuotedSticker(message)
        const hash = getStickerHash(sticker)
        let savedCommand = args.join(' ').trim()
        if (savedCommand.startsWith(PREFIX)) savedCommand = savedCommand.slice(PREFIX.length).trim()
        if (!hash || !savedCommand) {
          await sock.sendMessage(chat, { text: 'Sticker par reply karke .setcmd status likhein.' }, { quoted: message })
          continue
        }
        stickerCommands[hash] = savedCommand
        saveStickerCommands()
        await sock.sendMessage(chat, { text: `✅ Sticker command save ho gayi: ${PREFIX}${savedCommand}` }, { quoted: message })
      } else if (cmd === 'delcmd') {
        const sticker = getQuotedSticker(message)
        const hash = getStickerHash(sticker)
        if (!hash || !stickerCommands[hash]) {
          await sock.sendMessage(chat, { text: 'Sticker par reply karke .delcmd likhein.' }, { quoted: message })
          continue
        }
        delete stickerCommands[hash]
        saveStickerCommands()
        await sock.sendMessage(chat, { text: '✅ Sticker command delete ho gayi.' }, { quoted: message })
      } else if (cmd === 'status') {
        if (value === 'on') {
          settings.autoStatusView = true
          settings.saveViewedStatusToSelf = true
          settings.autoStatusLike = true
        } else if (value === 'off') {
          settings.autoStatusView = false
          settings.saveViewedStatusToSelf = false
          settings.autoStatusLike = false
        } else {
          await sock.sendMessage(chat, { text: `Status Auto View: ${settings.autoStatusView ? 'ON' : 'OFF'}\nAuto Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}\nSave: ${settings.saveViewedStatusToSelf ? 'ON' : 'OFF'}\nUse .status on/off` }, { quoted: message })
          continue
        }
        saveSettings()
        await sock.sendMessage(chat, { text: `✅ Status Auto View: ${settings.autoStatusView ? 'ON' : 'OFF'}\n✅ Auto Like: ${settings.autoStatusLike ? 'ON' : 'OFF'}\n✅ Save: ${settings.saveViewedStatusToSelf ? 'ON' : 'OFF'}` }, { quoted: message })
      } else if (cmd === 'dlt' || cmd === 'delete') {
        if (value === 'p' || value === 'g') {
          settings.antiDelete = true
          settings.antiDeleteMode = value
        } else if (value === 'off') {
          settings.antiDelete = false
        } else {
          await sock.sendMessage(chat, { text: 'Use:\n.dlt p\n.dlt g\n.dlt off' }, { quoted: message })
          continue
        }
        saveSettings()
        await sock.sendMessage(chat, { text: `✅ Anti Delete ${settings.antiDelete ? 'ON (' + settings.antiDeleteMode + ')' : 'OFF'}` }, { quoted: message })
      } else if (cmd === 'online') {
        settings.alwaysOnline = value !== 'off'
        saveSettings()
        await sock.sendPresenceUpdate(settings.alwaysOnline ? 'available' : 'unavailable').catch(() => {})
        await sock.sendMessage(chat, { text: `Always Online ${settings.alwaysOnline ? 'ON' : 'OFF'}` }, { quoted: message })
      } else if (cmd === 'typing') {
        settings.autoTyping = value !== 'off'
        saveSettings()
        await sock.sendMessage(chat, { text: `Auto Typing ${settings.autoTyping ? 'ON' : 'OFF'}` }, { quoted: message })
      } else if (cmd === 'recording') {
        settings.autoRecording = value !== 'off'
        saveSettings()
        await sock.sendMessage(chat, { text: `Auto Recording ${settings.autoRecording ? 'ON' : 'OFF'}` }, { quoted: message })
      }
    }
  })

  sock.ev.on('messages.update', async updates => {
    if (!settings.antiDelete) return
    for (const item of updates) {
      const updateMessage = unwrapMessage(item.update?.message || {})
      const protocol = updateMessage?.protocolMessage
      if (protocol?.type === 0) await sendAntiDelete(sock, protocol)
    }
  })
}

connect().catch(error => {
  console.error('Fatal startup error:', error)
  process.exitCode = 1
})
