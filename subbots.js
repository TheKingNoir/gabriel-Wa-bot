const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = require('@itsliaaa/baileys');

const SUBBOTS_DIR = path.join(__dirname, 'subbots');
const activeSubbots = new Map();
const subbotMeta = new Map();
const subbotNotifyTargets = new Map();
const startedSchedulers = new Set();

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
        groupsFile: path.join(dir, 'groups_config.json')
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
        return {
            groups: [],
            message: '',
            currentBlock: 0,
            promoActive: false,
            monitorGroup: ''
        };
    }
}

function saveSubCfg(groupsFile, cfg) {
    fs.writeFileSync(groupsFile, JSON.stringify(cfg, null, 2));
}

function extractText(msg) {
    const m = msg.message || {};
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        ''
    ).trim();
}

function startSubScheduler(phoneNumber, groupsFile) {
    if (startedSchedulers.has(phoneNumber)) return;
    startedSchedulers.add(phoneNumber);

    const runCycle = async () => {
        const sock = activeSubbots.get(phoneNumber);
        if (!sock) return;

        const cfg = loadSubCfg(groupsFile);
        if (!cfg.promoActive || !cfg.message || !cfg.groups.length) return;

        const totalBlocks = Math.ceil(cfg.groups.length / 5);
        if (cfg.currentBlock >= totalBlocks) cfg.currentBlock = 0;

        const start = cfg.currentBlock * 5;
        const blockGroups = cfg.groups.slice(start, start + 5);
        const blockNum = cfg.currentBlock + 1;

        console.log(`[SUBBOT:${phoneNumber}] Bloque ${blockNum}/${totalBlocks} (${blockGroups.length} grupos)`);

        let sentCount = 0;
        for (const g of blockGroups) {
            try {
                await sock.sendMessage(g.id, { text: cfg.message });
                sentCount++;
                await new Promise((r) => setTimeout(r, 2000));
            } catch (e) {
                console.error(`[SUBBOT:${phoneNumber}] Error enviando a ${g.id}:`, e?.message || e);
            }
        }

        if (cfg.monitorGroup) {
            try {
                const icon = sentCount === blockGroups.length ? '✅' : '⚠️';
                await sock.sendMessage(cfg.monitorGroup, {
                    text: `PROMOCIÓN DE BLOQUE ${blockNum}:\n\nGrupos: ${sentCount}/${blockGroups.length} ${icon}`
                });
            } catch (eMon) {
                console.error(`[SUBBOT:${phoneNumber}] Error monitor:`, eMon?.message || eMon);
            }
        }

        cfg.currentBlock = (cfg.currentBlock + 1) % totalBlocks;
        saveSubCfg(groupsFile, cfg);
    };

    setInterval(runCycle, 20 * 60 * 1000);
    activeSubbots.set(phoneNumber + ':runNow', runCycle);
}

