const path = require('path');
const { MessageMedia } = require('whatsapp-web.js');

function detectMimeType(base64Str) {
  if (!base64Str || typeof base64Str !== 'string') return null;
  const sample = base64Str.slice(0, 30);
  if (sample.startsWith('/9j/')) return 'image/jpeg';
  if (sample.startsWith('iVBORw')) return 'image/png';
  if (sample.startsWith('R0lGOD')) return 'image/gif';
  if (sample.startsWith('UklGR')) return 'image/webp';
  if (sample.startsWith('JVBERi')) return 'application/pdf';
  if (sample.startsWith('UEsDB')) return 'application/zip';
  if (sample.startsWith('0M8R4KGx')) return 'application/msword';
  return null;
}

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar',
  'application/vnd.rar': 'rar',
  'application/json': 'json',
  'video/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'application/octet-stream': 'bin'
};

const EXT_TO_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  json: 'application/json',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg'
};

function getExtension(mime) {
  if (!mime || typeof mime !== 'string') return 'jpg';
  const clean = mime.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] || 'bin';
}

function getMimeFromFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const ext = path.extname(filename.trim()).replace(/^\./, '').toLowerCase();
  return ext ? (EXT_TO_MIME[ext] || null) : null;
}

function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return null;
  const base = path.basename(name.trim());
  return base || null;
}

/**
 * Builds a MessageMedia instance from various formats:
 * - base64 data URL: 'data:image/jpeg;base64,...'
 * - raw base64 string
 * - HTTP/HTTPS URL
 * - Buffer
 * - object with { data, base64, media, url, mediaUrl, mimetype, filename }
 */
async function buildMessageMedia(input) {
  if (!input) return null;
  if (input instanceof MessageMedia) return input;

  try {
    // 1. Buffer input (direct Buffer or multer file.buffer)
    if (Buffer.isBuffer(input)) {
      const b64 = input.toString('base64');
      const mime = detectMimeType(b64) || 'image/jpeg';
      const ext = getExtension(mime);
      return new MessageMedia(mime, b64, `attachment.${ext}`);
    }

    // 2. String input
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) return null;

      // Data URL (e.g. data:image/png;base64,iVBOR...)
      if (trimmed.startsWith('data:')) {
        const commaIdx = trimmed.indexOf(',');
        if (commaIdx !== -1) {
          const header = trimmed.slice(0, commaIdx);
          const base64Data = trimmed.slice(commaIdx + 1).trim().replace(/\s+/g, '');
          const mimeMatch = header.match(/^data:([^;,]+)/i);
          const mime = (mimeMatch ? mimeMatch[1] : null) || detectMimeType(base64Data) || 'image/jpeg';
          const ext = getExtension(mime);
          return new MessageMedia(mime, base64Data, `attachment.${ext}`);
        }
      }

      // HTTP / HTTPS URL
      if (/^https?:\/\//i.test(trimmed)) {
        return await MessageMedia.fromUrl(trimmed, { unsafeMime: true });
      }

      // Raw base64 string
      const cleanBase64 = trimmed.replace(/\s+/g, '');
      const mime = detectMimeType(cleanBase64) || 'image/jpeg';
      const ext = getExtension(mime);
      return new MessageMedia(mime, cleanBase64, `image.${ext}`);
    }

    // 3. Object input (e.g. multer file object or { data, mimetype, filename, ... })
    if (typeof input === 'object') {
      // Check for multer file object with buffer
      if (input.buffer && Buffer.isBuffer(input.buffer)) {
        const b64 = input.buffer.toString('base64');
        const mime = input.mimetype || detectMimeType(b64) || 'image/jpeg';
        const ext = getExtension(mime);
        const filename = input.originalname || input.filename || `attachment.${ext}`;
        return new MessageMedia(mime, b64, filename);
      }

      const url = input.mediaUrl || input.url || input.imageUrl;
      const safeFilename = sanitizeFilename(input.filename || input.name);
      const explicitMime = input.mimetype || input.mime || getMimeFromFilename(safeFilename);

      if (url && typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
        const mediaObj = await MessageMedia.fromUrl(url.trim(), { unsafeMime: true });
        if (safeFilename) mediaObj.filename = safeFilename;
        if (explicitMime && (!mediaObj.mimetype || mediaObj.mimetype === 'application/octet-stream')) {
          mediaObj.mimetype = explicitMime;
        }
        return mediaObj;
      }

      let data = input.data || input.base64 || input.media || input.image || input.file;
      let mime = explicitMime;
      let filename = safeFilename;

      if (Buffer.isBuffer(data)) {
        data = data.toString('base64');
      }

      if (typeof data === 'string') {
        const trimmed = data.trim();
        if (trimmed.startsWith('data:')) {
          const commaIdx = trimmed.indexOf(',');
          if (commaIdx !== -1) {
            const header = trimmed.slice(0, commaIdx);
            data = trimmed.slice(commaIdx + 1).trim().replace(/\s+/g, '');
            const mimeMatch = header.match(/^data:([^;,]+)/i);
            mime = mime || (mimeMatch ? mimeMatch[1] : null);
          }
        } else if (/^https?:\/\//i.test(trimmed)) {
          const mediaObj = await MessageMedia.fromUrl(trimmed, { unsafeMime: true });
          if (filename) mediaObj.filename = filename;
          if (mime && (!mediaObj.mimetype || mediaObj.mimetype === 'application/octet-stream')) {
            mediaObj.mimetype = mime;
          }
          return mediaObj;
        } else {
          data = trimmed.replace(/\s+/g, '');
        }
      }

      if (data && typeof data === 'string') {
        data = data.replace(/\s+/g, '');
        mime = mime || detectMimeType(data) || 'image/jpeg';
        const ext = getExtension(mime);
        filename = filename || `attachment.${ext}`;
        return new MessageMedia(mime, data, filename);
      }
    }
  } catch (err) {
    console.error('[MediaService] Failed to build MessageMedia:', err.message);
    throw new Error(`Invalid media attachment: ${err.message}`);
  }

  return null;
}

module.exports = {
  buildMessageMedia,
  MessageMedia
};
