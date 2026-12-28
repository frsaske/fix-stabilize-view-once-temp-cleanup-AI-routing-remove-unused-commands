const fs = require('fs');
const path = require('path');
const settings = require('../settings');
const isOwnerOrSudo = require('../lib/isOwner');
const { downloadContentFromMessage, downloadMediaMessage } = require('@whiskeysockets/baileys');

const CACHE_DIR = path.join(process.cwd(), 'tmp', 'viewonce_cache');
const UNAVAILABLE_INDEX_FILE = path.join(CACHE_DIR, '_unavailable.json');
const AUTO_VIEWONCE_CONFIG = path.join(process.cwd(), 'data', 'autoViewOnce.json');
const MAX_CACHE_ENTRIES = 300;
const REPLY_DEDUP_TTL_MS = 2 * 60 * 1000;

function getAutoViewOnceConfig() {
  try {
    if (!fs.existsSync(AUTO_VIEWONCE_CONFIG)) return { enabled: true, scope: 'all' };
    const data = JSON.parse(fs.readFileSync(AUTO_VIEWONCE_CONFIG, 'utf8'));
    const scope = ['all', 'dm', 'group'].includes(String(data.scope || '').toLowerCase())
      ? String(data.scope).toLowerCase()
      : 'all';
    return { enabled: data.enabled !== false, scope };
  } catch (_) {
    return { enabled: true, scope: 'all' };
  }
}

function isAutoViewOnceEnabled() {
  return getAutoViewOnceConfig().enabled;
}

function setAutoViewOnceConfig(patch = {}) {
  try {
    const current = getAutoViewOnceConfig();
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      scope: ['all', 'dm', 'group'].includes(String(patch.scope || '').toLowerCase())
        ? String(patch.scope).toLowerCase()
        : current.scope
    };
    const dir = path.dirname(AUTO_VIEWONCE_CONFIG);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(AUTO_VIEWONCE_CONFIG, JSON.stringify(next, null, 2));
    return next;
  } catch (err) {
    console.error('Error saving autoViewOnce config:', err.message);
    return null;
  }
}

function setAutoViewOnceEnabled(enabled) {
  return Boolean(setAutoViewOnceConfig({ enabled }));
}

// In-memory cache for incoming view-once messages (keyed by message ID)
const viewOnceCache = new Map();
// Track view-once unavailability stubs / stripped payloads by message ID
const unavailableViewOnceMap = new Map();
// Deduplication guards
const inFlightCacheIds = new Set();
const inFlightReplyIds = new Set();
const processedReplyIds = new Map();
const autoForwardedIds = new Map();
const retriedStubIds = new Set();
let isFlushingPending = false;

function ensureCacheDir() {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch (err) {
    console.error('Error creating viewonce cache directory:', err.message);
  }
}

function toSafeId(msgId) {
  return String(msgId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function hasValidMediaKey(mediaKey) {
  if (!mediaKey) return false;
  if (Buffer.isBuffer(mediaKey) || mediaKey instanceof Uint8Array) return mediaKey.length > 0;
  if (typeof mediaKey === 'string') return mediaKey.length > 0;
  if (typeof mediaKey === 'object') return Object.keys(mediaKey).length > 0;
  return false;
}

function hasDirectMediaLocation(source) {
  return Boolean(source?.url || source?.directPath);
}

function loadCacheFromDisk() {
  ensureCacheDir();
  try {
    const files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.json') && f !== '_unavailable.json');
    const loaded = [];
    for (const file of files) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'));
        if (!meta?.id) continue;
        const binPath = meta.mediaFile ? path.join(CACHE_DIR, meta.mediaFile) : null;
        if (binPath && !fs.existsSync(binPath)) continue;
        loaded.push({
          ...meta,
          mediaFilePath: binPath,
          buffer: null,
          timestamp: meta.timestamp ? new Date(meta.timestamp) : new Date(0)
        });
      } catch (_) {}
    }

    loaded.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    const recent = loaded.slice(-MAX_CACHE_ENTRIES);
    for (const entry of recent) {
      viewOnceCache.set(entry.id, entry);
    }

    // Prune older leftover cache files on disk
    if (loaded.length > MAX_CACHE_ENTRIES) {
      const toRemove = loaded.slice(0, loaded.length - MAX_CACHE_ENTRIES);
      for (const old of toRemove) {
        removeEntryFromDisk(old.id, old.mediaFile);
      }
    }
  } catch (err) {
    console.error('Error loading viewonce cache from disk:', err.message);
  }

  try {
    if (fs.existsSync(UNAVAILABLE_INDEX_FILE)) {
      const list = JSON.parse(fs.readFileSync(UNAVAILABLE_INDEX_FILE, 'utf8'));
      if (Array.isArray(list)) {
        for (const item of list.slice(-MAX_CACHE_ENTRIES)) {
          if (item?.id) unavailableViewOnceMap.set(item.id, item);
        }
      }
    }
  } catch (_) {}
}

function removeEntryFromDisk(msgId, mediaFile = null) {
  try {
    const safeId = toSafeId(msgId);
    const jsonPath = path.join(CACHE_DIR, `${safeId}.json`);
    if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    const binPath = mediaFile
      ? path.join(CACHE_DIR, mediaFile)
      : path.join(CACHE_DIR, `${safeId}.bin`);
    if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
  } catch (_) {}
}

function saveCacheEntryToDisk(entry, buffer) {
  ensureCacheDir();
  try {
    const safeId = toSafeId(entry.id);
    const mediaFile = buffer ? `${safeId}.bin` : null;
    const mediaFilePath = mediaFile ? path.join(CACHE_DIR, mediaFile) : null;

    if (buffer && mediaFilePath) {
      fs.writeFileSync(mediaFilePath, buffer);
    }

    const meta = {
      id: entry.id,
      mediaType: entry.mediaType,
      sender: entry.sender,
      chatName: entry.chatName,
      isGroup: entry.isGroup,
      remoteJid: entry.remoteJid,
      caption: entry.caption || '',
      timestamp: entry.timestamp instanceof Date ? entry.timestamp.toISOString() : new Date().toISOString(),
      mediaFile
    };
    fs.writeFileSync(path.join(CACHE_DIR, `${safeId}.json`), JSON.stringify(meta));
    return mediaFilePath;
  } catch (err) {
    console.error('Error saving viewonce cache entry to disk:', err.message);
    return null;
  }
}

