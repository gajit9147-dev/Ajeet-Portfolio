/* tinyasr-voice.js — voice input for the Ajeet.ai chat.
 *
 * Speech to text that runs in this tab: TinyASR (github.com/dkaraush/tinyasr, Apache-2.0)
 * compiled to WebAssembly, with its model files from Hugging Face. No server and no API key:
 * the audio is transcribed in the browser and never leaves it.
 *
 *   const rec = await createRecognizer({ lang: "hi" });
 *   rec.on("partial", t => input.value = t);
 *   rec.on("final", t => send(t));
 *   await rec.start();   // opens the mic at once, downloads the model on first use
 *   await rec.stop();    // finishes the sentence, then emits "final"
 *
 * Events: "state" (mic | loading | listening | silent | finishing), "progress" (0..1 while the
 * model downloads), "partial" (the text so far), "final" (the finished sentence), "error".
 */

const WASM_BASE = "https://cdn.jsdelivr.net/gh/dkaraush/tinyasr@82df8aaa266baacd80f54f80459028dd24e55b31/web/";
const MODEL_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";

/* The languages the chat offers. `code` is the model's own code for the language: the hi-mr-ur
   model writes Hindi in Devanagari and keeps English words said inside it as English. */
const MODELS = {
  hi: { file: "hi-mr-ur.tzf", code: "hi", mb: 31.8 },
  en: { file: "en-ru-uk.tzf", code: "en", mb: 33.4 },
};

/* The recognition engine, as it runs inside the worker: the library's WebAssembly, its session
   loop and its message protocol. Kept as a string so this file stays one plain module. */
