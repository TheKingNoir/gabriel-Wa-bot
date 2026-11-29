const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = require('@itsliaaa/baileys');

const SUBBOTS_DIR = path.join(__dirname, 'subbots');
const activeSubbots = new Map();
const startedSchedulers = new Set();
const subbotMeta = new Map();
const subbotNotifyTargets = new Map();
const reconnectTimers = new Map();

const MENU_TEXT = [
  '*MENU SUB-BOT*',
  '',
  '*GRUPOS Y PROMOCION*',
  '- !agggrupo <enlace> : Agregar grupo',
  '- !delgrupo <enlace> : Quitar grupo',
  '- !mensaje <texto> : Fijar mensaje',
  '- !delmensaje : Borrar mensaje',
  '- !promocionar : Iniciar ciclo (20 min)',
  '- !stoppromo : Detener ciclo',
  '- !monitor : Fijar grupo de reportes',
  '',
  '*CANALES*',
  '- !canales : Ver canales registrados',
  '- !aggcanal <id@newsletter o enlace> [nombre] : Agregar canal',
  '- !delcanal <id|numero|nombre> : Eliminar canal',
  '- !envcanal <texto> : Enviar texto a canales',
  '- !stsubir : Subir sticker/audio a canales',
  '- !subiraudio : Subir audio a canales'
].join('\n');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function getSubbotPaths(phoneNumber) {
  const clean = String(phoneNumber).replace(/[^0-9]/g, '');
  const dir = path.join(SUBBOTS_DIR, clean);
  return {
    clean,
    dir,
    authDir: path.join(dir, 'auth_info'),
    groupsFile: path.join(dir, 'groups_config.json'),
    channelsFile: path.join(dir, 'channels.json')
  };
}

function loadSubCfg(groupsFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(groupsFile, 'utf8'));
    return {
      groups: Array.isArray(raw.groups) ? raw.groups : [],
      message: raw.message || '',
      currentBlock: Number.isInteger(raw.currentBlock) ? raw.currentBlock : 0,
      promoActive: Boolean(raw.promoActive),
      monitorGroup: raw.monitorGroup || ''
    };
  } catch {
    return { groups: [], message: '', currentBlock: 0, promoActive: false, monitorGroup: '' };
  }
}

function saveSubCfg(groupsFile, cfg) {
  fs.writeFileSync(groupsFile, JSON.stringify(cfg, null, 2));
}

