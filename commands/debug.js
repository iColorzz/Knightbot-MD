// commands/debug.js — CLRBOT
// Uso: responde a cualquier mensaje (p. ej. un sticker con sonido) con .debug
// Guarda el mensaje citado en JSON y te lo manda como documento.

const fs = require('fs');
const path = require('path');

function replacer(key, value) {
    // Buffers / Uint8Array -> base64 recortado para que el JSON sea legible
    if (value && (value.type === 'Buffer' || value instanceof Uint8Array)) {
        const buf = Buffer.from(value.data || value);
        const b64 = buf.toString('base64');
        return `[bytes:${buf.length}] ${b64.length > 120 ? b64.slice(0, 120) + '...' : b64}`;
    }
    // Long de protobuf -> texto
    if (value && typeof value === 'object' && 'low' in value && 'high' in value && 'unsigned' in value) {
        return `[long] ${value.toString ? value.toString() : JSON.stringify(value)}`;
    }
    if (typeof value === 'bigint') return value.toString();
    return value;
}

async function debugCommand(sock, chatId, message) {
    try {
        const ctx = message.message?.extendedTextMessage?.contextInfo;
        const quoted = ctx?.quotedMessage;

        if (!quoted) {
            await sock.sendMessage(chatId, { text: 'Responde a un mensaje con .debug' }, { quoted: message });
            return;
        }

        const dump = {
            fecha: new Date().toISOString(),
            tiposDelCitado: Object.keys(quoted),
            stanzaId: ctx.stanzaId,
            participant: ctx.participant,
            quotedMessage: quoted,
            mensajeCompleto: message
        };

        const dir = path.join(__dirname, '..', 'data', 'debug');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `debug-${Date.now()}.json`);
        const json = JSON.stringify(dump, replacer, 2);
        fs.writeFileSync(file, json);

        console.log(`[debug] guardado en ${file}`);
        console.log(`[debug] tipos: ${dump.tiposDelCitado.join(', ')}`);

        await sock.sendMessage(chatId, {
            document: Buffer.from(json),
            fileName: path.basename(file),
            mimetype: 'application/json',
            caption: `Tipos: ${dump.tiposDelCitado.join(', ')}`
        }, { quoted: message });
    } catch (err) {
        console.error('[debug] error:', err);
        await sock.sendMessage(chatId, { text: 'Error en .debug: ' + err.message }, { quoted: message });
    }
}

module.exports = debugCommand;