const ENGINE = "// Each engine has its own memory and helpers: live recognition and language ID can run concurrently.\nlet MEM, H = 0, ctl, runTask;\nconst mem = () => new Uint8Array(MEM.buffer);\nfunction str(p) { if (!p) return null; const m = mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); }\nconst SPIN = 2000;  // checks before sleeping (the next step usually comes within microseconds)\nfunction parallel_for(n, task, ctx) {\n  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);\n  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);\n  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }\n  // every helper reports once per step (all of them started before the first): ctx is not used after this returns\n  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);\n}\nasync function instantiate(m, name) {\n  const now = () => performance.now() / 1000;\n  if (m.mt && m.threads > 1 && self.crossOriginIsolated && typeof SharedArrayBuffer === \"function\") {\n    const helpers = [];\n    let src, timeout;\n    try {\n      MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });\n      ctl = new Int32Array(new SharedArrayBuffer(64));  // step, n, next task, helpers done, task, ctx\n      const mod = new WebAssembly.Module(m.mt);\n      const ex = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;\n      runTask = ex[name + \"_web_task\"];\n      if (!runTask) throw new Error(\"not a threaded build\");\n      const STACK = 1 << 20, alloc = ex[name + \"_alloc\"];\n      src = URL.createObjectURL(new Blob([m.helper], { type: \"text/javascript\" }));\n      await new Promise((resolve, reject) => {\n        let up = 0;\n        timeout = setTimeout(() => reject(new Error(\"helper startup timed out\")), 10000);\n        for (let k = 1; k < m.threads; k++) {\n          const w = new Worker(src);\n          helpers.push(w);\n          w.onerror = w.onmessageerror = e => { e.preventDefault(); reject(e); };\n          w.onmessage = () => { if (++up === m.threads - 1) resolve(); };\n          w.postMessage({ mod, name, memory: MEM, ctl, top: alloc(STACK) + STACK, tls: alloc(ex.__tls_size.value), spin: SPIN });\n        }\n      });\n      H = helpers.length;\n      for (const w of helpers) w.onerror = w.onmessageerror = w.onmessage = null;\n      return ex;\n    } catch (err) {\n      helpers.forEach(w => w.terminate());\n      runTask = null;\n      console.warn(name + \": using one thread\", err);\n    } finally {\n      clearTimeout(timeout);\n      if (src) URL.revokeObjectURL(src);\n    }\n  }\n  const ex = new WebAssembly.Instance(new WebAssembly.Module(m.wasm), { env: { now } }).exports;\n  MEM = ex.memory;\n  return ex;\n}\n\n// Recognition worker: tinyasr (WebAssembly), one Models per downloaded model, one Session per recording. All the\n// session logic (streaming pass, re-decodes, Silero VAD, end of turn) is in the library; this only moves bytes and JSON.\nlet x = null;\nconst models = {};  // file -> tinyasr_models pointer\nconst BEAM = 1;  // beam width of the full-context pass (0: the library's default, 4; 1: greedy): greedy, beam 4 is ~20% slower in wasm\nlet S = 0, M = 0;\nfunction put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }\nfunction cstr(s) { return put(new TextEncoder().encode(s + \"\\0\")); }\nfunction free([p, n]) { x.tinyasr_dealloc(p, n); }\nfunction withPcm(a, f) {\n  const p = x.tinyasr_alloc(a.length * 4);\n  new Float32Array(MEM.buffer, p, a.length).set(a);\n  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }\n}\nlet vad = null, para = null;\n\nfunction load(file, buf) {\n  if (models[file]) return;\n  const a = put(new Uint8Array(buf)), v = put(vad), err = x.tinyasr_alloc(256);\n  const m = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);\n  free(a); free(v);\n  const e = str(err); x.tinyasr_dealloc(err, 256);\n  if (!m) throw new Error(e || \"could not load \" + file);\n  if (para) {\n    const pb = put(para), pe = x.tinyasr_alloc(256);\n    x.tinyasr_set_para(m, pb[0], pb[1], pe, 256);\n    free(pb); x.tinyasr_dealloc(pe, 256);\n  }\n  if (H) x.tinyasr_set_parallel_for(m, x.tinyasr_web_parallel_for(), 0, H + 1);\n  models[file] = m;\n}\n// A session / file takes exactly one language (tinylid picks it, below); without one, or with several, the library\n// returns NULL and says why\nfunction create(make, lang) {\n  const l = cstr(lang || \"\"), err = x.tinyasr_alloc(512);\n  mem()[err] = 0;\n  const p = make(l[0], err, 512), e = str(err);\n  free(l); x.tinyasr_dealloc(err, 512);\n  if (!p) throw new Error(e || \"could not start recognition\");\n  return p;\n}\nconst newSession = lang => create((l, err, n) => x.tinyasr_session_new(M, l, x.tinyasr_clock(), BEAM, 0, err, n), lang);\nfunction stop() {\n  if (!S) return;\n  postMessage({ type: \"events\", ev: JSON.parse(str(x.tinyasr_session_finish(S))) });\n  x.tinyasr_session_free(S); S = 0;\n}\n\nonmessage = async ev => {\n  const m = ev.data;\n  try {\n    if (m.type === \"init\") {\n      vad = new Uint8Array(m.vad);\n      para = m.para ? new Uint8Array(m.para) : null;\n      x = await instantiate(m, \"tinyasr\");\n      postMessage({ type: \"ready\", threads: H + 1 });\n    } else if (m.type === \"model\") {\n      const t = performance.now();\n      load(m.file, m.buf);\n      postMessage({ type: \"loaded\", file: m.file, ms: performance.now() - t });\n    } else if (m.type === \"start\") {\n      stop();\n      M = models[m.file];\n      S = newSession(m.lang);\n    } else if (m.type === \"replay\") {\n      // auto-detect switched the language: the old session is dropped (no events), a new one hears the recording so far\n      if (S) { x.tinyasr_session_free(S); S = 0; }\n      M = models[m.file];\n      S = newSession(m.lang);\n      const ev = [];\n      for (const c of m.chunks) ev.push(...JSON.parse(str(withPcm(c, p => x.tinyasr_session_push(S, p, c.length)))));\n      postMessage({ type: \"events\", reset: true, ev });\n      if (m.finish) stop();\n    } else if (m.type === \"audio\") {\n      if (S) postMessage({ type: \"events\", ev: JSON.parse(str(withPcm(m.x, p => x.tinyasr_session_push(S, p, m.x.length)))) });\n    } else if (m.type === \"stop\") {\n      stop(); postMessage({ type: \"stopped\" });\n    } else if (m.type === \"file\") {\n      stop();\n      const t = performance.now();\n      const totalSec = m.x.length / 16000;\n      const f = create((l, err, n) => x.tinyasr_file_new(models[m.file], l, BEAM, err, n), m.lang);\n      const drain = () => {\n        for (let r; (r = x.tinyasr_file_next(f));) {\n          postMessage({ type: \"events\", ev: [{ type: \"commit\", words: JSON.parse(str(r)) }] });\n          postMessage({ type: \"progress\", done: totalSec > 0 ? Math.min(1, x.tinyasr_file_position(f) / totalSec) : 1, lang: str(x.tinyasr_file_lang(f)) });\n        }\n      };\n      for (let off = 0; off < m.x.length; off += 80000) {\n        const ch = m.x.subarray(off, Math.min(off + 80000, m.x.length));\n        withPcm(ch, p => x.tinyasr_file_push(f, p, ch.length));\n        drain();\n      }\n      x.tinyasr_file_finish(f);\n      drain();\n      const lang = str(x.tinyasr_file_lang(f));\n      x.tinyasr_file_free(f);\n      postMessage({ type: \"filedone\", rtf: (performance.now() - t) / 1000 / totalSec, lang });\n    }\n  } catch (err) { postMessage({ type: \"error\", text: String(err && err.stack || err) }); }\n};";

