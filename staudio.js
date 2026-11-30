const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs'), os = require('os'), path = require('path'), pino = require('pino');
const { downloadMediaMessage, prepareWAMessageMedia, proto } = require('@itsliaaa/baileys');
const run = promisify(execFile);
const pending = new Map();

function makeExif(pack = 'Gabriel Bot', author = 'Bot') {
  const j = Buffer.from(JSON.stringify({ 'sticker-pack-id': 'com.wa.audiosticker', 'sticker-pack-name': pack, 'sticker-pack-publisher': author, emojis: ['🔊'] }), 'utf8');
  const h = Buffer.from([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
  h.writeUInt32LE(j.length, 14);
  return Buffer.concat([h, j]);
}

async function addExif(buf, tmp) {
  const fIn = tmp('in.webp'), fEx = tmp('ex.exif'), fOut = tmp('out.webp');
  try {
    fs.writeFileSync(fIn, buf); fs.writeFileSync(fEx, makeExif());
    await run('webpmux', ['-set', 'exif', fEx, fIn, '-o', fOut]);
    return fs.readFileSync(fOut);
  } catch { return buf; }
  finally { [fIn, fEx, fOut].forEach(f => { try { fs.unlinkSync(f); } catch {} }); }
}

async function sendAudioSticker(sock, jid, stBuf, auBuf, isAnimated, seconds, cache) {
  const stMedia = await prepareWAMessageMedia({ sticker: stBuf, mimetype: 'image/webp', isAnimated, width: 64, height: 64 }, { upload: sock.waUploadToServer, jid });
  const auMedia = await prepareWAMessageMedia({ audio: auBuf, mimetype: 'audio/ogg; codecs=opus', seconds: seconds || 5 }, { upload: sock.waUploadToServer, jid });
  auMedia.audioMessage.contextInfo = { mediaDomainInfo: { mediaKeyDomain: 'MEDIA_KEY_DOMAIN_E2EE', e2EeMediaKey: auMedia.audioMessage.mediaKey } };
  Object.assign(stMedia.stickerMessage, {
    width: 64, height: 64, stickerSentTs: Date.now(), isLottie: false, isAvatar: false, isAiSticker: false, premium: 0,
    contextInfo: { mediaDomainInfo: { mediaKeyDomain: 'MEDIA_KEY_DOMAIN_E2EE', e2EeMediaKey: stMedia.stickerMessage.mediaKey } },
    audioMessage: auMedia.audioMessage
  });
  const waMsg = proto.Message.fromObject({ audioStickerMessage: { message: { stickerMessage: stMedia.stickerMessage } } });
  const id = await sock.relayMessage(jid, waMsg, {});
  if (cache && id) cache.set(id, waMsg.audioStickerMessage);
}
async function handleStAudio(sock, msg, remoteJid, cache) {
  const m = msg.message || {}, ctx = m.extendedTextMessage?.contextInfo, q = ctx?.quotedMessage;
  const u = q?.ephemeralMessage?.message || q?.viewOnceMessage?.message || q?.viewOnceMessageV2?.message || q;
  const dl = (k, o, isQ) => downloadMediaMessage({ key: isQ ? { remoteJid, id: ctx.stanzaId, participant: ctx.participant } : msg.key, message: { [k]: o } }, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
  const vid = m.videoMessage || u?.videoMessage, img = m.imageMessage || u?.imageMessage;
  const stk = u?.audioStickerMessage?.message?.stickerMessage || u?.stickerMessage, aud = u?.audioMessage;
  const tag = Date.now() + '_' + Math.random().toString(36).slice(2, 6), tmp = (ext) => path.join(os.tmpdir(), 'st_' + tag + '.' + ext);
  const clean = (...fsList) => fsList.forEach(f => { try { fs.unlinkSync(f); } catch {} });

  if (vid) {
    await sock.sendMessage(remoteJid, { text: '🎬 Creando sticker con sonido desde video...' }, { quoted: msg });
    const fIn = tmp('mp4'), fW = tmp('webp'), fA = tmp('ogg');
    try {
      fs.writeFileSync(fIn, await dl('videoMessage', vid, !m.videoMessage));
      await run('ffmpeg', ['-y', '-i', fIn, '-t', '6', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=10,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000', '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '30', '-compression_level', '6', '-loop', '0', '-an', '-vsync', '0', fW]);
      if (fs.statSync(fW).size > 480000) await run('ffmpeg', ['-y', '-i', fIn, '-t', '5', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=8,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000', '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '15', '-compression_level', '6', '-loop', '0', '-an', '-vsync', '0', fW]);
      try { await run('ffmpeg', ['-y', '-i', fIn, '-t', '15', '-vn', '-c:a', 'libopus', '-b:a', '64k', fA]); }
      catch { return sock.sendMessage(remoteJid, { text: '❌ Ese video no tiene audio.' }, { quoted: msg }); }
      const stBuf = await addExif(fs.readFileSync(fW), tmp);
      await sendAudioSticker(sock, remoteJid, stBuf, fs.readFileSync(fA), true, Math.min(vid.seconds || 6, 15), cache);
    } catch { await sock.sendMessage(remoteJid, { text: '❌ Error al convertir el video.' }, { quoted: msg }); }
    finally { clean(fIn, fW, fA); }
    return;
  }

  if (stk || img) {
    const fIn = tmp('img'), fW = tmp('webp');
    try {
      let buf = stk ? await dl('stickerMessage', stk, true) : await dl('imageMessage', img, !m.imageMessage);
      if (img) {
        fs.writeFileSync(fIn, buf);
        await run('ffmpeg', ['-y', '-i', fIn, '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000', '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '70', fW]);
        if (fs.statSync(fW).size > 95000) await run('ffmpeg', ['-y', '-i', fIn, '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000', '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '35', fW]);
        buf = fs.readFileSync(fW);
      }
      buf = await addExif(buf, tmp);
      pending.set(remoteJid, { buf, isAnimated: !!(stk && stk.isAnimated) });
      await sock.sendMessage(remoteJid, { text: '✅ Sticker guardado. Ahora responde a un *audio* o *nota de voz* con *!staudio*.' }, { quoted: msg });
    } catch { await sock.sendMessage(remoteJid, { text: '❌ No se pudo guardar el sticker/imagen.' }, { quoted: msg }); }
    finally { clean(fIn, fW); }
    return;
  }

  if (aud) {
    const item = pending.get(remoteJid);
    if (!item) return sock.sendMessage(remoteJid, { text: '⚠️ Primero responde a un *sticker* o *imagen* con *!staudio*, y luego responde al *audio*.' }, { quoted: msg });
    await sock.sendMessage(remoteJid, { text: '🔊 Uniendo sticker y audio...' }, { quoted: msg });
    const fIn = tmp('aud'), fA = tmp('ogg');
    try {
      fs.writeFileSync(fIn, await dl('audioMessage', aud, true));
      await run('ffmpeg', ['-y', '-i', fIn, '-t', '15', '-vn', '-c:a', 'libopus', '-b:a', '64k', fA]);
      await sendAudioSticker(sock, remoteJid, item.buf, fs.readFileSync(fA), item.isAnimated, Math.min(aud.seconds || 7, 15), cache);
      pending.delete(remoteJid);
    } catch { await sock.sendMessage(remoteJid, { text: '❌ Error al unir el audio.' }, { quoted: msg }); }
    finally { clean(fIn, fA); }
    return;
  }

  return sock.sendMessage(remoteJid, { text: '📌 *Uso de !staudio:*\n1️⃣ Responde a un *video* (o envíalo con texto *!staudio*).\n2️⃣ O responde a un *sticker/imagen* con *!staudio* y luego responde a un *audio* con *!staudio*.' }, { quoted: msg });
}

module.exports = { handleStAudio };