function saveUnavailableIndexToDisk() {
  ensureCacheDir();
  try {
    const list = Array.from(unavailableViewOnceMap.values()).slice(-MAX_CACHE_ENTRIES);
    fs.writeFileSync(UNAVAILABLE_INDEX_FILE, JSON.stringify(list));
  } catch (_) {}
}

loadCacheFromDisk();

function trackUnavailableStub(msg, sock = null) {
  try {
    if (!msg || msg.message) return false;
    const msgId = msg.key?.id;
    const isViewOnce = Boolean(msg.key?.isViewOnce);
    const stubParams = Array.isArray(msg.messageStubParameters)
      ? msg.messageStubParameters.map(String)
      : [];
    const hasUnavailableParam = stubParams.some(p =>
      /Message absent from node|view_once_unavailable/i.test(p)
    );

    if (!isViewOnce && !hasUnavailableParam) return false;

    const record = {
      id: msgId || `unknown_${Date.now()}`,
      isViewOnce,
      stubParams,
      remoteJid: msg.key?.remoteJid || null,
      participant: msg.key?.participant || null,
      timestamp: Date.now()
    };

    if (msgId) {
      unavailableViewOnceMap.set(msgId, record);
      if (unavailableViewOnceMap.size > MAX_CACHE_ENTRIES) {
        const firstKey = unavailableViewOnceMap.keys().next().value;
        unavailableViewOnceMap.delete(firstKey);
      }
      saveUnavailableIndexToDisk();

      // Request placeholder resend from primary phone once per unavailable stub
      if (sock && typeof sock.requestPlaceholderResend === 'function' && msg.key?.remoteJid && !retriedStubIds.has(msgId)) {
        retriedStubIds.add(msgId);
        if (retriedStubIds.size > MAX_CACHE_ENTRIES) {
          const oldest = retriedStubIds.values().next().value;
          retriedStubIds.delete(oldest);
        }
        sock.requestPlaceholderResend(msg.key).catch(() => {});
      }
    }

    console.warn(
      `⚠️ [ViewOnce] Received empty/unavailable stub (id=${record.id}, isViewOnce=${isViewOnce}, params=${stubParams.join(',') || 'none'}). ` +
      'If this session was paired as WEB or WhatsApp Business, delete sessions/session1 and re-pair as an Android companion.'
    );
    return true;
  } catch (err) {
    console.error('Error in trackUnavailableStub:', err.message);
    return false;
  }
}

function formatUnavailableReason(info) {
  const params = Array.isArray(info?.stubParams) ? info.stubParams : [];
  const isViewOnceFlag = Boolean(info?.isViewOnce) || params.some(p => /view_once_unavailable/i.test(p));
  const isAbsentNode = params.some(p => /Message absent from node/i.test(p));

  if (info?.reason === 'stripped_media_stub' || info?.reason === 'missing_media_key') {
    return (
      '❌ *View-Once Media Unavailable*\n\n' +
      'WhatsApp stripped the `url`, `directPath`, and `mediaKey` from this quoted view-once message, so it cannot be decrypted.\n\n' +
      '*Why this happens:*\n' +
      '• The session was originally paired as a *WEB* companion (delete `sessions/session1` and re-pair with Android mode)\n' +
      '• Or the sender/account is a *WhatsApp Business* account blocking view-once fanout\n' +
      '• Or the view-once expired / was already opened before caching.'
    );
  }

  if (isViewOnceFlag || isAbsentNode || info?.reason === 'empty_envelope') {
    const detail = isViewOnceFlag
      ? 'WhatsApp sent an empty view-once stub (`isViewOnce` / `view_once_unavailable`) with no media payload.'
      : 'WhatsApp sent a `"Message absent from node"` placeholder stub with no encrypted media payload.';

    return (
      '❌ *View-Once Could Not Be Fetched*\n\n' +
      `${detail}\n\n` +
      '*How to fix:*\n' +
      '1. If this bot session was paired before the Android companion fix (WEB identity), delete `sessions/session1` and re-pair from scratch.\n' +
      '2. Note that *WhatsApp Business* accounts may still restrict view-once delivery on companion devices.'
    );
  }

  return (
    '❌ *View-Once Download Failed*\n\n' +
    'Media keys were present, but WhatsApp rejected the download/re-upload request (the view-once media may have expired).'
  );
}

function formatRevealTime(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[d.getMonth()];
  const day = String(d.getDate()).padStart(2, '0');
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12;
  const hoursStr = String(hours).padStart(2, '0');
  return `${month} ${day}, ${hoursStr}:${minutes} ${ampm}`;
}

// WhatsApp can wrap a view-once message in ephemeralMessage and/or one of
// several viewOnce* envelope versions. Normalize all of those shapes before
// looking for media; otherwise recent Baileys payloads are silently missed.
function unwrapViewOnce(msg) {
  if (!msg) return null;
  let source = msg?.message || msg;
  for (let depth = 0; depth < 5 && source; depth += 1) {
    if (source.ephemeralMessage?.message) {
      source = source.ephemeralMessage.message;
      continue;
    }
    const envelope = source.viewOnceMessageV2 ||
      source.viewOnceMessage ||
      source.viewOnceMessageV2Extension;
    if (envelope?.message) {
      source = envelope.message;
      continue;
    }
    break;
  }
  return source || null;
}

function isViewOnceContent(msg) {
  if (!msg) return false;
  let source = msg?.message || msg;
  for (let depth = 0; depth < 5 && source; depth += 1) {
    if (source.viewOnceMessageV2 || source.viewOnceMessage || source.viewOnceMessageV2Extension) return true;
    if (source.imageMessage?.viewOnce || source.videoMessage?.viewOnce || source.audioMessage?.viewOnce) return true;
    if (source.ephemeralMessage?.message) {
      source = source.ephemeralMessage.message;
      continue;
    }
    break;
  }
  return false;
}