async function startSubbot(phoneNumber, notifyJid = null, mainSock = null) {
    const { clean, dir, authDir, groupsFile } = getSubbotPaths(phoneNumber);
    if (!clean) throw new Error('Número inválido.');

    ensureDir(dir);
    ensureDir(authDir);
    if (!fs.existsSync(groupsFile)) {
        saveSubCfg(groupsFile, loadSubCfg(groupsFile));
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: false
    });

    const linkedAt = Math.floor(Date.now() / 1000);
    activeSubbots.set(clean, sock);
    subbotMeta.set(clean, { phone: clean, linkedAt, connected: false });
    startSubScheduler(clean, groupsFile);

    if (!sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(clean);
                console.log(`[SUBBOT:${clean}] Código de vinculación: ${code}`);
                if (mainSock && notifyJid) {
                    subbotNotifyTargets.set(clean, { mainSock, notifyJid });
                    await mainSock.sendMessage(notifyJid, {
                        text: `🤖 *SUB-BOT PREPARADO*\n\n• *Número:* +${clean}\n• *Código de vinculación:* *${code}*\n\nEntrégale este código para vincular su sesión. Su lista de grupos, mensaje y monitor serán independientes.`
                    });
                }
            } catch (err) {
                console.error(`[SUBBOT:${clean}] Error generando código:`, err?.message || err);
                if (mainSock && notifyJid) {
                    await mainSock.sendMessage(notifyJid, {
                        text: `❌ No pude generar el código para +${clean}: ${err?.message || err}`
                    });
                }
            }
        }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messaging-history.set', () => {
        // Ignorar historial previo para no cargar datos antiguos
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = true;
         console.log(`[SUBBOT:${clean}] Conectado.`);
         const target = subbotNotifyTargets.get(clean);
         if (target?.mainSock && target?.notifyJid && !target.notified) {
             target.notified = true;
             target.mainSock.sendMessage(target.notifyJid, {
                 text: `✅ *SUB-BOT VINCULADO Y EN LÍNEA*\n\n• *Número:* +${clean}\n• *Estado:* Conectado y listo para usar.`
             }).catch(() => {});
         }
        } else if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`[SUBBOT:${clean}] Desconectado (${statusCode}). Reconectar: ${shouldReconnect}`);
            if (subbotMeta.has(clean)) subbotMeta.get(clean).connected = false;
            if (shouldReconnect) {
                setTimeout(() => startSubbot(clean).catch(() => {}), 4000);
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const msg = messages[0];
        const metaInfo = subbotMeta.get(clean);
        const msgTs = Number(msg?.messageTimestamp || 0);
        if (metaInfo?.linkedAt && msgTs && msgTs < metaInfo.linkedAt) return;
        if (!msg?.message || msg.key?.fromMe) return;

        const remoteJid = msg.key.remoteJid;
        const text = extractText(msg);
        if (!text.startsWith('!')) return;

        const lower = text.toLowerCase();
        const cfg = loadSubCfg(groupsFile);

        if (lower.startsWith('!agggrupo')) {
            const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
            if (!match) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Envía un enlace válido de grupo.' });
                return;
            }
            const inviteCode = match[1];
            try {
                const jid = await sock.groupAcceptInvite(inviteCode);
                const meta = await sock.groupMetadata(jid).catch(() => ({}));
                if (!cfg.groups.some((g) => g.id === jid)) {
                    cfg.groups.push({ id: jid, name: meta.subject || jid, inviteCode });
                    saveSubCfg(groupsFile, cfg);
                }
                const blockNum = Math.ceil(cfg.groups.length / 5);
                await sock.sendMessage(remoteJid, {
                    text: `✅ Grupo agregado a *Bloque ${blockNum}* (${cfg.groups.length} grupos en este sub-bot).`
                });
            } catch (e) {
                await sock.sendMessage(remoteJid, { text: `❌ No pude agregar el grupo: ${e?.message || e}` });
            }
            return;
        }

        if (lower.startsWith('!delgrupo')) {
            const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
            if (!match) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Envía el enlace del grupo a quitar.' });
                return;
            }
            const before = cfg.groups.length;
            cfg.groups = cfg.groups.filter((g) => g.inviteCode !== match[1]);
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, {
                text: cfg.groups.length < before ? '🗑️ Grupo eliminado de la lista de este sub-bot.' : '⚠️ Ese grupo no estaba en la lista.'
            });
            return;
        }

        if (lower.startsWith('!mensaje')) {
            const body = text.slice(8).trim();
            if (!body) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Escribe el mensaje después de *!mensaje*.' });
                return;
            }
            cfg.message = body;
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, { text: '✅ Mensaje guardado para este sub-bot (bloques de 5 grupos cada 20 minutos).' });
            return;
        }

        if (lower === '!delmensaje') {
            cfg.message = '';
            cfg.promoActive = false;
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, { text: '🗑️ Mensaje borrado y envíos pausados en este sub-bot.' });
            return;
        }

        if (lower === '!promocionar' || lower === '!promociónar') {
            if (!cfg.message || !cfg.groups.length) {
                await sock.sendMessage(remoteJid, { text: '⚠️ Configura *!mensaje* y agrega grupos con *!agggrupo* primero.' });
                return;
            }
            cfg.promoActive = true;
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, { text: '✅ Ciclo de promoción *ACTIVADO* en este sub-bot (cada 20 minutos).' });
            const runNow = activeSubbots.get(clean + ':runNow');
            if (runNow) runNow();
            return;
        }

        if (lower === '!stoppromo') {
            cfg.promoActive = false;
            saveSubCfg(groupsFile, cfg);
            await sock.sendMessage(remoteJid, { text: '🛑 Ciclo de promoción *DETENIDO* en este sub-bot.' });
            return;
        }

        if (lower.startsWith('!monitor')) {
            const match = text.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
            if (!match) {
                if (remoteJid.endsWith('@g.us')) {
                    cfg.monitorGroup = remoteJid;
                    saveSubCfg(groupsFile, cfg);
                    await sock.sendMessage(remoteJid, { text: '✅ *Este grupo* quedó como monitor de este sub-bot.' });
                    return;
                }
                await sock.sendMessage(remoteJid, { text: '⚠️ Usa *!monitor* dentro del grupo o envía *!monitor <enlace>*.' });
                return;
            }
            try {
                const monJid = await sock.groupAcceptInvite(match[1]);
                cfg.monitorGroup = monJid;
                saveSubCfg(groupsFile, cfg);
                await sock.sendMessage(remoteJid, { text: '✅ Grupo monitor configurado para este sub-bot.' });
            } catch (e) {
                await sock.sendMessage(remoteJid, { text: `❌ No pude configurar el monitor: ${e?.message || e}` });
            }
        }
    });

    return sock;
}

async function initSubbots(mainSock) {
    ensureDir(SUBBOTS_DIR);
    const entries = fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true });
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const phone = entry.name.replace(/[^0-9]/g, '');
        if (!phone) continue;
        const authCreds = path.join(SUBBOTS_DIR, phone, 'auth_info', 'creds.json');
        if (fs.existsSync(authCreds)) {
            startSubbot(phone, null, mainSock).catch((e) => {
                console.error(`[SUBBOT:${phone}] Error al auto-iniciar:`, e?.message || e);
            });
        }
    }
}


function getSubbotsStatus() {
    const list = [];
    for (const [phone, meta] of subbotMeta.entries()) {
        list.push({
            phone,
            connected: Boolean(meta.connected),
            linkedAt: meta.linkedAt
        });
    }
    return list;
}

async function restartAllSubbots(mainSock = null) {
    const phones = new Set();
    for (const phone of activeSubbots.keys()) {
        if (!phone.endsWith(':runNow')) phones.add(phone);
    }
    if (fs.existsSync(SUBBOTS_DIR)) {
        for (const entry of fs.readdirSync(SUBBOTS_DIR, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                const clean = entry.name.replace(/[^0-9]/g, '');
                if (clean) phones.add(clean);
            }
        }
    }

    for (const phone of phones) {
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
