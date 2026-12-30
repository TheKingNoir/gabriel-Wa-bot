process.on('unhandledRejection', (err) => {
    console.error('[UNHANDLED]', err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT]', err?.message || err);
});
const { handleStAudio } = require('./staudio');
const IS_SUBBOT = process.env.SUBBOT_MODE === '1';
const { startSubbot, initSubbots, getSubbotsStatus, restartAllSubbots, deleteSubbot, reconnectDisconnectedSubbots } = (IS_SUBBOT ? {} : require('./subbots'));

const BOT_CFG_FILE = './bot_config.json';
const BANNER_FILE = './banner.jpg';
function loadBotCfg() {
    try { return JSON.parse(fs.readFileSync(BOT_CFG_FILE, 'utf8')); }
    catch { return { name: 'GABRIEL BOT' }; }
}
function saveBotCfg(cfg) {
    fs.writeFileSync(BOT_CFG_FILE, JSON.stringify(cfg, null, 2));
}
function getPrefix() {
    const cfg = loadBotCfg();
    const botKey = IS_SUBBOT ? String(process.env.SUBBOT_PHONE || 'subbot') : 'main';
    const map = cfg.prefixes || {};
    const val = (botKey in map) ? map[botKey] : (botKey === 'main' ? cfg.prefix : '!');
    const p = String(val || '!').trim();
    return p || '!';
}


// === SISTEMA DE PERMISOS Y GRUPOS PROGRAMADOS ===
const OWNERS = ['573206036505', '584125891414'];
const ALLOWED_FILE = './allowed_users.json';
const GROUPS_FILE = './groups_config.json';

function loadAllowed() {
    try { return JSON.parse(fs.readFileSync(ALLOWED_FILE, 'utf8')); } catch { return []; }
}
function saveAllowed(list) {
    fs.writeFileSync(ALLOWED_FILE, JSON.stringify([...new Set(list)], null, 2));
}
function loadGroupsCfg() {
    try { return JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')); }
    catch { return { groups: [], message: '', currentBlock: 0 }; }
}
function saveGroupsCfg(cfg) {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify(cfg, null, 2));
}
function getPromoMessages(cfg) {
    const map = (cfg.messages && typeof cfg.messages === 'object' && !Array.isArray(cfg.messages))
        ? { ...cfg.messages }
        : {};
    if (Object.keys(map).length === 0 && cfg.message) {
        map['1'] = cfg.message;
    }
    return Object.entries(map)
        .filter(([k, v]) => /^\d+$/.test(k) && typeof v === 'string' && v.trim())
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([k, v]) => ({ num: Number(k), text: v }));
}
function syncPromoMessages(cfg) {
    const list = getPromoMessages(cfg);
    const cleanMap = {};
    for (const item of list) cleanMap[String(item.num)] = item.text;
    cfg.messages = cleanMap;
    cfg.message = list.length ? list[0].text : '';
    if (typeof cfg.currentMsgIndex !== 'number' || cfg.currentMsgIndex < 0 || cfg.currentMsgIndex >= list.length) {
        cfg.currentMsgIndex = 0;
    }
    return list;
}
function cleanNum(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}
function getSenderNums(msg) {
    const k = msg.key || {};
    const nums = new Set();
    const rawJids = [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt].filter(Boolean);
    const lidMapObj = (typeof lidMap === 'object' && lidMap) ? lidMap : {};
    for (const j of rawJids) {
        if (!j.endsWith('@g.us') && !j.endsWith('@newsletter')) {
            const n = cleanNum(j);
            if (n) nums.add(n);
            if (lidMapObj[j]) {
                const mapped = cleanNum(lidMapObj[j]);
                if (mapped) nums.add(mapped);
            }
        }
    }
    return [...nums];
}
function isOwner(msg) {
    if (msg.key?.fromMe) return true;
    return getSenderNums(msg).some(n => OWNERS.includes(n));
}
function isAuthorized(msg) {
    if (isOwner(msg)) return true;
    const allowed = loadAllowed();
    return getSenderNums(msg).some(n => allowed.includes(n));
}

if (!global.__groupSchedulerStarted) {
    global.__groupSchedulerStarted = true;
    setInterval(global.__runPromoNow = async () => {
        const s = global.__activeSock;
        if (!s) return;
        const cfg = loadGroupsCfg();
        const promoMsgs = syncPromoMessages(cfg);
        if (!cfg.promoActive || !promoMsgs.length || !cfg.groups.length) return;

        const totalBlocks = Math.ceil(cfg.groups.length / 5);
        if (cfg.currentBlock >= totalBlocks) cfg.currentBlock = 0;
        if (cfg.currentMsgIndex >= promoMsgs.length) cfg.currentMsgIndex = 0;

        const activeMsg = promoMsgs[cfg.currentMsgIndex];
        const start = cfg.currentBlock * 5;
        const blockGroups = cfg.groups.slice(start, start + 5);
        console.log(`[SCHEDULER] Enviando Mensaje #${activeMsg.num} al Bloque ${cfg.currentBlock + 1}/${totalBlocks} (${blockGroups.length} grupos)`);

        let sentCount = 0;
        const blockNum = cfg.currentBlock + 1;
        for (const g of blockGroups) {
            try {
                await s.sendMessage(g.id, { text: activeMsg.text });
                sentCount++;
                await new Promise(r => setTimeout(r, 2000));
            } catch (e) {
                console.error('[SCHEDULER] Error enviando a', g.name, e.message);
            }
        }

        console.log('[MONITOR] Destino:', cfg.monitorGroup || 'NINGUNO');
        if (cfg.monitorGroup) {
            try {
                const icon = sentCount === blockGroups.length ? '✅' : '⚠️';
                await s.sendMessage(cfg.monitorGroup, {
                    text: `PROMOCIÓN DE BLOQUE ${blockNum}/${totalBlocks} (Mensaje #${activeMsg.num}):\n\nGrupos: ${sentCount}/${blockGroups.length} ${icon}`
                });
            } catch (eMon) {
                console.error('[ERR_MONITOR]', eMon?.message || eMon);
            }
        }

        const nextBlock = cfg.currentBlock + 1;
        if (nextBlock >= totalBlocks) {
            cfg.currentBlock = 0;
            cfg.currentMsgIndex = (cfg.currentMsgIndex + 1) % promoMsgs.length;
        } else {
            cfg.currentBlock = nextBlock;
        }
        saveGroupsCfg(cfg);
    }, 20 * 60 * 1000); // Cada 1 hora
}

const recentAudioStickers = new Map();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require('@itsliaaa/baileys');
const pino = require('pino');
const fs = require('fs');
const readline = require('readline');

const MAP_FILE = './lid_map.json';
const CHANNELS_FILE = './channels.json';

let lidMap = fs.existsSync(MAP_FILE) ? JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')) : {};
let channels = fs.existsSync(CHANNELS_FILE) ? JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8')) : [];

function saveChannels() {
    fs.writeFileSync(CHANNELS_FILE, JSON.stringify(channels, null, 2));
}

function cleanId(id) {
    if (!id) return null;
    return id.split(':')[0] + '@' + id.split('@')[1];
}

let mapSaveTimer = null;
function saveMap(lid, jid) {
    const cLid = cleanId(lid);
    const cJid = cleanId(jid);
    if (cLid?.endsWith('@lid') && cJid?.endsWith('@s.whatsapp.net')) {
        if (lidMap[cLid] !== cJid) {
            lidMap[cLid] = cJid;
            if (!mapSaveTimer) {
                mapSaveTimer = setTimeout(() => {
                    mapSaveTimer = null;
                    fs.writeFile(MAP_FILE, JSON.stringify(lidMap), () => {});
                }, 3000);
            }
        }
    }
}

