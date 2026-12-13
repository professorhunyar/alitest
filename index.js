import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadContentFromMessage,
  downloadMediaMessage,
  getContentType,
  fetchLatestBaileysVersion,
  normalizeMessageContent
} from '@qadeer-xtech/stablebail'
import pino from 'pino'
import QRCode from 'qrcode'
import fs from 'node:fs'
import path from 'node:path'

const AUTH_DIR = './auth_info'
const DATA_DIR = './data'
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const PREFIX = '.'

fs.mkdirSync(DATA_DIR, { recursive: true })

let settings = { autoViewOnce: true, autoMedia: true }
try {
  if (fs.existsSync(SETTINGS_FILE)) {
    settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }
  }
} catch {}
if (settings.autoViewOnce !== true) settings.autoViewOnce = true
const saveSettings = () => fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))
saveSettings()

const logger = pino({ level: 'silent' })
const messageCache = new Map()

function getSelfJid(sock) {
  const raw = sock.user?.id || ''
  const number = raw.split(':')[0]
  return number ? `${number}@s.whatsapp.net` : null
}

async function sendToSelf(sock, content) {
  const jid = getSelfJid(sock)
  if (!jid) {
    console.log('❌ self jid missing')
    return
  }
  await sock.sendMessage(jid, content)
}

function cacheMessage(msg) {
  if (!msg?.key?.id || !msg.message) return
  messageCache.set(msg.key.id, msg.message)
  if (messageCache.size > 1000) {
    const first = messageCache.keys().next().value
    messageCache.delete(first)
  }
}

// Har jagah se image/video/audio/document dhoondho — chahe normal ho ya VV wrapper ke andar
function findAllMedia(node, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return out
  for (const type of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage']) {
    const m = node[type]
    if (m && typeof m === 'object' && !out.find(x => x.media === m)) {
      out.push({ type, media: m })
    }
  }
  for (const k of Object.keys(node)) {
    const v = node[k]
    if (v && typeof v === 'object') findAllMedia(v, out, depth + 1)
  }
  return out
}

function hasDownloadKeys(media) {
  if (!media || typeof media !== 'object') return false
  return Boolean(media.url || media.directPath || media.mediaKey || media.fileEncSha256 || media.fileSha256)
}