async function toBuffer(content, type) {
  try {
    if (!hasDirectMediaLocation(content) || !hasValidMediaKey(content?.mediaKey)) {
      return null;
    }
    const stream = await downloadContentFromMessage(content, type);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    return buf.length > 0 ? buf : null;
  } catch (err) {
    console.error('Error downloading media stream:', err.message);
    return null;
  }
}

// Some view-once payloads lose url/directPath after read/ack processing.
// Keep a full-message fallback while the original WebMessageInfo is available.
async function toBufferFromMessage(message, sock) {
  try {
    if (typeof downloadMediaMessage !== 'function') return null;
    const buf = await downloadMediaMessage(
      message,
      'buffer',
      {},
      { reuploadRequest: sock?.updateMediaMessage }
    );
    return Buffer.isBuffer(buf) && buf.length > 0 ? buf : null;
  } catch (err) {
    console.error('Error downloading full view-once message:', err.message);
    return null;
  }
}

// Automatically called for every incoming message to cache view-once media
async function cacheIncomingViewOnce(sock, message) {
  const msgId = message?.key?.id;
  try {
    if (!message?.message || !msgId) return;
    if (inFlightCacheIds.has(msgId)) return;

    const existing = viewOnceCache.get(msgId);
    if (existing && (existing.buffer || (existing.mediaFilePath && fs.existsSync(existing.mediaFilePath)))) {
      return;
    }

    if (!isViewOnceContent(message)) return;

    inFlightCacheIds.add(msgId);

    const unwrapped = unwrapViewOnce(message);
    if (!unwrapped) {
      unavailableViewOnceMap.set(msgId, {
        id: msgId,
        isViewOnce: true,
        stubParams: ['view_once_unavailable'],
        remoteJid: message.key?.remoteJid || null,
        participant: message.key?.participant || null,
        timestamp: Date.now()
      });
      saveUnavailableIndexToDisk();
      return;
    }

    let mediaType = null;
    let mediaSource = null;

    if (unwrapped.imageMessage) {
      mediaType = 'image';
      mediaSource = unwrapped.imageMessage;
    } else if (unwrapped.videoMessage) {
      mediaType = 'video';
      mediaSource = unwrapped.videoMessage;
    } else if (unwrapped.audioMessage) {
      mediaType = 'audio';
      mediaSource = unwrapped.audioMessage;
    }

    if (!mediaType || !mediaSource) return;

    const hasMediaKey = hasValidMediaKey(mediaSource.mediaKey);
    const hasUrlOrPath = hasDirectMediaLocation(mediaSource);

    if (!hasMediaKey) {
      unavailableViewOnceMap.set(msgId, {
        id: msgId,
        isViewOnce: true,
        reason: 'missing_media_key',
        remoteJid: message.key?.remoteJid || null,
        participant: message.key?.participant || null,
        timestamp: Date.now()
      });
      saveUnavailableIndexToDisk();
      return;
    }

    // Prefer the full WebMessageInfo: it can unwrap view-once envelopes and
    // re-upload media when the payload has no directPath.
    let buffer = await toBufferFromMessage(message, sock);
    if ((!buffer || buffer.length === 0) && hasUrlOrPath) {
      buffer = await toBuffer(mediaSource, mediaType);
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      buffer = null;
    }

    if (!buffer && !hasUrlOrPath) {
      unavailableViewOnceMap.set(msgId, {
        id: msgId,
        isViewOnce: true,
        reason: 'empty_envelope',
        remoteJid: message.key?.remoteJid || null,
        participant: message.key?.participant || null,
        timestamp: Date.now()
      });
      saveUnavailableIndexToDisk();
      return;
    }

    const sender = message.key.participant || message.key.remoteJid;
    const isGroup = Boolean(message.key.remoteJid?.endsWith('@g.us'));

    let chatName = 'DM';
    if (isGroup) {
      try {
        const meta = await sock.groupMetadata(message.key.remoteJid).catch(() => null);
        chatName = meta?.subject || 'Gc';
      } catch (_) {
        chatName = 'Gc';
      }
    }

    const entry = {
      id: msgId,
      mediaType,
      mediaSource,
      buffer: buffer || null,
      sourceMessage: buffer ? null : message,
      sender,
      chatName,
      isGroup,
      remoteJid: message.key.remoteJid,
      caption: mediaSource?.caption || '',
      timestamp: new Date(),
      mediaFilePath: null
    };

    entry.mediaFilePath = saveCacheEntryToDisk(entry, buffer);
    viewOnceCache.set(msgId, entry);
    if (unavailableViewOnceMap.has(msgId)) {
      unavailableViewOnceMap.delete(msgId);
      saveUnavailableIndexToDisk();
    }

    // Prune oldest if cache grows over MAX_CACHE_ENTRIES
    if (viewOnceCache.size > MAX_CACHE_ENTRIES) {
      const firstKey = viewOnceCache.keys().next().value;
      const evicted = viewOnceCache.get(firstKey);
      viewOnceCache.delete(firstKey);
      removeEntryFromDisk(firstKey, evicted?.mediaFile);
    }

    // 24/7 Auto View-Once -> Owner DM (respects enabled flag and dm/group/all scope)
    const voCfg = getAutoViewOnceConfig();
    const matchesScope =
      voCfg.scope === 'all' ||
      (voCfg.scope === 'group' && isGroup) ||
      (voCfg.scope === 'dm' && !isGroup);

    if (buffer && buffer.length > 0 && voCfg.enabled && matchesScope && !message.key?.fromMe) {
      await autoForwardViewOnceToOwner(sock, message, entry, buffer, mediaSource?.caption || '');
    }
  } catch (err) {
    console.error('Error in cacheIncomingViewOnce:', err.message);
  } finally {
    if (msgId) inFlightCacheIds.delete(msgId);
  }
}