function loadSubChannels(channelsFile) {
  try {
    const d = JSON.parse(fs.readFileSync(channelsFile, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
}

function saveSubChannels(channelsFile, list) {
  fs.writeFileSync(channelsFile, JSON.stringify(list, null, 2));
}

function extractText(msg) {
  const m = msg?.message || {};
  return (m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '').trim();
}

function scheduleReconnect(clean, delayMs = 8000) {
  if (reconnectTimers.has(clean)) return;
  const t = setTimeout(() => {
    reconnectTimers.delete(clean);
    startSubbot(clean).catch((e) => console.error('[SUBBOT:' + clean + '] Reconectar error:', e?.message || e));
  }, delayMs);
  reconnectTimers.set(clean, t);
}

function startSubScheduler(phoneNumber, groupsFile) {
  if (startedSchedulers.has(phoneNumber)) return;
  startedSchedulers.add(phoneNumber);
  const runCycle = async () => {
    const sock = activeSubbots.get(phoneNumber);
    const meta = subbotMeta.get(phoneNumber);
    if (!sock || !meta?.connected) return;
    const cfg = loadSubCfg(groupsFile);
    if (!cfg.promoActive || !cfg.message || !cfg.groups.length) return;
    const totalBlocks = Math.ceil(cfg.groups.length / 5);
    if (cfg.currentBlock >= totalBlocks) cfg.currentBlock = 0;
    const start = cfg.currentBlock * 5;
    const blockGroups = cfg.groups.slice(start, start + 5);
    const blockNum = cfg.currentBlock + 1;
    let sentCount = 0;
    for (const g of blockGroups) {
      try {
        await sock.sendMessage(g.id, { text: cfg.message });
        sentCount++;
        await new Promise((r) => setTimeout(r, 2000));
      } catch (e) {
        console.error('[SUBBOT:' + phoneNumber + '] Error grupo ' + g.id + ':', e?.message || e);
      }
    }
    if (cfg.monitorGroup) {
      try {
        await sock.sendMessage(cfg.monitorGroup, {
          text: 'PROMOCION DE BLOQUE ' + blockNum + ':\n\nGrupos: ' + sentCount + '/' + blockGroups.length
        });
      } catch {}
    }
    cfg.currentBlock = (cfg.currentBlock + 1) % totalBlocks;
    saveSubCfg(groupsFile, cfg);
  };
  setInterval(runCycle, 20 * 60 * 1000);
  activeSubbots.set(phoneNumber + ':runNow', runCycle);
}

async function startSubbot(phoneNumber, notifyJid = null, mainSock = null) {
  const { clean, dir, authDir, groupsFile, channelsFile } = getSubbotPaths(phoneNumber);
  if (!clean) throw new Error('Numero invalido.');
  const prevSock = activeSubbots.get(clean);
  if (prevSock?.ws?.close) {
    try { prevSock.ws.close(); } catch {}
  }
  ensureDir(dir);
  ensureDir(authDir);
  if (!fs.existsSync(groupsFile)) saveSubCfg(groupsFile, loadSubCfg(groupsFile));
  if (!fs.existsSync(channelsFile)) saveSubChannels(channelsFile, []);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    syncFullHistory: false
  });
  activeSubbots.set(clean, sock);
  subbotMeta.set(clean, { phone: clean, linkedAt: Math.floor(Date.now() / 1000), connected: false });
  startSubScheduler(clean, groupsFile);
  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(clean);
        console.log('[SUBBOT:' + clean + '] Codigo de vinculacion: ' + code);
        if (mainSock && notifyJid) {
          subbotNotifyTargets.set(clean, { mainSock, notifyJid, notified: false });
          await mainSock.sendMessage(notifyJid, {
            text: '*SUB-BOT PREPARADO*\n\n- Numero: +' + clean + '\n- Codigo: *' + code + '*'
          });
        }
      } catch (err) {
        console.error('[SUBBOT:' + clean + '] Error codigo:', err?.message || err);
      }
    }, 3000);
  }
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messaging-history.set', () => {});
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      console.log('[SUBBOT:' + clean + '] Conectado.');
      if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = true;
      const target = subbotNotifyTargets.get(clean);
      if (target?.mainSock && target?.notifyJid && !target.notified) {
        target.notified = true;
        target.mainSock.sendMessage(target.notifyJid, {
          text: '*SUB-BOT VINCULADO Y EN LINEA*\n\n- Numero: +' + clean
        }).catch(() => {});
      }
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log('[SUBBOT:' + clean + '] Desconectado (' + statusCode + '). Reconectar: ' + shouldReconnect);
      if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = false;
      if (shouldReconnect) scheduleReconnect(clean, statusCode === 440 ? 15000 : 6000);
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages?.[0];
    if (!msg?.message || msg.key?.fromMe) return;
    const remoteJid = msg.key.remoteJid;
    if (!remoteJid) return;
    const text = extractText(msg);
    if (!text.startsWith('!')) return;
    const lower = text.toLowerCase();
    console.log('[SUBBOT:' + clean + '] Comando de ' + (msg.key.participant || remoteJid) + ': ' + text);
    const cfg = loadSubCfg(groupsFile);
    const channels = loadSubChannels(channelsFile);
    try {
      if (lower === '!menu') {
        await sock.sendMessage(remoteJid, { text: MENU_TEXT });
        return;
      }
      if (lower.startsWith('!agggrupo')) {
        const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
        if (!match) {
          await sock.sendMessage(remoteJid, { text: 'Envia un enlace valido de grupo.' });
          return;
        }
        const jid = await sock.groupAcceptInvite(match[1]);
        const meta = await sock.groupMetadata(jid).catch(() => ({}));
        if (!cfg.groups.some((g) => g.id === jid)) {
          cfg.groups.push({ id: jid, name: meta.subject || jid, inviteCode: match[1] });
          saveSubCfg(groupsFile, cfg);
        }
        await sock.sendMessage(remoteJid, {
          text: 'Grupo agregado a Bloque ' + Math.ceil(cfg.groups.length / 5) + ' (' + cfg.groups.length + ' grupos).'
        });
        return;
      }
      if (lower.startsWith('!delgrupo')) {
        const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
        if (!match) {
          await sock.sendMessage(remoteJid, { text: 'Envia el enlace del grupo a quitar.' });
          return;
        }
        const before = cfg.groups.length;
        cfg.groups = cfg.groups.filter((g) => g.inviteCode !== match[1]);
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, {
          text: cfg.groups.length < before ? 'Grupo eliminado.' : 'Ese grupo no estaba en la lista.'
        });
        return;
      }
      if (lower.startsWith('!mensaje')) {
        const body = text.slice(8).trim();
        if (!body) {
          await sock.sendMessage(remoteJid, { text: 'Escribe el mensaje despues de !mensaje.' });
          return;
        }
        cfg.message = body;
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, { text: 'Mensaje guardado (bloques de 5 grupos cada 20 minutos).' });
        return;
      }
      if (lower === '!delmensaje') {
        cfg.message = '';
        cfg.promoActive = false;
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, { text: 'Mensaje borrado y envios pausados.' });
        return;
      }
      if (lower === '!promocionar') {
        if (!cfg.message || !cfg.groups.length) {
          await sock.sendMessage(remoteJid, { text: 'Configura !mensaje y agrega grupos con !agggrupo primero.' });
          return;
        }
        cfg.promoActive = true;
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, { text: 'Promocion ACTIVADA (cada 20 minutos).' });
        const runNow = activeSubbots.get(clean + ':runNow');
        if (runNow) runNow();
        return;
      }
      if (lower === '!stoppromo') {
        cfg.promoActive = false;
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, { text: 'Promocion DETENIDA.' });
        return;
      }
      if (lower.startsWith('!monitor')) {
        const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
        if (!match) {
          if (remoteJid.endsWith('@g.us')) {
            cfg.monitorGroup = remoteJid;
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, { text: 'Este grupo quedo como monitor de reportes.' });
            return;
          }
          await sock.sendMessage(remoteJid, { text: 'Usa !monitor dentro del grupo o envia !monitor <enlace>.' });
          return;
        }
        const monJid = await sock.groupAcceptInvite(match[1]);
        cfg.monitorGroup = monJid;
        saveSubCfg(groupsFile, cfg);
        await sock.sendMessage(remoteJid, { text: 'Grupo monitor configurado.' });
        return;
      }
      if (lower === '!canales') {
        if (!channels.length) {
          await sock.sendMessage(remoteJid, { text: 'No hay canales registrados en este sub-bot.' });
          return;
        }
        await sock.sendMessage(remoteJid, {
          text: '*CANALES REGISTRADOS*\n\n' + channels.map((c, i) => (i + 1) + '. *' + (c.name || c.id) + '* (' + c.id + ')').join('\n')
        });
        return;
      }
      if (lower.startsWith('!aggcanal')) {
        const rawArg = text.slice(9).trim();
        const jidMatch = rawArg.match(/([0-9]+@newsletter)/);
        const urlMatch = rawArg.match(/https?:\/\/(?:www\.)?whatsapp\.com\/channel\/([0-9A-Za-z]+)/);
        if (jidMatch) {
          const chId = jidMatch[1];
          const chName = rawArg.replace(chId, '').trim() || chId;
          if (!channels.some((c) => c.id === chId)) {
            channels.push({ id: chId, name: chName });
            saveSubChannels(channelsFile, channels);
          }
          await sock.sendMessage(remoteJid, { text: 'Canal agregado: *' + chName + '*' });
          return;
        }
        if (urlMatch && typeof sock.newsletterMetadata === 'function') {
          const meta = await sock.newsletterMetadata('invite', urlMatch[1]);
          const chId = meta?.id;
          if (!chId) {
            await sock.sendMessage(remoteJid, { text: 'No pude obtener el ID del canal. Usa el ID @newsletter.' });
            return;
          }
          const chName = rawArg.replace(urlMatch[0], '').trim() || meta?.thread_metadata?.name?.text || chId;
          if (!channels.some((c) => c.id === chId)) {
            channels.push({ id: chId, name: chName });
            saveSubChannels(channelsFile, channels);
          }
          await sock.sendMessage(remoteJid, { text: 'Canal agregado: *' + chName + '*' });
          return;
        }
        await sock.sendMessage(remoteJid, { text: 'Indica el ID (@newsletter) o enlace de canal.' });
        return;
      }
      if (lower.startsWith('!delcanal')) {
        const target = text.slice(9).trim();
        if (!target) {
          await sock.sendMessage(remoteJid, { text: 'Indica el ID o numero del canal a eliminar.' });
          return;
        }
        const idxNum = Number(target) - 1;
        const next = (!Number.isNaN(idxNum) && idxNum >= 0 && idxNum < channels.length)
          ? channels.filter((_, i) => i !== idxNum)
          : channels.filter((c) => c.id !== target && c.name !== target);
        saveSubChannels(channelsFile, next);
        await sock.sendMessage(remoteJid, { text: 'Canal actualizado.' });
        return;
      }
      if (lower.startsWith('!stsubir') || lower.startsWith('!subiraudio')) {
        const isStickerCmd = lower.startsWith('!stsubir');
        const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        const targetMessage = quotedMsg || msg.message;
        const hasSticker = Boolean(targetMessage?.stickerMessage);
        const hasAudio = Boolean(targetMessage?.audioMessage);
        if (isStickerCmd && !hasSticker && !hasAudio) {
          await sock.sendMessage(remoteJid, { text: 'Responde a un sticker o audio con !stsubir.' });
          return;
        }
        if (!isStickerCmd && !hasAudio) {
          await sock.sendMessage(remoteJid, { text: 'Responde a un audio con !subiraudio.' });
          return;
        }
        if (!channels.length) {
          await sock.sendMessage(remoteJid, { text: 'No hay canales registrados en este sub-bot.' });
          return;
        }
        const wrappedMsg = quotedMsg ? { key: msg.key, message: quotedMsg } : msg;
        const mediaBuffer = await downloadMediaMessage(
          wrappedMsg,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
        );
        let sent = 0;
        for (const ch of channels) {
          try {
            if (hasSticker) await sock.sendMessage(ch.id, { sticker: mediaBuffer });
            else await sock.sendMessage(ch.id, {
              audio: mediaBuffer,
              mimetype: targetMessage?.audioMessage?.mimetype || 'audio/mp4',
              ptt: Boolean(targetMessage?.audioMessage?.ptt)
            });
            sent++;
          } catch {}
        }
        await sock.sendMessage(remoteJid, {
          text: (isStickerCmd ? 'Sticker/Audio' : 'Audio') + ' enviado a ' + sent + '/' + channels.length + ' canales.'
        });
        return;
      }
      if (lower.startsWith('!envcanal')) {
        const msgBody = text.slice(9).trim();
        if (!msgBody) {
          await sock.sendMessage(remoteJid, { text: 'Escribe el texto despues de !envcanal.' });
          return;
        }
        if (!channels.length) {
          await sock.sendMessage(remoteJid, { text: 'No hay canales registrados.' });
          return;
        }
        let sent = 0;
        for (const ch of channels) {
          try {
            await sock.sendMessage(ch.id, { text: msgBody });
            sent++;
          } catch {}
        }
        await sock.sendMessage(remoteJid, { text: 'Enviado a ' + sent + '/' + channels.length + ' canales.' });
      }
    } catch (errCmd) {
      console.error('[SUBBOT:' + clean + '] Error comando ' + text + ':', errCmd?.message || errCmd);
      await sock.sendMessage(remoteJid, { text: 'Error: ' + (errCmd?.message || errCmd) }).catch(() => {});
    }
  });
  return sock;
}

