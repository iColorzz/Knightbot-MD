require('dotenv').config();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const cron = require('node-cron');
const fs = require('fs');
const crypto = require('crypto');

const GESTOR    = (process.env.GESTOR_URL || '').replace(/\/+$/, '');
const WA_KEY    = process.env.WA_KEY || '';
const NUMBER    = (process.env.WA_NUMBER || '').replace(/\D/g, '');   // chip que envía los avisos
const MIN_DELAY = +(process.env.MIN_DELAY || 20);                     // segundos entre mensajes
const MAX_DELAY = +(process.env.MAX_DELAY || 45);
const FORWARD   = (process.env.FORWARD || 'on') !== 'off';            // reenviar respuestas de clientes al dueño
const SENT_FILE = './sent.json', STATE_FILE = './state.json';
const norm10 = n => { n = String(n || '').replace(/\D/g, ''); return n.length === 10 ? '52' + n : n; };
const OWNER     = norm10(process.env.OWNER);                           // tu número principal
const CMD_PIN   = String(process.env.CMD_PIN || '').trim();            // clave para .soy (si WhatsApp oculta tu número)

const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch (e) { return d; } };
const writeJ = (f, v) => { try { fs.writeFileSync(f, JSON.stringify(v)); } catch (e) {} };
let sent = readJ(SENT_FILE, {});
let state = Object.assign({ paused: false, time: '', admins: [] }, readJ(STATE_FILE, {}));
const saveSent = () => writeJ(SENT_FILE, sent), saveState = () => writeJ(STATE_FILE, state);

// Hora del envío: la de .hora (state) o la del .env (SEND_CRON) o 10:00
const cronFromTime = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? `${+m[2]} ${+m[1]} * * *` : null; };
const currentCron = () => cronFromTime(state.time) || process.env.SEND_CRON || '0 10 * * *';
const cronLabel = c => { const p = c.split(' '); return /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) ? `${p[1].padStart(2, '0')}:${p[0].padStart(2, '0')}` : c; };

const fold = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const hashOf = (cid, keys) => crypto.createHash('sha1').update(cid + '|' + keys.join('~')).digest('hex');
const sleep  = ms => new Promise(r => setTimeout(r, ms));
const rnd    = (a, b) => Math.floor(a + Math.random() * (b - a));

let sock, ready = false, running = false, polling = false, task = null, retryTask = null, ownerJid = null, reconnecting = false;

// Espera a que WhatsApp esté conectado (hasta ms). Devuelve si quedó conectado.
async function waitReady(ms) {
  const end = Date.now() + ms;
  while (!ready && Date.now() < end) await sleep(5000);
  return ready;
}

// En México hay cuentas registradas como 52+10 dígitos y otras como 521+10: se pregunta a WhatsApp cuál existe.
// Devuelve null solo si WhatsApp contestó que no existe; si no se pudo preguntar (sin conexión), lanza error.
async function resolveJid(phone) {
  phone = norm10(phone);
  const cands = [phone];
  if (/^52\d{10}$/.test(phone)) cands.push('521' + phone.slice(2));
  if (/^521\d{10}$/.test(phone)) cands.push('52' + phone.slice(3));
  let err = null;
  for (const c of cands) {
    try { const r = await sock.onWhatsApp(c + '@s.whatsapp.net'); if (r && r[0] && r[0].exists) return r[0].jid; } catch (e) { err = e; }
  }
  if (err) throw new Error('no se pudo consultar WhatsApp (' + err.message + ')');
  return null;
}
const say = (jid, text) => sock.sendMessage(jid, { text }).catch(e => console.log('[avisos] no se pudo responder:', e.message));

async function getOutbox() {
  const r = await fetch(`${GESTOR}/api/wa-outbox?key=${encodeURIComponent(WA_KEY)}`);
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.error || ('HTTP ' + r.status));
  return d.items || [];
}