function getOwnerDmJids(sock, fallbackJid = null) {
  const numbers = new Set();
  const primary = String(settings.ownerNumber || '').split(':')[0].split('@')[0].replace(/\D/g, '');
  if (primary && primary !== '910000000000') numbers.add(primary);

  try {
    const ownersFile = path.join(process.cwd(), 'data', 'owners.json');
    if (fs.existsSync(ownersFile)) {
      const list = JSON.parse(fs.readFileSync(ownersFile, 'utf8'));
      if (Array.isArray(list)) {
        for (const n of list) {
          const clean = String(n || '').split(':')[0].split('@')[0].replace(/\D/g, '');
          if (clean && clean !== '910000000000') numbers.add(clean);
        }
      }
    }
  } catch (_) {}

  if (sock?.user?.id) {
    const botClean = String(sock.user.id).split(':')[0].split('@')[0].replace(/\D/g, '');
    if (botClean && (numbers.size === 0 || !numbers.has(botClean))) {
      numbers.add(botClean);
    }
  }

  const jids = Array.from(numbers).map(n => `${n}@s.whatsapp.net`);
  if (jids.length === 0 && fallbackJid) jids.push(fallbackJid);
  return jids;
}

async function sendMediaWithRetry(sock, targetJid, mediaType, buffer, caption, mentions = []) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('View-once media buffer is empty (unavailable or stripped by WhatsApp).');
  }

  const sendOnce = async (payload) => {
    try {
      return await sock.sendMessage(targetJid, payload);
    } catch (err) {
      if (err?.code === 'ENOENT' || /ENOENT/i.test(String(err?.message || ''))) {
        await new Promise(r => setTimeout(r, 150));
        return await sock.sendMessage(targetJid, payload);
      }
      throw err;
    }
  };

  if (mediaType === 'image') {
    await sendOnce({ image: buffer, caption, mentions });
  } else if (mediaType === 'video') {
    await sendOnce({ video: buffer, caption, mentions });
  } else if (mediaType === 'audio') {
    await sock.sendMessage(targetJid, { text: caption, mentions });
    await sendOnce({ audio: buffer, mimetype: 'audio/mpeg', ptt: false });
  } else {
    await sendOnce({
      document: buffer,
      mimetype: 'application/octet-stream',
      fileName: `view_once_${Date.now()}`,
      caption,
      mentions
    });
  }
}

async function sendRevealedMediaToOwner(sock, ownerJids, { mediaType, buffer, card, senderJid, captionText = '' }) {
  const mentions = senderJid ? [senderJid] : [];
  const fullCaption = captionText ? `${card}\n\n💬 *Caption:* ${captionText}` : card;

  for (const ownerJid of ownerJids) {
    await sendMediaWithRetry(sock, ownerJid, mediaType, buffer, fullCaption, mentions);
  }
}

async function autoForwardViewOnceToOwner(sock, message, entry, buffer, mediaCaption = '') {
  const msgId = entry?.id || message?.key?.id;
  if (!msgId || !buffer) return false;
  if (autoForwardedIds.has(msgId)) return false;

  autoForwardedIds.set(msgId, Date.now());
  if (autoForwardedIds.size > 500) {
    const firstKey = autoForwardedIds.keys().next().value;
    autoForwardedIds.delete(firstKey);
  }

  try {
    const senderJid = entry.sender || message.key?.participant || message.key?.remoteJid || '';
    const senderPhone = senderJid.split('@')[0].split(':')[0] || 'Unknown';
    const pushName = message.pushName ? ` (${message.pushName})` : '';
    const chatLabel = entry.isGroup ? `👥 ${entry.chatName || 'Group'}` : '👤 Private DM';
    const timeStr = formatRevealTime(entry.timestamp || new Date());

    const card = `╭━━━〔 🔓 ᴀᴜᴛᴏ ᴠɪᴇᴡ-ᴏɴᴄᴇ 24/7 〕━━━╮
┃ 👤 *From* : @${senderPhone}${pushName}
┃ 📍 *Chat* : ${chatLabel}
┃ 🕒 *Time* : ${timeStr}
┃ 📡 *Mode* : Auto-Intercept ON
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;

    const ownerJids = getOwnerDmJids(sock, senderJid);
    await sendRevealedMediaToOwner(sock, ownerJids, {
      mediaType: entry.mediaType,
      buffer,
      card,
      senderJid,
      captionText: mediaCaption
    });
    // Remove from disk & memory storage once delivered to Owner DM (keeps storage at 0)
    if (msgId) {
      viewOnceCache.delete(msgId);
      removeEntryFromDisk(msgId, entry?.mediaFile);
    }
    return true;
  } catch (err) {
    console.error('Error in autoForwardViewOnceToOwner:', err.message);
    return false;
  }
}

async function flushPendingViewOnceToOwner(sock) {
  if (!sock || isFlushingPending) return 0;
  isFlushingPending = true;
  let sentCount = 0;

  try {
    const entries = Array.from(viewOnceCache.values())
      .filter(e => e && (e.buffer?.length > 0 || (e.mediaFilePath && fs.existsSync(e.mediaFilePath))))
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    for (const entry of entries) {
      const buffer = getEntryBuffer(entry);
      if (!buffer) {
        viewOnceCache.delete(entry.id);
        removeEntryFromDisk(entry.id, entry.mediaFile);
        continue;
      }

      try {
        const senderJid = entry.sender || '';
        const senderPhone = senderJid.split('@')[0].split(':')[0] || 'Unknown';
        const chatLabel = entry.isGroup ? `👥 ${entry.chatName || 'Group'}` : '👤 Private DM';
        const timeStr = formatRevealTime(entry.timestamp || new Date());

        const card = `╭━━━〔 🔓 ᴀᴜᴛᴏ ᴠɪᴇᴡ-ᴏɴᴄᴇ (ʀᴇꜱᴛᴀʀᴛ ꜱʏɴᴄ) 〕━━━╮
┃ 👤 *From* : @${senderPhone}
┃ 📍 *Chat* : ${chatLabel}
┃ 🕒 *Time* : ${timeStr}
┃ 📡 *Mode* : Auto-Sent On Restart
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;

        const ownerJids = getOwnerDmJids(sock, senderJid);
        await sendRevealedMediaToOwner(sock, ownerJids, {
          mediaType: entry.mediaType,
          buffer,
          card,
          senderJid,
          captionText: entry.caption || ''
        });

        viewOnceCache.delete(entry.id);
        removeEntryFromDisk(entry.id, entry.mediaFile);
        sentCount += 1;
      } catch (err) {
        console.error(`Error flushing pending view-once (${entry.id}) on restart:`, err.message);
      }
    }
  } finally {
    isFlushingPending = false;
  }

  return sentCount;
}