async function initSubbots(mainSock) {
  ensureDir(SUBBOTS_DIR);
  for (const entry of fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const phone = entry.name.replace(/[^0-9]/g, '');
    if (!phone) continue;
    if (fs.existsSync(path.join(SUBBOTS_DIR, phone, 'auth_info', 'creds.json'))) {
      startSubbot(phone, null, mainSock).catch((e) => console.error('[SUBBOT:' + phone + '] Auto-init error:', e?.message || e));
    }
  }
}

function getSubbotsStatus() {
  const list = [];
  for (const [phone, meta] of subbotMeta.entries()) {
    list.push({ phone, connected: Boolean(meta.connected), linkedAt: meta.linkedAt });
  }
  return list;
}

async function restartAllSubbots(mainSock = null) {
  const phones = new Set();
  for (const phone of activeSubbots.keys()) if (!phone.endsWith(':runNow')) phones.add(phone);
  if (fs.existsSync(SUBBOTS_DIR)) {
    for (const entry of fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const clean = entry.name.replace(/[^0-9]/g, '');
        if (clean) phones.add(clean);
      }
    }
  }
  for (const phone of phones) {
    if (reconnectTimers.has(phone)) {
      clearTimeout(reconnectTimers.get(phone));
      reconnectTimers.delete(phone);
    }
    const sock = activeSubbots.get(phone);
    if (sock?.ws?.close) {
      try { sock.ws.close(); } catch {}
    } else if (sock?.end) {
      try { sock.end(undefined); } catch {}
    }
    activeSubbots.delete(phone);
    activeSubbots.delete(phone + ':runNow');
    startedSchedulers.delete(phone);
  }
  await new Promise((r) => setTimeout(r, 1500));
  await initSubbots(mainSock);
  return [...phones];
}

module.exports = { startSubbot, initSubbots, getSubbotsStatus, restartAllSubbots };