// Manda los avisos pendientes. Devuelve un resumen.
async function runJob(manual, filtro) {
  if (!manual && state.paused) { console.log('[avisos] en pausa, no se envía'); return { paused: true }; }
  if (running) return { error: 'ya hay un envío en curso' };
  running = true;
  const res = { n: 0, ya: 0, sinWa: [], sinTel: [], fallos: [], total: 0 };
  try {
    // Si justo a la hora del envío se está reconectando, espera en vez de saltarse el día
    if (!(await waitReady(manual ? 60e3 : 20 * 60e3))) { res.error = 'WhatsApp sin conexión'; return res; }
    let items = await getOutbox();
    if (filtro) items = items.filter(it => fold(it.name).includes(fold(filtro)));
    res.total = items.length;
    if (filtro && !items.length) res.error = `nadie con cuentas por vencer se llama "${filtro}"`;
    console.log(`[avisos] ${items.length} cliente(s) en la lista`);
    for (const it of items) {
      const h = hashOf(it.cid, it.keys || []);
      if (sent[h]) { res.ya++; continue; }
      if (!it.phone) { res.sinTel.push(it.name); console.log(`[avisos] ${it.name} no tiene teléfono en el gestor`); continue; }
      // Hasta 3 intentos: si se cae la conexión a medio envío, espera a que vuelva y reintenta
      let ok = false, fallo = null;
      for (let i = 0; i < 3 && !ok; i++) {
        if (i) await sleep(15000);
        if (!(await waitReady(5 * 60e3))) { fallo = 'sin conexión'; break; }
        try {
          const jid = await resolveJid(it.phone);
          if (!jid) { fallo = null; res.sinWa.push(it.name); console.log(`[avisos] ${it.name} (${it.phone}) no tiene WhatsApp`); break; }
          await sock.sendMessage(jid, { text: it.text });
          ok = true;
        } catch (e) { fallo = e.message; console.log(`[avisos] intento ${i + 1} falló con ${it.name}:`, e.message); }
      }
      if (ok) { sent[h] = Date.now(); saveSent(); res.n++; console.log(`[avisos] ✓ ${it.name} (${it.phone})`); }
      else if (fallo) { res.fallos.push(it.name); console.log(`[avisos] ✗ ${it.name}:`, fallo); }
      await sleep(rnd(MIN_DELAY, MAX_DELAY) * 1000);   // pausa anti-baneo
    }
    const cut = Date.now() - 60 * 864e5;               // olvida avisos de hace >60 días
    for (const k in sent) if (sent[k] < cut) delete sent[k];
    saveSent();
    console.log(`[avisos] listo: ${res.n} enviado(s)`);
  } catch (e) { res.error = e.message; console.log('[avisos] error:', e.message); }
  finally { running = false; }
  return res;
}