// Helper to extract view-once info from a message or its quoted context
function getViewOnceQuoted(message, { requireViewOnceFlag = false } = {}) {
  const normalized = unwrapViewOnce(message);
  const context = normalized?.extendedTextMessage?.contextInfo ||
    normalized?.imageMessage?.contextInfo ||
    normalized?.videoMessage?.contextInfo ||
    normalized?.audioMessage?.contextInfo ||
    normalized?.documentMessage?.contextInfo ||
    message?.message?.extendedTextMessage?.contextInfo ||
    message?.message?.imageMessage?.contextInfo ||
    message?.message?.videoMessage?.contextInfo ||
    message?.message?.audioMessage?.contextInfo ||
    message?.message?.documentMessage?.contextInfo ||
    message?.extendedTextMessage?.contextInfo;

  const quoted = context?.quotedMessage;
  const stanzaId = context?.stanzaId;

  // Check cache first
  if (stanzaId && viewOnceCache.has(stanzaId)) {
    return { fromCache: true, cached: viewOnceCache.get(stanzaId), context, stanzaId };
  }

  // Check if this stanza was previously recorded as an unavailable stub
  if (stanzaId && unavailableViewOnceMap.has(stanzaId)) {
    return {
      unavailable: true,
      info: unavailableViewOnceMap.get(stanzaId),
      context,
      stanzaId
    };
  }

  if (!quoted) return null;

  const unwrapped = unwrapViewOnce(quoted);
  if (!unwrapped) {
    if (isViewOnceContent(quoted)) {
      return {
        unavailable: true,
        info: { id: stanzaId, isViewOnce: true, reason: 'empty_envelope' },
        context,
        stanzaId
      };
    }
    return null;
  }

  if (requireViewOnceFlag && !isViewOnceContent(quoted)) {
    return null;
  }

  let foundKey = null;
  if (unwrapped.imageMessage) {
    foundKey = 'imageMessage';
  } else if (unwrapped.videoMessage) {
    foundKey = 'videoMessage';
  } else if (unwrapped.audioMessage) {
    foundKey = 'audioMessage';
  }

  if (foundKey) {
    return {
      fromCache: false,
      key: foundKey,
      source: unwrapped[foundKey],
      quoted,
      context,
      stanzaId
    };
  }

  if (isViewOnceContent(quoted)) {
    return {
      unavailable: true,
      info: { id: stanzaId, isViewOnce: true, reason: 'empty_envelope' },
      context,
      stanzaId
    };
  }

  return null;
}

function cleanupProcessedReplies() {
  const now = Date.now();
  for (const [id, ts] of processedReplyIds.entries()) {
    if (now - ts > REPLY_DEDUP_TTL_MS) {
      processedReplyIds.delete(id);
    }
  }
  while (processedReplyIds.size > 500) {
    const firstKey = processedReplyIds.keys().next().value;
    processedReplyIds.delete(firstKey);
  }
}

