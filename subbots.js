const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket, useMultiFileAuthState, DisconnectReason,
  fetchLatestBaileysVersion, downloadMediaMessage
} = require('@itsliaaa/baileys');

const SUBBOTS_DIR = path.join(__dirname, 'subbots');
const activeSubbots = new Map();
const subbotMeta = new Map();
const subbotNotifyTargets = new Map();
const reconnectTimers = new Map();
const audioStCache = new Map();
const sentByBot = new Set();

const MENU_TEXT = [
  '*MENU SUB-BOT (CANALES)*', '',
  '- *!menu* : Ver este menu',
  '- *!canales* : Ver canales registrados',
  '- *!aggcanal <id@newsletter o enlace> [nombre]* : Agregar canal',
  '- *!delcanal <id|numero|nombre>* : Eliminar canal',
  '- *!stsubir* : Subir sticker (con o sin sonido) a canales',
  '- *!subiraudio* : Subir audio a canales'
].join('\n');

const ensureDir = (d) => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); };
const loadJson = (f) => { try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; } };
const saveJson = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2));

function getSubbotPaths(p) {
  const clean = String(p).replace(/[^0-9]/g, '');
  const dir = path.join(SUBBOTS_DIR, clean);
  return { clean, dir, authDir: path.join(dir, 'auth_info'), channelsFile: path.join(dir, 'channels.json'), adminsFile: path.join(dir, 'admins.json') };
}

function isAuthorized(msg, cleanPhone, adminsFile) {
  if (msg.key?.fromMe) return true;
  const jid = msg.key?.participant || msg.key?.remoteJid || '';
  const num = jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  if (!num) return false;
  if (num === cleanPhone) return true;
  const loc = loadJson(adminsFile).map((x) => String(x).replace(/[^0-9]/g, ''));
  const glob = loadJson(path.join(__dirname, 'admins.json')).map((x) => String(x).replace(/[^0-9]/g, ''));
  return loc.includes(num) || glob.includes(num);
}

function extractText(msg) {
  const m = msg?.message || {};
  return (m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '').trim();
}

function scheduleReconnect(clean, ms = 8000) {
  if (reconnectTimers.has(clean)) return;
  reconnectTimers.set(clean, setTimeout(() => {
    reconnectTimers.delete(clean);
    startSubbot(clean).catch((e) => console.error('[SUBBOT:' + clean + '] Reconectar error:', e?.message || e));
  }, ms));
}

async function safeSend(sock, jid, content) {
  const res = await sock.sendMessage(jid, content);
  if (res?.key?.id) {
    sentByBot.add(res.key.id);
    if (sentByBot.size > 300) sentByBot.delete(sentByBot.values().next().value);
  }
  return res;
}