/* What the audio thread does: hand every 128-frame block of microphone audio to the page. */
const WORKLET = [
  'class Tap extends AudioWorkletProcessor {',
  '  process(inputs) {',
  '    const ch = inputs[0] && inputs[0][0];',
  '    if (ch) this.port.postMessage(ch.slice(0));',
  '    return true;',
  '  }',
  '}',
  'registerProcessor("tinyasr-tap", Tap);',
].join("\n");

async function bytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url.slice(url.lastIndexOf("/") + 1) + ": HTTP " + r.status);
  return r.arrayBuffer();
}

/* Model files are stored gzip-compressed; one the server already unpacked comes back as it is. */
async function gunzip(buf) {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

/* The WebAssembly build for this browser: the relaxed-SIMD one where it validates, else the plain one. */
const pick = name => bytes(WASM_BASE + name + "-relaxed.wasm")
  .catch(() => null)
  .then(b => (b && WebAssembly.validate(b) ? b : bytes(WASM_BASE + name + ".wasm")));

/* One engine per page: the worker is expensive to start, so it is booted once and reused. */
let enginePromise = null;
let worker = null;
let active = null;              // the recognizer the worker is talking to right now
const once = new Map();         // message type -> resolve, for the one-off replies (ready, loaded)

function engine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      if (!window.Worker || !window.WebAssembly) throw new Error("this browser cannot run WebAssembly");
      const [wasm, vad] = await Promise.all([
        pick("tinyasr"),
        bytes(MODEL_BASE + "silero_vad.onnx.gz").then(gunzip),
      ]);
      const url = URL.createObjectURL(new Blob([ENGINE], { type: "text/javascript" }));
      const w = new Worker(url);
      w.onmessage = ev => {
        const m = ev.data;
        if (m.type === "ready") URL.revokeObjectURL(url);
        const resolve = once.get(m.type);
        if (resolve) { once.delete(m.type); resolve(m); }
        if (active) active.receive(m);
      };
      w.onerror = e => {
        if (active) active.fail((e && e.message) || "the recognition engine crashed");
      };
      const ready = new Promise((resolve, reject) => {
        once.set("ready", resolve);
        setTimeout(() => reject(new Error("the recognition engine did not start")), 30000);
      });
      w.postMessage({ type: "init", wasm, vad, para: null, mt: null, threads: 1, helper: "" }, [wasm, vad]);
      await ready;
      worker = w;
      return w;
    })().catch(err => {
      enginePromise = null;   // a failed start is retried on the next press
      throw err;
    });
  }
  return enginePromise;
}