async function processOwnerViewOnceReply(sock, message, chatId, replyText = '', { requireViewOnceFlag = true } = {}) {
  const replyMsgId = message?.key?.id;
  try {
    const senderId = message.key.participant || message.key.remoteJid;
    const isOwner = message.key.fromMe || await isOwnerOrSudo(senderId, sock, chatId);
    if (!isOwner) return { handled: false, reason: 'not_owner' };

    if (replyMsgId && (inFlightReplyIds.has(replyMsgId) || processedReplyIds.has(replyMsgId))) {
      return { handled: true, deduplicated: true };
    }

    const detected = getViewOnceQuoted(message, { requireViewOnceFlag });
    if (!detected) return { handled: false, reason: 'no_quoted_viewonce' };

    if (detected.unavailable) {
      if (replyMsgId) {
        cleanupProcessedReplies();
        processedReplyIds.set(replyMsgId, Date.now());
      }
      return {
        handled: false,
        unavailable: true,
        unavailableMessage: formatUnavailableReason(detected.info)
      };
    }

    if (replyMsgId) inFlightReplyIds.add(replyMsgId);

    let mediaType = '';
    let buffer = null;
    let senderJid = '';
    let chatName = 'Gc';
    let timeObj = new Date();
    let captionText = '';

    if (detected.fromCache) {
      const c = detected.cached;
      mediaType = c.mediaType;
      captionText = c.caption || '';
      buffer = c.buffer;
      if (!buffer && c.mediaFilePath && fs.existsSync(c.mediaFilePath)) {
        try {
          buffer = fs.readFileSync(c.mediaFilePath);
        } catch (_) {}
      }
      if (!buffer && c.sourceMessage) {
        const srcMsg = unwrapViewOnce(c.sourceMessage);
        const srcMedia = srcMsg?.imageMessage || srcMsg?.videoMessage || srcMsg?.audioMessage;
        if (hasValidMediaKey(srcMedia?.mediaKey)) {
          buffer = await toBufferFromMessage(c.sourceMessage, sock);
        }
      }
      senderJid = c.sender;
      chatName = c.isGroup ? `👥 ${c.chatName}` : '👤 DM';
      timeObj = c.timestamp;
    } else {
      mediaType = detected.key.replace('Message', '');
      const src = detected.source;
      captionText = src?.caption || '';
      const hasUrlOrPath = hasDirectMediaLocation(src);
      const hasMediaKey = hasValidMediaKey(src?.mediaKey);

      if (!hasMediaKey) {
        return {
          handled: false,
          unavailable: true,
          unavailableMessage: formatUnavailableReason({ reason: 'stripped_media_stub' })
        };
      }

      if (hasUrlOrPath) {
        buffer = await toBuffer(src, mediaType);
      }

      if (!buffer && hasMediaKey) {
        const quotedWebMsg = {
          key: {
            remoteJid: chatId,
            id: detected.stanzaId || undefined,
            participant: detected.context?.participant || undefined,
            fromMe: false
          },
          message: detected.quoted
        };
        buffer = await toBufferFromMessage(quotedWebMsg, sock);

        // Explicit CDN re-upload fallback if download failed on expired URL/path
        if (!buffer && typeof sock?.updateMediaMessage === 'function') {
          try {
            const refreshed = await sock.updateMediaMessage(quotedWebMsg);
            if (refreshed) {
              buffer = await toBufferFromMessage(refreshed, sock);
            }
          } catch (_) {}
        }
      }

      if (!buffer) {
        return {
          handled: false,
          unavailable: true,
          unavailableMessage: formatUnavailableReason({
            reason: hasUrlOrPath ? 'download_failed' : 'stripped_media_stub'
          })
        };
      }

      senderJid = detected.context?.participant || detected.context?.remoteJid || senderId;
      const isGroup = chatId.endsWith('@g.us');
      if (isGroup) {
        try {
          const meta = await sock.groupMetadata(chatId).catch(() => null);
          chatName = `👥 ${meta?.subject || 'Gc'}`;
        } catch (_) {
          chatName = '👥 Gc';
        }
      } else {
        chatName = '👤 DM';
      }
    }

    if (!buffer) {
      return {
        handled: false,
        unavailable: true,
        unavailableMessage: formatUnavailableReason({ reason: 'download_failed' })
      };
    }

    const senderPhone = (senderJid || '').split('@')[0] || 'Unknown';
    const timeStr = formatRevealTime(timeObj);
    const cmdText = (replyText || '').trim() || '🥀';

    const card = `╭━━━〔 🔓 ᴠɪᴇᴡ-ᴏɴᴄᴇ ʀᴇᴠᴇᴀʟ 〕━━━╮
┃ 👤 *From* : @${senderPhone}
┃ 📍 *Chat* : ${chatName}
┃ 🕒 *Time* : ${timeStr}
┃ ⚡ *Cmd*  : ${cmdText}
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;

    const configuredOwner = String(settings.ownerNumber || '').split(':')[0].split('@')[0].replace(/\D/g, '');
    const ownerJid = configuredOwner
      ? `${configuredOwner}@s.whatsapp.net`
      : (message.key.fromMe ? message.key.remoteJid : senderId);
    const fullCard = captionText ? `${card}\n\n💬 *Caption:* ${captionText}` : card;

    await sendMediaWithRetry(sock, ownerJid, mediaType, buffer, fullCard, senderJid ? [senderJid] : []);

    // Remove cached file from storage after Owner DM delivery
    if (detected.fromCache && detected.cached?.id) {
      viewOnceCache.delete(detected.cached.id);
      removeEntryFromDisk(detected.cached.id, detected.cached.mediaFile);
    }

    if (replyMsgId) {
      cleanupProcessedReplies();
      processedReplyIds.set(replyMsgId, Date.now());
    }

    // Reaction feedback to the owner's message
    try {
      await sock.sendMessage(chatId, {
        react: { text: '🔓', key: message.key }
      });
    } catch (_) {}

    return { handled: true };
  } catch (err) {
    console.error('Error in handleOwnerViewOnceReply:', err);
    return { handled: false, reason: 'error' };
  } finally {
    if (replyMsgId) inFlightReplyIds.delete(replyMsgId);
  }
}

function getVaultEntriesNewestFirst() {
  return Array.from(viewOnceCache.values())
    .filter(e => e && (e.buffer?.length > 0 || (e.mediaFilePath && fs.existsSync(e.mediaFilePath))))
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

function getEntryBuffer(entry) {
  if (!entry) return null;
  if (Buffer.isBuffer(entry.buffer) && entry.buffer.length > 0) return entry.buffer;
  if (entry.mediaFilePath && fs.existsSync(entry.mediaFilePath)) {
    try {
      const buf = fs.readFileSync(entry.mediaFilePath);
      if (buf.length > 0) return buf;
    } catch (_) {}
  }
  return null;
}

function getVaultStats() {
  const entries = getVaultEntriesNewestFirst();
  let images = 0;
  let videos = 0;
  let audios = 0;
  let bytes = 0;

  for (const e of entries) {
    if (e.mediaType === 'image') images += 1;
    else if (e.mediaType === 'video') videos += 1;
    else if (e.mediaType === 'audio') audios += 1;
    if (e.mediaFilePath && fs.existsSync(e.mediaFilePath)) {
      try { bytes += fs.statSync(e.mediaFilePath).size; } catch (_) {}
    } else if (Buffer.isBuffer(e.buffer)) {
      bytes += e.buffer.length;
    }
  }

  return {
    total: entries.length,
    images,
    videos,
    audios,
    unavailable: unavailableViewOnceMap.size,
    sizeLabel: bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`
  };
}

