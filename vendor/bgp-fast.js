/* ============================================================================
   Banner Generator Pro — Renderização RÁPIDA de vídeo (WebCodecs)
   ----------------------------------------------------------------------------
   Em vez de gravar o vídeo "ao vivo" (o que trava em celulares), este módulo:
     1) lê o MP4 enviado (mp4box.js),
     2) decodifica cada quadro com o decodificador do próprio aparelho,
     3) desenha o quadro dentro do banner (mesmo layout do modo antigo),
     4) codifica em H.264 com o codificador do aparelho,
     5) copia o áudio original (AAC) sem recodificar e monta o MP4 (mp4-muxer).
   Não depende da velocidade de reprodução: sem travadas, e costuma ser mais
   rápido que o tempo do vídeo.

   Se qualquer etapa não for suportada (navegador antigo, HEVC não suportado,
   áudio que não seja AAC, arquivos de vendor ausentes, erro...), o módulo
   lança erro e o sistema usa automaticamente o modo antigo (gravação ao vivo).
   ============================================================================ */
(function (root) {
    'use strict';

    var MAX_FILE_BYTES = 350 * 1024 * 1024;
    // Níveis H.264: [código hex, máx. macroblocos por quadro, máx. macroblocos por segundo]
    var H264_LEVELS = [['29', 8192, 245760], ['2A', 8704, 522240], ['32', 22080, 589824], ['33', 36864, 983040], ['34', 36864, 2073600]];
    // Perfil do aparelho para o modo "Automático": celular x computador + poder de processamento.
    function deviceProfile() {
        var nav = root.navigator || {};
        var ua = nav.userAgent || '';
        var mobile = /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(ua) || (/Macintosh/i.test(ua) && (nav.maxTouchPoints || 0) > 1);
        var cores = nav.hardwareConcurrency || 4;
        var mem = nav.deviceMemory || 0;   // GB (só Chrome/Edge informam; 0 = desconhecido)
        var cap;
        if (mobile) cap = (cores >= 6 && (!mem || mem >= 4)) ? 60 : 30;
        else cap = (cores >= 8 && (!mem || mem >= 8)) ? 120 : (cores >= 4 ? 60 : 30);
        return { mobile: mobile, cores: cores, mem: mem, cap: cap };
    }
    function fpsBucket(srcFps) { return srcFps <= 32 ? 30 : (srcFps <= 65 ? 60 : 120); }
    function bitrateFactor(fps) { return fps >= 120 ? 2.2 : (fps >= 60 ? 1.6 : 1); }
    var STALL_MS = 30000;

    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    function loadScript(src) {
        return new Promise(function (res, rej) {
            var s = document.createElement('script');
            s.src = src; s.async = true;
            s.onload = function () { res(); };
            s.onerror = function () { rej(new Error('Não foi possível carregar ' + src)); };
            document.head.appendChild(s);
        });
    }

    function libsReady() {
        return typeof root.MP4Box !== 'undefined' && typeof root.DataStream !== 'undefined' && typeof root.Mp4Muxer !== 'undefined';
    }

    var libsPromise = null;
    function load() {
        if (libsReady()) return Promise.resolve();
        if (!libsPromise) {
            libsPromise = loadScript('vendor/mp4box.all.min.js')
                .then(function () { return loadScript('vendor/mp4-muxer.js'); })
                .then(function () { if (!libsReady()) throw new Error('Bibliotecas do modo rápido incompletas'); });
            libsPromise.catch(function () { libsPromise = null; });
        }
        return libsPromise;
    }

    function supported() {
        if (root.__BGP_DISABLE_FAST) return false;
        return typeof root.VideoDecoder !== 'undefined' && typeof root.VideoEncoder !== 'undefined' &&
               typeof root.VideoFrame !== 'undefined' && typeof root.EncodedVideoChunk !== 'undefined';
    }

    // ---------------------------------------------------------------- leitura (demux)
    function demux(file) {
        return new Promise(function (resolve, reject) {
            var mp4 = root.MP4Box.createFile();
            var vSamples = [], aSamples = [];
            var vTrack = null, aTrack = null, info = null, failed = false;
            function fail(e) { if (failed) return; failed = true; reject(e instanceof Error ? e : new Error(String(e))); }

            mp4.onError = fail;
            mp4.onReady = function (i) {
                info = i;
                vTrack = (i.videoTracks || [])[0] || null;
                aTrack = (i.audioTracks || [])[0] || null;
                if (!vTrack) { fail(new Error('MP4 sem trilha de vídeo')); return; }
                mp4.setExtractionOptions(vTrack.id, 'v', { nbSamples: 500 });
                if (aTrack) mp4.setExtractionOptions(aTrack.id, 'a', { nbSamples: 500 });
                mp4.start();
            };
            mp4.onSamples = function (id, user, samples) {
                var dst = user === 'v' ? vSamples : aSamples;
                for (var k = 0; k < samples.length; k++) dst.push(samples[k]);
            };

            (async function () {
                var CH = 4 * 1024 * 1024, off = 0;
                while (off < file.size && !failed) {
                    var buf = await file.slice(off, off + CH).arrayBuffer();
                    buf.fileStart = off;
                    off += buf.byteLength;
                    mp4.appendBuffer(buf);
                }
                if (failed) return;
                mp4.flush();
                if (!info) { fail(new Error('MP4 inválido (sem moov)')); return; }
                resolve({ mp4: mp4, info: info, vTrack: vTrack, aTrack: aTrack, vSamples: vSamples, aSamples: aSamples });
            })().catch(fail);
        });
    }

    function boxDescription(mp4, track) {
        var trak = mp4.getTrackById(track.id);
        var entries = trak.mdia.minf.stbl.stsd.entries;
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var box = e.avcC || e.hvcC || e.vpcC || e.av1C;
            if (box) {
                var ds = new root.DataStream(undefined, 0, root.DataStream.BIG_ENDIAN);
                box.write(ds);
                return new Uint8Array(ds.buffer, 8);
            }
        }
        return null;
    }

    var FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    function aacConfig(mp4, aTrack) {
        if (aTrack.codec !== 'mp4a.40.2') throw new Error('Áudio não é AAC-LC (' + aTrack.codec + ')');
        var rate = aTrack.audio.sample_rate, ch = aTrack.audio.channel_count;
        var asc = null;
        try {
            var trak = mp4.getTrackById(aTrack.id);
            var e = trak.mdia.minf.stbl.stsd.entries[0];
            var d = e.esds.esd.descs[0].descs[0].data;
            if (d && d.length >= 2) asc = new Uint8Array(d);
        } catch (err) { asc = null; }
        if (!asc) {
            var idx = FREQS.indexOf(rate);
            if (idx < 0) throw new Error('Taxa de áudio não suportada: ' + rate);
            var v = (2 << 11) | (idx << 7) | (ch << 3);
            asc = new Uint8Array([(v >> 8) & 255, v & 255]);
        }
        return { codec: 'mp4a.40.2', numberOfChannels: ch, sampleRate: rate, description: asc };
    }

    function trackRotation(track) {
        var m = track.matrix;
        if (!m || m.length < 2) return 0;
        var a = m[0] / 65536, b = m[1] / 65536;
        var deg = Math.round(Math.atan2(b, a) * 180 / Math.PI);
        deg = ((deg % 360) + 360) % 360;
        return (deg === 90 || deg === 180 || deg === 270) ? deg : 0;
    }

    function usOf(s, field) { return Math.round(s[field] * 1e6 / s.timescale); }

    // ---------------------------------------------------------------- renderização
    /*
      opts: {
        file, W, H, videoAreaH, videoY,
        oc          -> contexto 2D do canvas de saída (outCanvas)
        outCanvas, staticCanvas,
        watermark   -> canvas (W x videoAreaH) com a marca d'água, ou null
        bitrate     -> bits/s do vídeo
        onProgress(0..1), onStage(texto)
      }
      retorna { blob, ext: 'mp4', info }
    */
    async function render(opts) {
        if (!supported()) throw new Error('WebCodecs indisponível');
        await load();
        var file = opts.file;
        if (!file || !file.size) throw new Error('Arquivo inválido');
        if (file.size > MAX_FILE_BYTES) throw new Error('Arquivo grande demais para o modo rápido');

        var W = opts.W, H = opts.H, areaH = opts.videoAreaH, videoY = opts.videoY, oc = opts.oc;

        if (opts.onStage) opts.onStage('Lendo o vídeo...');
        var dm = await demux(file);
        var vSamples = dm.vSamples, aSamples = dm.aSamples;
        if (!vSamples.length) throw new Error('Nenhum quadro de vídeo');

        // --- decodificador
        var vdesc = boxDescription(dm.mp4, dm.vTrack);
        var decCfg = { codec: dm.vTrack.codec, codedWidth: dm.vTrack.video.width, codedHeight: dm.vTrack.video.height };
        if (vdesc) decCfg.description = vdesc;
        var ds = await root.VideoDecoder.isConfigSupported(decCfg);
        if (!ds || !ds.supported) throw new Error('Codec de vídeo não suportado: ' + dm.vTrack.codec);

        // --- áudio (cópia direta do AAC)
        var audioCfg = null;
        if (dm.aTrack && aSamples.length) audioCfg = aacConfig(dm.mp4, dm.aTrack);

        // --- taxa de quadros: pedida x original x suportada pelo aparelho
        var auto = (opts.fps === 'auto');
        var device = deviceProfile();
        var requestedFps = auto ? device.cap : ((opts.fps === 60 || opts.fps === 120) ? opts.fps : 30);
        var vDurSec = (dm.vTrack.duration && dm.vTrack.timescale) ? dm.vTrack.duration / dm.vTrack.timescale : (dm.info.duration / dm.info.timescale);
        var sourceFps = vDurSec > 0 ? vSamples.length / vDurSec : 30;
        var bucket = fpsBucket(sourceFps);
        var wantFps = Math.min(requestedFps, bucket);

        // --- codificador H.264 (tenta o FPS desejado e, se o aparelho não suportar, desce 120 -> 60 -> 30)
        var mbs = Math.ceil(W / 16) * Math.ceil(H / 16);
        var fpsTry = [120, 60, 30].filter(function (f) { return f <= wantFps; });
        var encCfg = null, outFps = 30;
        for (var fi = 0; fi < fpsTry.length && !encCfg; fi++) {
            var f = fpsTry[fi];
            var baseBr = (opts.bitrate || 8000000) * bitrateFactor(f);
            for (var li = 0; li < H264_LEVELS.length && !encCfg; li++) {
                var L = H264_LEVELS[li];
                if (mbs > L[1] || mbs * f > L[2]) continue;
                var profiles = ['6400', '4D00', '4200'];
                for (var pi = 0; pi < profiles.length && !encCfg; pi++) {
                    var c = { codec: 'avc1.' + profiles[pi] + L[0], width: W, height: H, bitrate: Math.round(baseBr), framerate: f,
                              latencyMode: 'quality', avc: { format: 'avc' } };
                    try { var sup = await root.VideoEncoder.isConfigSupported(c); if (sup && sup.supported) { encCfg = c; outFps = f; } } catch (e) { /* tenta o próximo */ }
                }
            }
        }
        if (!encCfg) throw new Error('Codificador H.264 indisponível neste aparelho');
        var FRAME_US = Math.round(1e6 / outFps);
        var MIN_GAP_US = Math.round(FRAME_US * 0.85);   // descarta quadros que passariam da taxa de saída
        var limitedBy = null;
        if (outFps < requestedFps) limitedBy = (outFps < wantFps) ? 'encoder' : 'source';

        var target = new root.Mp4Muxer.ArrayBufferTarget();
        var muxOpts = {
            target: target,
            video: { codec: 'avc', width: W, height: H, frameRate: outFps },
            fastStart: 'in-memory',
            firstTimestampBehavior: 'cross-track-offset'
        };
        if (audioCfg) muxOpts.audio = { codec: 'aac', numberOfChannels: audioCfg.numberOfChannels, sampleRate: audioCfg.sampleRate };
        var muxer = new root.Mp4Muxer.Muxer(muxOpts);

        // O primeiro quadro de vídeos com B-frames tem cts > 0 (a "edit list" do MP4 compensa isso
        // no player). Alinhamos o primeiro quadro exibido em 0 para manter áudio e vídeo sincronizados.
        var vBase = Infinity;
        for (var bi = 0; bi < Math.min(vSamples.length, 32); bi++) vBase = Math.min(vBase, usOf(vSamples[bi], 'cts'));
        if (!isFinite(vBase) || vBase < 0) vBase = 0;

        var rot = trackRotation(dm.vTrack);
        var durSec = dm.info.duration && dm.info.timescale ? dm.info.duration / dm.info.timescale : 0;

        var err = null, lastActivity = Date.now(), lastKept = -1, kept = 0, lastUi = 0;
        var ai = 0, audioMetaSent = false, finished = false;

        function drainAudio(untilUs) {
            while (ai < aSamples.length) {
                var s = aSamples[ai];
                var ts = Math.max(0, usOf(s, 'cts'));
                if (ts > untilUs) break;
                var meta;
                if (!audioMetaSent) { meta = { decoderConfig: audioCfg }; audioMetaSent = true; }
                muxer.addAudioChunkRaw(new Uint8Array(s.data), s.is_sync === false ? 'delta' : 'key', ts, Math.max(1, usOf(s, 'duration')), meta);
                ai++;
            }
        }

        var encoder = new root.VideoEncoder({
            output: function (chunk, meta) {
                try {
                    var d = new Uint8Array(chunk.byteLength);
                    chunk.copyTo(d);
                    if (audioCfg) drainAudio(chunk.timestamp + 500000);
                    muxer.addVideoChunkRaw(d, chunk.type, chunk.timestamp, chunk.duration || FRAME_US, meta);
                    lastActivity = Date.now();
                } catch (e) { err = e; }
            },
            error: function (e) { err = e; }
        });
        var decoder = new root.VideoDecoder({
            output: function (frame) {
                try {
                    var ts = frame.timestamp;
                    if (lastKept >= 0 && ts - lastKept < MIN_GAP_US) return;
                    lastKept = ts;
                    compose(frame);
                    var vf = new root.VideoFrame(opts.outCanvas, { timestamp: ts, duration: FRAME_US });
                    try { encoder.encode(vf, { keyFrame: (kept % (outFps * 2)) === 0 }); } finally { vf.close(); }
                    kept++;
                    lastActivity = Date.now();
                    var now = Date.now();
                    if (opts.onProgress && durSec > 0 && now - lastUi > 200) {
                        lastUi = now;
                        opts.onProgress(Math.max(0, Math.min(1, ts / 1e6 / durSec)));
                    }
                } catch (e) { err = e; }
                finally { try { frame.close(); } catch (e2) { /* já fechado */ } }
            },
            error: function (e) { err = e; }
        });

        function compose(frame) {
            oc.drawImage(opts.staticCanvas, 0, 0);
            var w0 = frame.displayWidth || frame.codedWidth, h0 = frame.displayHeight || frame.codedHeight;
            var sideways = (rot === 90 || rot === 270);
            var vw = sideways ? h0 : w0, vh = sideways ? w0 : h0;
            var sc = Math.max(W / vw, areaH / vh);   // "cover": preenche a área cortando o excesso
            oc.save();
            oc.beginPath();
            oc.rect(0, videoY, W, areaH);
            oc.clip();
            oc.translate(W / 2, videoY + areaH / 2);
            if (rot) oc.rotate(rot * Math.PI / 180);
            oc.drawImage(frame, -w0 * sc / 2, -h0 * sc / 2, w0 * sc, h0 * sc);
            oc.restore();
            if (opts.watermark) oc.drawImage(opts.watermark, 0, videoY);
        }

        function checkHealth() {
            if (err) throw err;
            if (opts.isCancelled && opts.isCancelled()) throw new Error('cancelado');
            if (Date.now() - lastActivity > STALL_MS) throw new Error('O modo rápido parou de responder');
        }

        try {
            decoder.configure(decCfg);
            encoder.configure(encCfg);
            if (opts.onStage) opts.onStage('Montando o vídeo...');

            for (var i = 0; i < vSamples.length; i++) {
                checkHealth();
                while (decoder.decodeQueueSize > 8 || encoder.encodeQueueSize > 8) {
                    await sleep(4);
                    checkHealth();
                }
                var s = vSamples[i];
                decoder.decode(new root.EncodedVideoChunk({
                    type: s.is_sync ? 'key' : 'delta',
                    timestamp: Math.max(0, usOf(s, 'cts') - vBase),
                    duration: Math.max(1, usOf(s, 'duration')),
                    data: s.data
                }));
            }

            async function flushGuarded(p) {
                var done = false;
                p.then(function () { done = true; }, function () { done = true; });
                while (!done) { await sleep(25); checkHealth(); }
                await p;
            }
            lastActivity = Date.now();
            await flushGuarded(decoder.flush());
            checkHealth();
            lastActivity = Date.now();
            await flushGuarded(encoder.flush());
            checkHealth();

            if (kept === 0) throw new Error('Nenhum quadro foi renderizado');
            if (audioCfg) drainAudio(Infinity);
            muxer.finalize();
            finished = true;
            if (opts.onProgress) opts.onProgress(1);
            var blob = new Blob([target.buffer], { type: 'video/mp4' });
            return { blob: blob, ext: 'mp4', frames: kept, rotation: rot, audio: !!audioCfg, duration: durSec,
                     fps: outFps, requestedFps: requestedFps, auto: auto, device: device, sourceFps: Math.round(sourceFps * 10) / 10, limitedBy: limitedBy };
        } finally {
            try { if (decoder.state !== 'closed') decoder.close(); } catch (e) { /* ok */ }
            try { if (encoder.state !== 'closed') encoder.close(); } catch (e) { /* ok */ }
            if (!finished) { /* resultado descartado: o chamador volta ao modo antigo */ }
        }
    }

    root.BGPFast = { supported: supported, load: load, render: render, _demux: demux, _aacConfig: aacConfig, _rotation: trackRotation, deviceProfile: deviceProfile, _usOf: usOf };
})(typeof window !== 'undefined' ? window : globalThis);
