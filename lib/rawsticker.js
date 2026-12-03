// lib/rawsticker.js — CLRBOT
// Captura los bytes crudos (protobuf) de cada sticker que llega, ANTES de que
// Baileys tire los campos que no conoce. Sirve para descubrir cómo vienen los
// stickers con sonido. Guarda en data/debug/raw-<fecha>.json
//
// Se activa con require('./lib/rawsticker') al inicio de index.js.
// Para apagarlo: crea el archivo data/debug/RAW_OFF

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'debug');
const OFF = path.join(DIR, 'RAW_OFF');

function readVarint(buf, pos) {
    let result = 0n, shift = 0n, b;
    do {
        if (pos >= buf.length) throw new Error('varint fuera de rango');
        b = buf[pos++];
        result |= BigInt(b & 0x7f) << shift;
        shift += 7n;
    } while (b & 0x80);
    return [result, pos];
}

function printable(b) {
    const s = b.toString('utf8');
    return /^[\x20-\x7e -￿\n\r\t]*$/.test(s) && !s.includes('�') ? s : null;
}

// Parser genérico de protobuf (sin esquema): número de campo, tipo y valor
function parse(buf, depth = 0) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
        let key;
        [key, pos] = readVarint(buf, pos);
        const field = Number(key >> 3n);
        const wt = Number(key & 7n);
        if (field === 0) throw new Error('campo 0');
        if (wt === 0) {
            let v; [v, pos] = readVarint(buf, pos);
            fields.push({ f: field, varint: v.toString() });
        } else if (wt === 1) {
            if (pos + 8 > buf.length) throw new Error('fixed64');
            fields.push({ f: field, fixed64: buf.slice(pos, pos + 8).toString('hex') }); pos += 8;
        } else if (wt === 5) {
            if (pos + 4 > buf.length) throw new Error('fixed32');
            fields.push({ f: field, fixed32: buf.slice(pos, pos + 4).toString('hex') }); pos += 4;
        } else if (wt === 2) {
            let len; [len, pos] = readVarint(buf, pos);
            len = Number(len);
            if (pos + len > buf.length) throw new Error('len');
            const sub = buf.slice(pos, pos + len); pos += len;
            const entry = { f: field, len };
            const txt = printable(sub);
            let nested = null;
            if (depth < 8 && len > 0) { try { nested = parse(sub, depth + 1); } catch (_) {} }
            if (txt !== null && len > 0) entry.str = txt.length > 300 ? txt.slice(0, 300) + '...' : txt;
            if (nested && (!txt || nested.length > 1)) entry.msg = nested;
            if (!entry.str && !entry.msg) entry.hex = len > 64 ? sub.slice(0, 64).toString('hex') + '...' : sub.toString('hex');
            fields.push(entry);
        } else {
            throw new Error('wire type ' + wt);
        }
    }
    return fields;
}

function toBuffer(r) {
    if (Buffer.isBuffer(r)) return r;
    if (r instanceof Uint8Array) return Buffer.from(r.buffer, r.byteOffset, r.byteLength);
    if (r && r.buf) return Buffer.from(r.buf.slice(r.pos || 0, r.len)); // protobufjs Reader
    return null;
}

function install() {
    let proto;
    try { ({ proto } = require('@whiskeysockets/baileys')); } catch (e) {
        console.error('[rawsticker] no pude cargar proto:', e.message); return;
    }
    if (!proto?.Message?.decode || proto.Message.decode.__clrRaw) return;

    const orig = proto.Message.decode;
    const patched = function (reader, length) {
        const raw = toBuffer(reader);
        const msg = orig.call(this, reader, length);
        if (!patched.__visto) { patched.__visto = true; console.log('[rawsticker] interceptando mensajes OK'); }
        try {
            if (msg && JSON.stringify(Object.keys(msg)).includes('sticker')) console.log('[rawsticker] llegó sticker, bytes crudos:', raw ? raw.length : 'NO');
        } catch (_) {}
        try {
            if (raw && !fs.existsSync(OFF) && JSON.stringify(Object.keys(msg || {})).length < 2000) {
                // buscar sticker en el mensaje o envuelto (ephemeral, deviceSent, viewOnce...)
                const str = JSON.stringify(msg, (k, v) => (v && v.type === 'Buffer') || v instanceof Uint8Array ? undefined : v);
                // Contenido "útil" del mensaje (sin metadatos), desenvolviendo deviceSentMessage
                const IGNORAR = ['messageContextInfo', 'senderKeyDistributionMessage'];
                let m = msg;
                if (m && m.deviceSentMessage && m.deviceSentMessage.message) m = m.deviceSentMessage.message;
                const contenido = Object.keys(m || {}).filter(k => !IGNORAR.includes(k));
                // Tipo desconocido para Baileys: llega el mensaje pero no reconoce nada adentro
                const desconocido = contenido.length === 0 && raw.length > 80;
                if (desconocido) console.log('[rawsticker] mensaje de tipo DESCONOCIDO, bytes:', raw.length);
                const esSticker = (str && str.includes('"stickerMessage"')) || desconocido;
                // Después de un sticker, guardar también los siguientes mensajes (20 s, máx 6):
                // el audio de un sticker con sonido podría llegar como mensaje aparte.
                const ahora = Date.now();
                if (esSticker) { patched.__ventana = ahora + 20000; patched.__extra = 6; }
                const enVentana = !esSticker && patched.__ventana > ahora && patched.__extra > 0;
                if (enVentana) patched.__extra--;
                if (esSticker || enVentana) {
                    fs.mkdirSync(DIR, { recursive: true });
                    const file = path.join(DIR, `raw-${Date.now()}${desconocido ? '-DESCONOCIDO' : esSticker ? '' : '-despues'}.json`);
                    let tree;
                    try { tree = parse(raw); } catch (e) { tree = 'error parseando: ' + e.message; }
                    fs.writeFileSync(file, JSON.stringify({
                        fecha: new Date().toISOString(),
                        bytes: raw.length,
                        tipos: Object.keys(msg || {}),
                        rawBase64: raw.toString('base64'),
                        campos: tree
                    }, null, 2));
                    console.log('[rawsticker] guardado', file);
                }
            }
        } catch (e) {
            console.error('[rawsticker] error:', e.message);
        }
        return msg;
    };
    patched.__clrRaw = true;
    proto.Message.decode = patched;
    console.log('[rawsticker] activo: guardando stickers crudos en data/debug/');
}

install();
module.exports = { parse };