async function startSubbot(phoneNumber, notifyJid = null, mainSock = null) {
  const { clean, dir, authDir, channelsFile, adminsFile } = getSubbotPaths(phoneNumber);
  if (!clean) throw new Error('Numero invalido.');
  if (reconnectTimers.has(clean)) { clearTimeout(reconnectTimers.get(clean)); reconnectTimers.delete(clean); }
  const prev = activeSubbots.get(clean);
  if (prev) { try { prev.ev.removeAllListeners(); } catch {} try { prev.ws.close(); } catch {} }
  ensureDir(dir);
  if (mainSock && notifyJid && fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
  ensureDir(authDir);
  if (!fs.existsSync(channelsFile)) saveJson(channelsFile, []);
  if (!fs.existsSync(adminsFile)) saveJson(adminsFile, []);

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version, logger: pino({ level: 'silent' }), auth: state,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    syncFullHistory: false, shouldSyncHistoryMessage: () => false
  });

  let connectedAt = Math.floor(Date.now() / 1000);
  if (mainSock && notifyJid) subbotNotifyTargets.set(clean, { mainSock, notifyJid, notified: false });
  activeSubbots.set(clean, sock);
  subbotMeta.set(clean, { phone: clean, linkedAt: connectedAt, connected: false });

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(clean);
        console.log('[SUBBOT:' + clean + '] Codigo: ' + code);
        if (mainSock && notifyJid) {
          try {
            await mainSock.relayMessage(notifyJid, {
              viewOnceMessage: {
                message: {
                  interactiveMessage: {
                    body: { text: '*SUB-BOT PREPARADO*\n\n- Numero: +' + clean + '\n- Codigo: *' + code + '*' },
                    footer: { text: 'Toca el boton para copiar el codigo' },
                    nativeFlowMessage: {
                      buttons: [{
                        name: 'cta_copy',
                        buttonParamsJson: JSON.stringify({ display_text: 'Copiar codigo', copy_code: code })
                      }]
                    }
                  }
                }
              }
            }, {});
          } catch {
            await mainSock.sendMessage(notifyJid, { text: '*SUB-BOT PREPARADO*\n\n- Numero: +' + clean + '\n- Codigo: *' + code + '*' });
          }
        }
      } catch (e) { console.error('[SUBBOT:' + clean + '] Error codigo:', e?.message || e); if (mainSock && notifyJid) mainSock.sendMessage(notifyJid, { text: '❌ Fallo al generar codigo para +' + clean + ': ' + (e?.message || e) }).catch(() => {}); }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messaging-history.set', () => {});
  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      connectedAt = Math.floor(Date.now() / 1000);
      console.log('[SUBBOT:' + clean + '] Conectado.');
      if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = true;
      const t = subbotNotifyTargets.get(clean);
      if (t?.mainSock && t?.notifyJid && !t.notified) {
        t.notified = true;
        t.mainSock.sendMessage(t.notifyJid, { text: '*SUB-BOT EN LINEA*\n\n- Numero: +' + clean }).catch(() => {});
      }
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = false;
      if (code === DisconnectReason.loggedOut || code === 401) {
        const t = subbotNotifyTargets.get(clean);
        if (t?.mainSock && t?.notifyJid && !t.notified) {
          t.notified = true;
          t.mainSock.sendMessage(t.notifyJid, { text: '❌ Fallo la vinculacion de +' + clean + ' (codigo ' + code + '). Intenta de nuevo con !serbot ' + clean }).catch(() => {});
        }
        if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
      } else {
        scheduleReconnect(clean, code === 440 ? 15000 : 6000);
      }
    }
  });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages?.[0];
    if (!msg?.message || sentByBot.has(msg.key?.id)) return;
    const msgTs = Number(msg.messageTimestamp?.low || msg.messageTimestamp || 0);
    if (msgTs && msgTs < connectedAt) return;

    const rawAuSt = msg.message?.audioStickerMessage;
    if (rawAuSt && msg.key?.id) {
      audioStCache.set(msg.key.id, rawAuSt);
      if (audioStCache.size > 200) audioStCache.delete(audioStCache.keys().next().value);
    }
    const remoteJid = msg.key.remoteJid;
    const text = extractText(msg);
    if (!remoteJid || !text.startsWith('!') || !isAuthorized(msg, clean, adminsFile)) return;
    const lower = text.toLowerCase();
    const channels = loadJson(channelsFile);

    try {
      if (lower === '!menu') { await safeSend(sock, remoteJid, { text: MENU_TEXT }); return; }
      if (lower === '!canales') {
        const txt = channels.length ? '*CANALES REGISTRADOS*\n\n' + channels.map((c, i) => (i + 1) + '. *' + (c.name || c.id) + '* (' + c.id + ')').join('\n') : 'No hay canales registrados.';
        await safeSend(sock, remoteJid, { text: txt }); return;
      }
      if (lower.startsWith('!aggcanal')) {
        const arg = text.slice(9).trim();
        const jm = arg.match(/([0-9]+@newsletter)/);
        const um = arg.match(/https?:\/\/(?:www\.)?whatsapp\.com\/channel\/([0-9A-Za-z]+)/);
        let chId = jm ? jm[1] : null, chName = '';
        if (!chId && um && typeof sock.newsletterMetadata === 'function') {
          const meta = await sock.newsletterMetadata('invite', um[1]);
          chId = meta?.id; chName = arg.replace(um[0], '').trim() || meta?.thread_metadata?.name?.text || chId;
        } else if (chId) { chName = arg.replace(chId, '').trim() || chId; }
        if (!chId) { await safeSend(sock, remoteJid, { text: 'Envia el ID (@newsletter) o enlace del canal.' }); return; }
        if (!channels.some((c) => c.id === chId)) { channels.push({ id: chId, name: chName }); saveJson(channelsFile, channels); }
        await safeSend(sock, remoteJid, { text: 'Canal agregado: *' + chName + '*' }); return;
      }
      if (lower.startsWith('!delcanal')) {
        const t = text.slice(9).trim();
        if (!t) { await safeSend(sock, remoteJid, { text: 'Indica el ID o numero del canal.' }); return; }
        const idx = Number(t) - 1;
        const next = (!Number.isNaN(idx) && idx >= 0 && idx < channels.length) ? channels.filter((_, i) => i !== idx) : channels.filter((c) => c.id !== t && c.name !== t);
        saveJson(channelsFile, next); await safeSend(sock, remoteJid, { text: 'Lista de canales actualizada.' }); return;
      }
      if (lower.startsWith('!stsubir') || lower.startsWith('!subiraudio')) {
        const isSt = lower.startsWith('!stsubir');
        const ctx = msg.message?.extendedTextMessage?.contextInfo || {};
        const qm = ctx.quotedMessage || msg.message;
        const cached = ctx.stanzaId ? audioStCache.get(ctx.stanzaId) : null;
        const auStProto = cached?.message?.stickerMessage || qm?.audioStickerMessage?.message?.stickerMessage || null;
        const stObj = qm?.stickerMessage || null, auObj = qm?.audioMessage || null;
        if (isSt && !auStProto && !stObj) { await safeSend(sock, remoteJid, { text: 'Responde a un sticker con !stsubir.' }); return; }
        if (!isSt && !auObj) { await safeSend(sock, remoteJid, { text: 'Responde a un audio con !subiraudio.' }); return; }
        if (!channels.length) { await safeSend(sock, remoteJid, { text: 'No hay canales registrados.' }); return; }
        let ok = 0;
        if (isSt && auStProto) {
          for (const ch of channels) { try { await sock.relayMessage(ch.id, { audioStickerMessage: { message: { stickerMessage: auStProto } } }, {}); ok++; } catch {} }
        } else {
          const keyRef = ctx.quotedMessage ? { remoteJid, fromMe: false, id: ctx.stanzaId || msg.key.id, participant: ctx.participant || msg.key.participant } : msg.key;
          const buf = await downloadMediaMessage({ key: keyRef, message: isSt ? { stickerMessage: stObj } : { audioMessage: auObj } }, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }).catch(() => null);
          if (buf) for (const ch of channels) { try { await sock.sendMessage(ch.id, isSt ? { sticker: buf } : { audio: buf, mimetype: auObj.mimetype || 'audio/mp4', ptt: Boolean(auObj.ptt) }); ok++; } catch {} }
        }
        await safeSend(sock, remoteJid, { text: (isSt ? 'Sticker' : 'Audio') + ' enviado a ' + ok + '/' + channels.length + ' canales.' });
      }
    } catch (e) { await safeSend(sock, remoteJid, { text: 'Error: ' + (e?.message || e) }).catch(() => {}); }
  });
  return sock;
}

