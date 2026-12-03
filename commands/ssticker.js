// commands/ssticker.js — CLRBOT
// .astick  → responde a un VIDEO (con audio) y el bot regresa un sticker con sonido.
//              También funciona mandando el video con ".astick" como texto.

const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpmux = require('node-webpmux');
const settings = require('../settings');
const { sendSoundSticker } = require('../lib/soundsticker');

const MAX_VIDEO = 6;   // segundos de animación
const MAX_AUDIO = 10;  // WhatsApp permite hasta 10 s de audio

function run(cmd, args) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
        });
    });
}

// Info del video usando solo ffmpeg (por si ffprobe no está instalado)
function infoVideo(file) {
    return new Promise((resolve) => {
        execFile('ffmpeg', ['-hide_banner', '-i', file], (err, stdout, stderr) => {
            const txt = String(stderr || '');
            const m = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
            const dur = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
            const audio = /Stream #.*Audio:/.test(txt);
            if (!m) console.log('[astick] ffmpeg -i no dio duración:', err && err.code === 'ENOENT' ? 'NO HAY FFMPEG INSTALADO (apt install -y ffmpeg)' : txt.slice(0, 500));
            resolve({ dur, audio, txt });
        });
    });
}

// Detecta el cierre de TikTok (pantalla negra con el logo al final del video).
// Regresa el segundo donde empieza; si no hay, regresa la duración completa.
function finSinTikTok(file, dur) {
    return new Promise((resolve) => {
        if (!dur || dur > 180) return resolve(dur);
        execFile('ffmpeg', ['-hide_banner', '-i', file, '-an', '-vf', 'blackdetect=d=0.4:pix_th=0.12:pic_th=0.80', '-f', 'null', '-'],
            { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                const tramos = [...String(stderr || '').matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)]
                    .map(m => [parseFloat(m[1]), parseFloat(m[2])]);
                // tramo negro que llega hasta el final del video y no empieza al principio
                const cierre = tramos.find(([ini, fin]) => fin >= dur - 0.6 && ini > 1);
                if (cierre) console.log(`[astick] cierre de TikTok detectado en ${cierre[0]}s de ${dur}s, se recorta`);
                resolve(cierre ? cierre[0] : dur);
            });
    });
}

async function ponerExif(webpBuffer) {
    const img = new webpmux.Image();
    await img.load(webpBuffer);
    const json = {
        'sticker-pack-id': crypto.randomBytes(32).toString('hex'),
        'sticker-pack-name': settings.packname || 'CLRBOT',
        'sticker-pack-publisher': settings.author || 'CLRStreaming',
        'emojis': ['🔊']
    };
    const attr = Buffer.from([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
    const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
    const exif = Buffer.concat([attr, jsonBuf]);
    exif.writeUIntLE(jsonBuf.length, 14, 4);
    img.exif = exif;
    return img.save(null);
}

async function hacerWebp(input, output, segundos, fps, calidad, lado) {
    await run('ffmpeg', [
        '-y', '-i', input, '-t', String(segundos), '-an',
        '-vf', `scale=${lado}:${lado}:force_original_aspect_ratio=decrease,fps=${fps},pad=${lado}:${lado}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
        '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0',
        '-pix_fmt', 'yuva420p', '-quality', String(calidad), '-compression_level', '6',
        output
    ]);
    return fs.readFileSync(output);
}

async function sstickerCommand(sock, chatId, message) {
    const ctx = message.message?.extendedTextMessage?.contextInfo;
    let target = message;
    if (ctx?.quotedMessage) {
        target = {
            key: { remoteJid: chatId, id: ctx.stanzaId, participant: ctx.participant },
            message: ctx.quotedMessage
        };
    }
    const video = target.message?.videoMessage;
    if (!video) {
        await sock.sendMessage(chatId, { text: '🔊 Responde a un *video con audio* con .astick para hacer un sticker con sonido.' }, { quoted: message });
        return;
    }

    const tmpDir = path.join(process.cwd(), 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const id = Date.now();
    const fIn = path.join(tmpDir, `ss_in_${id}.mp4`);
    const fWebp = path.join(tmpDir, `ss_${id}.webp`);
    const fOgg = path.join(tmpDir, `ss_${id}.ogg`);

    try {
        await sock.sendMessage(chatId, { react: { text: '⏳', key: message.key } });

        const buf = await downloadMediaMessage(target, 'buffer', {}, { logger: undefined, reuploadRequest: sock.updateMediaMessage });
        fs.writeFileSync(fIn, buf);

        const info = await infoVideo(fIn);
        console.log(`[astick] video ${buf.length} bytes, dur=${info.dur}, audio=${info.audio}`);
        if (!info.audio) {
            await sock.sendMessage(chatId, { text: 'Ese video no tiene audio 🤐 (o no lo pude leer, revisa el log)' }, { quoted: message });
            return;
        }

        const dur = await finSinTikTok(fIn, info.dur || MAX_VIDEO);

        // Animación: intentar calidad normal y bajar si pesa mucho (límite ~1 MB)
        let webp = await hacerWebp(fIn, fWebp, Math.min(dur, MAX_VIDEO), 15, 70, 512);
        if (webp.length > 950 * 1024) webp = await hacerWebp(fIn, fWebp, Math.min(dur, 4), 10, 40, 512);
        if (webp.length > 950 * 1024) webp = await hacerWebp(fIn, fWebp, Math.min(dur, 3), 8, 30, 320);
        webp = await ponerExif(webp);

        // Audio: ogg/opus mono, máx 10 s
        const segAudio = Math.min(dur, MAX_AUDIO);
        await run('ffmpeg', ['-y', '-i', fIn, '-t', String(segAudio), '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', fOgg]);
        const ogg = fs.readFileSync(fOgg);

        await sendSoundSticker(sock, chatId, webp, ogg, segAudio, true);
        await sock.sendMessage(chatId, { react: { text: '🔊', key: message.key } });
    } catch (err) {
        console.error('[ssticker] error:', err, err.stderr || '');
        await sock.sendMessage(chatId, { text: 'No pude hacer el sticker con sonido: ' + err.message }, { quoted: message });
    } finally {
        for (const f of [fIn, fWebp, fOgg]) { try { fs.unlinkSync(f); } catch {} }
    }
}

module.exports = sstickerCommand;
