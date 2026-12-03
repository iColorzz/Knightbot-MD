// lib/soundsticker.js — CLRBOT
// Envía stickers con sonido (sound stickers) de WhatsApp.
//
// Estructura descubierta con lib/rawsticker.js (dic 2026):
//   Message
//     └─ campo 134 (envoltorio nuevo, Baileys no lo conoce)
//          └─ campo 1: Message
//               └─ campo 26: StickerMessage (normal)
//                    └─ campo 26 (nuevo): AudioMessage (ogg/opus, sin ptt)
//
// Baileys no sabe codificar esos campos, así que se arman a mano y se pegan
// al mensaje en el momento de codificarlo (parche a proto.Message.encode).

const crypto = require('crypto');
const { proto, prepareWAMessageMedia, generateMessageIDV2, generateMessageID } = require('@whiskeysockets/baileys');

const CAMPO_ENVOLTORIO = 134;
const PENDIENTES = new Map(); // messageSecret(base64) -> bytes del campo 134
const CAMPO_AUDIO_EN_STICKER = 26;
const CAMPO_STICKER_EN_MESSAGE = 26;

function varint(n) {
    const out = [];
    let v = BigInt(n);
    while (v > 127n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
    out.push(Number(v));
    return Buffer.from(out);
}

// campo length-delimited: llave + largo + bytes
function ld(campo, bytes) {
    return Buffer.concat([varint((campo << 3) | 2), varint(bytes.length), bytes]);
}

// Parchea proto.Message.encode una sola vez: si el objeto trae __campo134,
// agrega esos bytes como campo 134 al final del mensaje codificado.
function instalarParche() {
    if (proto.Message.encode.__clrSound) return;
    const orig = proto.Message.encode;
    const parcheado = function (m, w) {
        const writer = orig.call(this, m, w);
        try {
            let extra = m && m.__campo134;
            // Por si Baileys copió el objeto y se perdió __campo134: buscar por messageSecret
            if (!extra && m && !m.deviceSentMessage) {
                const sec = m.messageContextInfo && m.messageContextInfo.messageSecret;
                if (sec) extra = PENDIENTES.get(Buffer.from(sec).toString('base64'));
            }
            if (extra) writer.uint32((CAMPO_ENVOLTORIO << 3) | 2).bytes(extra);
        } catch (_) {}
        return writer;
    };
    parcheado.__clrSound = true;
    // conservar el marcador del capturador si existe
    if (orig.__clrRaw) parcheado.__clrRaw = orig.__clrRaw;
    proto.Message.encode = parcheado;
}

/**
 * @param sock     socket de Baileys
 * @param jid      chat destino
 * @param webp     Buffer del sticker (.webp, idealmente animado 512x512)
 * @param ogg      Buffer del audio (ogg/opus, máx ~10 s)
 * @param seconds  duración del audio en segundos
 * @param animated si el webp es animado
 */
async function sendSoundSticker(sock, jid, webp, ogg, seconds, animated = true) {
    instalarParche();
    const upload = sock.waUploadToServer;

    const { stickerMessage } = await prepareWAMessageMedia({ sticker: webp }, { upload });
    stickerMessage.isAnimated = !!animated;
    stickerMessage.stickerSentTs = Date.now();

    const { audioMessage } = await prepareWAMessageMedia(
        { audio: ogg, mimetype: 'audio/ogg; codecs=opus' },
        { upload }
    );
    audioMessage.mimetype = 'audio/ogg; codecs=opus';
    audioMessage.seconds = Math.max(1, Math.round(seconds || 1));
    delete audioMessage.ptt;
    delete audioMessage.waveform;

    const stickerBytes = Buffer.from(proto.Message.StickerMessage.encode(stickerMessage).finish());
    const audioBytes = Buffer.from(proto.Message.AudioMessage.encode(audioMessage).finish());

    const stickerConAudio = Buffer.concat([stickerBytes, ld(CAMPO_AUDIO_EN_STICKER, audioBytes)]);
    const mensajeInterno = ld(CAMPO_STICKER_EN_MESSAGE, stickerConAudio);
    const envoltorio = ld(1, mensajeInterno);

    const secret = crypto.randomBytes(32);
    const clave = secret.toString('base64');
    PENDIENTES.set(clave, envoltorio);
    const message = {
        messageContextInfo: { messageSecret: secret },
        __campo134: envoltorio
    };

    const messageId = generateMessageIDV2 ? generateMessageIDV2(sock.user?.id) : generateMessageID();
    try {
        await sock.relayMessage(jid, message, { messageId });
    } finally {
        setTimeout(() => PENDIENTES.delete(clave), 60000);
    }
    return messageId;
}

module.exports = { sendSoundSticker, ld, varint };