const loadedModels = {};
const modelBytes = {};          // file -> ArrayBuffer, kept for the rest of the page's life
const CACHE_NAME = "tinyasr-voice-models-v1";
const cacheKey = M => "/tinyasr-model/" + M.file;

/* The model, from this page, then the browser's Cache Storage, then the network. Hugging Face
   answers with `cache-control: no-store`, so the browser's own HTTP cache can never hold it:
   without this, every visit downloads 32 MB again. */
async function modelBuffer(M, progress) {
  if (modelBytes[M.file]) return modelBytes[M.file];
  let cache = null;
  try { cache = await caches.open(CACHE_NAME); } catch (err) { cache = null; }
  if (cache) {
    try {
      const hit = await cache.match(cacheKey(M));
      if (hit) {
        modelBytes[M.file] = await hit.arrayBuffer();
        return modelBytes[M.file];
      }
    } catch (err) { /* a broken entry just means downloading again */ }
  }
  const r = await fetch(MODEL_BASE + M.file + ".gz", { cache: "no-store" });
  if (!r.ok) throw new Error("the speech model is not reachable (HTTP " + r.status + ")");
  const total = +r.headers.get("content-length") || M.mb * 1e6;
  const reader = r.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    progress(Math.min(1, got / total));
  }
  const buf = await gunzip(await new Blob(parts).arrayBuffer());
  modelBytes[M.file] = buf;
  if (cache) {
    try {
      await cache.put(cacheKey(M), new Response(buf.slice(0), { headers: { "content-type": "application/octet-stream" } }));
    } catch (err) { /* no room: it still works, it just downloads next time */ }
  }
  return buf;
}

/* Hand the model to the worker once; resolves once the worker has it. */
async function loadModel(w, M, progress) {
  if (loadedModels[M.file]) return;
  const buf = await modelBuffer(M, progress);
  const arrived = new Promise(resolve => once.set("loaded", resolve));
  w.postMessage({ type: "model", file: M.file, buf: buf.slice(0) }, [buf]);
  await arrived;
  loadedModels[M.file] = true;
  return;
}

/* Microphone -> 16 kHz mono float audio. The AudioWorklet is the normal path; a ScriptProcessor
   is the fallback for browsers where the worklet module will not load. */
function resampler(inRate) {
  const ratio = inRate / 16000;
  let rest = new Float32Array(0);
  let pos = 0;
  return chunk => {
    const all = new Float32Array(rest.length + chunk.length);
    all.set(rest);
    all.set(chunk, rest.length);
    const n = Math.max(0, Math.floor((all.length - 1 - pos) / ratio));
    const out = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const p = pos + k * ratio;
      const i = Math.floor(p);
      const f = p - i;
      out[k] = i + 1 < all.length ? all[i] + (all[i + 1] - all[i]) * f : all[i];
    }
    const used = Math.min(all.length, Math.floor(pos + n * ratio));
    rest = all.slice(used);
    pos = pos + n * ratio - used;
    return out;
  };
}

async function capture(ctx, onPcm) {
  /* Raw audio: TinyASR was trained on it. A phone's noise suppression and gain control chew
     up speech that a small model needs, so ask for the mic untouched and fall back if refused. */
  const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: raw });
  } catch (err) {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  const source = ctx.createMediaStreamSource(stream);
  const to16k = resampler(ctx.sampleRate);
  const push = block => {
    const pcm = to16k(block);
    if (pcm.length) onPcm(pcm);
  };
  let node;
  try {
    if (!ctx.audioWorklet) throw new Error("no audio worklet here");
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    node = new AudioWorkletNode(ctx, "tinyasr-tap");
    node.port.onmessage = ev => push(ev.data);
  } catch (err) {
    node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = ev => push(ev.target.inputBuffer.getChannelData(0).slice(0));
  }
  source.connect(node);
  node.connect(ctx.destination);   // keeps the graph running; the node itself outputs silence
  if (ctx.state === "suspended") await ctx.resume().catch(() => {});
  return { stream, node };
}