function clearViewOnceVault() {
  let cleared = 0;
  for (const entry of viewOnceCache.values()) {
    removeEntryFromDisk(entry.id, entry.mediaFile);
    cleared += 1;
  }
  viewOnceCache.clear();
  unavailableViewOnceMap.clear();
  autoForwardedIds.clear();
  retriedStubIds.clear();
  try {
    if (fs.existsSync(CACHE_DIR)) {
      for (const file of fs.readdirSync(CACHE_DIR)) {
        try {
          fs.rmSync(path.join(CACHE_DIR, file), { recursive: true, force: true });
          cleared += 1;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return cleared;
}

/**
 * Handles view-once extraction when owner replies to any view-once message,
 * or when owner runs .vv / .wow.
 * Sends revealed media directly to the OWNER'S DM with the styled card!
 */
async function handleOwnerViewOnceReply(sock, message, chatId, replyText = '') {
  const result = await processOwnerViewOnceReply(sock, message, chatId, replyText, { requireViewOnceFlag: true });
  return Boolean(result.handled);
}

// Explicit command handler for .wow and .vv (Owner DM only + Vault subcommands)
async function viewOnceCommand(sock, chatId, message) {
  const senderId = message.key.participant || message.key.remoteJid;
  const isOwner = message.key.fromMe || await isOwnerOrSudo(senderId, sock, chatId);

  if (!isOwner) {
    return sock.sendMessage(chatId, {
      text: '❌ Only the bot owner can use this command.'
    }, { quoted: message });
  }

  const userText = (
    message.message?.conversation ||
    message.message?.extendedTextMessage?.text ||
    '.vv'
  ).trim();

  const args = userText.split(/\s+/).slice(1);
  const sub = (args[0] || '').toLowerCase();

  // .vv stats
  if (sub === 'stats' || sub === 'status' || sub === 'info') {
    const stats = getVaultStats();
    const cfg = getAutoViewOnceConfig();
    const card = `╭━━━〔 🔓 ᴠɪᴇᴡ-ᴏɴᴄᴇ ᴠᴀᴜʟᴛ ꜱᴛᴀᴛꜱ 〕━━━╮
┃
┃ 📡 *Auto Intercept* : [ ${cfg.enabled ? 'ON 🟢' : 'OFF 🔴'} ]
┃ 🎯 *Scope Filter*   : [ ${cfg.scope.toUpperCase()} ]
┃ 🗄️ *Pending Media*  : ${stats.total} / ${MAX_CACHE_ENTRIES}
┃ 📷 *Images*         : ${stats.images}
┃ 🎥 *Videos*         : ${stats.videos}
┃ 🎧 *Audio*          : ${stats.audios}
┃ 🚫 *Policy-Blocked* : ${stats.unavailable}
┃ 💾 *Vault Storage*  : ${stats.sizeLabel}
┃
┣━━〔 💡 ᴄᴏᴍᴍᴀɴᴅꜱ (ᴏᴡɴᴇʀ ᴅᴍ ᴏɴʟʏ) 〕━━┫
┃ ✦ *.vv* [reply]       ➔ Reveal strictly to Owner DM
┃ ✦ *.vv list [count]*  ➔ Browse pending vault
┃ ✦ *.vv <number>*      ➔ Send item # to Owner DM
┃ ✦ *.vv clear* / *.cleartmp* ➔ Wipe storage to 0 B
┃ ✦ *.anti viewonce dm|group|all* ➔ Filter scope
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
    return sock.sendMessage(chatId, { text: card }, { quoted: message });
  }

  // .vv clear
  if (sub === 'clear' || sub === 'clean' || sub === 'purge') {
    clearViewOnceVault();
    return sock.sendMessage(chatId, {
      text: `🧹 *View-Once Storage Cleared*\nAll cached media & stubs wiped. Storage: *0 B*`
    }, { quoted: message });
  }

  // .vv list / .vv vault
  if (sub === 'list' || sub === 'vault' || sub === 'history') {
    const requestedCount = parseInt(args[1], 10);
    const limit = Number.isFinite(requestedCount) ? Math.min(Math.max(requestedCount, 1), 25) : 10;
    const entries = getVaultEntriesNewestFirst();

    if (entries.length === 0) {
      return sock.sendMessage(chatId, {
        text: '🗄️ *View-Once Vault is empty (0 B).*\nDelivered items are automatically wiped from storage.'
      }, { quoted: message });
    }

    const slice = entries.slice(0, limit);
    const lines = slice.map((e, idx) => {
      const icon = e.mediaType === 'image' ? '📷' : e.mediaType === 'video' ? '🎥' : '🎧';
      const num = (e.sender || '').split('@')[0].split(':')[0] || 'Unknown';
      const where = e.isGroup ? (e.chatName || 'Group') : 'DM';
      const cap = e.caption ? ` — _"${String(e.caption).slice(0, 24)}"_` : '';
      return `┃ *#${idx + 1}* ${icon} +${num} (${where}) • ${formatRevealTime(e.timestamp)}${cap}`;
    });

    const card = `╭━━━〔 🗄️ ᴠɪᴇᴡ-ᴏɴᴄᴇ ᴠᴀᴜʟᴛ (${entries.length}) 〕━━━╮
┃
${lines.join('\n')}
┃
┣━━〔 💡 ʀᴇᴛʀɪᴇᴠᴇ (ᴏᴡɴᴇʀ ᴅᴍ) 〕━━┫
┃ ✦ *.vv <number>* ➔ Send item # to Owner DM & wipe
┃ ✦ *.vv stats*    ➔ Storage & filter stats
┃ ✦ *.vv clear*    ➔ Wipe all storage to 0 B
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
    return sock.sendMessage(chatId, { text: card }, { quoted: message });
  }

  // .vv <index> or .vv get <index> (strictly Owner DM only)
  const indexArg = sub === 'get' ? args[1] : (/^\d+$/.test(sub) ? sub : null);
  if (indexArg !== null) {
    const idx = parseInt(indexArg, 10);
    const entries = getVaultEntriesNewestFirst();
    if (!Number.isFinite(idx) || idx < 1 || idx > entries.length) {
      return sock.sendMessage(chatId, {
        text: `❌ Invalid vault index. Use *.vv list* to see items (1-${entries.length || 0}).`
      }, { quoted: message });
    }

    const entry = entries[idx - 1];
    const buffer = getEntryBuffer(entry);
    if (!buffer) {
      viewOnceCache.delete(entry.id);
      removeEntryFromDisk(entry.id, entry.mediaFile);
      return sock.sendMessage(chatId, {
        text: '❌ Cached media file for this entry is no longer available on disk.'
      }, { quoted: message });
    }

    const configuredOwner = String(settings.ownerNumber || '').split(':')[0].split('@')[0].replace(/\D/g, '');
    const ownerJid = configuredOwner
      ? `${configuredOwner}@s.whatsapp.net`
      : (message.key.fromMe ? message.key.remoteJid : senderId);

    const senderPhone = (entry.sender || '').split('@')[0].split(':')[0] || 'Unknown';
    const where = entry.isGroup ? `👥 ${entry.chatName || 'Group'}` : '👤 DM';
    const card = `╭━━━〔 🔓 ᴠᴀᴜʟᴛ ʀᴇᴛʀɪᴇᴠᴇ #${idx} 〕━━━╮
┃ 👤 *From* : @${senderPhone}
┃ 📍 *Chat* : ${where}
┃ 🕒 *Time* : ${formatRevealTime(entry.timestamp)}
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
    const fullCaption = entry.caption ? `${card}\n\n💬 *Caption:* ${entry.caption}` : card;

    await sendMediaWithRetry(sock, ownerJid, entry.mediaType, buffer, fullCaption, entry.sender ? [entry.sender] : []);
    viewOnceCache.delete(entry.id);
    removeEntryFromDisk(entry.id, entry.mediaFile);
    try {
      await sock.sendMessage(chatId, { react: { text: '🔓', key: message.key } });
    } catch (_) {}
    return;
  }

  const result = await processOwnerViewOnceReply(sock, message, chatId, userText, {
    requireViewOnceFlag: false
  });
  if (result.handled) return;

  if (result.unavailable && result.unavailableMessage) {
    return sock.sendMessage(chatId, {
      text: result.unavailableMessage
    }, { quoted: message });
  }

  return sock.sendMessage(chatId, {
    text: '❌ Reply to a view-once photo, video, or audio with *.vv* to reveal it privately in Owner DM.\n\n💡 Or run *.vv list* / *.vv stats* / *.vv clear*.'
  }, { quoted: message });
}

// Secret Admin/Owner toggle command: .fuck viewonce on/off/dm/group/all | .anti viewonce ...
async function autoViewOnceCommand(sock, chatId, message, userMessage = '') {
  try {
    const senderId = message.key.participant || message.key.remoteJid;
    const isOwner = message.key.fromMe || await isOwnerOrSudo(senderId, sock, chatId);

    if (!isOwner) {
      return sock.sendMessage(chatId, {
        text: '❌ *Permission Denied:* Only the bot owner/sudo can toggle Auto View-Once.'
      }, { quoted: message });
    }

    const match = String(userMessage || '').trim().match(/^\.(fuck|anti)\s*view\s*once(?:\s+(\S+))?/i);
    const cmdAlias = match ? `.${match[1].toLowerCase()} viewonce` : '.anti viewonce';
    const action = (match?.[2] || '').toLowerCase().trim();

    if (!action || action === 'status') {
      const cfg = getAutoViewOnceConfig();
      const stats = getVaultStats();
      const card = `╭━━━〔 🔓 ᴀᴜᴛᴏ ᴠɪᴇᴡ-ᴏɴᴄᴇ 24/7 〕━━━╮
┃
┃ 📡 *Status* : [ ${cfg.enabled ? 'ON 🟢 (24/7 ACTIVE)' : 'OFF 🔴'} ]
┃ 🎯 *Scope*  : [ ${cfg.scope.toUpperCase()} ]
┃ 🗄️ *Vault*  : ${stats.total} pending (${stats.sizeLabel})
┃ 📩 *Target* : Owner DM Only (Auto-Wipe)
┃
┣━━〔 💡 ᴄᴏᴍᴍᴀɴᴅꜱ 〕━━┫
┃ ✦ *${cmdAlias} on / off*       ➔ Toggle 24/7 capture
┃ ✦ *${cmdAlias} all / dm / group* ➔ Filter chats
┃ ✦ *.vv list / stats / clear*   ➔ Manage vault
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
      return sock.sendMessage(chatId, { text: card }, { quoted: message });
    }

    if (['all', 'dm', 'dms', 'private', 'group', 'groups', 'gc'].includes(action)) {
      const scope = ['dm', 'dms', 'private'].includes(action)
        ? 'dm'
        : (['group', 'groups', 'gc'].includes(action) ? 'group' : 'all');
      const next = setAutoViewOnceConfig({ scope, enabled: true });
      const label = scope === 'dm' ? 'Private DMs Only' : (scope === 'group' ? 'Groups Only' : 'All Chats (DMs & Groups)');
      const card = `╭━━━〔 🎯 ᴠɪᴇᴡ-ᴏɴᴄᴇ ꜱᴄᴏᴘᴇ 〕━━━╮
┃
┃ 🟢 *AUTO VIEW-ONCE: ON*
┃ 🎯 *Scope* : ${label}
┃ 📩 *DM*    : Captures from *${label}* sent to Owner DM
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
      return sock.sendMessage(chatId, { text: card }, { quoted: message });
    }

    if (!['on', 'off', 'enable', 'disable', '1', '0'].includes(action)) {
      return sock.sendMessage(chatId, {
        text: `Usage: \`${cmdAlias} on\`, \`${cmdAlias} off\`, or \`${cmdAlias} all|dm|group\``
      }, { quoted: message });
    }

    const turnOn = ['on', 'enable', '1'].includes(action);
    const next = setAutoViewOnceConfig({ enabled: turnOn });

    const card = `╭━━━〔 🔓 ᴀᴜᴛᴏ ᴠɪᴇᴡ-ᴏɴᴄᴇ 24/7 〕━━━╮
┃
┃ ${turnOn ? '🟢' : '🔴'} *AUTO VIEW-ONCE ${turnOn ? 'ACTIVATED' : 'DEACTIVATED'}*
┃ 📡 *Mode*  : [ ${turnOn ? 'ON 24/7 ✅' : 'OFF 🛑'} ]
┃ 🎯 *Scope* : [ ${(next?.scope || 'all').toUpperCase()} ]
┃ 📩 *DM*    : ${turnOn ? 'Captured view-once media will be sent to Owner DM!' : 'Auto-forwarding paused (.vv / .wow still work)'}
┃
╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`;
    return sock.sendMessage(chatId, { text: card }, { quoted: message });
  } catch (err) {
    console.error('Error in autoViewOnceCommand:', err);
    return sock.sendMessage(chatId, {
      text: '❌ Failed to update Auto View-Once setting.'
    }, { quoted: message });
  }
}

module.exports = viewOnceCommand;
module.exports.viewOnceCommand = viewOnceCommand;
module.exports.handleOwnerViewOnceReply = handleOwnerViewOnceReply;
module.exports.cacheIncomingViewOnce = cacheIncomingViewOnce;
module.exports.flushPendingViewOnceToOwner = flushPendingViewOnceToOwner;
module.exports.clearViewOnceVault = clearViewOnceVault;
module.exports.getViewOnceQuoted = getViewOnceQuoted;
module.exports.trackUnavailableStub = trackUnavailableStub;
module.exports.autoViewOnceCommand = autoViewOnceCommand;
module.exports.isAutoViewOnceEnabled = isAutoViewOnceEnabled;
module.exports.setAutoViewOnceEnabled = setAutoViewOnceEnabled;
module.exports.getAutoViewOnceConfig = getAutoViewOnceConfig;
module.exports.setAutoViewOnceConfig = setAutoViewOnceConfig;
module.exports.getOwnerDmJids = getOwnerDmJids;