async function initSubbots(mainSock) {
  ensureDir(SUBBOTS_DIR);
  for (const e of fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true })) {
    const p = e.isDirectory() ? e.name.replace(/[^0-9]/g, '') : '';
    if (p && fs.existsSync(path.join(SUBBOTS_DIR, p, 'auth_info', 'creds.json'))) startSubbot(p, null, mainSock).catch(() => {});
  }
}

const getSubbotsStatus = () => [...subbotMeta.values()].map((m) => ({ phone: m.phone, connected: Boolean(m.connected), linkedAt: m.linkedAt }));

async function restartAllSubbots(mainSock = null) {
  const phones = new Set(activeSubbots.keys());
  if (fs.existsSync(SUBBOTS_DIR)) for (const e of fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true })) { const c = e.name.replace(/[^0-9]/g, ''); if (e.isDirectory() && c) phones.add(c); }
  for (const p of phones) {
    if (reconnectTimers.has(p)) { clearTimeout(reconnectTimers.get(p)); reconnectTimers.delete(p); }
    const s = activeSubbots.get(p); if (s?.ws?.close) { try { s.ws.close(); } catch {} }
    activeSubbots.delete(p);
  }
  await new Promise((r) => setTimeout(r, 1500));
  await initSubbots(mainSock);
  return [...phones];
}

function deleteSubbot(p) {
  const { clean, dir } = getSubbotPaths(p);
  if (!clean) return false;
  if (reconnectTimers.has(clean)) { clearTimeout(reconnectTimers.get(clean)); reconnectTimers.delete(clean); }
  const s = activeSubbots.get(clean); if (s) { try { s.ev.removeAllListeners(); } catch {} try { s.ws.close(); } catch {} }
  activeSubbots.delete(clean); subbotMeta.delete(clean); subbotNotifyTargets.delete(clean);
  if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); return true; }
  return false;
}

module.exports = { startSubbot, initSubbots, getSubbotsStatus, restartAllSubbots, deleteSubbot };