// Reportes y reposiciones: el gestor deja mensajes en una fila y aquí se recogen cada minuto
async function pollQueue() {
  if (!ready || polling || TEST) return;
  polling = true;
  try {
    const r = await fetch(`${GESTOR}/api/wa-queue?key=${encodeURIComponent(WA_KEY)}`);
    const d = await r.json().catch(() => ({}));
    if (!d.ok) { if (r.status !== 400) console.log('[fila] gestor respondió:', d.error || r.status); return; }
    const done = [];
    for (const it of d.items || []) {
      if (!ready) break;                                             // se cayó la conexión: lo demás en la siguiente vuelta
      let jid = null;
      try {
        if (it.dest === 'owner') {
          if (!OWNER) { done.push(it.id); continue; }                // sin dueño configurado: se descarta
          jid = ownerJid || (ownerJid = await resolveJid(OWNER));
          if (!jid) continue;                                        // se reintenta en la siguiente vuelta
        } else {
          jid = await resolveJid(it.dest);
          if (!jid) { console.log('[fila] sin WhatsApp:', it.dest); done.push(it.id); continue; }
        }
        await sock.sendMessage(jid, { text: it.text });
        done.push(it.id);
        console.log(`[fila] ✓ ${it.dest === 'owner' ? 'aviso para ti' : 'mensaje a ' + it.dest}`);
      } catch (e) { console.log('[fila] ✗', e.message); }
      await sleep(rnd(4, 9) * 1000);
    }
    if (done.length) await fetch(`${GESTOR}/api/wa-queue/ack?key=${encodeURIComponent(WA_KEY)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: done }) });
  } catch (e) { console.log('[fila] error:', e.message); }
  finally { polling = false; }
}

const resumen = r => r.error ? `⚠️ No se pudo: ${r.error}`
  : r.paused ? '⏸️ Está en pausa.'
  : `✅ Envío terminado\n• Enviados: ${r.n}\n• Ya avisados antes: ${r.ya}${r.sinWa.length ? `\n• Sin WhatsApp: ${r.sinWa.join(', ')}` : ''}${r.sinTel && r.sinTel.length ? `\n• Sin teléfono en el gestor: ${r.sinTel.join(', ')}` : ''}${r.fallos.length ? `\n• Fallaron (se reintenta en 30 min): ${r.fallos.join(', ')}` : ''}`;

// Minutos del día (hora de México)
const mxMinutes = () => { const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':'); return +h * 60 + +m; };
const cronMinutes = c => { const p = c.split(' '); return /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) ? +p[1] * 60 + +p[0] : null; };

function schedule() {
  if (task) task.stop();
  if (retryTask) retryTask.stop();
  task = cron.schedule(currentCron(), async () => {
    const r = await runJob(false);
    if (ownerJid && ready && !r.paused && (r.n || r.error || (r.fallos && r.fallos.length) || (r.sinTel && r.sinTel.length))) say(ownerJid, '📬 Avisos automáticos de hoy\n' + resumen(r).replace(/^✅ Envío terminado\n/, ''));
  }, { timezone: 'America/Mexico_City' });
  // Repaso cada 30 min después de la hora del envío y hasta las 21:00: manda solo lo que faltó
  // (los ya avisados se saltan solos, así que no se repite nada)
  retryTask = cron.schedule('*/30 * * * *', async () => {
    const start = cronMinutes(currentCron()), now = mxMinutes();
    if (start == null || now < start + 25 || now > 21 * 60 || running) return;
    const r = await runJob(false);
    if (r.n) console.log(`[avisos] repaso: ${r.n} que faltaban`);
    if (ownerJid && ready && r.n) say(ownerJid, '📬 Avisos que faltaban (repaso)\n' + resumen(r).replace(/^✅ Envío terminado\n/, ''));
  }, { timezone: 'America/Mexico_City' });
}

// ---------- Comandos (solo el dueño) ----------
const digitsOf = j => String(j || '').split('@')[0].split(':')[0];
function isOwner(m) {
  const k = m.key || {};
  const js = [k.remoteJid, k.remoteJidAlt, k.senderPn, k.participant, k.participantAlt].filter(Boolean);
  if (js.some(j => state.admins.includes(j))) return true;
  if (!OWNER) return false;
  const own = new Set([OWNER, '521' + OWNER.slice(2), '52' + OWNER.slice(3)]);
  return js.some(j => /@s\.whatsapp\.net$/.test(j) && own.has(digitsOf(j)));
}

const AYUDA = `🤖 *Comandos de CLRzDesk Avisos*

.lista — a quién le toca aviso (no manda nada)
.enviar — manda ahorita los avisos pendientes
.enviar nombre — manda solo al cliente con ese nombre
.estado — conexión, hora y pausa
.pausa — apaga el envío automático
.reanudar — vuelve a prenderlo
.hora 10:30 — cambia la hora del envío diario
.ayuda — esta lista`;

async function onCommand(from, text) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(' ');
  switch (cmd.toLowerCase()) {
    case '.ayuda': case '.menu': case '.help':
      return say(from, AYUDA);
    case '.estado':
      return say(from, `📊 *Estado*\n• WhatsApp: ${ready ? 'conectado ✅' : 'desconectado ❌'}\n• Envío automático: ${state.paused ? 'en pausa ⏸️' : 'activo ▶️'}\n• Hora diaria: ${cronLabel(currentCron())} (hora de México)\n• Avisos recordados: ${Object.keys(sent).length}\n• Reenvío de respuestas: ${FORWARD ? 'sí' : 'no'}\n• Reportes y reposiciones: ${OWNER ? 'activos' : 'falta OWNER en .env'}`);
    case '.pausa':
      state.paused = true; saveState();
      return say(from, '⏸️ Envío automático en pausa. Usa .reanudar para prenderlo.');
    case '.reanudar':
      state.paused = false; saveState();
      return say(from, `▶️ Envío automático activo. Próximo envío a las ${cronLabel(currentCron())}.`);
    case '.hora': {
      const t = /^(\d{1,2})(?::(\d{2}))?$/.exec(arg);
      if (!t || +t[1] > 23 || +(t[2] || 0) > 59) return say(from, 'Escríbela así: .hora 10:30 (formato 24 h)');
      state.time = `${+t[1]}:${String(+(t[2] || 0)).padStart(2, '0')}`; saveState(); schedule();
      return say(from, `🕒 Listo, los avisos saldrán todos los días a las ${cronLabel(currentCron())}.`);
    }
    case '.lista': {
      try {
        const items = await getOutbox();
        if (!items.length) return say(from, '✅ Nadie tiene cuentas por vencer ahorita.');
        const L = items.map(it => `${sent[hashOf(it.cid, it.keys || [])] ? '✅' : !it.phone ? '📵' : '⏳'} ${it.name} — ${(it.keys || []).length} cuenta(s)`);
        const pend = L.filter(x => x.startsWith('⏳')).length, sinTel = L.filter(x => x.startsWith('📵')).length;
        return say(from, `📋 *Por vencer* (${items.length})\n\n${L.join('\n')}\n\n⏳ pendiente (${pend}) · ✅ ya avisado${sinTel ? ` · 📵 sin teléfono en el gestor (${sinTel})` : ''}\nUsa .enviar para mandar los pendientes.`);
      } catch (e) { return say(from, '⚠️ No pude consultar el gestor: ' + e.message); }
    }
    case '.enviar': {
      if (running) return say(from, '⏳ Ya hay un envío en curso.');
      await say(from, arg ? `📤 Enviando aviso a "${arg}"…` : '📤 Enviando avisos pendientes… (con pausas entre cada uno)');
      return say(from, resumen(await runJob(true, arg)));
    }
    default:
      return say(from, 'No conozco ese comando. Escribe .ayuda');
  }
}

async function onMessage(m) {
  if (!m.message || m.key.fromMe) return;
  const from = m.key.remoteJid || '';
  if (from.endsWith('@g.us') || from === 'status@broadcast' || from.endsWith('@newsletter')) return;
  const msg = m.message;
  const text = (msg.conversation || (msg.extendedTextMessage && msg.extendedTextMessage.text) || (msg.imageMessage && msg.imageMessage.caption) || '').trim();

  if (text.startsWith('.soy ')) {
    if (CMD_PIN && text.slice(5).trim() === CMD_PIN) {
      if (!state.admins.includes(from)) state.admins.push(from);
      saveState(); ownerJid = from;
      return say(from, '✅ Listo, ya te reconozco como dueño. Escribe .ayuda');
    }
    return;
  }
  if (isOwner(m)) {
    ownerJid = from;
    if (text.startsWith('.')) return onCommand(from, text);
    return;
  }
  // Respuesta de un cliente → reenviar al dueño
  if (FORWARD && ownerJid) {
    const who = m.pushName || 'Cliente';
    const num = digitsOf(m.key.remoteJidAlt || m.key.senderPn || (from.endsWith('@s.whatsapp.net') ? from : ''));
    const body = text || '[mandó un archivo, audio o sticker]';
    say(ownerJid, `💬 *${who}*${num ? ` (+${num})` : ''} respondió:\n\n${body}`);
  }
}

// ---------- Conexión ----------
async function start() {
  const { state: auth, saveCreds } = await useMultiFileAuthState('auth');
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch (e) {}
  sock = makeWASocket({
    ...(version ? { version } : {}),
    logger: pino({ level: 'silent' }),
    auth,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
  });
  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered && NUMBER) {
    setTimeout(async () => {
      try {
        let code = await sock.requestPairingCode(NUMBER);
        code = (code && code.match(/.{1,4}/g) ? code.match(/.{1,4}/g).join('-') : code);
        console.log('\n==============================');
        console.log('👉 CÓDIGO DE VINCULACIÓN:', code);
        console.log('WhatsApp → Dispositivos vinculados → Vincular con número de teléfono');
        console.log('==============================\n');
      } catch (e) { console.log('[avisos] error al pedir código:', e.message); }
    }, 3000);
  }

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify' || TEST) return;
    for (const m of messages) onMessage(m).catch(e => console.log('[avisos] error mensaje:', e.message));
  });

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect } = u;
    if (connection === 'open') {
      ready = true; console.log('[avisos] ✅ conectado a WhatsApp');
      if (TEST) return sendTest().catch(e => { console.log('[prueba] error:', e.message); process.exit(1); });
      if (!ownerJid && OWNER) { try { ownerJid = await resolveJid(OWNER); } catch (e) {} }
    }
    if (connection === 'close') {
      ready = false;
      const err = lastDisconnect && lastDisconnect.error;
      const code = err && err.output && err.output.statusCode;
      if (code === DisconnectReason.loggedOut) { console.log('[avisos] sesión cerrada: borra la carpeta "auth" y vuelve a vincular'); return; }
      if (reconnecting) return;
      reconnecting = true;
      console.log(`[avisos] reconectando... (motivo: ${code || '?'} ${err && err.message ? err.message : ''})`);
      try { sock.ev.removeAllListeners(); } catch (e) {}           // suelta el socket viejo para no acumular memoria
      setTimeout(() => { reconnecting = false; start().catch(e => { console.log('[avisos] error al reconectar:', e.message); setTimeout(start, 15000); }); }, 3000);
    }
  });
}

// Modo prueba: node index.js --test 5512345678 → manda un mensaje a ese número y se cierra
const TI = process.argv.indexOf('--test');
const TEST = TI > -1 ? norm10(process.argv[TI + 1]) : '';
async function sendTest() {
  const jid = await resolveJid(TEST);
  if (!jid) { console.log('[prueba] ese número no tiene WhatsApp:', TEST); process.exit(1); }
  await sock.sendMessage(jid, { text: '✅ Prueba de CLRzDesk Avisos: el VPS ya puede mandar recordatorios por WhatsApp.' });
  console.log('[prueba] ✓ mensaje enviado a', jid);
  setTimeout(() => process.exit(0), 3000);
}

if (!GESTOR || !WA_KEY) { console.log('Falta configurar GESTOR_URL y WA_KEY en el archivo .env'); process.exit(1); }

start();
if (!TEST) {
  schedule();
  setInterval(pollQueue, 60 * 1000);
  console.log(`[avisos] iniciado. Envío diario a las ${cronLabel(currentCron())} (hora de México)${state.paused ? ' — EN PAUSA' : ''}.`);
} else console.log('[prueba] conectando para mandar un mensaje de prueba a', TEST);
