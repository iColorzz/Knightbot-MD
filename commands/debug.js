// commands/debug.js — CLRBOT
// Uso: responde a cualquier mensaje (p. ej. un sticker con sonido) con .debug
// Guarda el mensaje citado en JSON y te lo manda como documento.

const fs = require('fs');
const path = require('path');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

// Lista los chunks RIFF de un archivo webp (para ver si trae audio adentro)
function riffChunks(buf) {
    const out = [];
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF') return ['(no es RIFF) cabecera: ' + buf.slice(0, 16).toString('hex')];
    out.push(`RIFF ${buf.readUInt32LE(4)} ${buf.toString('ascii', 8, 12)}`);
    let off = 12;
    while (off + 8 <= buf.length && out.length < 200) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        out.push(`${id} ${size} @${off}`);
        off += 8 + size + (size % 2);
    }
    if (off < buf.length) out.push(`+${buf.length - off} bytes extra después de los chunks @${off}`);
    return out;
}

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
            // Sin mensaje citado: mandar el último raw-*.json que guardó lib/rawsticker.js
            const dbg = path.join(__dirname, '..', 'data', 'debug');
            const raws = fs.existsSync(dbg) ? fs.readdirSync(dbg).filter(f => f.startsWith('raw-') && f.endsWith('.json')).sort() : [];
            if (!raws.length) {
                await sock.sendMessage(chatId, { text: 'No hay capturas raw todavía. Manda un sticker con sonido primero (o responde a un mensaje con .debug).' }, { quoted: message });
                return;
            }
            // Juntar las últimas 10 capturas en un solo archivo
            const ultimas = raws.slice(-10);
            const junto = ultimas.map(f => ({ archivo: f, ...JSON.parse(fs.readFileSync(path.join(dbg, f), 'utf8')) }));
            await sock.sendMessage(chatId, {
                document: Buffer.from(JSON.stringify(junto, null, 2)),
                fileName: `raw-ultimas-${Date.now()}.json`,
                mimetype: 'application/json',
                caption: `Últimas ${ultimas.length} capturas (${raws.length} en total)`
            }, { quoted: message });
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

        // Si es sticker, descargar el archivo real y revisar qué trae adentro
        const stk = quoted.stickerMessage;
        if (stk) {
            try {
                const stream = await downloadContentFromMessage(stk, 'sticker');
                const chunks = [];
                for await (const c of stream) chunks.push(c);
                const media = Buffer.concat(chunks);
                const mediaFile = file.replace('.json', '.webp');
                fs.writeFileSync(mediaFile, media);
                const lista = riffChunks(media);
                // Resumen: cuenta chunks repetidos (ANMF) para que no sea eterno
                const conteo = {};
                for (const l of lista.slice(1)) { const id = l.split(' ')[0]; conteo[id] = (conteo[id] || 0) + 1; }
                const raros = lista.filter(l => !/^(RIFF|VP8X|ANIM|ANMF|ICCP|EXIF|XMP |VP8 |VP8L|ALPH) /.test(l));
                const reporte = [
                    `Tamaño: ${media.length} bytes`,
                    `Chunks: ${JSON.stringify(conteo)}`,
                    lista[0],
                    ...lista.slice(1, 4),
                    raros.length ? 'NO estándar:\n' + raros.join('\n') : 'Sin chunks raros',
                    `Últimos 64 bytes: ${media.slice(-64).toString('hex')}`
                ].join('\n');
                fs.writeFileSync(mediaFile + '.txt', lista.join('\n'));
                console.log('[debug] sticker:\n' + reporte);
                await sock.sendMessage(chatId, {
                    document: media,
                    fileName: path.basename(mediaFile),
                    mimetype: 'application/octet-stream',
                    caption: reporte.slice(0, 3000)
                }, { quoted: message });
            } catch (e) {
                console.error('[debug] no se pudo bajar el sticker:', e);
                await sock.sendMessage(chatId, { text: 'No pude bajar el sticker: ' + e.message }, { quoted: message });
            }
        }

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