export async function createRecognizer(options = {}) {
  const M = MODELS[options.lang] || MODELS.hi;
  const handlers = { state: [], progress: [], partial: [], final: [], error: [] };

  let ctx = null;
  let cap = null;
  let w = null;
  let session = false;
  let stopped = true;
  let committed = [];
  let open = [];
  let tail = [];
  let buffered = [];
  let bufferedN = 0;
  let peak = 0;
  let heard = 0;
  let warned = false;

  const emit = (name, value) => {
    for (const fn of handlers[name]) {
      try { fn(value); } catch (err) { console.error(err); }
    }
  };

  /* the words as one line: a space before each unless it is joined to the one before (Khmer syllables) */
  const text = () => {
    const words = committed.concat(open, tail);
    let out = "";
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (word.text === "\n" || word.text === "\n\n") { out += word.text; continue; }
      out += (i && !word.join ? " " : "") + word.text;
    }
    return out.replace(/[ \t]+/g, " ").trim();
  };

  const closeCapture = () => {
    if (cap) {
      try { cap.node.disconnect(); } catch (err) {}
      try { cap.stream.getTracks().forEach(track => track.stop()); } catch (err) {}
      cap = null;
    }
    if (ctx) {
      try { ctx.close(); } catch (err) {}
      ctx = null;
    }
  };

  const rec = {
    get listening() { return !stopped; },

    on(name, fn) {
      if (handlers[name]) handlers[name].push(fn);
      return rec;
    },

    /* messages from the engine */
    receive(m) {
      if (m.type === "events") {
        for (const e of m.ev) {
          if (e.type === "commit") committed = committed.concat(e.words);
          else if (e.type === "replace") committed = e.words.slice();
          else if (e.type === "partial") { open = e.open || []; tail = e.tail || []; }
        }
        emit("partial", text());
      } else if (m.type === "stopped") {
        session = false;
        emit("final", text());
      } else if (m.type === "error") {
        emit("error", m.text);
      }
    },

    fail(message) {
      emit("error", message);
      rec.stop();
    },

    async start() {
      if (!stopped) return;
      stopped = false;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error("this browser has no audio capture");
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("the microphone needs the page served over https");
      }
      /* The context is made inside the click, before any download: iOS only starts audio in a gesture. */
      ctx = new Ctx();
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      active = rec;
      emit("state", "mic");
      try {
        cap = await capture(ctx, chunk => {
          let p = 0;
          for (let i = 0; i < chunk.length; i++) {
            const v = chunk[i] < 0 ? -chunk[i] : chunk[i];
            if (v > p) p = v;
          }
          if (p > peak) peak = p;
          heard += chunk.length;
          if (!warned && heard > 3 * 16000 && peak < 0.0005) { warned = true; emit("state", "silent"); }
          if (session) w.postMessage({ type: "audio", x: chunk }, [chunk.buffer]);
          else if (bufferedN < 16000 * 120) { buffered.push(chunk); bufferedN += chunk.length; }
        });
      } catch (err) {
        stopped = true;
        closeCapture();
        throw err;
      }
      if (stopped) { closeCapture(); return; }
      emit("state", "loading");
      w = await engine();
      await loadModel(w, M, p => emit("progress", p));
      if (stopped) return;
      w.postMessage({ type: "start", file: M.file, lang: M.code });
      session = true;
      for (const chunk of buffered) w.postMessage({ type: "audio", x: chunk }, [chunk.buffer]);
      buffered = [];
      bufferedN = 0;
      emit("state", "listening");
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      closeCapture();
      if (session && w) {
        w.postMessage({ type: "stop" });   // the engine answers "stopped", which emits the final text
        return;
      }
      emit("final", text());
    },
  };

  return rec;
}