async function downloadMedia(sock, key, msg, media, type) {
  let msgForDl = msg
  if (key && sock.updateMediaMessage) {
    try {
      const r = await sock.updateMediaMessage({ key, message: msg, messageTimestamp: Date.now() })
      if (r?.message) msgForDl = r.message
    } catch {}
  }
  if (key) {
    try {
      const buf = await downloadMediaMessage(
        { key, message: msgForDl, messageTimestamp: Date.now() },
        'buffer',
        {},
        { reuploadRequest: sock.updateMediaMessage }
      )
      if (Buffer.isBuffer(buf) && buf.length) return buf
    } catch {}
  }
  const all = findAllMedia(msgForDl)
  const fresh = all.find(x => x.type === type && hasDownloadKeys(x.media)) || all.find(x => hasDownloadKeys(x.media))
  const m = fresh?.media || media
  if (!hasDownloadKeys(m)) throw new Error('no media keys')
  const stream = await downloadContentFromMessage(m, type.replace('Message', '').toLowerCase())
  const chunks = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

async function handleIncomingMedia(sock, msg) {
  if (msg.key?.fromMe) return
  if (msg.key?.remoteJid === 'status@broadcast') return

  const all = findAllMedia(msg.message)
  if (!all.length) return

  const sender = msg.key?.participant || msg.key?.remoteJid || ''
  const senderName = msg.pushName || sender.split('@')[0]

  for (const { type, media } of all) {
    if (!hasDownloadKeys(media)) {
      console.log('⚠️ no keys for', type, '— stub bheja gaya hai')
      continue
    }
    try {
      console.log('📥 media found:', type, 'from', senderName)
      const buffer = await downloadMedia(sock, msg.key, msg.message, media, type)
      if (!buffer?.length) throw new Error('empty buffer')

      const caption = `📥 from ${senderName}${media.caption ? `\n\n${media.caption}` : ''}`
      if (type === 'imageMessage') {
        await sendToSelf(sock, { image: buffer, caption })
      } else if (type === 'videoMessage') {
        await sendToSelf(sock, { video: buffer, caption })
      } else if (type === 'audioMessage') {
        await sendToSelf(sock, { audio: buffer, mimetype: media.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.ptt })
        await sendToSelf(sock, { text: caption })
      } else if (type === 'documentMessage') {
        await sendToSelf(sock, { document: buffer, mimetype: media.mimetype || 'application/octet-stream', fileName: media.fileName || 'file', caption })
      }
      console.log('✅ sent to self:', type)
    } catch (e) {
      console.log('❌ failed:', type, e.message)
    }
  }
}

async function handleVVCommand(sock, msg) {
  const ctx =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.stickerMessage?.contextInfo

  if (!ctx?.stanzaId) {
    await sock.sendMessage(msg.key.remoteJid, { text: 'VV message par reply karke .vv likho' }, { quoted: msg })
    return
  }

  const cached = messageCache.get(ctx.stanzaId)
  const source = cached || ctx.quotedMessage
  if (!source) {
    await sock.sendMessage(msg.key.remoteJid, { text: '❌ cached message nahi mila' }, { quoted: msg })
    return
  }

  const all = findAllMedia(source)
  if (!all.length) {
    await sock.sendMessage(msg.key.remoteJid, { text: '❌ is message me media nahi' }, { quoted: msg })
    return
  }

  const target = all.find(x => hasDownloadKeys(x.media)) || all[0]
  try {
    const buffer = await downloadMedia(
      sock,
      { id: ctx.stanzaId, remoteJid: msg.key.remoteJid, participant: ctx.participant, fromMe: false },
      source,
      target.media,
      target.type
    )
    if (!buffer?.length) throw new Error('empty')

    const caption = '✅ VV recovered'
    if (target.type === 'imageMessage') {
      await sock.sendMessage(msg.key.remoteJid, { image: buffer, caption }, { quoted: msg })
    } else if (target.type === 'videoMessage') {
      await sock.sendMessage(msg.key.remoteJid, { video: buffer, caption }, { quoted: msg })
    } else if (target.type === 'audioMessage') {
      await sock.sendMessage(msg.key.remoteJid, { audio: buffer, ptt: !!target.media.ptt }, { quoted: msg })
    } else if (target.type === 'documentMessage') {
      await sock.sendMessage(msg.key.remoteJid, { document: buffer, fileName: target.media.fileName || 'file', caption }, { quoted: msg })
    }
  } catch (e) {
    await sock.sendMessage(msg.key.remoteJid, { text: `❌ ${e.message}` }, { quoted: msg })
  }
}

async function handleCommand(sock, msg) {
  if (!msg.key?.fromMe) return
  const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || '').trim()
  if (!text.startsWith(PREFIX)) return
  const [cmd] = text.slice(PREFIX.length).split(/\s+/)
  if (cmd === 'vv') {
    await handleVVCommand(sock, msg)
  } else if (cmd === 'vvoff') {
    settings.autoViewOnce = false
    saveSettings()
    await sock.sendMessage(msg.key.remoteJid, { text: 'Auto VV OFF' }, { quoted: msg })
  } else if (cmd === 'vvon') {
    settings.autoViewOnce = true
    saveSettings()
    await sock.sendMessage(msg.key.remoteJid, { text: 'Auto VV ON' }, { quoted: msg })
  }
}

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => messageCache.get(key?.id) || undefined
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered) {
      console.log('\n📱 SCAN QR:\n')
      try {
        const qrCode = QRCode.create(qr, { errorCorrectionLevel: 'M' })
        const size = qrCode.modules.size
        const quiet = 4
        const total = size + quiet * 2
        const moduleAt = (x, y) =>
          x >= quiet && y >= quiet && x < quiet + size && y < quiet + size &&
          qrCode.modules.data[(y - quiet) * size + (x - quiet)] === 1
        const lines = []
        for (let y = 0; y < total; y += 2) {
          let line = ''
          for (let x = 0; x < total; x++) {
            const top = moduleAt(x, y)
            const bot = y + 1 < total && moduleAt(x, y + 1)
            line += top && bot ? '█' : top ? '▀' : bot ? '▄' : ' '
          }
          lines.push(line)
        }
        console.log(lines.join('\n'))
      } catch {
        console.log(qr)
      }
      console.log('\nWhatsApp → Linked Devices\n')
    }

    if (connection === 'open') {
      console.log('✅ CONNECTED')
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log('logged out')
        return
      }
      setTimeout(() => connect().catch(e => console.error('reconnect:', e)), 5000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
    for (const msg of messages) {
      if (!msg?.message) continue
      cacheMessage(msg)

      if (msg.key?.fromMe) {
        await handleCommand(sock, msg)
        continue
      }

      if (settings.autoViewOnce) {
        await handleIncomingMedia(sock, msg)
      }
    }
  })
}

connect().catch(e => {
  console.error('FATAL:', e)
  process.exitCode = 1
})
