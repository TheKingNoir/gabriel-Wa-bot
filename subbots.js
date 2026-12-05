const { proto } = require('@itsliaaa/baileys');
const { fork } = require('child_process'), fs = require('fs'), path = require('path');
const ROOT = __dirname, BASE = path.join(ROOT, 'subbots');
fs.mkdirSync(BASE, { recursive: true });
const bots = new Map();
let mainSock = null;
function spawnBot(phone, jid, sock) {
  const c = String(phone).replace(/[^0-9]/g, '');
  if (!c) return null;
  const old = bots.get(c);
  if (old?.proc) { old.stop = true; try { old.proc.kill(); } catch {} }
  const dir = path.join(BASE, c);
  fs.mkdirSync(dir, { recursive: true });
  if (jid) { try { fs.rmSync(path.join(dir, 'auth_info'), { recursive: true, force: true }); } catch {} }
  ['allowed_users.json', 'admins.json'].forEach(f => {
    const s = path.join(ROOT, f), d = path.join(dir, f);
    if (fs.existsSync(s) && !fs.existsSync(d)) fs.copyFileSync(s, d);
  });
  const e = { phone: c, connected: false, stop: false, proc: null };
  const p = fork(path.join(ROOT, 'index.js'), [], { cwd: dir, env: { ...process.env, SUBBOT_MODE: '1', SUBBOT_PHONE: c } });
  e.proc = p; bots.set(c, e);
  const fail = (why) => { const s = mainSock || sock; if (!jid || !s) return; console.log('[SUBBOT-MGR] Fail', c, why); const t = jid; jid = null; e.stop = true; try { p.kill(); } catch {} bots.delete(c); try { fs.rmSync(path.join(dir, 'auth_info'), { recursive: true, force: true }); } catch {} s.sendMessage(t, { text: `❌ Falló la vinculación de *${c}*: ${why}` }).catch(() => {}); };
  const tm = jid ? setTimeout(() => { if (!e.connected) fail('Tiempo agotado (2 min).'); }, 120000) : null;
  p.on('message', async m => {
    if (!m) return;
    const s = mainSock || sock;
    if (m.type === 'code' && jid && s) {
      console.log('[SUBBOT-MGR] Código generado para', c);
      const code = String(m.code || '');
      try {
        const waMsg = proto.Message.fromObject({
          viewOnceMessage: {
            message: {
              messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
              interactiveMessage: {
                body: { text: `📲 *Código de vinculación para ${c}*\n\nCódigo: *${code}*\n\nToca el botón de abajo para copiarlo y pégalo en WhatsApp → Dispositivos vinculados.` },
                footer: { text: 'Expira en 2 minutos' },
                nativeFlowMessage: {
                  buttons: [{
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copiar código', id: 'copy_code', copy_code: code })
                  }]
                }
              }
            }
          }
        });
        await s.relayMessage(jid, waMsg, {
          additionalNodes: [{
            tag: 'biz',
            attrs: {},
            content: [{
              tag: 'interactive',
              attrs: { type: 'native_flow', v: '1' },
              content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
            }]
          }]
        });
      } catch {
        await s.sendMessage(jid, { text: `📲 Código para *${c}*:` }).catch(() => {});
        await s.sendMessage(jid, { text: code }).catch(() => {});
      }
    } else if (m.type === 'connected') {
      if (tm) clearTimeout(tm); e.connected = true;
      console.log('[SUBBOT-MGR] Conectado:', c);
      if (jid && s) { s.sendMessage(jid, { text: `✅ Sub-bot *${c}* vinculado y conectado.` }).catch(() => {}); jid = null; }
    } else if (m.type === 'reconnecting') { e.connected = false;
    } else if (m.type === 'loggedOut') { if (tm) clearTimeout(tm); if (jid) fail('Sesión rechazada o cerrada.'); else { e.stop = true; e.connected = false; e.loggedOut = true; } }
    else if (m.type === 'error') { if (tm) clearTimeout(tm); fail(m.msg || 'Error al vincular.'); }
  });
  p.on('exit', () => { if (tm) clearTimeout(tm); e.connected = false; if (jid) fail('Se cerró antes de vincular.'); else if (!e.stop && bots.get(c) === e) setTimeout(() => { if (!e.stop && fs.existsSync(dir)) spawnBot(c); }, 3000); });
  return e;
}
async function startSubbot(n, jid, sock) { if (sock) mainSock = sock; const c = String(n).replace(/[^0-9]/g, ''); if (!c) return sock.sendMessage(jid, { text: 'Número inválido.' }); await sock.sendMessage(jid, { text: `⏳ Iniciando vinculación para *${c}*...` }); spawnBot(c, jid, sock); }
async function initSubbots(sock) { if (sock) mainSock = sock;
  let delay = 0;
  for (const n of fs.readdirSync(BASE)) {
    if (!/^\d+$/.test(n) || bots.has(n)) continue;
    const credsPath = path.join(BASE, n, 'auth_info', 'creds.json');
    if (!fs.existsSync(credsPath)) continue;
    try { if (!JSON.parse(fs.readFileSync(credsPath, 'utf8')).registered) continue; } catch { continue; }
    setTimeout(() => { if (!bots.has(n)) spawnBot(n); }, delay);
    delay += 1500;
  }
}
const getSubbotsStatus = () => [...bots.values()].map(b => ({ phone: b.phone, connected: b.connected }));
async function reconnectDisconnectedSubbots() {
  const reconnecting = [];
  const needLink = [];
  const phones = new Set([...bots.keys()]);
  if (fs.existsSync(BASE)) {
    for (const n of fs.readdirSync(BASE)) {
      if (/^\d+$/.test(n)) phones.add(n);
    }
  }
  let delay = 0;
  for (const p of phones) {
    const b = bots.get(p);
    if (b && b.connected) continue;
    const credsPath = path.join(BASE, p, 'auth_info', 'creds.json');
    let registered = false;
    try {
      if (fs.existsSync(credsPath)) {
        registered = !!JSON.parse(fs.readFileSync(credsPath, 'utf8')).registered;
      }
    } catch {}
    if ((b && b.loggedOut) || !registered) {
      needLink.push(p);
      continue;
    }
    reconnecting.push(p);
    setTimeout(() => spawnBot(p), delay);
    delay += 1500;
  }
  return { reconnecting, needLink };
}
async function restartAllSubbots() { const l = [...bots.keys()]; l.forEach(p => spawnBot(p)); return l; }
function deleteSubbot(n) { const c = String(n).replace(/[^0-9]/g, ''), e = bots.get(c), d = path.join(BASE, c); if (!e && !fs.existsSync(d)) return false; if (e) { e.stop = true; try { e.proc?.kill(); } catch {} bots.delete(c); } fs.rmSync(d, { recursive: true, force: true }); return true; }
['exit','SIGINT','SIGTERM'].forEach(s => process.on(s, () => bots.forEach(b => { b.stop = true; try { b.proc?.kill(); } catch {} })));
module.exports = {startSubbot, initSubbots, getSubbotsStatus, restartAllSubbots, deleteSubbot, reconnectDisconnectedSubbots };
