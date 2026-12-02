const fs = require('fs');

// 1. Parchear subbots.js
let sub = fs.readFileSync('subbots.js', 'utf8');

if (!sub.includes('e.loggedOut = true')) {
  sub = sub.replace(
    'e.stop = true; e.connected = false;',
    'e.stop = true; e.connected = false; e.loggedOut = true;'
  );
}

if (!sub.includes('async function reconnectDisconnectedSubbots')) {
  const fnCode = `async function reconnectDisconnectedSubbots() {
  const reconnecting = [];
  const needLink = [];
  const phones = new Set([...bots.keys()]);
  if (fs.existsSync(BASE)) {
    for (const n of fs.readdirSync(BASE)) {
      if (/^\\d+$/.test(n)) phones.add(n);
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
`;
  sub = sub.replace('async function restartAllSubbots()', fnCode + 'async function restartAllSubbots()');
}

if (!sub.includes('reconnectDisconnectedSubbots }') && !sub.includes('reconnectDisconnectedSubbots,')) {
  sub = sub.replace(
    /module\.exports\s*=\s*\{([^}]+)\};/,
    (m, inner) => `module.exports = {${inner.trim()}, reconnectDisconnectedSubbots };`
  );
}

fs.writeFileSync('subbots.js', sub);

// 2. Parchear index.js
let idx = fs.readFileSync('index.js', 'utf8');

if (!idx.includes('reconnectDisconnectedSubbots')) {
  idx = idx.replace(
    /(\bconst\s*\{[^}]*\brestartAllSubbots\b)([^}]*\}\s*=\s*require\(['"]\.\/subbots['"]\))/,
    '$1, reconnectDisconnectedSubbots$2'
  );
}

if (!idx.includes("'!reconectar'")) {
  const reCmd = /(else\s+)?if\s*\(([^)]*['"]!restartbots['"][^)]*)\)\s*\{/;
  const match = idx.match(reCmd);
  if (!match) {
    console.error('NO_MATCH_RESTARTBOTS');
    process.exit(1);
  }
  const elsePrefix = match[1] || '';
  const newCond = match[2].replace('!restartbots', '!reconectar');
  const handler = `${elsePrefix}if (${newCond}) {
        const { reconnecting, needLink } = await reconnectDisconnectedSubbots();
        if (!reconnecting.length && !needLink.length) {
          return sock.sendMessage(remoteJid, { text: '✅ Todos los sub-bots ya están en línea.' }, { quoted: msg });
        }
        let res = '';
        if (reconnecting.length) {
          res += '🔄 *Reconectando ' + reconnecting.length + ' sub-bot(s):*\\n' + reconnecting.map(p => '• +' + p).join('\\n') + '\\n\\nUsa *!bots* en ~10 segundos para confirmar.';
        }
        if (needLink.length) {
          if (res) res += '\\n\\n';
          res += '⚠️ *Sesión cerrada (requieren nueva vinculación):*\\n' + needLink.map(p => '• !serbot ' + p).join('\\n');
        }
        return sock.sendMessage(remoteJid, { text: res }, { quoted: msg });
      } ${elsePrefix ? 'else ' : ''}if (${match[2]}) {`;

  idx = idx.replace(reCmd, handler);
}

if (!idx.includes('*!reconectar*') && idx.includes('*!restartbots*')) {
  idx = idx.replace(
    '• *!restartbots*',
    '• *!reconectar*\\n> Reconecta solo los sub-bots desconectados.\\n• *!restartbots*'
  );
}

fs.writeFileSync('index.js', idx);
console.log('RECONECTAR_OK');
