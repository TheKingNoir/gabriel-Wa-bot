const { fork } = require('child_process'), fs = require('fs'), path = require('path');
const ROOT = __dirname, BASE = path.join(ROOT, 'subbots');
fs.mkdirSync(BASE, { recursive: true });
const bots = new Map();
function spawnBot(phone, jid, sock) {
  const c = String(phone).replace(/[^0-9]/g, '');
  if (!c) return null;
  const old = bots.get(c);
  if (old?.proc) { old.stop = true; try { old.proc.kill(); } catch {} }
  const dir = path.join(BASE, c);
  fs.mkdirSync(dir, { recursive: true });
  ['allowed_users.json', 'admins.json'].forEach(f => {
    const s = path.join(ROOT, f), d = path.join(dir, f);
    if (fs.existsSync(s) && !fs.existsSync(d)) fs.copyFileSync(s, d);
  });
  const e = { phone: c, connected: false, stop: false, proc: null };
  const p = fork(path.join(ROOT, 'index.js'), [], { cwd: dir, env: { ...process.env, SUBBOT_MODE: '1', SUBBOT_PHONE: c } });
  e.proc = p; bots.set(c, e);
  const fail = (why) => { if (!jid || !sock) return; const t = jid; jid = null; e.stop = true; try { p.kill(); } catch {} bots.delete(c); try { fs.rmSync(path.join(dir, 'auth_info'), { recursive: true, force: true }); } catch {} sock.sendMessage(t, { text: `❌ Falló la vinculación de *${c}*: ${why}` }).catch(() => {}); };
  const tm = jid ? setTimeout(() => { if (!e.connected) fail('Tiempo agotado (2 min).'); }, 120000) : null;
  p.on('message', async m => {
    if (!m) return;
    if (m.type === 'code' && jid && sock) {
      await sock.sendMessage(jid, { text: `📲 Código para *${c}* (copia el siguiente mensaje):` }).catch(() => {});
      await sock.sendMessage(jid, { text: `${m.code}` }).catch(() => {});
    } else if (m.type === 'connected') {
      if (tm) clearTimeout(tm); e.connected = true;
      if (jid && sock) { sock.sendMessage(jid, { text: `✅ Sub-bot *${c}* vinculado y conectado.` }).catch(() => {}); jid = null; }
    } else if (m.type === 'loggedOut') { if (tm) clearTimeout(tm); if (jid) fail('Sesión rechazada o cerrada.'); else { e.stop = true; e.connected = false; } }
    else if (m.type === 'error') { if (tm) clearTimeout(tm); fail(m.msg || 'Error al vincular.'); }
  });
  p.on('exit', () => { if (tm) clearTimeout(tm); e.connected = false; if (jid) fail('Se cerró antes de vincular.'); else if (!e.stop && bots.get(c) === e) setTimeout(() => { if (!e.stop && fs.existsSync(dir)) spawnBot(c); }, 3000); });
  return e;
}
async function startSubbot(n, jid, sock) { const c = String(n).replace(/[^0-9]/g, ''); if (!c) return sock.sendMessage(jid, { text: 'Número inválido.' }); await sock.sendMessage(jid, { text: `⏳ Iniciando vinculación para *${c}*...` }); spawnBot(c, jid, sock); }
async function initSubbots() { for (const n of fs.readdirSync(BASE)) if (/^\d+$/.test(n) && fs.existsSync(path.join(BASE, n, 'auth_info'))) spawnBot(n); }
const getSubbotsStatus = () => [...bots.values()].map(b => ({ phone: b.phone, connected: b.connected }));
async function restartAllSubbots() { const l = [...bots.keys()]; l.forEach(p => spawnBot(p)); return l; }
function deleteSubbot(n) { const c = String(n).replace(/[^0-9]/g, ''), e = bots.get(c), d = path.join(BASE, c); if (!e && !fs.existsSync(d)) return false; if (e) { e.stop = true; try { e.proc?.kill(); } catch {} bots.delete(c); } fs.rmSync(d, { recursive: true, force: true }); return true; }
['exit','SIGINT','SIGTERM'].forEach(s => process.on(s, () => bots.forEach(b => { b.stop = true; try { b.proc?.kill(); } catch {} })));
module.exports = { startSubbot, initSubbots, getSubbotsStatus, restartAllSubbots, deleteSubbot };