const askQuestion = (text) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(text, (ans) => { rl.close(); resolve(ans); }));
};

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: false,
        keepAliveIntervalMs: 30000
    });

    if (!sock.authState.creds.registered) {
        const phoneNumber = (IS_SUBBOT ? process.env.SUBBOT_PHONE : await askQuestion('\nIngresa tu numero con codigo de pais sin + ni espacios: '));
        const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
        setTimeout(async () => {
            try { const code = await sock.requestPairingCode(cleanNumber); if (IS_SUBBOT) process.send?.({ type: 'code', code }); console.log('\n>>> TU CODIGO: ' + code + ' <<<\n'); } catch (e) { if (IS_SUBBOT) { process.send?.({ type: 'error', msg: e?.message || 'No se pudo generar código' }); process.exit(1); } }
        }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);

    let reconnecting = false;
    sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = code !== DisconnectReason.loggedOut && code !== DisconnectReason.forbidden && code !== 401 && code !== 403;
            console.log(`[${IS_SUBBOT ? 'SUBBOT:' + process.env.SUBBOT_PHONE : 'MAIN'}] Conexión cerrada (code=${code || 'unknown'}, reconnect=${shouldReconnect})`);
            if (shouldReconnect) {
                if (IS_SUBBOT) process.send?.({ type: 'reconnecting' });
                if (!reconnecting) {
                    reconnecting = true;
                    setTimeout(() => startBot(), 8000);
                }
            } else if (IS_SUBBOT) {
                process.send?.({ type: 'loggedOut' });
                process.exit(0);
            }
        } else if (connection === 'open') {
            if (fs.existsSync('.restart_jid')) { const rj = fs.readFileSync('.restart_jid', 'utf8').trim(); fs.unlinkSync('.restart_jid'); if (rj) sock.sendMessage(rj, { text: 'Bot principal reiniciado ✅' }).catch(() => {}); }
            if (IS_SUBBOT) process.send?.({ type: 'connected' }); else initSubbots(sock).catch(() => {});
            console.log('\n[OK] Bot conectado con soporte de LIDs, Stickers con sonido y Audios en Canales.\n');
        }
    });

    // Mapeo de contactos y LIDs
    const handleContacts = (contacts) => {
        for (const c of contacts || []) {
            if (c.lid && c.id) saveMap(c.lid, c.id);
            if (c.lid && c.phoneNumber) saveMap(c.lid, c.phoneNumber);
        }
    };
    sock.ev.on('messaging-history.set', ({ contacts }) => handleContacts(contacts));
    sock.ev.on('contacts.upsert', handleContacts);
    sock.ev.on('contacts.update', handleContacts);

    global.__activeSock = sock;
    sock.ev.on("messages.upsert", ({ messages }) => {
        for (const m of messages || []) {
            const inner = m?.message?.ephemeralMessage?.message || m?.message;
            if (inner?.audioStickerMessage) {
                recentAudioStickers.set(m.key.id, inner.audioStickerMessage); if (recentAudioStickers.size > 50) recentAudioStickers.delete(recentAudioStickers.keys().next().value);
                            }
        }
    });
    // === AUTO-ACEPTAR INVITACIONES DE ADMIN DE CANALES ===
    const acceptedAdminInvites = new Set();
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (type && type !== 'notify') return;
        for (const m of messages || []) {
            try {
                if (!m?.message) continue;
            if (m.key?.fromMe) continue;
                let inner = m.message;
                for (let i = 0; i < 4 && inner; i++) {
                    const next = inner.ephemeralMessage?.message || inner.viewOnceMessage?.message || inner.viewOnceMessageV2?.message || inner.viewOnceMessageV2Extension?.message;
                    if (!next) break;
                    inner = next;
                }
                const inv = inner?.newsletterAdminInviteMessage;
                if (!inv?.newsletterJid) continue;
                const msgId = m.key?.id || (inv.newsletterJid + '_' + (inv.inviteExpiration || ''));
                if (acceptedAdminInvites.has(msgId)) continue;
                acceptedAdminInvites.add(msgId);
                if (acceptedAdminInvites.size > 100) acceptedAdminInvites.delete(acceptedAdminInvites.values().next().value);
    
                const nlJid = inv.newsletterJid;
                const nlName = inv.newsletterName || nlJid;
                const tag = typeof sock.generateMessageTag === 'function' ? sock.generateMessageTag() : ('adm_' + Date.now());
                const res = await sock.query({
                    tag: 'iq',
                    attrs: { id: tag, type: 'get', to: 's.whatsapp.net', xmlns: 'w:mex' },
                    content: [{
                        tag: 'query',
                        attrs: { query_id: '6179636105471882' },
                        content: Buffer.from(JSON.stringify({ variables: { newsletter_id: nlJid } }), 'utf-8')
                    }]
                });
                const resNode = Array.isArray(res?.content) ? res.content.find(c => c?.tag === 'result') : null;
                const data = resNode?.content ? JSON.parse(resNode.content.toString('utf8')) : null;
                if (data?.errors?.length) {
                    throw new Error(data.errors.map(e => e.message || 'Error GraphQL').join(', '));
                }
                console.log(`[${IS_SUBBOT ? 'SUBBOT:' + process.env.SUBBOT_PHONE : 'MAIN'}] [AUTO-ADMIN] Aceptada invitación de canal: ${nlName} (${nlJid})`);
                if (m.key?.remoteJid) {
                    await sock.sendMessage(m.key.remoteJid, { text: `✅ Invitación de administrador aceptada automáticamente para *${nlName}*.` }, { quoted: m }).catch(() => {});
                }
            } catch (err) {
                console.error(`[${IS_SUBBOT ? 'SUBBOT:' + process.env.SUBBOT_PHONE : 'MAIN'}] [AUTO-ADMIN] Error aceptando invitación:`, err?.message || err);
            }
        }
    });

    // === RASTREADOR DE ÚLTIMO MENSAJE POR GRUPO (PARA !cleangps) ===
    const _gpPath = require('path');
    const LAST_GP_FILE = IS_SUBBOT
        ? _gpPath.join(__dirname, 'subbots', String(process.env.SUBBOT_PHONE || 'sub'), 'last_group_msgs.json')
        : _gpPath.join(__dirname, 'last_group_msgs.json');
    const lastGroupMsgs = new Map();
    try {
        if (fs.existsSync(LAST_GP_FILE)) {
            const saved = JSON.parse(fs.readFileSync(LAST_GP_FILE, 'utf8'));
            for (const [k, v] of Object.entries(saved || {})) lastGroupMsgs.set(k, v);
        }
    } catch {}
    let _saveGpTimer = null;
    const saveLastGroupMsgs = () => {
        if (_saveGpTimer) return;
        _saveGpTimer = setTimeout(() => {
            _saveGpTimer = null;
            try {
                fs.writeFileSync(LAST_GP_FILE, JSON.stringify(Object.fromEntries(lastGroupMsgs)));
            } catch {}
        }, 2000);
    };
    const recordGroupMsg = (m) => {
        try {
            const k = m?.key;
            if (!k?.id || !k?.remoteJid || !k.remoteJid.endsWith('@g.us')) return;
            if (!k.fromMe && !k.participant) return;
            const rawTs = m.messageTimestamp?.low ?? m.messageTimestamp;
            const ts = Number(rawTs);
            if (!ts || Number.isNaN(ts)) return;
            const prev = lastGroupMsgs.get(k.remoteJid);
            if (prev && prev.messageTimestamp > ts) return;
            const cleanKey = { remoteJid: k.remoteJid, id: k.id, fromMe: !!k.fromMe };
            if (!cleanKey.fromMe && k.participant) cleanKey.participant = k.participant;
            lastGroupMsgs.set(k.remoteJid, { key: cleanKey, messageTimestamp: ts });
            saveLastGroupMsgs();
        } catch {}
    };
    sock.ev.on('messaging-history.set', ({ messages }) => {
        for (const m of messages || []) recordGroupMsg(m);
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) recordGroupMsg(m);
    });

                        sock.ev.on("messages.upsert", async ({ messages, type }) => {
            if (type && type !== 'notify') return;
                for (const m of messages || []) {
                    try {
                        if (!m?.message || m.key?.fromMe) continue;
                        const jid = String(m.key?.remoteJid || '');
                        if (!jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast') || jid === 'status@broadcast') continue;
                        const senderNum = (jid.split('@')[0] || '') + ' ' + String(m.key?.remoteJidAlt || '');
                        if (senderNum.includes('584125891414')) continue;
            
                        let inner = m.message;
                        for (let i = 0; i < 5 && inner; i++) {
                            const next = inner.ephemeralMessage?.message || inner.viewOnceMessage?.message || inner.viewOnceMessageV2?.message || inner.viewOnceMessageV2Extension?.message || inner.editedMessage?.message;
                            if (!next) break;
                            inner = next;
                        }
                        if (!inner) continue;
                        if (inner.protocolMessage || inner.reactionMessage || inner.newsletterAdminInviteMessage || inner.senderKeyDistributionMessage) continue;
            
                        const txt = (inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption || inner.videoMessage?.caption || '').trim();
                        if (txt.startsWith('!')) continue;
            
                        await new Promise(r => setTimeout(r, 600));
                    } catch (err) {
                    }
                }
            });

            sock.ev.on("messages.upsert", async ({ messages }) => {
        for (const m of messages || []) {
            try {
                if (!m?.message || m.key?.fromMe) continue;
                const jid = String(m.key?.remoteJid || '');
                if (!jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@broadcast') || jid === 'status@broadcast') continue;
                const senderNum = (jid.split('@')[0] || '') + ' ' + String(m.key?.remoteJidAlt || '');
                if (senderNum.includes('584125891414')) continue;
    
                let inner = m.message;
                for (let i = 0; i < 5 && inner; i++) {
                    const next = inner.ephemeralMessage?.message || inner.viewOnceMessage?.message || inner.viewOnceMessageV2?.message || inner.viewOnceMessageV2Extension?.message || inner.editedMessage?.message;
                    if (!next) break;
                    inner = next;
                }
                if (!inner) continue;
                if (inner.protocolMessage || inner.reactionMessage || inner.newsletterAdminInviteMessage || inner.senderKeyDistributionMessage) continue;
    
                const txt = (inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption || inner.videoMessage?.caption || '').trim();
                if (txt.startsWith('!')) continue;
    
                await new Promise(r => setTimeout(r, 600));
            } catch (err) {
            }
        }
    });

    sock.ev.on("messages.upsert", async ({ messages }) => {
        for (const msg of messages) {
            const k = msg.key || {};
            if (k.participant && k.participantAlt) {
                saveMap(k.participant, k.participantAlt);
                saveMap(k.participantAlt, k.participant);
            }
            if (k.remoteJid && k.remoteJidAlt) {
                saveMap(k.remoteJid, k.remoteJidAlt);
                saveMap(k.remoteJidAlt, k.remoteJid);
            }
        }

        const msg = messages[0];
        if (!msg?.message) return;

        const remoteJid = msg.key.remoteJid;
        const mContent = msg.message?.ephemeralMessage?.message || msg.message?.viewOnceMessage?.message || msg.message;
    const rawText = (mContent?.conversation || mContent?.extendedTextMessage?.text || mContent?.imageMessage?.caption || mContent?.videoMessage?.caption || '').trim();
        const activePrefix = getPrefix();
        let text = rawText;
        let lower = rawText.toLowerCase();
        if (activePrefix !== '!') {
            if (rawText.toLowerCase().startsWith(activePrefix.toLowerCase())) {
                text = '!' + rawText.slice(activePrefix.length);
                lower = text.toLowerCase();
            } else if (rawText.startsWith('!')) {
                lower = '\u200b' + rawText.toLowerCase();
            }
        }
         if (IS_SUBBOT && /^!(serbot|bots|restartbots|delbot|delsesion)(\s|$)/.test(lower.trim())) return sock.sendMessage(remoteJid, { text: 'Solo el bot principal puede usar este comando.' }, { quoted: msg });

        
        // === COMANDO: !menu (público para cualquiera) ===
        if (lower.trim() === '!bots') {
      const l = getSubbotsStatus();
      const t = l.length ? '*SUB-BOTS ACTIVOS*\n\n' + l.map((b, i) => (i + 1) + '. +' + b.phone + ' - ' + (b.connected ? 'En linea' : 'Desconectado')).join('\n') : 'No hay sub-bots activos.';
      return sock.sendMessage(remoteJid, { text: t }, { quoted: msg });
    }
    if (lower.trim() === '!restart') {
      await sock.sendMessage(remoteJid, { text: 'Reiniciando bot principal...' }, { quoted: msg });
      fs.writeFileSync('.restart_jid', remoteJid);
      setTimeout(() => process.exit(0), 1000);
      return;
    }
    if (lower.trim() === '!reconectar') {
        const { reconnecting, needLink } = await reconnectDisconnectedSubbots();
        if (!reconnecting.length && !needLink.length) {
          return sock.sendMessage(remoteJid, { text: 'No hay ningún subs caído 🚫' }, { quoted: msg });
        }
        let res = '';
        if (reconnecting.length) {
          res += '🔄 *Reconectando ' + reconnecting.length + ' sub-bot(s):*\n' + reconnecting.map(p => '• +' + p).join('\n') + '\n\nUsa *!bots* en ~10 segundos para confirmar.';
        }
        if (needLink.length) {
          if (res) res += '\n\n';
          res += 'Los subs caídos necesitan revincular ↩️\n' + needLink.map(p => '• !serbot ' + p).join('\n');
        }
        return sock.sendMessage(remoteJid, { text: res }, { quoted: msg });
      }
      if (lower.trim() === '!cleangps') {
        if (!isOwner(msg) && !msg.key.fromMe) {
          return sock.sendMessage(remoteJid, { text: '⛔ Solo el Owner puede usar *!cleangps*.' }, { quoted: msg });
        }
        await sock.sendMessage(remoteJid, { text: '🧹 Vaciando chats de los grupos...' }, { quoted: msg });
        try {
          const groupsObj = await sock.groupFetchAllParticipating();
          const groupJids = Object.keys(groupsObj || {});
          if (!groupJids.length) {
            return sock.sendMessage(remoteJid, { text: '🚫 El bot no está en ningún grupo.' }, { quoted: msg });
          }
          let ok = 0, skipped = 0, failed = 0;
          for (const gJid of groupJids) {
            const lastMsg = lastGroupMsgs.get(gJid);
            const range = lastMsg ? [lastMsg] : { lastMessageTimestamp: Math.floor(Date.now() / 1000) };
            try {
              await sock.chatModify({ clear: true, lastMessages: range }, gJid);
              ok++;
            } catch (err) {
              failed++;
              console.error('[CLEANGPS] Error en ' + gJid + ':', err?.message || err);
            }
            await new Promise(r => setTimeout(r, 350));
          }
          let res = '✅ *Limpieza de grupos terminada*\n\n'
            + '• Vaciados: *' + ok + '/' + groupJids.length + '*';
          if (skipped) res += '\n• Omitidos (sin actividad reciente aún): *' + skipped + '*';
          if (failed) res += '\n• Con error: *' + failed + '*';
          return sock.sendMessage(remoteJid, { text: res });
        } catch (err) {
          return sock.sendMessage(remoteJid, { text: '❌ Error al obtener los grupos: ' + (err?.message || err) }, { quoted: msg });
        }
      }
      if (lower.trim() === '!restartbots') {
      const r = await restartAllSubbots(sock);
      return sock.sendMessage(remoteJid, { text: 'Sub-bots reiniciados ' + r.length + '/' + r.length + ' ✅' }, { quoted: msg });
    }
    if (lower.trim().startsWith('!delbot')) {
      const num = text.replace(/!delbot/i, '').replace(/[^0-9]/g, '');
      if (!num) return sock.sendMessage(remoteJid, { text: 'Uso: !delbot <numero>' }, { quoted: msg });
      return sock.sendMessage(remoteJid, { text: deleteSubbot(num) ? 'Sub-bot +' + num + ' eliminado.' : 'No existe sesion +' + num }, { quoted: msg });
    }
    if (lower.trim().startsWith('!delsesion')) {
      const num = text.replace(/!delsesion/i, '').replace(/[^0-9]/g, '');
      if (!num) return sock.sendMessage(remoteJid, { text: 'Uso: !delsesion <numero>' }, { quoted: msg });
      const ok = deleteSubbot(num);
      return sock.sendMessage(remoteJid, { text: ok ? 'Todos los registros y la sesion de +' + num + ' fueron eliminados ✅' : 'No se encontraron registros para +' + num }, { quoted: msg });
    }
    if (lower === '!menu') {
            const botName = loadBotCfg().name || 'GABRIEL BOT';
            const p = getPrefix();
            const cfg = loadGroupsCfg();
            const totalGroups = Array.isArray(cfg.groups) ? cfg.groups.length : 0;
            const totalBlocks = Math.max(1, Math.ceil(totalGroups / 5));
            const currentBlockNum = (Number(cfg.currentBlock || 0) % totalBlocks) + 1;
            const promoMsgs = typeof getPromoMessages === 'function'
                ? getPromoMessages(cfg)
                : (cfg.message ? [{ num: 1, text: cfg.message }] : []);
            const promoStatus = cfg.promoActive
                ? `🟢 Activa (Bloque ${currentBlockNum}/${totalBlocks})`
                : '🔴 Pausada';
            const msgsStatus = promoMsgs.length > 0
                ? `${promoMsgs.length} en secuencia`
                : 'Ninguno';

            const upSec = Math.floor(process.uptime());
            const upH = Math.floor(upSec / 3600);
            const upM = Math.floor((upSec % 3600) / 60);
            const uptimeStr = upH > 0 ? `${upH}h ${upM}m` : `${upM}m`;

            const senderJid = msg.key?.participant || msg.key?.remoteJid || '';
            const senderTag = senderJid ? '@' + senderJid.split('@')[0].split(':')[0] : (msg.pushName || 'usuario');
            const mentions = (senderJid.endsWith('@s.whatsapp.net') || senderJid.endsWith('@lid')) ? [senderJid] : [];

            const menuText = [
                `╭━━━〔 ${botName} 🪉 〕━━━╮`,
                `┃ 👋 Hey  ${senderTag} !`,
                `┃ ⚙️ Prefijo: \`${p}\`  |  ⏱️ ${uptimeStr}`,
                `┃ 📢 Promo: ${promoStatus}`,
                `┃ 👥 Grupos: ${totalGroups}  |  📡 Canales: ${channels.length}`,
                `┃ 💬 Mensajes: ${msgsStatus}`,
                '╰━━━━━━━━━━━━━━━━━━━━━╯',
                '',
                '> *📢 PROMOCIÓN Y GRUPOS*',
                `┣ \`${p}grupos\` — Lista con ID y links`,
                `┣ \`${p}mensaje [n] <txt>\` — Secuencia cada 20m`,
                `┣ \`${p}delmensaje [n]\` — Borrar mensaje(s)`,
                `┣ \`${p}scan\` — Sincronizar y limpiar listas`,
                `┣ \`${p}iniciar\` / \`${p}detener\` — Control de ciclo`,
                `┗ \`${p}monitor\` — Fijar grupo de reportes`,
                '',
                '> *📡 CANALES, STICKERS Y AUDIOS*',
                `┣ \`${p}staudio\` — Crear sticker con sonido`,
                `┣ \`${p}stsubir\` — Subir stickers a canales`,
                `┣ \`${p}subiraudio\` — Subir audios a canales`,
                `┣ \`${p}canales\` — Canales registrados`,
                `┣ \`${p}aggcanal <link>\` — Añadir canal`,
                `┗ \`${p}delcanal <n>\` — Quitar canal`,
                '',
                '> *🛡️ ADMINISTRACIÓN*',
                `┣ \`${p}promover\` / \`${p}remover\` — Admins del bot`,
                `┣ \`${p}setprefix <p>\` — Cambiar prefijo`,
                `┣ \`${p}newbanner\` / \`${p}newbannerall\` — Cambiar banner`,
                `┗ \`${p}setname <txt>\` — Cambiar nombre`,
                '',
                `_🪉 Powered by ${botName} • v2.0_`
            ].join('\n');

            if (fs.existsSync(BANNER_FILE)) {
                await sock.sendMessage(remoteJid, {
                    image: fs.readFileSync(BANNER_FILE),
                    caption: menuText,
                    mentions
                }, { quoted: msg });
            } else {
                await sock.sendMessage(remoteJid, { text: menuText, mentions }, { quoted: msg });
            }
            return;
        }

        // === FILTRO DE PERMISOS PARA TODOS LOS DEMÁS COMANDOS ===
        if (lower.startsWith('!') && lower !== '!staudio' && !isAuthorized(msg)) {
            return;
        }

        // === COMANDO: !bots ===
        if (false) {
            const subs = getSubbotsStatus();
            const onlineSubs = subs.filter((b) => b.connected);
            let txt = `🤖 *ESTADO DE BOTS*\n\n• *Bot Principal:* 🟢 En línea\n• *Sub-bots conectados:* ${onlineSubs.length}/${subs.length}`;
            if (subs.length > 0) {
                txt += '\n\n' + subs.map((b) => `${b.connected ? '🟢' : '🔴'} *+${b.phone}*`).join('\n');
            }
            await sock.sendMessage(remoteJid, { text: txt });
            return;
        }

        // === COMANDO: !restartbots ===
        if (false) {
            if (!isOwner(msg)) {
                await sock.sendMessage(remoteJid, { text: '⛔ Solo el Owner puede usar *!restartbots*.' });
                return;
            }
            await sock.sendMessage(remoteJid, { text: '🔄 Reiniciando todos los sub-bots...' });
            const restarted = await restartAllSubbots(sock);
            await sock.sendMessage(remoteJid, { text: `✅ Sub-bots reiniciados (${restarted.length}).` });
            return;
        }

        // === COMANDO: !restart ===
        if (lower === '!restart') {
            if (!isOwner(msg)) {
                await sock.sendMessage(remoteJid, { text: '⛔ Solo el Owner puede usar *!restart*.' });
                return;
            }
            await sock.sendMessage(remoteJid, { text: '♻️ Reiniciando bot principal...' });
            exec('pm2 restart wa-bot', () => process.exit(0));
            return;
        }

        // === COMANDO: !serbot <número> (SOLO OWNER) ===
        if (lower.startsWith('!serbot')) {
      if (!isOwner && !msg.key.fromMe) return sock.sendMessage(remoteJid, { text: '⛔ Solo el Owner puede usar !serbot.' }, { quoted: msg });
            if (!isOwner(msg)) {
                await sock.sendMessage(remoteJid, { text: '⛔ Solo el Owner puede usar *!serbot*.' });
                return;
            }
            const rawNum = text.slice(7).replace(/[^0-9]/g, '');
            if (rawNum.length < 8) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Escribe un número válido con código de país. Ejemplo:\n*!serbot 584121234567*' });
                return;
            }
            await sock.sendMessage(remoteJid, { text: `⏳ Generando código de vinculación para *+${rawNum}*...` });
            await startSubbot(rawNum, remoteJid, sock);
            return;
        }

        // === COMANDO: !monitor <enlace> ===
        if (lower.startsWith('!monitor')) {
            const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
            if (!match) {
                if (remoteJid.endsWith('@g.us')) {
                    const cfg = loadGroupsCfg();
                    cfg.monitorGroup = remoteJid;
                    saveGroupsCfg(cfg);
                    await sock.sendMessage(remoteJid, { text: '✅ *Este grupo* quedó configurado como monitor de reportes.' });
                    return;
                }
                await sock.sendMessage(remoteJid, { text: '⚠️ Escribe *!monitor* dentro del grupo de reportes o envía *!monitor <enlace>*.' });
                return;
            }
            const inviteCode = match[1];
            try {
                let monJid = null;
                try {
                    monJid = await sock.groupAcceptInvite(inviteCode);
                } catch (eJoin) {
                    const info = await sock.groupGetInviteInfo(inviteCode);
                    monJid = info?.id;
                }
                if (!monJid) throw new Error('No se pudo obtener el ID del grupo.');
                const cfg = loadGroupsCfg();
                cfg.monitorGroup = monJid;
                saveGroupsCfg(cfg);
                await sock.sendMessage(remoteJid, { text: '✅ Grupo monitor configurado. Cada vez que se promocione un bloque se enviará el reporte ahí.' });
            } catch (err) {
                await sock.sendMessage(remoteJid, { text: '❌ No pude unirme ni leer ese grupo: ' + (err?.message || err) });
            }
            return;
        }

        // === COMANDO: !promocionar ===
        if (lower === '!promocionar' || lower === '!promociónar') {
            const cfg = loadGroupsCfg();
            if (!cfg.message || !cfg.groups.length) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Primero guarda un mensaje con *!mensaje* y agrega al menos un grupo con *!agggrupo*.' });
                return;
            }
            cfg.promoActive = true;
            saveGroupsCfg(cfg);
            await sock.sendMessage(remoteJid, { text: '✅ Ciclo de promoción *ACTIVADO*. Se enviará a los bloques de grupos cada 20 minutos.' });
            if (global.__runPromoNow) global.__runPromoNow();
            return;
        }

        // === COMANDO: !stoppromo ===
        if (lower === '!stoppromo') {
            const cfg = loadGroupsCfg();
            cfg.promoActive = false;
            saveGroupsCfg(cfg);
            await sock.sendMessage(remoteJid, { text: '🛑 Ciclo de promoción *DETENIDO*. Usa *!promocionar* para reanudarlo.' });
            return;
        }

        // === COMANDO: !admins ===
        if (lower === '!admins') {
            const ownersList = ['573206036505', '584125891414'];
            let allowed = [];
            try {
                if (fs.existsSync('allowed_users.json')) {
                    const data = JSON.parse(fs.readFileSync('allowed_users.json', 'utf8'));
                    allowed = Array.isArray(data) ? data : (data.users || []);
                }
            } catch (e) {}

            let txt = '*🪪 USUARIOS AUTORIZADOS*\n\n';
            txt += '*👑 OWNERS:*\n';
            ownersList.forEach((o, i) => { txt += `${i + 1}. +${o}\n`; });

            txt += '\n*👤 ADMINS / PROMOVIDOS:*\n';
            if (allowed.length === 0) {
                txt += '_No hay usuarios promovidos todavía._';
            } else {
                allowed.forEach((u, i) => {
                    const clean = String(u).split('@')[0];
                    txt += `${i + 1}. +${clean}\n`;
                });
            }

            await sock.sendMessage(remoteJid, { text: txt });
            return;
        }

        
        // === COMANDO: !nombre <texto> (Solo Owner) ===
        if (lower.startsWith('!nombre')) {
            if (!isOwner(msg)) {
                return sock.sendMessage(remoteJid, { text: 'Solo el Owner puede cambiar el nombre del bot.' }, { quoted: msg });
            }
            const nuevoNombre = text.slice(7).trim();
            if (!nuevoNombre) {
                return sock.sendMessage(remoteJid, { text: 'Escribe el nuevo nombre.\nEjemplo: *!nombre GABRIEL BOT*' }, { quoted: msg });
            }
            const cfg = loadBotCfg();
            cfg.name = nuevoNombre;
            saveBotCfg(cfg);
            return sock.sendMessage(remoteJid, { text: `Nombre del bot actualizado a: *${nuevoNombre}*` }, { quoted: msg });
        }

        // === COMANDO: !scan (Solo Owner) ===
        if (lower === '!scan') {
            if (!isAuthorized(msg)) {
                return sock.sendMessage(remoteJid, { text: 'Solo el Owner o admins promovidos pueden ejecutar este comando.' }, { quoted: msg });
            }
            await sock.sendMessage(remoteJid, { text: '🔍 Escaneando grupos y canales... Espera un momento.' }, { quoted: msg });

            // 1. Escanear grupos (agregar nuevos + limpiar en los que ya no está)
            const cfg = loadGroupsCfg();
            const botCfg = loadBotCfg();
            const allGroups = Array.isArray(cfg.groups) ? cfg.groups : [];
            const monitorIds = new Set([
                cfg.monitorJid, cfg.monitorGroup, cfg.monitor,
                botCfg.monitorJid, botCfg.monitorGroup, botCfg.monitor
            ].filter(Boolean));

            let participating = null;
            let groupScanErr = null;
            try {
                participating = await sock.groupFetchAllParticipating();
            } catch (e) {
                groupScanErr = e?.message || String(e);
            }

            const keptGroups = [];
            const removedGroups = [];
            const addedGroups = [];

            if (!groupScanErr && participating) {
                const activeGroupIds = new Set(Object.keys(participating));
                const existingIds = new Set();

                for (const g of allGroups) {
                    if (activeGroupIds.has(g.id)) {
                        const meta = participating[g.id];
                        if (meta?.subject) g.name = meta.subject;
                        keptGroups.push(g);
                        existingIds.add(g.id);
                    } else {
                        removedGroups.push(g);
                    }
                }

                // Agregar grupos nuevos en los que está el bot
                for (const [gid, meta] of Object.entries(participating)) {
                    if (existingIds.has(gid)) continue;
                    if (monitorIds.has(gid)) continue;
                    if (meta?.isCommunity) continue;

                    let inviteCode = '';
                    try {
                        inviteCode = (await sock.groupInviteCode(gid)) || '';
                    } catch {
                        inviteCode = '';
                    }
                    const newEntry = {
                        id: gid,
                        name: meta?.subject || 'Sin nombre',
                        inviteCode
                    };
                    keptGroups.push(newEntry);
                    addedGroups.push(newEntry);
                }

                if (removedGroups.length > 0 || addedGroups.length > 0) {
                    cfg.groups = keptGroups;
                    saveGroupsCfg(cfg);
                }
            } else {
                keptGroups.push(...allGroups);
            }

            // 2. Escanear canales
            const keptChannels = [];
            const removedChannels = [];
            for (const c of channels) {
                let inChannel = false;
                try {
                    if (typeof sock.newsletterMetadata === 'function') {
                        const meta = await sock.newsletterMetadata('jid', c.id);
                        const role = String(meta?.viewer_metadata?.role || meta?.role || '').toUpperCase();
                        if (['OWNER', 'ADMIN', 'SUBSCRIBER'].includes(role)) {
                            inChannel = true;
                        }
                    } else {
                        inChannel = true;
                    }
                } catch {
                    inChannel = false;
                }
                if (inChannel) {
                    keptChannels.push(c);
                } else {
                    removedChannels.push(c);
                }
            }

            if (removedChannels.length > 0) {
                channels.splice(0, channels.length, ...keptChannels);
                saveChannels();
            }

            // 3. Armar reporte con Nombre, ID y Link
            const lines = [];
            lines.push('✅ *ESCANEO COMPLETADO*');
            lines.push('');
            if (groupScanErr) {
                lines.push(`⚠️ Error al consultar grupos: ${groupScanErr}`);
            } else {
                lines.push(`👥 *Grupos:* +${addedGroups.length} agregados | -${removedGroups.length} eliminados | ${keptGroups.length} activos`);
            }
            lines.push(`📢 *Canales:* -${removedChannels.length} eliminados | ${keptChannels.length} activos`);

            if (addedGroups.length > 0) {
                lines.push('');
                lines.push('🆕 *GRUPOS AGREGADOS:*');
                for (const g of addedGroups) {
                    const link = g.inviteCode ? `https://chat.whatsapp.com/${g.inviteCode}` : 'Sin enlace (bot no es admin)';
                    lines.push(`Nombre del grupo: ${g.name || 'Sin nombre'}\nID: ${g.id}\nLink: ${link}`);
                    lines.push('');
                }
            }

            if (removedGroups.length > 0) {
                lines.push('');
                lines.push('🗑️ *GRUPOS ELIMINADOS:*');
                for (const g of removedGroups) {
                    const link = g.inviteCode ? `https://chat.whatsapp.com/${g.inviteCode}` : 'Sin enlace';
                    lines.push(`Nombre del grupo: ${g.name || 'Sin nombre'}\nID: ${g.id}\nLink: ${link}`);
                    lines.push('');
                }
            }

            if (removedChannels.length > 0) {
                lines.push('');
                lines.push('🗑️ *CANALES ELIMINADOS:*');
                for (const c of removedChannels) {
                    const link = c.inviteCode ? `https://whatsapp.com/channel/${c.inviteCode}` : 'Sin enlace';
                    lines.push(`Nombre del canal: ${c.name || 'Sin nombre'}\nID: ${c.id}\nLink: ${link}`);
                    lines.push('');
                }
            }

            if (addedGroups.length === 0 && removedGroups.length === 0 && removedChannels.length === 0 && !groupScanErr) {
                lines.push('');
                lines.push('✨ Todo al día: no hubo grupos nuevos ni eliminados.');
            }

            const fullText = lines.join('\n').trim();
            const maxLen = 3500;
            for (let i = 0; i < fullText.length; i += maxLen) {
                await sock.sendMessage(remoteJid, { text: fullText.slice(i, i + maxLen) }, { quoted: i === 0 ? msg : undefined });
            }
            return;
        }

        // === COMANDO: !setprefix <prefijo> (Solo Owner) ===
        if (lower.startsWith('!setprefix')) {
            if (!isOwner(msg)) {
                return sock.sendMessage(remoteJid, { text: 'Solo el Owner puede cambiar el prefijo del bot.' }, { quoted: msg });
            }
            const newPrefix = text.slice(10).trim();
            const curr = getPrefix();
            if (!newPrefix) {
                return sock.sendMessage(remoteJid, { text: `Prefijo actual: *${curr}*\nUso: *${curr}setprefix <nuevo_prefijo>*\nEjemplo: *${curr}setprefix .*` }, { quoted: msg });
            }
            if (newPrefix.length > 3 || /\s/.test(newPrefix)) {
                return sock.sendMessage(remoteJid, { text: 'El prefijo debe tener entre 1 y 3 caracteres y sin espacios.' }, { quoted: msg });
            }
            const cfg = loadBotCfg();
            const botKey = IS_SUBBOT ? String(process.env.SUBBOT_PHONE || 'subbot') : 'main';
            if (!cfg.prefixes || typeof cfg.prefixes !== 'object') cfg.prefixes = {};
            cfg.prefixes[botKey] = newPrefix;
            if (!IS_SUBBOT) cfg.prefix = newPrefix;
            saveBotCfg(cfg);
            return sock.sendMessage(remoteJid, { text: `Prefijo actualizado a *${newPrefix}* ✅\nAhora usa *${newPrefix}menu* para ver los comandos.` }, { quoted: msg });
        }

        // === COMANDO: !newbanner (Solo Owner) ===
        if (lower === '!newbanner' || lower === '!newbannerall') {
            if (!isOwner(msg)) {
                return sock.sendMessage(remoteJid, { text: 'Solo el Owner puede cambiar el banner.' }, { quoted: msg });
            }
            const ctx = mContent?.extendedTextMessage?.contextInfo;
            const quotedImg = ctx?.quotedMessage?.imageMessage;
            const directImg = mContent?.imageMessage;

            if (!quotedImg && !directImg) {
                return sock.sendMessage(remoteJid, { text: 'Envía una foto con *!newbanner* o responde a una foto con *!newbanner*.' }, { quoted: msg });
            }
            try {
                const targetMsg = directImg
                    ? msg
                    : { key: { remoteJid, id: ctx.stanzaId, participant: ctx.participant }, message: { imageMessage: quotedImg } };
                const imgBuf = await downloadMediaMessage(
                    targetMsg,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                if (lower === '!newbannerall') {
                const _path = require('path');
                fs.writeFileSync(_path.join(__dirname, 'banner.jpg'), imgBuf);
                let subCount = 0;
                const subsDir = _path.join(__dirname, 'subbots');
                if (fs.existsSync(subsDir)) {
                    for (const entry of fs.readdirSync(subsDir, { withFileTypes: true })) {
                        if (entry.isDirectory()) {
                            try {
                                fs.writeFileSync(_path.join(subsDir, entry.name, 'banner.jpg'), imgBuf);
                                subCount++;
                            } catch {}
                        }
                    }
                }
                return sock.sendMessage(remoteJid, {
                    text: `✅ Banner global actualizado en el bot principal y en *${subCount}* subbot(s). Usa *${getPrefix()}menu* para verlo.`
                }, { quoted: msg });
            }
            fs.writeFileSync(BANNER_FILE, imgBuf);
            return sock.sendMessage(remoteJid, { text: `✅ Banner actualizado correctamente. Usa *${getPrefix()}menu* para verlo.` }, { quoted: msg });
            } catch (err) {
                console.error('ERR_NEWBANNER:', err);
                return sock.sendMessage(remoteJid, { text: 'Error al guardar la imagen del banner.' }, { quoted: msg });
            }
        }

        // === COMANDOS DE PERMISOS (SOLO OWNER) ===
        if (lower.startsWith('!promover') || lower.startsWith('!remover')) {
            if (!isOwner(msg)) {
                return sock.sendMessage(remoteJid, { text: 'Solo el Owner puede usar este comando.' }, { quoted: msg });
            }
            const ctx = msg.message.extendedTextMessage?.contextInfo;
            const mentioned = ctx?.mentionedJid?.[0] || ctx?.participant;
            const argNum = text.split(/\s+/).slice(1).join('').replace(/\D/g, '');
            let targetNum = argNum || cleanNum(mentioned);

            if (mentioned && mentioned.endsWith('@lid')) {
                try {
                    const lm = (typeof lidMap === 'object' && lidMap) ? lidMap : {};
                    if (lm[mentioned]) targetNum = cleanNum(lm[mentioned]);
                } catch {}
            }

            if (!targetNum) {
                return sock.sendMessage(remoteJid, { text: 'Indica un número (con código de país), menciona o responde a la persona.\nEjemplo: *!promover 584121234567*' }, { quoted: msg });
            }

            let allowed = loadAllowed();
            if (lower.startsWith('!promover')) {
                if (!allowed.includes(targetNum)) {
                    allowed.push(targetNum);
                    saveAllowed(allowed);
                }
                return sock.sendMessage(remoteJid, { text: `Usuario *${targetNum}* agregado a la lista de autorizados.` }, { quoted: msg });
            } else {
                allowed = allowed.filter(n => n !== targetNum);
                saveAllowed(allowed);
                return sock.sendMessage(remoteJid, { text: `Usuario *${targetNum}* removido de la lista de autorizados.` }, { quoted: msg });
            }
        }

        // === COMANDO: !grupos ===
        if (lower === '!grupos') {
            const cfg = loadGroupsCfg();
            if (cfg.groups.length === 0) {
                return sock.sendMessage(remoteJid, { text: 'No hay grupos registrados.\nUsa: *!agggrupo https://chat.whatsapp.com/...*' }, { quoted: msg });
            }
            const totalBlocks = Math.ceil(cfg.groups.length / 5);
            let out = `*GRUPOS PROGRAMADOS (${cfg.groups.length})*\n`;
            out += `Próximo bloque a enviar: *Bloque ${(cfg.currentBlock % totalBlocks) + 1}*\n`;
            const _pMsgs = getPromoMessages(cfg); const _actMsg = _pMsgs[(cfg.currentMsgIndex || 0) % Math.max(1, _pMsgs.length)]; out += `Mensajes activos: ${_pMsgs.length ? `${_pMsgs.length} (En turno: Mensaje #${_actMsg.num})` : 'No (usa !mensaje)'}\n\n`;
            for (let b = 0; b < totalBlocks; b++) {
                out += `*— Bloque ${b + 1} —*\n`;
                const slice = cfg.groups.slice(b * 5, b * 5 + 5);
                slice.forEach((g, idx) => {
                    const link = g.inviteCode ? `https://chat.whatsapp.com/${g.inviteCode}` : 'Sin enlace';
                    out += `${b * 5 + idx + 1}. Nombre del grupo: *${g.name || 'Sin nombre'}*\nID: \`${g.id}\`\nLink: ${link}\n\n`;
                });
            }
            const fullGrupos = out.trim();
            for (let i = 0; i < fullGrupos.length; i += 3500) {
                await sock.sendMessage(remoteJid, { text: fullGrupos.slice(i, i + 3500) }, { quoted: i === 0 ? msg : undefined });
            }
            return;
        }

        // === COMANDO: !agggrupo <enlace> ===
        if (lower.startsWith('!agggrupo')) {
            const match = text.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/i);
            if (!match) {
                return sock.sendMessage(remoteJid, { text: 'Enlace inválido. Ejemplo:\n*!agggrupo https://chat.whatsapp.com/ABC123...*' }, { quoted: msg });
            }
            const inviteCode = match[1];
            try {
                const info = await sock.groupGetInviteInfo(inviteCode);
                const id = info.id;
                const name = info.subject || 'Grupo sin nombre';
                try { await sock.groupAcceptInvite(inviteCode); } catch {}

                const cfg = loadGroupsCfg();
                if (cfg.groups.some(g => g.id === id)) {
                    return sock.sendMessage(remoteJid, { text: `El grupo *${name}* ya está en la lista.` }, { quoted: msg });
                }
                cfg.groups.push({ id, name, inviteCode });
                saveGroupsCfg(cfg);
                const blockNum = Math.ceil(cfg.groups.length / 5);
                return sock.sendMessage(remoteJid, { text: `Grupo agregado al *Bloque ${blockNum}*:\n• ${name}` }, { quoted: msg });
            } catch (err) {
                console.error('ERR_AGGGROUP:', err);
                return sock.sendMessage(remoteJid, { text: 'No pude leer o unirme a ese grupo. Verifica que el enlace sea válido.' }, { quoted: msg });
            }
        }

        // === COMANDO: !delgrupo <enlace> ===
        if (lower.startsWith('!delgrupo')) {
            const match = text.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/i);
            if (!match) {
                return sock.sendMessage(remoteJid, { text: 'Enlace inválido. Ejemplo:\n*!delgrupo https://chat.whatsapp.com/ABC123...*' }, { quoted: msg });
            }
            const inviteCode = match[1];
            const cfg = loadGroupsCfg();
            let idx = cfg.groups.findIndex(g => g.inviteCode === inviteCode);
            if (idx === -1) {
                try {
                    const info = await sock.groupGetInviteInfo(inviteCode);
                    idx = cfg.groups.findIndex(g => g.id === info.id);
                } catch {}
            }
            if (idx === -1) {
                return sock.sendMessage(remoteJid, { text: 'Ese grupo no está en tu lista.' }, { quoted: msg });
            }
            const removed = cfg.groups.splice(idx, 1)[0];
            const totalBlocks = Math.max(1, Math.ceil(cfg.groups.length / 5));
            if (cfg.currentBlock >= totalBlocks) cfg.currentBlock = 0;
            saveGroupsCfg(cfg);
            return sock.sendMessage(remoteJid, { text: `Grupo *${removed.name}* eliminado. Los bloques fueron reordenados automáticamente.` }, { quoted: msg });
        }

        // === COMANDO: !mensaje <texto> ===
        if (lower === '!mensaje' || lower.startsWith('!mensaje ')) {
            const p = getPrefix();
            const rawArg = text.slice(8).trim();
            const cfg = loadGroupsCfg();
            const list = syncPromoMessages(cfg);

            // Sin argumentos: listar mensajes programados
            if (!rawArg) {
                if (list.length === 0) {
                    return sock.sendMessage(remoteJid, {
                        text: `No hay mensajes programados.\n\nEjemplos:\n*${p}mensaje Hola a todos* (Mensaje 1)\n*${p}mensaje 2 Segundo texto* (Mensaje 2)`
                    }, { quoted: msg });
                }
                const currIdx = cfg.currentMsgIndex % list.length;
                const summary = list.map((item, idx) => {
                    const mark = idx === currIdx ? ' ▶️ *(En turno)*' : '';
                    const preview = item.text.length > 140 ? item.text.slice(0, 140) + '...' : item.text;
                    return `*Mensaje ${item.num}*${mark}:\n${preview}`;
                }).join('\n\n');
                return sock.sendMessage(remoteJid, {
                    text: `📋 *MENSAJES PROGRAMADOS (${list.length}):*\n\n${summary}\n\nUsa *${p}mensaje <n> <texto>* para agregar/editar o *${p}delmensaje <n>* para borrar uno.`
                }, { quoted: msg });
            }

            let slot = 1;
            let msgText = rawArg;
            const numOnly = rawArg.match(/^(\d+)$/);
            if (numOnly) {
                return sock.sendMessage(remoteJid, {
                    text: `Escribe el texto después del número.\nEjemplo: *${p}mensaje ${numOnly[1]} Tu texto aquí*`
                }, { quoted: msg });
            }
            const numMatch = rawArg.match(/^(\d+)\s+([\s\S]+)$/);
            if (numMatch) {
                slot = parseInt(numMatch[1], 10);
                msgText = numMatch[2].trim();
                if (slot < 1) {
                    return sock.sendMessage(remoteJid, { text: 'El número de mensaje debe ser 1 o mayor.' }, { quoted: msg });
                }
            }

            if (!cfg.messages || typeof cfg.messages !== 'object' || Array.isArray(cfg.messages)) {
                cfg.messages = {};
                if (cfg.message) cfg.messages['1'] = cfg.message;
            }
            cfg.messages[String(slot)] = msgText;
            const updated = syncPromoMessages(cfg);
            saveGroupsCfg(cfg);

            return sock.sendMessage(remoteJid, {
                text: `✅ *Mensaje ${slot}* guardado.\nTotal en secuencia: *${updated.length}* mensaje(s).\nAl completar todos los bloques con un mensaje, pasará automáticamente al siguiente.`
            }, { quoted: msg });
        }

        // === COMANDO: !delmensaje ===
        if (lower === '!delmensaje' || lower.startsWith('!delmensaje ')) {
            const rawArg = text.slice(11).trim();
            const cfg = loadGroupsCfg();
            syncPromoMessages(cfg);

            if (rawArg && /^\d+$/.test(rawArg)) {
                const slot = String(parseInt(rawArg, 10));
                if (!cfg.messages || !cfg.messages[slot]) {
                    return sock.sendMessage(remoteJid, { text: `No existe un Mensaje ${slot} guardado.` }, { quoted: msg });
                }
                delete cfg.messages[slot];
                const remaining = syncPromoMessages(cfg);
                saveGroupsCfg(cfg);
                return sock.sendMessage(remoteJid, {
                    text: `🗑️ *Mensaje ${slot}* eliminado. Quedan *${remaining.length}* mensaje(s) en la secuencia.`
                }, { quoted: msg });
            }

            cfg.messages = {};
            cfg.message = '';
            cfg.currentMsgIndex = 0;
            saveGroupsCfg(cfg);
            return sock.sendMessage(remoteJid, { text: '🗑️ Todos los mensajes programados fueron eliminados. Los envíos automáticos quedan pausados.' }, { quoted: msg });
        }

        // === COMANDO: !canales ===
        if (lower === '!canales') {
            if (channels.length === 0) {
                return sock.sendMessage(remoteJid, { text: 'No hay canales guardados.\nUsa: *!aggcanal https://whatsapp.com/channel/...*' }, { quoted: msg });
            }
            const list = channels.map((c, i) => {
                const link = c.inviteCode ? `https://whatsapp.com/channel/${c.inviteCode}` : 'Sin enlace';
                return `${i + 1}. Nombre del canal: *${c.name || 'Sin nombre'}*\nID: \`${c.id}\`\nLink: ${link}`;
            }).join('\n\n');
            const fullCanales = `*Canales registrados (${channels.length}):*\n\n${list}`;
            for (let i = 0; i < fullCanales.length; i += 3500) {
                await sock.sendMessage(remoteJid, { text: fullCanales.slice(i, i + 3500) }, { quoted: i === 0 ? msg : undefined });
            }
            return;
        }

        // === COMANDO: !aggcanal <enlace> ===
        if (lower.startsWith('!aggcanal')) {
            const match = text.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/i);
            if (!match) {
                return sock.sendMessage(remoteJid, { text: 'Enlace invalido. Ejemplo:\n*!aggcanal https://whatsapp.com/channel/0029Va...*' }, { quoted: msg });
            }

            const inviteCode = match[1];
            try {
                const meta = await sock.newsletterMetadata('invite', inviteCode);
                const id = meta.id;
                const name = meta.name || meta.thread_metadata?.name?.text || 'Canal sin nombre';

                if (channels.some(c => c.id === id)) {
                    return sock.sendMessage(remoteJid, { text: `El canal *${name}* ya esta en la lista.` }, { quoted: msg });
                }

                channels.push({ id, name, inviteCode });
                saveChannels();
                return sock.sendMessage(remoteJid, { text: `Canal agregado correctamente:\n• *Nombre:* ${name}\n• *ID:* ${id}` }, { quoted: msg });
            } catch (err) {
                console.error('Error al obtener canal:', err);
                return sock.sendMessage(remoteJid, { text: 'No pude leer ese canal. Verifica que el enlace sea correcto y publico.' }, { quoted: msg });
            }
        }

        // === COMANDO: !del canal <enlace> (o !delcanal <enlace>) ===
        if (lower.startsWith('!del canal') || lower.startsWith('!delcanal')) {
            const match = text.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/i);
            if (!match) {
                return sock.sendMessage(remoteJid, { text: 'Enlace invalido. Ejemplo:\n*!del canal https://whatsapp.com/channel/0029Va...*' }, { quoted: msg });
            }

            const inviteCode = match[1];
            let index = channels.findIndex(c => c.inviteCode === inviteCode);

            if (index === -1) {
                try {
                    const meta = await sock.newsletterMetadata('invite', inviteCode);
                    index = channels.findIndex(c => c.id === meta.id);
                } catch {}
            }

            if (index === -1) {
                return sock.sendMessage(remoteJid, { text: 'Ese canal no esta en tu lista.' }, { quoted: msg });
            }

            const removed = channels.splice(index, 1)[0];
            saveChannels();
            return sock.sendMessage(remoteJid, { text: `Canal eliminado de la lista:\n• *Nombre:* ${removed.name}\n• *ID:* ${removed.id}` }, { quoted: msg });
        }

        // === COMANDO: !stsubir (stickers normales y con sonido) ===
        if(lower==='!stsubir'||lower.startsWith('!stsubir ')){
            if (channels.length === 0) {
                return sock.sendMessage(remoteJid, { text: "No tienes canales en la lista. Agrega uno primero con *!aggcanal*" }, { quoted: msg });
            }
const stArg = lower.slice(8).trim();
        let targetCh = channels;
        if (stArg) {
            const picked = new Set();
            const parts = stArg.split(/[\s,]+/).filter(Boolean);
            for (const p of parts) {
                if (/^\d+$/.test(p)) {
                    const chIdx = +p - 1;
                    if (chIdx < 0 || chIdx >= channels.length) {
                        return sock.sendMessage(remoteJid, { text: `Canal inválido: *${p}* (usa números del 1 al ${channels.length})` }, { quoted: msg });
                    }
                    picked.add(chIdx);
                } else if (/^\d+-\d+$/.test(p)) {
                    const [a, b] = p.split('-').map(Number);
                    if (a < 1 || b < 1 || a > channels.length || b > channels.length) {
                        return sock.sendMessage(remoteJid, { text: `Rango inválido: *${p}* (usa números del 1 al ${channels.length})` }, { quoted: msg });
                    }
                    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) picked.add(i - 1);
                } else {
                    return sock.sendMessage(remoteJid, { text: `Formato inválido: *${p}* (ej: !stsubir 1,2,3 o !stsubir 1-3)` }, { quoted: msg });
                }
            }
            targetCh = [...picked].map(i => channels[i]);
        }


            const ctx = msg.message.extendedTextMessage?.contextInfo;
            const quoted = ctx?.quotedMessage;
            const cachedAudioSt = recentAudioStickers.get(ctx?.stanzaId);
            const audioSticker = cachedAudioSt?.message?.stickerMessage || cachedAudioSt?.stickerMessage || quoted?.audioStickerMessage?.message?.stickerMessage || quoted?.audioStickerMessage?.stickerMessage;
                        const stickerMsg = audioSticker || quoted?.stickerMessage;

            if (!stickerMsg) {
                return sock.sendMessage(remoteJid, { text: "Debes responder directamente a un *sticker* (normal o con sonido) con *!stsubir*." }, { quoted: msg });
            }

                        const totalCh = targetCh.length;
            const isSound = !!audioSticker;
            const tipoLower = isSound ? "stickers con sonido" : "stickers";
            const tipoCap = isSound ? "Stickers con sonido" : "Stickers";
            const safeSend = async (text, quotedMsg = null) => {
              try {
                return await sock.sendMessage(remoteJid, { text }, quotedMsg ? { quoted: quotedMsg } : {});
              } catch {
                return await sock.sendMessage(remoteJid, { text }).catch(() => null);
              }
            };

            const progMsg = await safeSend(`Subiendo ${tipoLower} en 0/${totalCh} canal/es`, msg);

            try {
              const { prepareWAMessageMedia, proto } = require("@itsliaaa/baileys");
              const baseKey = { remoteJid, id: ctx.stanzaId, participant: ctx.participant };

              const stBuf = await downloadMediaMessage(
                { key: baseKey, message: { stickerMessage: stickerMsg } },
                "buffer",
                {},
                { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
              );

              let auBuf = null;
              if (audioSticker?.audioMessage) {
                auBuf = await downloadMediaMessage(
                  { key: baseKey, message: { audioMessage: audioSticker.audioMessage } },
                  "buffer",
                  {},
                  { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
                );
              }

              let ok = 0;
              let failed = [];

              for (const ch of targetCh) {
                try {
                  if (auBuf) {
                    const stMedia = await prepareWAMessageMedia(
                      { sticker: stBuf, mimetype: stickerMsg.mimetype || "image/webp", isAnimated: !!stickerMsg.isAnimated, width: stickerMsg.width, height: stickerMsg.height },
                      { upload: sock.waUploadToServer, jid: ch.id }
                    );
                    const auMedia = await prepareWAMessageMedia(
                      { audio: auBuf, mimetype: audioSticker.audioMessage.mimetype || "audio/ogg; codecs=opus", seconds: audioSticker.audioMessage.seconds || 5 },
                      { upload: sock.waUploadToServer, jid: ch.id }
                    );
                    stMedia.stickerMessage.audioMessage = auMedia.audioMessage;
                    const waMsg = proto.Message.fromObject({
                      audioStickerMessage: { message: { stickerMessage: stMedia.stickerMessage } }
                    });
                    await sock.relayMessage(ch.id, waMsg, {});
                  } else {
                    await sock.sendMessage(ch.id, {
                      sticker: stBuf,
                      mimetype: stickerMsg.mimetype || "image/webp",
                      isAnimated: !!stickerMsg.isAnimated,
                      width: stickerMsg.width,
                      height: stickerMsg.height
                    });
                  }
                  ok++;
                  if (progMsg?.key) {
                    await sock.sendMessage(remoteJid, {
                      text: `Subiendo ${tipoLower} en ${ok}/${totalCh} canal/es`,
                      edit: progMsg.key
                    }).catch(() => {});
                  }
                } catch (err) {
                  console.error("ERR_STSUBIR:", ch.id, err);
                  failed.push(`${ch.name || ch.id}: ${err?.message || "Error al enviar"}`);
                }
              }

              if (failed.length === 0) {
                await safeSend(`✅ ${tipoCap} subidos exitosamente en ${ok}/${totalCh} canal/es`, msg);
              } else if (ok > 0) {
                await safeSend(
                  `⚠️ ${tipoCap} subidos en ${ok}/${totalCh} canal/es\n\n❌ Falló el envío en ${failed.length} canal/es:\n` + failed.map(f => `• ${f}`).join("\n"),
                  msg
                );
              } else {
                await safeSend(
                  `❌ Falló el envío de ${tipoLower} (0/${totalCh} canal/es)\n\nMotivo:\n` + failed.map(f => `• ${f}`).join("\n"),
                  msg
                );
              }
            } catch (err) {
              console.error("ERR_STSUBIR_GLOBAL:", err);
              await safeSend(`❌ Falló el envío de ${tipoLower}: ${err?.message || "No se pudo descargar o procesar el sticker."}`, msg);
            }
            return;
      }

        // === COMANDO: !subiraudio (notas de voz y audios) ===
        if (lower === '!staudio') {
        await handleStAudio(sock, msg, remoteJid, recentAudioStickers);
        return;
      }
      if (lower === '!subiraudio' || lower.startsWith('!subiraudio ')) {
            if (channels.length === 0) {
                return sock.sendMessage(remoteJid, { text: 'No tienes canales en la lista. Agrega uno primero con *!aggcanal*' }, { quoted: msg });
            }

            const auArg = lower.slice(11).trim();
            let targetCh = channels;
            if (auArg) {
                const picked = new Set();
                const parts = auArg.split(/[\s,]+/).filter(Boolean);
                for (const p of parts) {
                    if (/^\d+$/.test(p)) {
                        const chIdx = +p - 1;
                        if (chIdx < 0 || chIdx >= channels.length) {
                            return sock.sendMessage(remoteJid, { text: `Canal inválido: *${p}* (usa números del 1 al ${channels.length})` }, { quoted: msg });
                        }
                        picked.add(chIdx);
                    } else if (/^\d+-\d+$/.test(p)) {
                        const [a, b] = p.split('-').map(Number);
                        if (a < 1 || b < 1 || a > channels.length || b > channels.length) {
                            return sock.sendMessage(remoteJid, { text: `Rango inválido: *${p}* (usa números del 1 al ${channels.length})` }, { quoted: msg });
                        }
                        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) picked.add(i - 1);
                    } else {
                        return sock.sendMessage(remoteJid, { text: `Formato inválido: *${p}* (ej: !subiraudio 1,2,3 o !subiraudio 1-3)` }, { quoted: msg });
                    }
                }
                targetCh = [...picked].map(i => channels[i]);
            }

            const ctx = msg.message.extendedTextMessage?.contextInfo;
            const quoted = ctx?.quotedMessage;
            const innerQuoted = quoted?.ephemeralMessage?.message || quoted?.viewOnceMessage?.message || quoted?.viewOnceMessageV2?.message || quoted;
            const audioMsg = innerQuoted?.audioMessage || quoted?.audioMessage;

            if (!audioMsg) {
                return sock.sendMessage(remoteJid, { text: 'Debes responder directamente a un *audio* o *nota de voz* con *!subiraudio*.' }, { quoted: msg });
            }

            const totalCh = targetCh.length;
            const safeSend = async (text, quotedMsg = null) => {
                try {
                    return await sock.sendMessage(remoteJid, { text }, quotedMsg ? { quoted: quotedMsg } : {});
                } catch {
                    return await sock.sendMessage(remoteJid, { text }).catch(() => null);
                }
            };

            const progMsg = await safeSend(`Subiendo audio en 0/${totalCh} canal/es`, msg);

            try {
                const quotedMsgObj = {
                    key: { remoteJid, id: ctx.stanzaId, participant: ctx.participant },
                    message: innerQuoted || quoted
                };

                const buffer = await downloadMediaMessage(
                    quotedMsgObj,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );

                let ok = 0;
                let failed = [];

                for (const ch of targetCh) {
                    try {
                        await sock.sendMessage(ch.id, {
                            audio: buffer,
                            mimetype: audioMsg.mimetype || 'audio/ogg; codecs=opus',
                            ptt: audioMsg.ptt !== undefined ? audioMsg.ptt : true
                        });
                        ok++;
                        if (progMsg?.key) {
                            await sock.sendMessage(remoteJid, {
                                text: `Subiendo audio en ${ok}/${totalCh} canal/es`,
                                edit: progMsg.key
                            }).catch(() => {});
                        }
                    } catch (e) {
                        console.error(`Error subiendo audio a ${ch.name}:`, e.message);
                        failed.push(`${ch.name || ch.id}: ${e?.message || 'Error al enviar'}`);
                    }
                }

                if (failed.length === 0) {
                    await safeSend(`✅ Audio subido exitosamente en ${ok}/${totalCh} canal/es`, msg);
                } else if (ok > 0) {
                    await safeSend(
                        `⚠️ Audio subido en ${ok}/${totalCh} canal/es\n\n❌ Falló el envío en ${failed.length} canal/es:\n` + failed.map(f => `• ${f}`).join('\n'),
                        msg
                    );
                } else {
                    await safeSend(
                        `❌ Falló el envío del audio (0/${totalCh} canal/es)\n\nMotivo:\n` + failed.map(f => `• ${f}`).join('\n'),
                        msg
                    );
                }
            } catch (err) {
                console.error('Error descargando audio:', err);
                await safeSend(`❌ Falló el envío del audio: ${err?.message || 'Intenta reenviarlo y volver a usar !subiraudio.'}`, msg);
            }
            return;
        }

        // === COMANDO: !id ===
        if (lower.startsWith('!id')) {
            const ctx = msg.message.extendedTextMessage?.contextInfo;
            const rawTarget = ctx?.mentionedJid?.[0] || ctx?.participant;

            if (!rawTarget) {
                return sock.sendMessage(remoteJid, { text: 'Menciona a un usuario o responde a su mensaje. Ej: !id @usuario' }, { quoted: msg });
            }

            const target = cleanId(rawTarget);
            let resolvedJid = target.endsWith('@s.whatsapp.net') ? target : lidMap[target];
            let resolvedLid = target.endsWith('@lid') ? target : Object.keys(lidMap).find(k => lidMap[k] === target);

            if (!resolvedJid && resolvedLid && sock.signalRepository?.lidMapping?.getPNForLID) {
                try {
                    const pn = await sock.signalRepository.lidMapping.getPNForLID(resolvedLid);
                    if (pn) {
                        resolvedJid = cleanId(pn.includes('@') ? pn : `${pn}@s.whatsapp.net`);
                        saveMap(resolvedLid, resolvedJid);
                    }
                } catch {}
            }

            if (remoteJid.endsWith('@g.us') && (!resolvedJid || !resolvedLid)) {
                try {
                    const meta = await sock.groupMetadata(remoteJid);
                    for (const p of meta.participants) {
                        const candidates = [p.id, p.lid, p.jid, p.phoneNumber].filter(Boolean).map(cleanId);
                        const pLid = candidates.find(c => c.endsWith('@lid'));
                        const pJid = candidates.find(c => c.endsWith('@s.whatsapp.net'));
                        if (pLid && pJid) saveMap(pLid, pJid);

                        if (candidates.includes(target)) {
                            if (pJid) resolvedJid = pJid;
                            if (pLid) resolvedLid = pLid;
                        }
                    }
                } catch (e) {
                    console.error('Error en groupMetadata:', e.message);
                }
            }

            const phone = resolvedJid ? '+' + resolvedJid.split('@')[0] : 'Oculto por WhatsApp (sin mapeo disponible)';
            const reply = `*Datos del usuario:*\n• *Numero:* ${phone}\n• *JID:* ${resolvedJid || 'No disponible'}\n• *LID:* ${resolvedLid || 'No disponible'}`;
            await sock.sendMessage(remoteJid, { text: reply }, { quoted: msg });
        }
    });
}

startBot();
