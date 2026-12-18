// Origin Private File System: disk-backed storage per origin, no permission prompt, big files OK.
// Gotchas learned:
//  * createWritable() works on a swap file and only commits on close(). Several writers on one file overwrite each
//    other -> use ONE writer and serialize writes through a promise queue.
//  * createWritable({keepExistingData:true}) copies the whole existing file. Don't open/close it per chunk
//    (O(n^2) I/O); keep it open and "checkpoint" (close+reopen) every few hundred MB.
//  * Data written but not yet closed is lost if the tab dies -> track "committed" parts separately for resume.
//  * file.getFile() returns a disk-backed File: URL.createObjectURL(file) hands it to the browser without
//    loading it into memory. Delete the entry only some minutes later (the download still reads it).
//  * Feature-detect: navigator.storage?.getDirectory and typeof fileHandle.createWritable === 'function';
//    fall back to IndexedDB (store Blobs, not ArrayBuffers, so the browser can keep them on disk).
async function opfsAppend(name, offset, data) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable({ keepExistingData: true });
  try { await w.seek(offset); await w.write(data); } finally { await w.close(); }
}
// Cap storage: keep a small metadata store (IndexedDB) with {key, received, total, t}; before writing, delete the
// OLDEST other entries until used + incoming <= cap; refresh `t` on every new part so the age timer restarts.
