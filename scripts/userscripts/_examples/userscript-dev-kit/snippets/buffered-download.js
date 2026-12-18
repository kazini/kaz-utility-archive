// SNIPPET: Resumable buffered download: Range parts, OPFS/IDB store, size cap, resume, hand-off
// Extracted from sample/steam-workshop-mirror-downloader.user.js (lines 1893-2289 when written; search for the function names if they moved).
// Uses helpers defined elsewhere in the sample (el, makeError, hostOf, gmRequest, CONFIG, ...).
// See also opfs-writer.js and parallel-ranged-download.js.

    const BUFFER_CHUNK_BYTES = 8 * 1024 * 1024;
    let idbPromise = null;

    function idbOpen() {
        if (!idbPromise) {
            idbPromise = new Promise((resolve, reject) => {
                try {
                    const req = indexedDB.open('mirror-downloader', 1);
                    req.onupgradeneeded = () => {
                        req.result.createObjectStore('meta', { keyPath: 'key' });
                        req.result.createObjectStore('chunks');
                    };
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error || new Error('IndexedDB error'));
                } catch (e) {
                    reject(e);
                }
            });
            idbPromise.catch(() => { idbPromise = null; });
        }
        return idbPromise;
    }

    // Runs work(stores, tx) in one transaction; resolves with whatever it assigns via `out.v`.
    async function idbRun(mode, work) {
        const db = await idbOpen();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['meta', 'chunks'], mode);
            const out = { v: undefined };
            tx.oncomplete = () => resolve(out.v);
            tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction failed'));
            work(tx.objectStore('meta'), tx.objectStore('chunks'), out);
        });
    }

    const partialTtlMs = () => Math.max(1, loadSettings().partialMaxAgeMinutes) * 60 * 1000;
    const chunkKey = (id, i) => `${id}:${String(i).padStart(6, '0')}`;

    const DONE_KEEP_MS = 10 * 60 * 1000; // finished files stay readable a while for the browser's download

    // Origin private file system: parts are written into one file per mod, straight to disk
    async function opfsDir() {
        if (!(navigator.storage && navigator.storage.getDirectory)) return null;
        try {
            const dir = await navigator.storage.getDirectory();
            return typeof dir.getFileHandle === 'function' ? dir : null;
        } catch (e) {
            return null;
        }
    }
    const opfsName = (id) => `mirror-${String(id).replace(/[^\w-]/g, '_')}.part`;

    async function opfsWrite(id, offset, data) {
        const dir = await opfsDir();
        if (!dir) throw new Error('no OPFS');
        const fh = await dir.getFileHandle(opfsName(id), { create: true });
        if (typeof fh.createWritable !== 'function') throw new Error('no OPFS writer');
        const w = await fh.createWritable({ keepExistingData: true });
        try {
            await w.seek(offset);
            await w.write(data);
        } finally {
            await w.close();
        }
    }

    async function opfsRemove(id) {
        try {
            const dir = await opfsDir();
            if (dir) await dir.removeEntry(opfsName(id));
        } catch (e) { /* not there */ }
    }

    async function partialDelete(id) {
        await opfsRemove(id);
        return idbRun('readwrite', (meta, chunks) => {
            meta.delete(String(id));
            chunks.delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
        });
    }

    async function storedAll() {
        try {
            return (await idbRun('readonly', (meta, chunks, out) => {
                const req = meta.getAll();
                req.onsuccess = () => { out.v = req.result; };
            })) || [];
        } catch (e) {
            return [];
        }
    }

    // Makes room for `need` more bytes without touching `keepId`: clears whole stored downloads,
    // oldest first (finished ones before that). False when even that is not enough.
    async function makeRoom(keepId, need) {
        const cap = Math.max(1, loadSettings().chunkStorageMaxGB) * 1073741824;
        const all = await storedAll();
        let used = all.reduce((n, m) => n + (m.done ? (m.total || m.received) : m.received), 0);
        const others = all.filter((m) => m.key !== String(keepId))
            .sort((a, b) => (b.done ? 1 : 0) - (a.done ? 1 : 0) || a.t - b.t);
        while (used + need > cap && others.length) {
            const o = others.shift();
            used -= o.done ? (o.total || o.received) : o.received;
            await partialDelete(o.key).catch(() => {});
        }
        return used + need <= cap;
    }

    // All stored partial downloads; ones past their maximum age are deleted on the way.
    async function partialList() {
        const all = await storedAll();
        const fresh = [];
        for (const m of all) {
            if (m.done) {
                if (Date.now() - m.t > DONE_KEEP_MS) await partialDelete(m.key).catch(() => {});
            } else if (Date.now() - m.t > partialTtlMs()) await partialDelete(m.key).catch(() => {});
            else fresh.push(m);
        }
        return fresh;
    }

    async function partialGet(id) {
        try {
            return (await partialList()).find((m) => m.key === String(id)) || null;
        } catch (e) {
            return null;
        }
    }

    function fmtBytes(n) {
        if (!n) return '0 MB';
        return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n / 1048576).toFixed(1) + ' MB';
    }

    // One ranged request. Resolves { status, data (ArrayBuffer), headers }.
    function rangeRequest(url, from, to, hold) {
        return new Promise((resolve, reject) => {
            const done = () => { hold.reqs.delete(req); };
            const req = GM_xmlhttpRequest({
                method: 'GET',
                url: url,
                headers: { 'Range': `bytes=${from}-${to}` },
                responseType: 'arraybuffer',
                timeout: 180000,
                anonymous: true, // signed links need no cookies
                onload: (r) => { done(); resolve({ status: r.status, data: r.response, headers: r.responseHeaders || '' }); },
                onerror: () => { done(); reject(makeError('Network error while downloading', { retryable: true })); },
                ontimeout: () => { done(); reject(makeError('The download timed out', { retryable: true })); },
                onabort: () => { done(); reject(makeError('Cancelled', { cancelled: true })); }
            });
            if (req) hold.reqs.add(req);
        });
    }

    async function bufferedDownload(item, url, fileName, ctx) {
        const st = loadSettings();
        let meta = null;
        try { meta = await partialGet(item.id); } catch (e) { /* no storage */ }
        try {
            await idbOpen();
        } catch (e) {
            throw makeError('Browser storage is not available for resumable downloads', { fallbackToTab: true });
        }

        const testCb = window.__MIRROR_CHUNK_BYTES || (window.__MIRROR_TEST__ && window.__MIRROR_TEST__.chunkBytes);
        // The file is cut into equal parts (segments); a stored partial keeps the part size it started with
        let cb = meta ? (meta.cb || testCb || BUFFER_CHUNK_BYTES) : (testCb || (st.multipartDownloads ? Math.round(st.chunkSizeMB * 1048576) : BUFFER_CHUNK_BYTES));
        let total = meta ? meta.total : 0;
        const segs = new Set(meta ? (meta.segs || Array.from({ length: meta.chunks || 0 }, (_, i) => i)) : []);
        let committed = new Set(segs);   // parts that are safely on disk (survive a crash)
        let backend = meta ? meta.backend : ((await opfsDir()) ? 'opfs' : 'idb');
        const created = meta ? meta.created : Date.now();
        const segLen = (i) => Math.min(cb, total - i * cb);
        const sumSegs = (set) => { let n = 0; set.forEach((i) => { n += segLen(i); }); return n; };
        let received = total ? sumSegs(segs) : 0;

        const hold = { reqs: new Set(), aborted: false };
        const abortAll = () => { hold.aborted = true; hold.reqs.forEach((r) => { try { r.abort(); } catch (e) { /* ignore */ } }); };
        if (ctx.registerAbort) ctx.registerAbort(abortAll);
        const progress = () => { if (ctx.onProgress && total) ctx.onProgress(Math.min(100, Math.round((received / total) * 100))); };
        progress();

        const metaNow = () => ({
            key: String(item.id), title: item.title, fileName: fileName, total: total || received, received: received,
            chunks: committed.size, segs: Array.from(committed).sort((x, y) => x - y), cb: cb,
            created: created, t: Date.now(), backend: backend
        });
        const saveMeta = async () => {
            const m = metaNow();
            await idbRun('readwrite', (store) => { store.put(m); });
            item.partial = m;
        };

        // Writes go one at a time through one writer (several writers on one file would overwrite each other)
        let writer = null, wrote = false, pendingBytes = 0, queue = Promise.resolve();
        const CHECKPOINT_BYTES = 256 * 1048576;
        const closeWriter = async () => {
            if (!writer) return;
            const w = writer;
            writer = null;
            await w.close();
            committed = new Set(segs);
            pendingBytes = 0;
        };
        const writeSeg = async (i, data) => {
            const size = data.byteLength;
            if (!(await makeRoom(item.id, size))) {
                throw makeError('The file is bigger than the storage cap for parts; opening its page instead', { fallbackToTab: true });
            }
            if (backend === 'opfs') {
                try {
                    if (!writer) {
                        const dir = await opfsDir();
                        const fh = await dir.getFileHandle(opfsName(item.id), { create: true });
                        writer = await fh.createWritable({ keepExistingData: true });
                    }
                    await writer.seek(i * cb);
                    await writer.write(data);
                    wrote = true;
                } catch (e) {
                    if (wrote || segs.size) throw makeError('Could not write to the browser file storage: ' + e.message, { retryable: true });
                    writer = null;
                    backend = 'idb'; // storage refuses files: keep the parts as IndexedDB Blobs instead
                }
            }
            if (backend === 'idb') {
                await idbRun('readwrite', (m, chunks) => {
                    let value = data;
                    if (!window.__MIRROR_TEST__ && !window.__MIRROR_CHUNK_BYTES) { try { value = new Blob([data]); } catch (e) { /* keep the buffer */ } }
                    chunks.put(value, chunkKey(item.id, i));
                });
            }
            segs.add(i);
            received += size;
            if (backend === 'idb') committed.add(i);
            else {
                pendingBytes += size;
                if (pendingBytes >= CHECKPOINT_BYTES) await closeWriter();
            }
            await saveMeta();
        };
        const storeSeg = (i, data) => {
            const run = queue.then(() => writeSeg(i, data));
            queue = run.catch(() => {});
            return run;
        };

        // One part, checked against what the server says
        const fetchSeg = async (i) => {
            const from = i * cb;
            const to = total ? Math.min(from + cb, total) - 1 : from + cb - 1;
            const r = await rangeRequest(url, from, to, hold);
            let data = r.data;
            if (r.status === 206) {
                const m = headerValue(r.headers, 'content-range').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
                if (!m || Number(m[1]) !== from) throw makeError('The server answered with the wrong part of the file', { retryable: true });
                const t = m[3] === '*' ? 0 : Number(m[3]);
                if (total && t && t !== total) {
                    await partialDelete(item.id).catch(() => {});
                    segs.clear(); committed.clear(); received = 0;
                    throw makeError('The file changed on the server; starting over', { retryable: true, fatalForRun: true });
                }
                if (t) total = t;
                if (!total) total = from + data.byteLength;
            } else if (r.status === 200) {
                if (from > 0) {
                    await partialDelete(item.id).catch(() => {});
                    segs.clear(); committed.clear(); received = 0;
                    throw makeError('The server does not support resuming; starting over', { retryable: true, fatalForRun: true });
                }
                cb = total = data.byteLength; // the server sent everything at once
            } else if (r.status === 403 || r.status === 401) {
                throw makeError(`The download link was refused (HTTP ${r.status}); it probably expired`, { retryable: true });
            } else if (r.status === 404 || r.status === 410) {
                throw makeError(`The file is gone (HTTP ${r.status})`, { fallbackToTab: true, fatalForRun: true });
            } else {
                throw httpError('Download', { status: r.status, responseHeaders: r.headers });
            }
            if (!data || !data.byteLength) throw makeError('The server sent an empty part', { retryable: true });
            return data;
        };

        // Speed adaption: start with a few parts at once, add one while that keeps paying off
        const maxConc = st.multipartDownloads ? st.maxParallelParts : 1;
        let conc = Math.min(3, maxConc);
        let winStart = Date.now(), winBytes = 0, lastTp = 0, lastUp = false, settle = 0;
        const tune = (bytes) => {
            winBytes += bytes;
            const dt = Date.now() - winStart;
            if (dt < 2500) return;
            const tp = winBytes / dt;
            if (lastUp && lastTp && tp < lastTp * 1.05) { conc = Math.max(1, conc - 1); settle = 4; lastUp = false; }
            else if (settle > 0) { settle--; lastUp = false; }
            else if (conc < maxConc) { conc++; lastUp = true; }
            else lastUp = false;
            lastTp = tp; winStart = Date.now(); winBytes = 0;
        };

        const onePart = async (i) => {
            let err;
            for (let attempt = 1; attempt <= 3; attempt++) {
                if (hold.aborted || (ctx.shouldAbort && ctx.shouldAbort())) throw makeError('Cancelled', { cancelled: true });
                try {
                    const data = await fetchSeg(i);
                    const size = data.byteLength;
                    await storeSeg(i, data);
                    tune(size);
                    progress();
                    return;
                } catch (e) {
                    err = e;
                    if (e.cancelled || !e.retryable || e.fatalForRun) throw e;
                    conc = Math.max(1, Math.floor(conc / 2)); // trouble: back off
                    settle = 4; lastUp = false;
                    await sleep(500 * attempt);
                }
            }
            throw err;
        };

        let failure = null;
        try {
            if (!total) await onePart(0); // the first part tells the size and whether ranges work
            const queueIdx = [];
            for (let i = 0; i * cb < total; i++) if (!segs.has(i)) queueIdx.push(i);
            await new Promise((resolve) => {
                let active = 0;
                const pump = () => {
                    while (!failure && active < conc && queueIdx.length) {
                        const i = queueIdx.shift();
                        active++;
                        onePart(i).then(() => { active--; pump(); }, (e) => { active--; failure = failure || e; pump(); });
                    }
                    if (active === 0) resolve();
                };
                pump();
            });
        } catch (e) {
            failure = e;
        }
        try { await queue; } catch (e) { /* reported by the part that wrote */ }
        try { await closeWriter(); } catch (e) { failure = failure || makeError('Could not finish writing to the browser file storage: ' + e.message, { retryable: true }); }
        if (!failure && !(total && segs.size * 1 >= Math.ceil(total / cb))) failure = makeError('The download ended early', { retryable: true });
        if (failure) {
            if (segs.size && !failure.fatalForRun) { try { await saveMeta(); } catch (e) { /* ignore */ } }
            throw failure;
        }
        const count = Math.ceil(total / cb);
        const offset = total;
        item.lastBytes = total;

        // Everything is in: hand the stored file itself to the browser (no copy in memory)
        let blob;
        if (backend === 'opfs') {
            try {
                const dir = await opfsDir();
                blob = await (await dir.getFileHandle(opfsName(item.id))).getFile();
            } catch (e) {
                await partialDelete(item.id).catch(() => {});
                throw makeError('The stored file was missing; starting over', { retryable: true });
            }
        } else {
            const parts = [];
            for (let i = 0; i < count; i++) {
                const buf = await idbRun('readonly', (m, chunks, out) => {
                    const req = chunks.get(chunkKey(item.id, i));
                    req.onsuccess = () => { out.v = req.result; };
                });
                if (!buf) {
                    await partialDelete(item.id).catch(() => {});
                    throw makeError('A stored part of the download was missing; starting over', { retryable: true });
                }
                parts.push(buf); // Blobs stay on disk where the browser supports it
            }
            blob = new Blob(parts, { type: 'application/octet-stream' });
        }
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // Finished: the chunks no longer count as a partial, and are cleared a few minutes later
        const doneMeta = Object.assign({}, metaNow(), { key: String(item.id), done: true, t: Date.now(), backend: backend, total: offset, received: offset });
        await idbRun('readwrite', (m) => { m.put(doneMeta); }).catch(() => {});
        item.partial = null;
        setTimeout(() => {
            URL.revokeObjectURL(objectUrl);
            storedAll().then((all) => {
                const m = all.find((x) => x.key === String(item.id));
                if (m && m.done) return partialDelete(item.id);
            }).catch(() => {});
        }, DONE_KEEP_MS);
        return fileName;
    }
