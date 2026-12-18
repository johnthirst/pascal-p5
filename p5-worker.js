"use strict";

const EBADF = 8, EEXIST = 20, EINVAL = 28, ENOENT = 44;
const O_CREAT = 1, O_EXCL = 4, O_TRUNC = 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let modulesPromise = null;

class ProcExit extends Error {
  constructor(code) {
    super("exit " + code);
    this.code = code;
  }
}

async function getModules() {
  if (!modulesPromise) {
    modulesPromise = Promise.all([
      fetch("pcom.wasm").then((r) => {
        if (!r.ok) throw new Error("Failed to fetch pcom.wasm (" + r.status + ")");
        return r.arrayBuffer();
      }).then((b) => WebAssembly.compile(b)),
      fetch("pintw.wasm").then((r) => {
        if (!r.ok) throw new Error("Failed to fetch pintw.wasm (" + r.status + ")");
        return r.arrayBuffer();
      }).then((b) => WebAssembly.compile(b))
    ]);
  }
  return modulesPromise;
}

async function runWasm(mod, prdBytes, stdinText, onOutput) {
  let memory = null;
  const outDec = [null, new TextDecoder(), new TextDecoder()];
  const stdinBytes = encoder.encode(stdinText || "");
  let stdinPos = 0;

  const files = new Map([["prd", { data: new Uint8Array(prdBytes), size: prdBytes.byteLength }]]);
  const fds = new Map();
  let nextFd = 4;

  function view() { return new DataView(memory.buffer); }
  function cleanPath(ptr, len) {
    const raw = decoder.decode(new Uint8Array(memory.buffer, ptr, len));
    return raw.replace(/^\.\//, "").replace(/^\/+/, "");
  }

  const wasi = {
    path_open(dirfd, _dirflags, pathPtr, pathLen, oflags, _rBase, _rInh, fdflags, openedFdPtr) {
      if (dirfd !== 3) return EBADF;
      const name = cleanPath(pathPtr, pathLen);
      let entry = files.get(name);
      if (entry) {
        if ((oflags & O_CREAT) && (oflags & O_EXCL)) return EEXIST;
        if (oflags & O_TRUNC) { entry.data = new Uint8Array(0); entry.size = 0; }
      } else {
        if (!(oflags & O_CREAT)) return ENOENT;
        entry = { data: new Uint8Array(1024), size: 0 };
        files.set(name, entry);
      }
      const fd = nextFd++;
      fds.set(fd, { entry, pos: 0, append: (fdflags & 1) !== 0 });
      view().setUint32(openedFdPtr, fd, true);
      return 0;
    },
    path_unlink_file(dirfd, pathPtr, pathLen) {
      if (dirfd !== 3) return EBADF;
      const name = cleanPath(pathPtr, pathLen);
      if (!files.has(name)) return ENOENT;
      files.delete(name);
      return 0;
    },
    fd_read(fd, iovs, count, nreadPtr) {
      const v = view();
      let total = 0;
      if (fd === 0) {
        for (let i = 0; i < count; i++) {
          const ptr = v.getUint32(iovs + i * 8, true);
          const len = v.getUint32(iovs + i * 8 + 4, true);
          const avail = Math.max(0, stdinBytes.length - stdinPos);
          const n = Math.min(len, avail);
          if (n > 0) {
            new Uint8Array(memory.buffer, ptr, n).set(stdinBytes.subarray(stdinPos, stdinPos + n));
            stdinPos += n;
            total += n;
          }
          if (n < len) break;
        }
        v.setUint32(nreadPtr, total, true);
        return 0;
      }
      const h = fds.get(fd);
      if (!h) return EBADF;
      for (let i = 0; i < count; i++) {
        const ptr = v.getUint32(iovs + i * 8, true);
        const len = v.getUint32(iovs + i * 8 + 4, true);
        const avail = Math.max(0, h.entry.size - h.pos);
        const n = Math.min(len, avail);
        if (n > 0) {
          new Uint8Array(memory.buffer, ptr, n).set(h.entry.data.subarray(h.pos, h.pos + n));
          h.pos += n;
          total += n;
        }
        if (n < len) break;
      }
      v.setUint32(nreadPtr, total, true);
      return 0;
    },
    fd_write(fd, iovs, count, nwrittenPtr) {
      const v = view();
      let total = 0;
      if (fd === 1 || fd === 2) {
        for (let i = 0; i < count; i++) {
          const ptr = v.getUint32(iovs + i * 8, true);
          const len = v.getUint32(iovs + i * 8 + 4, true);
          onOutput(outDec[fd].decode(new Uint8Array(memory.buffer, ptr, len), { stream: true }));
          total += len;
        }
        v.setUint32(nwrittenPtr, total, true);
        return 0;
      }
      const h = fds.get(fd);
      if (!h) return EBADF;
      for (let i = 0; i < count; i++) {
        const ptr = v.getUint32(iovs + i * 8, true);
        const len = v.getUint32(iovs + i * 8 + 4, true);
        const bytes = new Uint8Array(memory.buffer, ptr, len);
        if (h.append) h.pos = h.entry.size;
        const end = h.pos + len;
        if (end > h.entry.data.length) {
          const grown = new Uint8Array(Math.max(end, h.entry.data.length * 2, 1024));
          grown.set(h.entry.data.subarray(0, h.entry.size));
          h.entry.data = grown;
        }
        h.entry.data.set(bytes, h.pos);
        h.pos = end;
        if (end > h.entry.size) h.entry.size = end;
        total += len;
      }
      v.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    fd_close(fd) {
      if (fds.has(fd)) { fds.delete(fd); return 0; }
      return (fd <= 3) ? 0 : EBADF;
    },
    proc_exit(code) {
      throw new ProcExit(code);
    }
  };

  const inst = await WebAssembly.instantiate(mod, { wasi_snapshot_preview1: wasi });
  memory = inst.exports.memory;
  let code = 0;
  try {
    inst.exports._start();
  } catch (e) {
    if (e instanceof ProcExit) code = e.code;
    else throw e;
  }
  return { code, files };
}

onmessage = async (event) => {
  const { mode = "pascal", source = "", pcode = null, showListing = false, showPcode = false, stdin = "" } = event.data;
  try {
    const [pcomMod, pintMod] = await getModules();
    let pcodeBytes;

    if (mode === "pcode") {
      pcodeBytes = new Uint8Array(pcode);
    } else {
      let listing = "";
      const t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
      const comp = await runWasm(pcomMod, encoder.encode(source), "", (chunk) => { listing += chunk; });
      const tComp = ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now()) - t0;

      const ok = comp.code === 0 && /Errors in program:\s*0\b/.test(listing) && comp.files.has("prr");
      if (!ok) {
        postMessage({ type: "output", text: listing || "Compilation failed.\n" });
        postMessage({ type: "done", code: 1, message: "Compile error." });
        return;
      }
      const prr = comp.files.get("prr");
      pcodeBytes = prr.data.slice(0, prr.size);

      if (showListing) {
        postMessage({ type: "output", text: "=== pcom.wasm listing ===\n" + listing + "\n" });
      }
      if (showPcode) {
        postMessage({ type: "output", text: "=== Generated P-code (" + pcodeBytes.length + " bytes) ===\n" + decoder.decode(pcodeBytes) + "\n=== Program Output ===\n" });
      }
      const t1 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
      let buf = "";
      const run = await runWasm(pintMod, pcodeBytes, stdin, (chunk) => {
        buf += chunk;
        if (buf.includes("\n") || buf.length >= 512) {
          postMessage({ type: "output", text: buf });
          buf = "";
        }
      });
      if (buf) postMessage({ type: "output", text: buf });
      const tRun = ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now()) - t1;
      postMessage({
        type: "done",
        code: run.code,
        message: run.code === 0
          ? `Finished (compile ${tComp.toFixed(1)} ms, run ${tRun.toFixed(1)} ms, P-code ${pcodeBytes.length} bytes).`
          : `Exited with code ${run.code}.`
      });
      return;
    }

    let buf = "";
    const run = await runWasm(pintMod, pcodeBytes, stdin, (chunk) => {
      buf += chunk;
      if (buf.includes("\n") || buf.length >= 512) {
        postMessage({ type: "output", text: buf });
        buf = "";
      }
    });
    if (buf) postMessage({ type: "output", text: buf });
    postMessage({ type: "done", code: run.code, message: run.code === 0 ? "Finished (exit 0)." : "Exited with code " + run.code + "." });
  } catch (err) {
    postMessage({ type: "done", code: 1, message: "Error: " + (err && err.message ? err.message : String(err)) });
  }
};
