var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// node_modules/@browsermt/bergamot-translator/translator.js
var SupersededError, CancelledError, TranslatorBacking, LatencyOptimisedTranslator;
var init_translator = __esm({
  "node_modules/@browsermt/bergamot-translator/translator.js"() {
    if (!(typeof window !== "undefined" && window.Worker)) {
      globalThis.Worker = class {
        #worker;
        constructor(url) {
          this.#worker = new Promise(async (accept) => {
            const { Worker: Worker2 } = await import(
              /* webpackIgnore: true */
              "node:worker_threads"
            );
            accept(new Worker2(url));
          });
        }
        addEventListener(eventName, callback) {
          this.#worker.then((worker) => worker.on(eventName, (data) => callback({ data })));
        }
        postMessage(message) {
          this.#worker.then((worker) => worker.postMessage(message));
        }
        terminate() {
          this.#worker.then((worker) => worker.terminate());
        }
      };
    }
    SupersededError = class extends Error {
    };
    CancelledError = class extends Error {
    };
    TranslatorBacking = class {
      /**
       * @param {{
       *  cacheSize?: number,
       *  useNativeIntGemm?: boolean,
       *  downloadTimeout?: number,
       *  registryUrl?: string
       *  pivotLanguage?: string?
       *  onerror?: (err: Error)
       * }} options
       */
      constructor(options) {
        this.options = options || {};
        this.registryUrl = this.options.registryUrl || "https://bergamot.s3.amazonaws.com/models/index.json";
        this.downloadTimeout = "downloadTimeout" in this.options ? parseInt(this.options.downloadTimeout) : 6e4;
        this.registry = this.loadModelRegistery();
        this.buffers = /* @__PURE__ */ new Map();
        this.pivotLanguage = "pivotLanguage" in this.options ? options.pivotLanguage : "en";
        this.models = /* @__PURE__ */ new Map();
        this.onerror = this.options.onerror || ((err) => console.error("WASM Translation Worker error:", err));
      }
      /**
       * Loads a worker thread, and wraps it in a message passing proxy. I.e. it
       * exposes the entire interface of TranslationWorker here, and all calls
       * to it are async. Do note that you can only pass arguments that survive
       * being copied into a message. 
       * @return {Promise<{worker:Worker, exports:Proxy<TranslationWorker>}>}
       */
      async loadWorker() {
        const worker = new Worker(new URL("./worker/translator-worker.js", import.meta.url));
        let serial = 0;
        const pending = /* @__PURE__ */ new Map();
        const call = (name, ...args) => new Promise((accept, reject2) => {
          const id = ++serial;
          pending.set(id, {
            accept,
            reject: reject2,
            callsite: {
              // for debugging which call caused the error
              message: `${name}(${args.map((arg) => String(arg)).join(", ")})`,
              stack: new Error().stack
            }
          });
          worker.postMessage({ id, name, args });
        });
        worker.addEventListener("message", function({ data: { id, result, error } }) {
          if (!pending.has(id)) {
            console.debug("Received message with unknown id:", arguments[0]);
            throw new Error(`BergamotTranslator received response from worker to unknown call '${id}'`);
          }
          const { accept, reject: reject2, callsite } = pending.get(id);
          pending.delete(id);
          if (error !== void 0)
            reject2(Object.assign(new Error(), error, {
              message: error.message + ` (response to ${callsite.message})`,
              stack: error.stack ? `${error.stack}
${callsite.stack}` : callsite.stack
            }));
          else
            accept(result);
        });
        worker.addEventListener("error", this.onerror.bind(this));
        await call("initialize", this.options);
        return {
          worker,
          exports: new Proxy({}, {
            get(target, name, receiver) {
              if (name !== "then")
                return (...args) => call(name, ...args);
            }
          })
        };
      }
      /**
       * Loads the model registry. Uses the registry shipped with this extension,
       * but formatted a bit easier to use, and future-proofed to be swapped out
       * with a TranslateLocally type registry.
       * @return {Promise<{
       *   from: string,
       *   to: string,
       *   files: {
       *     [part:string]: {
       *       name: string,
       *       size: number,
       *       expectedSha256Hash: string
       *     }
       *   }[]
       * }>}
       */
      async loadModelRegistery() {
        const response = await fetch(this.registryUrl, { credentials: "omit" });
        const registry = await response.json();
        return Array.from(Object.entries(registry), ([key, files]) => {
          return {
            from: key.substring(0, 2),
            to: key.substring(2, 4),
            files
          };
        });
      }
      /**
       * Gets or loads translation model data. Caching wrapper around
       * `loadTranslationModel()`.
       * @param {{from:string, to:string}}
       * @return {Promise<{
       *   model: ArrayBuffer,
       *   vocab: ArrayBuffer,
       *   shortlist: ArrayBuffer,
       *   qualityModel: ArrayBuffer?
       * }>}
       */
      getTranslationModel({ from, to }, options) {
        const key = JSON.stringify({ from, to });
        if (!this.buffers.has(key)) {
          const promise = this.loadTranslationModel({ from, to }, options);
          this.buffers.set(key, promise);
          promise.catch((err) => this.buffers.delete(key));
        }
        return this.buffers.get(key);
      }
      /**
       * Downloads a translation model and returns a set of
       * ArrayBuffers. These can then be passed to a TranslationWorker thread
       * to instantiate a TranslationModel inside the WASM vm.
       * @param {{from:string, to:string}}
       * @param {{signal:AbortSignal?}?}
       * @return {Promise<{
       *   model: ArrayBuffer,
       *   vocab: ArrayBuffer,
       *   shortlist: ArrayBuffer,
       *   qualityModel: ArrayBuffer?
       *   config: string?
       * }>}
       */
      async loadTranslationModel({ from, to }, options) {
        performance.mark(`loadTranslationModule.${JSON.stringify({ from, to })}`);
        const entries = (await this.registry).filter((model) => model.from == from && model.to == to);
        if (!entries)
          throw new Error(`No model for '${from}' -> '${to}'`);
        const files = entries[0].files;
        const abort = () => reject(new CancelledError("abort signal"));
        const escape = new Promise((accept, reject2) => {
          if (options?.signal)
            options.signal.addEventListener("abort", abort);
        });
        const buffers = Object.fromEntries(await Promise.race([
          Promise.all(Object.entries(files).map(async ([part, file]) => {
            if (file === void 0 || file.name === void 0)
              return [part, null];
            try {
              return [part, await this.fetch(file.name, file.expectedSha256Hash, options)];
            } catch (cause) {
              throw new Error(`Could not fetch ${file.name} for ${from}->${to} model`, { cause });
            }
          })),
          escape
        ]));
        if (options?.signal)
          options.signal.removeEventListener("abort", abort);
        performance.measure("loadTranslationModel", `loadTranslationModule.${JSON.stringify({ from, to })}`);
        let vocabs = [];
        if (buffers.vocab)
          vocabs = [buffers.vocab];
        else if (buffers.trgvocab && buffers.srcvocab)
          vocabs = [buffers.srcvocab, buffers.trgvocab];
        else
          throw new Error(`Could not identify vocab files for ${from}->${to} model among: ${Array.from(Object.keys(files)).join(" ")}`);
        let config = {};
        if (files.model.name.endsWith("intgemm8.bin"))
          config["gemm-precision"] = "int8shiftAll";
        if (files.qualityModel)
          config["skip-cost"] = false;
        if (files.config)
          Object.assign(config, files.config);
        return {
          model: buffers.model,
          shortlist: buffers.lex,
          vocabs,
          qualityModel: buffers.qualityModel,
          config
        };
      }
      /**
       * Helper to download file from the web. Verifies the checksum.
       * @param {string} url
       * @param {string?} checksum sha256 checksum as hexadecimal string
       * @param {{signal:AbortSignal}?} extra fetch options
       * @returns {Promise<ArrayBuffer>}
       */
      async fetch(url, checksum, extra) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timeout = this.downloadTimeout ? setTimeout(abort, this.downloadTimeout) : null;
        try {
          if (extra?.signal)
            extra.signal.addEventListener("abort", abort);
          const options = {
            credentials: "omit",
            signal: controller.signal
          };
          if (checksum)
            options["integrity"] = `sha256-${this.hexToBase64(checksum)}`;
          if (typeof window === "undefined")
            delete options["integrity"];
          const response = await fetch(url, options);
          return await response.arrayBuffer();
        } finally {
          if (timeout)
            clearTimeout(timeout);
          if (extra?.signal)
            extra.signal.removeEventListener("abort", abort);
        }
      }
      /**
       * Converts the hexadecimal hashes from the registry to something we can use with
       * the fetch() method.
       */
      hexToBase64(hexstring) {
        return btoa(hexstring.match(/\w{2}/g).map(function(a) {
          return String.fromCharCode(parseInt(a, 16));
        }).join(""));
      }
      /**
       * Crappy named method that gives you a list of models to translate from
       * one language into the other. Generally this will be the same as you
       * just put in if there is a direct model, but it could return a list of
       * two models if you need to pivot through a third language.
       * Returns just [{from:str,to:str}...]. To be used something like this:
       * ```
       * const models = await this.getModels(from, to);
       * models.forEach(({from, to}) => {
       *   const buffers = await this.loadTranslationModel({from,to});
       *   [TranslationWorker].loadTranslationModel({from,to}, buffers)
       * });
       * ```
       * @returns {Promise<TranslationModel[]>}
       */
      getModels({ from, to }) {
        const key = JSON.stringify({ from, to });
        if (!this.models.has(key))
          this.models.set(key, this.findModels(from, to));
        return this.models.get(key);
      }
      /**
       * Find model (or model pair) to translate from `from` to `to`.
       * @param {string} from
       * @param {string} to
       * @returns {Promise<TranslationModel[]>}
       */
      async findModels(from, to) {
        const registry = await this.registry;
        let direct = [], outbound = [], inbound = [];
        registry.forEach((model) => {
          if (model.from === from && model.to === to)
            direct.push(model);
          else if (model.from === from && model.to === this.pivotLanguage)
            outbound.push(model);
          else if (model.to === to && model.from === this.pivotLanguage)
            inbound.push(model);
        });
        if (direct.length)
          return [direct[0]];
        if (outbound.length && inbound.length)
          return [outbound[0], inbound[0]];
        throw new Error(`No model available to translate from '${from}' to '${to}'`);
      }
    };
    LatencyOptimisedTranslator = class {
      /**
       * @type {TranslatorBacking}
       */
      backing;
      /**
       * @type {Promise<{idle:boolean, worker:Worker, exports:Proxy<TranslationWorker>}>}
       */
      worker;
      /**
       * @type {{request: TranslationRequest, accept:(TranslationResponse), reject:(Error)} | null}
       */
      pending;
      /**
       * @param {{
       *  cacheSize?: number,
       *  useNativeIntGemm?: boolean,
       *  downloadTimeout?: number,
       *  workerUrl?: string,
       *  registryUrl?: string
       *  pivotLanguage?: string?
       * }} options
       */
      constructor(options, backing) {
        if (!backing)
          backing = new TranslatorBacking(options);
        this.backing = backing;
        this.worker = this.backing.loadWorker().then((worker) => ({ ...worker, idle: true }));
      }
      /**
       * Destructor that stops and cleans up.
       */
      async delete() {
        if (this.pending) {
          this.pending.reject(new CancelledError("translator got deleted"));
          this.pending = null;
        }
        try {
          const { worker } = await this.worker;
          worker.terminate();
        } finally {
          this.worker = null;
        }
      }
      /**
       * Sets `request` as the next translation to process. If there was already
       * a translation waiting to be processed, their promise is rejected with a
       * SupersededError.
       * @param {TranslationRequest} request
       * @return {Promise<TranslationResponse>}
       */
      translate(request, options) {
        if (this.pending)
          this.pending.reject(new SupersededError());
        return new Promise((accept, reject2) => {
          const pending = { request, accept, reject: reject2, options };
          if (options?.signal) {
            options.signal.addEventListener("abort", (e) => {
              reject2(new CancelledError("abort signal"));
              if (this.pending === pending)
                this.pending = null;
            });
          }
          this.pending = pending;
          this.notify();
        });
      }
      notify() {
        setTimeout(async () => {
          if (!this.pending)
            return;
          try {
            const worker = await this.worker;
            if (!worker.idle)
              return;
            const { request, accept, reject: reject2, options } = this.pending;
            this.pending = null;
            worker.idle = false;
            try {
              const models = await this.backing.getModels(request);
              await Promise.all(models.map(async ({ from, to }) => {
                if (!await worker.exports.hasTranslationModel({ from, to })) {
                  const buffers = await this.backing.getTranslationModel({ from, to }, { signal: options?.signal });
                  await worker.exports.loadTranslationModel({ from, to }, buffers);
                }
              }));
              const { text, html, qualityScores } = request;
              const responses = await worker.exports.translate({
                models: models.map(({ from, to }) => ({ from, to })),
                texts: [{ text, html, qualityScores }]
              });
              accept({ request, ...responses[0] });
            } catch (e) {
              reject2(e);
            }
            worker.idle = true;
            if (this.pending)
              this.notify();
          } catch (e) {
            this.backing.onerror(e);
          }
        });
      }
    };
  }
});

// app/js/engine.js
async function engineFor(from, to, { onProgress, onStage } = {}) {
  const key = `${from}>${to}`;
  const found = POOL.find((e) => e.key === key);
  if (found && found.alive !== false) {
    found.used = Date.now();
    progressSink = onProgress || null;
    return found.translator;
  }
  progressSink = onProgress || null;
  while (POOL.length >= MAX_WORKERS) evictOldest();
  const backing = new MirroredBacking({});
  const translator = new LatencyOptimisedTranslator({ pivotLanguage: "en" }, backing);
  onStage && onStage("d\xE9marrage");
  const entry = { key, translator, used: Date.now(), alive: true };
  POOL.push(entry);
  try {
    await translator.worker;
  } catch (e) {
    entry.alive = false;
    throw e;
  }
  return translator;
}
function evictOldest() {
  const sorted = [...POOL].sort((a, b) => a.used - b.used);
  const oldest = sorted[0];
  if (!oldest) return;
  POOL.splice(POOL.indexOf(oldest), 1);
  try {
    oldest.translator.worker.terminate();
  } catch (e) {
  }
}
function resetEngines() {
  while (POOL.length) evictOldest();
}
async function translate({ from, to, text, onProgress, onStage, retry = true }) {
  const t0 = performance.now();
  const cold = !await hasPair(from, to);
  const translator = await engineFor(from, to, { onProgress, onStage });
  onStage && onStage("traduction");
  let res;
  try {
    res = await withTimeout(translator.translate({ from, to, text, html: false }), cold ? 12e4 : 25e3, "traduction");
  } catch (e) {
    if (!retry) throw e;
    resetEngines();
    return translate({ from, to, text, onProgress, onStage, retry: false });
  }
  return {
    text: (res.target.text || "").trim(),
    ms: Math.round(performance.now() - t0),
    pivot: needsPivot(from, to)
  };
}
async function cachedBytes() {
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    let total = 0;
    for (const k of keys) {
      const r = await cache.match(k);
      const b = r && await r.clone().blob();
      total += b ? b.size : 0;
    }
    return { files: keys.length, mo: Math.round(total / 1048576 * 10) / 10 };
  } catch (e) {
    return { files: 0, mo: 0 };
  }
}
async function cachedPairs() {
  const out = /* @__PURE__ */ new Set();
  try {
    const cache = await caches.open(CACHE_NAME);
    for (const p of PAIRS) {
      const f = fileFor(p);
      let ok = true;
      for (const k of Object.keys(f)) {
        if (!await cache.match(f[k].name)) {
          ok = false;
          break;
        }
      }
      if (ok) out.add(p);
    }
  } catch (e) {
  }
  return out;
}
async function hasPair(from, to) {
  const pairs = await cachedPairs();
  if (needsPivot(from, to)) return pairs.has(`${from}-en`) && pairs.has(`en-${to}`);
  return pairs.has(`${from}-${to}`);
}
var BASE, CACHE_NAME, LANGS, PAIRS, CACHE_FAILED, cacheFailed, PAIR_SIZES, fileFor, progressSink, MirroredBacking, POOL, MAX_WORKERS, withTimeout, needsPivot;
var init_engine = __esm({
  "app/js/engine.js"() {
    init_translator();
    BASE = "https://huggingface.co/midudev/firefox-translations/resolve/main";
    CACHE_NAME = "motjuste-models-v1";
    LANGS = [
      { code: "fr", name: "Fran\xE7ais", short: "FR" },
      { code: "en", name: "Anglais", short: "EN" },
      { code: "pt", name: "Portugu\xEAs", short: "PT" },
      { code: "es", name: "Espa\xF1ol", short: "ES" }
    ];
    PAIRS = ["fr-en", "en-fr", "es-en", "en-es", "pt-en", "en-pt"];
    CACHE_FAILED = false;
    cacheFailed = () => CACHE_FAILED;
    PAIR_SIZES = { "fr-en": 36.4, "en-fr": 36.2, "pt-en": 36.3, "en-pt": 35.7, "es-en": 36.3, "en-es": 35.9 };
    fileFor = (pair) => {
      const c = pair.replace("-", "");
      return {
        model: { name: `${BASE}/${pair}/model.${c}.intgemm.alphas.bin` },
        lex: { name: `${BASE}/${pair}/lex.50.50.${c}.s2t.bin` },
        vocab: { name: `${BASE}/${pair}/vocab.${c}.spm` }
      };
    };
    progressSink = null;
    MirroredBacking = class extends TranslatorBacking {
      constructor(options = {}) {
        super({ cacheSize: 0, ...options });
      }
      async loadModelRegistery() {
        return PAIRS.map((p) => ({ from: p.slice(0, 2), to: p.slice(3, 5), files: fileFor(p) }));
      }
      // Téléchargement avec cache persistant + progression
      async fetch(url, checksum, extra) {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(url);
        if (hit) return await hit.arrayBuffer();
        const res = await fetch(url, { credentials: "omit", mode: "cors" });
        if (!res.ok) throw new Error(`T\xE9l\xE9chargement impossible (${res.status})`);
        const total = Number(res.headers.get("content-length") || 0);
        let buf;
        if (total && res.body && progressSink) {
          const reader = res.body.getReader();
          const parts = [];
          let loaded = 0;
          for (; ; ) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value);
            loaded += value.byteLength;
            progressSink(loaded, total);
          }
          const all = new Uint8Array(loaded);
          let off = 0;
          for (const p of parts) {
            all.set(p, off);
            off += p.byteLength;
          }
          buf = all.buffer;
        } else {
          buf = await res.arrayBuffer();
        }
        try {
          await cache.put(url, new Response(buf.slice(0), { headers: { "content-type": "application/octet-stream" } }));
        } catch (e) {
          CACHE_FAILED = true;
          console.warn("CACHE PUT KO", String(e), url);
        }
        return buf;
      }
    };
    POOL = [];
    MAX_WORKERS = 2;
    withTimeout = (p, ms, label) => Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(label + " : d\xE9lai d\xE9pass\xE9")), ms))
    ]);
    needsPivot = (from, to) => from !== "en" && to !== "en";
  }
});

// app/js/data/fr.js
var fr_default;
var init_fr = __esm({
  "app/js/data/fr.js"() {
    fr_default = [
      {
        id: "fr-peau-ours",
        m: "peau de l'ours",
        term: "vendre la peau de l'ours",
        type: "expression",
        register: "courant",
        sens: "Se r\xE9jouir d'un succ\xE8s qui n'est pas encore acquis.",
        eq: { en: "count your chickens before they hatch", pt: "vender a pele do urso antes de o matar", es: "vender la piel del oso antes de cazarlo" },
        ex: "On a peut-\xEAtre gagn\xE9, mais ne vendons pas la peau de l'ours."
      },
      {
        id: "fr-creve",
        m: "crev*",
        term: "\xEAtre crev\xE9",
        type: "familier",
        register: "familier",
        sens: "\xCAtre \xE9puis\xE9, mort de fatigue.",
        eq: { en: "to be knackered", pt: "estar estoirado", es: "estar hecho polvo" },
        ex: "Je suis crev\xE9, j'ai pass\xE9 la nuit \xE0 bosser."
      },
      {
        id: "fr-bosser",
        term: "bosser",
        type: "familier",
        register: "familier",
        sens: "Travailler. Le moteur confond souvent avec \xAB booster / brosser \xBB.",
        eq: { en: "to work", pt: "trabalhar", es: "currar" },
        ex: "Je dois bosser demain matin."
      },
      {
        id: "fr-coup-de-main",
        term: "un coup de main",
        type: "expression",
        register: "courant",
        sens: "Une aide, un service rendu.",
        eq: { en: "a hand", pt: "uma ajuda", es: "una mano" },
        ex: "Tu peux me filer un coup de main ?"
      },
      {
        id: "fr-jy-arrive-pas",
        term: "j'y arrive pas",
        type: "familier",
        register: "familier",
        sens: "Je n'arrive pas \xE0 le faire \u2014 ce n'est pas une question d'arriver quelque part.",
        eq: { en: "I can't manage it", pt: "n\xE3o consigo", es: "no me sale" },
        ex: "J'y arrive pas, ce truc est bloqu\xE9."
      },
      {
        id: "fr-mer-a-boire",
        term: "c'est pas la mer \xE0 boire",
        type: "expression",
        register: "courant",
        sens: "Ce n'est pas si difficile que \xE7a.",
        eq: { en: "it's not rocket science", pt: "n\xE3o \xE9 bicho de sete cabe\xE7as", es: "no es tan dif\xEDcil" },
        ex: "C'est pas la mer \xE0 boire, il suffit de s'y mettre."
      },
      {
        id: "fr-poser-lapin",
        m: "pos* un lapin",
        term: "poser un lapin",
        type: "expression",
        register: "familier",
        sens: "Ne pas venir \xE0 un rendez-vous sans pr\xE9venir.",
        eq: { en: "to stand someone up", pt: "deixar algu\xE9m \xE0 espera", es: "dar plant\xF3n" },
        ex: "Elle m'a pos\xE9 un lapin hier soir."
      },
      {
        id: "fr-coup-de-foudre",
        term: "le coup de foudre",
        type: "expression",
        register: "courant",
        sens: "Tomber amoureux imm\xE9diatement, \xE0 la premi\xE8re rencontre.",
        eq: { en: "love at first sight", pt: "amor \xE0 primeira vista", es: "un flechazo" },
        ex: "Entre eux, \xE7a a \xE9t\xE9 le coup de foudre."
      },
      {
        id: "fr-tomber-pommes",
        term: "tomber dans les pommes",
        type: "expression",
        register: "familier",
        sens: "S'\xE9vanouir, perdre connaissance.",
        eq: { en: "to pass out", pt: "desmaiar", es: "desmayarse" },
        ex: "Il a failli tomber dans les pommes."
      },
      {
        id: "fr-poil-main",
        term: "un poil dans la main",
        type: "expression",
        register: "familier",
        sens: "\xCAtre tr\xE8s paresseux.",
        eq: { en: "to be bone idle", pt: "ser um mandri\xE3o", es: "ser un vago" },
        ex: "Il a un poil dans la main, celui-l\xE0."
      },
      {
        id: "fr-pleut-cordes",
        term: "il pleut des cordes",
        type: "expression",
        register: "courant",
        sens: "Il pleut tr\xE8s fort.",
        eq: { en: "it's raining cats and dogs", pt: "chove a c\xE2ntaros", es: "llueve a c\xE1ntaros" },
        ex: "Prends un parapluie, il pleut des cordes."
      },
      {
        id: "fr-du-gateau",
        term: "c'est du g\xE2teau",
        type: "expression",
        register: "familier",
        sens: "C'est tr\xE8s facile.",
        eq: { en: "it's a piece of cake", pt: "\xE9 canja", es: "es pan comido" },
        ex: "Ce test ? C\u2019est du g\xE2teau."
      },
      {
        id: "fr-yeux-tete",
        m: "yeux de la tete",
        term: "co\xFBter les yeux de la t\xEAte",
        type: "expression",
        register: "courant",
        sens: "Co\xFBter extr\xEAmement cher.",
        eq: { en: "to cost an arm and a leg", pt: "custar os olhos da cara", es: "costar un ojo de la cara" },
        ex: "Cette voiture co\xFBte les yeux de la t\xEAte."
      },
      {
        id: "fr-en-avoir-marre",
        m: "marre",
        term: "en avoir marre",
        type: "familier",
        register: "familier",
        sens: "En avoir assez, \xEAtre exc\xE9d\xE9.",
        eq: { en: "to be fed up", pt: "estar farto", es: "estar harto" },
        ex: "J'en ai marre de ce bruit."
      },
      {
        id: "fr-ca-marche",
        term: "\xE7a marche",
        type: "familier",
        register: "familier",
        sens: "D'accord, c'est not\xE9 \u2014 pas \xAB \xE7a fonctionne \xBB.",
        eq: { en: "works for me", pt: "combinado", es: "vale" },
        ex: "Rendez-vous \xE0 huit heures ? \xC7a marche."
      },
      {
        id: "fr-nickel",
        term: "nickel",
        type: "familier",
        register: "familier",
        sens: "Parfait, impeccable.",
        eq: { en: "spot on", pt: "impec\xE1vel", es: "perfecto" },
        ex: "Tout est nickel, merci."
      },
      {
        id: "fr-chelou",
        term: "chelou",
        type: "argot",
        register: "argot",
        sens: "Bizarre, louche (verlan de \xAB louche \xBB).",
        eq: { en: "sketchy", pt: "estranho", es: "raro" },
        ex: "Ce type est vraiment chelou."
      },
      {
        id: "fr-kiffer",
        term: "kiffer",
        type: "argot",
        register: "argot",
        sens: "Aimer beaucoup, adorer (de l\u2019arabe kif = plaisir).",
        eq: { en: "to be into something", pt: "curtir", es: "molar" },
        ex: "Je kiffe ce morceau."
      },
      {
        id: "fr-galere",
        term: "la gal\xE8re",
        type: "argot",
        register: "argot",
        sens: "Une situation p\xE9nible, compliqu\xE9e.",
        eq: { en: "a hassle", pt: "uma seca", es: "un palo" },
        ex: "Trouver un logement ici, c'est la gal\xE8re."
      },
      {
        id: "fr-arnaquer",
        m: "arnaqu*",
        term: "se faire arnaquer",
        type: "familier",
        register: "familier",
        sens: "\xCAtre escroqu\xE9, se faire avoir.",
        eq: { en: "to get ripped off", pt: "ser enganado", es: "ser estafado" },
        ex: "Je me suis fait arnaquer sur ce site."
      },
      {
        id: "fr-points-sur-les-i",
        term: "mettre les points sur les i",
        type: "expression",
        register: "courant",
        sens: "Clarifier les choses fermement.",
        eq: { en: "to set the record straight", pt: "p\xF4r os pontos nos i's", es: "poner los puntos sobre las \xEDes" },
        ex: "Il faut mettre les points sur les i."
      },
      {
        id: "fr-chat-chat",
        m: "un chat un chat",
        term: "appeler un chat un chat",
        type: "expression",
        register: "courant",
        sens: "Dire les choses franchement, sans d\xE9tour.",
        eq: { en: "to call a spade a spade", pt: "chamar as coisas pelos nomes", es: "llamar al pan pan y al vino vino" },
        ex: "J'appelle un chat un chat : ce projet est mauvais."
      },
      {
        id: "fr-moutons",
        term: "revenons \xE0 nos moutons",
        type: "expression",
        register: "courant",
        sens: "Revenons au sujet principal.",
        eq: { en: "back to the point", pt: "voltando ao assunto", es: "volviendo al tema" },
        ex: "Bref, revenons \xE0 nos moutons."
      },
      {
        id: "fr-je-menfous",
        term: "je m'en fous",
        type: "familier",
        register: "familier",
        sens: "\xC7a m'est compl\xE8tement \xE9gal. Vulgaire au sens strict (\xAB foutre \xBB), tr\xE8s courant \xE0 l'oral.",
        eq: { en: "I don't care", pt: "n\xE3o quero saber", es: "me da igual" },
        ex: "Je m'en fous de ce qu'il pense."
      },
      {
        id: "fr-nimporte-quoi",
        term: "n'importe quoi",
        type: "familier",
        register: "familier",
        sens: "Des b\xEAtises, des absurdit\xE9s \u2014 ou \xAB pas possible ! \xBB.",
        eq: { en: "nonsense", pt: "disparate", es: "tonter\xEDas" },
        ex: "Tu dis n\u2019importe quoi."
      },
      {
        id: "fr-tes-serieux",
        term: "t'es s\xE9rieux",
        type: "familier",
        register: "familier",
        sens: "Vraiment ? Tu plaisantes ?",
        eq: { en: "are you serious?", pt: "est\xE1s a falar a s\xE9rio?", es: "\xBFen serio?" },
        ex: "T'es s\xE9rieux, l\xE0 ?"
      },
      {
        id: "fr-a-plus",
        term: "\xE0 plus",
        type: "familier",
        register: "familier",
        sens: "\xC0 bient\xF4t, salut (familier).",
        eq: { en: "see ya", pt: "at\xE9 logo", es: "hasta luego" },
        ex: "Allez, \xE0 plus !"
      },
      {
        id: "fr-bon-courage",
        term: "bon courage",
        type: "expression",
        register: "courant",
        sens: "Formule d'encouragement devant un effort \u2014 ne se traduit pas par \xAB good courage \xBB.",
        eq: { en: "good luck with that", pt: "for\xE7a", es: "mucho \xE1nimo" },
        ex: "Bon courage pour ton entretien."
      },
      {
        id: "fr-flemme",
        term: "la flemme",
        type: "familier",
        register: "familier",
        sens: "Absence d'envie, paresse passag\xE8re.",
        eq: { en: "I can't be bothered", pt: "pregui\xE7a", es: "pereza" },
        ex: "J'ai la flemme de sortir ce soir."
      },
      {
        id: "fr-vaut-le-coup",
        m: "vaut le coup",
        alts: ["valent le coup"],
        term: "\xE7a vaut le coup",
        type: "courant",
        register: "courant",
        sens: "\xC7a en vaut la peine \u2014 pas \xAB \xE7a vaut le co\xFBt \xBB.",
        eq: { en: "it's worth it", pt: "vale a pena", es: "vale la pena" },
        ex: "Ce voyage vaut le coup."
      },
      {
        id: "fr-etre-a-la-bourre",
        m: "a la bourre",
        term: "\xEAtre \xE0 la bourre",
        type: "familier",
        register: "familier",
        sens: "\xCAtre en retard, press\xE9 par le temps.",
        eq: { en: "to be running late", pt: "estar atrasado", es: "ir con el tiempo justo" },
        ex: "D\xE9sol\xE9, je suis \xE0 la bourre."
      },
      {
        id: "fr-grasse-matin",
        m: "grasse matinee",
        term: "faire la grasse matin\xE9e",
        type: "expression",
        register: "courant",
        sens: "Dormir tard le matin.",
        eq: { en: "to sleep in", pt: "dormir at\xE9 tarde", es: "dormir hasta tarde" },
        ex: "Dimanche, je fais la grasse matin\xE9e."
      },
      {
        id: "fr-bras-long",
        m: "le bras long",
        term: "avoir le bras long",
        type: "expression",
        register: "courant",
        sens: "Avoir de l'influence, des relations.",
        eq: { en: "to have connections", pt: "ter costas quentes", es: "tener enchufe" },
        ex: "Pour ce poste, il a le bras long."
      },
      {
        id: "fr-fauche",
        m: "fauch*",
        term: "\xEAtre fauch\xE9",
        type: "familier",
        register: "familier",
        sens: "Ne plus avoir d'argent.",
        eq: { en: "to be broke", pt: "estar liso", es: "estar tieso" },
        ex: "Je ne peux pas venir, je suis fauch\xE9."
      },
      {
        id: "fr-faire-gaffe",
        m: "gaffe",
        term: "faire gaffe",
        type: "familier",
        register: "familier",
        sens: "Faire attention, se m\xE9fier.",
        eq: { en: "to watch out", pt: "ter cuidado", es: "tener cuidado" },
        ex: "Fais gaffe \xE0 la marche."
      },
      {
        id: "fr-saouler",
        term: "\xE7a me saoule",
        type: "familier",
        register: "familier",
        sens: "\xC7a m'\xE9nerve, \xE7a me fatigue.",
        eq: { en: "it does my head in", pt: "irrita-me", es: "me raya" },
        ex: "Ce bruit, \xE7a me saoule."
      },
      {
        id: "fr-jeter-un-oeil",
        term: "jeter un \u0153il",
        type: "expression",
        register: "courant",
        sens: "Regarder rapidement.",
        eq: { en: "to have a look", pt: "dar uma olhada", es: "echar un vistazo" },
        ex: "Tu peux jeter un \u0153il \xE0 mon CV ?"
      },
      {
        id: "fr-coup-de-fil",
        term: "un coup de fil",
        type: "familier",
        register: "familier",
        sens: "Un appel t\xE9l\xE9phonique (pas un \xAB coup de file \xBB).",
        eq: { en: "a phone call", pt: "uma chamada", es: "una llamada" },
        ex: "Je te passe un coup de fil ce soir."
      },
      {
        id: "fr-tu-parles",
        term: "tu parles",
        type: "familier",
        register: "familier",
        sens: "Mais bien s\xFBr\u2026 (ironique : pas du tout).",
        eq: { en: "you wish", pt: "qual qu\xEA", es: "qu\xE9 va" },
        ex: "Tu parles, il ne viendra pas."
      },
      {
        id: "fr-ca-te-dit",
        term: "\xE7a te dit",
        type: "familier",
        register: "familier",
        sens: "\xC7a te tente ? Tu en as envie ?",
        eq: { en: "are you up for it?", pt: "apetece-te?", es: "\xBFte apetece?" },
        ex: "Un cin\xE9 ce soir, \xE7a te dit ?"
      },
      {
        id: "fr-vachement",
        term: "vachement",
        type: "familier",
        register: "familier",
        sens: "Tr\xE8s, vraiment (intensifieur).",
        eq: { en: "really", pt: "bu\xE9", es: "mazo" },
        ex: "C'est vachement bien."
      },
      {
        id: "fr-ouais",
        term: "ouais",
        type: "familier",
        register: "familier",
        sens: "Oui, ouais (oral).",
        eq: { en: "yeah", pt: "pois", es: "s\xED" },
        ex: "Ouais, je pense comme toi."
      },
      {
        id: "fr-en-train-de",
        m: "en train de",
        term: "\xEAtre en train de",
        type: "grammaire",
        register: "courant",
        sens: "Forme progressive : action en cours. Se traduit par \xAB to be + -ing \xBB, \xAB estar a + infinitif \xBB, \xAB estar + g\xE9rondif \xBB.",
        eq: { en: "to be + verb-ing", pt: "estar a + infinitif", es: "estar + g\xE9rondif" },
        ex: "Je suis en train de travailler."
      },
      {
        id: "fr-meuf",
        term: "meuf",
        type: "argot",
        register: "argot",
        sens: "Une femme, une fille (verlan de \xAB femme \xBB).",
        eq: { en: "a girl", pt: "uma gaja", es: "una t\xEDa" },
        ex: "C\u2019est la meuf de mon fr\xE8re."
      },
      {
        id: "fr-mec",
        term: "un mec",
        type: "familier",
        register: "familier",
        sens: "Un homme, un gars.",
        eq: { en: "a guy", pt: "um gajo", es: "un t\xEDo" },
        ex: "Ce mec est sympa."
      },
      {
        id: "fr-flipper",
        term: "flipper",
        type: "argot",
        register: "argot",
        sens: "Avoir tr\xE8s peur, paniquer.",
        eq: { en: "to freak out", pt: "ficar em p\xE2nico", es: "flipar" },
        ex: "J\u2019ai flipp\xE9 pendant le vol."
      }
    ];
  }
});

// app/js/data/en.js
var en_default;
var init_en = __esm({
  "app/js/data/en.js"() {
    en_default = [
      {
        id: "en-ghosted",
        m: "ghost*",
        term: "to ghost someone",
        type: "argot",
        register: "argot",
        sens: "Dispara\xEEtre sans donner de nouvelles, sans explication.",
        eq: { fr: "ghoster quelqu\u2019un (dispara\xEEtre sans nouvelles)", pt: "desaparecer sem dar not\xEDcias", es: "desaparecer sin decir nada" },
        ex: "She just ghosted me after two dates."
      },
      {
        id: "en-knackered",
        term: "knackered",
        type: "argot",
        register: "argot",
        sens: "\xC9puis\xE9, mort de fatigue (argot britannique).",
        eq: { fr: "crev\xE9", pt: "estoirado", es: "hecho polvo" },
        ex: "I'm knackered after that shift."
      },
      {
        id: "en-hang-out",
        term: "hang out",
        type: "familier",
        register: "familier",
        sens: "Passer du temps ensemble, tra\xEEner.",
        eq: { fr: "tra\xEEner ensemble", pt: "sair / conviver", es: "quedar / pasar el rato" },
        ex: "Do you want to hang out tonight?"
      },
      {
        id: "en-piece-of-cake",
        term: "a piece of cake",
        type: "expression",
        register: "familier",
        sens: "Quelque chose de tr\xE8s facile.",
        eq: { fr: "du g\xE2teau", pt: "canja", es: "pan comido" },
        ex: "The exam was a piece of cake."
      },
      {
        id: "en-break-a-leg",
        term: "break a leg",
        type: "expression",
        register: "familier",
        sens: "Bonne chance ! (se dit avant un spectacle, un entretien) \u2014 surtout pas de traduction litt\xE9rale.",
        eq: { fr: "merde !", pt: "boa sorte", es: "mucha mierda" },
        ex: "Break a leg for your interview!"
      },
      {
        id: "en-under-the-weather",
        term: "under the weather",
        type: "expression",
        register: "courant",
        sens: "Pas en forme, l\xE9g\xE8rement malade.",
        eq: { fr: "pas dans son assiette", pt: "indisposto", es: "pachucho" },
        ex: "I'm feeling a bit under the weather."
      },
      {
        id: "en-bite-the-bullet",
        term: "bite the bullet",
        type: "expression",
        register: "courant",
        sens: "Affronter une situation d\xE9sagr\xE9able, serrer les dents.",
        eq: { fr: "serrer les dents", pt: "aguentar e enfrentar", es: "hacer de tripas coraz\xF3n" },
        ex: "I had to bite the bullet and call him."
      },
      {
        id: "en-spill-the-tea",
        term: "spill the tea",
        type: "argot",
        register: "argot",
        sens: "Raconter les potins, balancer les d\xE9tails.",
        eq: { fr: "balance les potins", pt: "conta tudo", es: "suelta el chisme" },
        ex: "Come on, spill the tea!"
      },
      {
        id: "en-no-cap",
        term: "no cap",
        type: "argot",
        register: "argot",
        sens: "Sans mentir, pour de vrai (argot internet).",
        eq: { fr: "sans dec", pt: "a s\xE9rio", es: "en serio" },
        ex: "This app is great, no cap."
      },
      {
        id: "en-my-bad",
        term: "my bad",
        type: "familier",
        register: "familier",
        sens: "Ma faute, d\xE9sol\xE9.",
        eq: { fr: "autant pour moi", pt: "foi mal", es: "mi culpa" },
        ex: "My bad, I sent it to the wrong person."
      },
      {
        id: "en-hit-me-up",
        term: "hit me up",
        type: "argot",
        register: "argot",
        sens: "Contacte-moi, \xE9cris-moi.",
        eq: { fr: "fais-moi signe", pt: "manda-me mensagem", es: "escr\xEDbeme" },
        ex: "Hit me up when you land."
      },
      {
        id: "en-salty",
        term: "salty",
        type: "argot",
        register: "argot",
        sens: "Vex\xE9, aigri, frustr\xE9.",
        eq: { fr: "vex\xE9", pt: "ressabiado", es: "picado" },
        ex: "He's still salty about the loss."
      },
      {
        id: "en-flex",
        m: "flex*",
        term: "to flex",
        type: "argot",
        register: "argot",
        sens: "Frimer, \xE9taler sa r\xE9ussite ou ses objets de valeur.",
        eq: { fr: "frime", pt: "exibir-se", es: "presumir" },
        ex: "He keeps flexing his new watch."
      },
      {
        id: "en-up-to-you",
        term: "it's up to you",
        type: "courant",
        register: "courant",
        sens: "C'est toi qui d\xE9cides \u2014 pas \xAB c'est \xE0 toi \xBB.",
        eq: { fr: "c\u2019est toi qui vois", pt: "tu \xE9 que sabes", es: "t\xFA decides" },
        ex: "Pizza or sushi, it\u2019s up to you."
      },
      {
        id: "en-rather",
        term: "I'd rather",
        type: "grammaire",
        register: "courant",
        sens: "Je pr\xE9f\xE8re (pas \xAB je pr\xE9f\xE9rerais plus \xBB).",
        eq: { fr: "je pr\xE9f\xE8re", pt: "prefiro", es: "prefiero" },
        ex: "I'd rather stay home tonight."
      },
      {
        id: "en-actually",
        term: "actually",
        type: "faux-ami",
        register: "courant",
        sens: "En r\xE9alit\xE9, en fait \u2014 et non \xAB actuellement \xBB (= currently / at the moment).",
        eq: { fr: "en fait", pt: "na verdade", es: "en realidad" },
        ex: "Actually, I don't agree with you."
      },
      {
        id: "en-eventually",
        term: "eventually",
        type: "faux-ami",
        register: "courant",
        sens: "Finalement, \xE0 terme \u2014 et non \xAB \xE9ventuellement \xBB (= possibly / if need be).",
        eq: { fr: "finalement", pt: "acabou por", es: "con el tiempo" },
        ex: "She eventually said yes."
      },
      {
        id: "en-library",
        term: "library",
        type: "faux-ami",
        register: "courant",
        sens: "biblioth\xE8que \u2014 et non \xAB librairie \xBB (= bookshop).",
        eq: { fr: "biblioth\xE8que", pt: "biblioteca", es: "biblioteca" },
        ex: "I studied at the library all afternoon."
      },
      {
        id: "en-attend",
        term: "to attend",
        type: "faux-ami",
        register: "courant",
        sens: "Assister \xE0, \xEAtre pr\xE9sent \xE0 \u2014 et non \xAB attendre \xBB (= wait).",
        eq: { fr: "assister \xE0", pt: "assistir a", es: "asistir a" },
        ex: "I will attend the meeting."
      },
      {
        id: "en-sensible",
        term: "sensible",
        type: "faux-ami",
        register: "courant",
        sens: "Raisonnable, sens\xE9 \u2014 et non \xAB sensible \xBB (= sensitive).",
        eq: { fr: "raisonnable", pt: "sensato", es: "sensato" },
        ex: "That was a sensible decision."
      },
      {
        id: "en-pretend",
        term: "to pretend",
        type: "faux-ami",
        register: "courant",
        sens: "Faire semblant \u2014 et non \xAB pr\xE9tendre \xBB (= to claim).",
        eq: { fr: "faire semblant", pt: "fingir", es: "fingir" },
        ex: "He pretended not to see me."
      },
      {
        id: "en-assist",
        term: "to assist",
        type: "faux-ami",
        register: "courant",
        sens: "Aider \u2014 et non \xAB assister \xBB (= to attend).",
        eq: { fr: "aider", pt: "ajudar", es: "ayudar" },
        ex: "Could you assist me with this?"
      },
      {
        id: "en-bless",
        term: "to bless",
        type: "faux-ami",
        register: "courant",
        sens: "B\xE9nir \u2014 et non \xAB blesser \xBB (= to hurt / injure).",
        eq: { fr: "b\xE9nir", pt: "aben\xE7oar", es: "bendecir" },
        ex: "The priest blessed the house."
      },
      {
        id: "en-coin",
        term: "a coin",
        type: "faux-ami",
        register: "courant",
        sens: "Une pi\xE8ce de monnaie \u2014 et non \xAB un coin \xBB (= a corner).",
        eq: { fr: "une pi\xE8ce", pt: "uma moeda", es: "una moneda" },
        ex: "I dropped a coin on the floor."
      },
      {
        id: "en-bothered",
        term: "I can't be bothered",
        type: "familier",
        register: "familier",
        sens: "J'ai la flemme, \xE7a ne m'emb\xEAte pas de le faire mais je n'en ai pas envie.",
        eq: { fr: "j\u2019ai la flemme", pt: "n\xE3o me apetece nada", es: "me da pereza" },
        ex: "I can't be bothered to cook tonight."
      },
      {
        id: "en-fair-enough",
        term: "fair enough",
        type: "familier",
        register: "familier",
        sens: "D'accord, c'est juste. Formule d'acceptation.",
        eq: { fr: "ok, tr\xE8s bien", pt: "est\xE1 bem", es: "vale, de acuerdo" },
        ex: "Fair enough, we\u2019ll do it your way."
      },
      {
        id: "en-never-mind",
        term: "never mind",
        type: "courant",
        register: "courant",
        sens: "Laisse tomber, ce n\u2019est rien.",
        eq: { fr: "laisse tomber", pt: "deixa estar", es: "d\xE9jalo" },
        ex: "Never mind, I found it."
      },
      {
        id: "en-on-my-way",
        term: "on my way",
        type: "courant",
        register: "courant",
        sens: "J'arrive, je suis en route.",
        eq: { fr: "j\u2019arrive", pt: "estou a caminho", es: "voy de camino" },
        ex: "I'm on my way, five minutes."
      },
      {
        id: "en-no-worries",
        term: "no worries",
        type: "familier",
        register: "familier",
        sens: "Pas de probl\xE8me, de rien.",
        eq: { fr: "pas de souci", pt: "sem problema", es: "no te preocupes" },
        ex: "No worries, it happens."
      },
      {
        id: "en-long-story-short",
        term: "long story short",
        type: "expression",
        register: "familier",
        sens: "Bref, pour faire court.",
        eq: { fr: "bref", pt: "resumindo", es: "en resumen" },
        ex: "Long story short, we missed the train."
      },
      {
        id: "en-the-thing-is",
        term: "the thing is",
        type: "courant",
        register: "courant",
        sens: "Le probl\xE8me, c\u2019est que / le truc, c\u2019est que.",
        eq: { fr: "le truc, c\u2019est que", pt: "o problema \xE9 que", es: "la cosa es que" },
        ex: "The thing is, I have no time."
      },
      {
        id: "en-as-far-as",
        term: "as far as I know",
        type: "courant",
        register: "courant",
        sens: "Pour autant que je sache.",
        eq: { fr: "pour autant que je sache", pt: "tanto quanto sei", es: "que yo sepa" },
        ex: "As far as I know, he is still in Porto."
      },
      {
        id: "en-to-be-fair",
        term: "to be fair",
        type: "courant",
        register: "courant",
        sens: "Pour \xEAtre juste, il faut reconna\xEEtre que.",
        eq: { fr: "il faut reconna\xEEtre que", pt: "a bem dizer", es: "la verdad es que" },
        ex: "To be fair, she warned us."
      },
      {
        id: "en-sort-out",
        m: "sort* it out",
        term: "to sort out",
        type: "familier",
        register: "familier",
        sens: "R\xE9gler, r\xE9soudre, s\u2019occuper de (un probl\xE8me).",
        eq: { fr: "r\xE9gler", pt: "resolver", es: "solucionar" },
        ex: "Don't worry, I'll sort it out."
      },
      {
        id: "en-paperwork",
        term: "paperwork",
        type: "courant",
        register: "courant",
        sens: "La paperasse, les d\xE9marches administratives.",
        eq: { fr: "la paperasse", pt: "a papelada", es: "el papeleo" },
        ex: "I spent the day doing paperwork."
      },
      {
        id: "en-deadline",
        term: "a deadline",
        type: "courant",
        register: "courant",
        sens: "Une date limite, un d\xE9lai \xE0 respecter.",
        eq: { fr: "une date limite", pt: "um prazo", es: "una fecha l\xEDmite" },
        ex: "The deadline is next Friday."
      },
      {
        id: "en-commute",
        term: "the commute",
        type: "courant",
        register: "courant",
        sens: "Le trajet quotidien entre le domicile et le travail (pas d\u2019\xE9quivalent fran\xE7ais en un mot).",
        eq: { fr: "le trajet domicile-travail", pt: "o trajeto para o trabalho", es: "el trayecto al trabajo" },
        ex: "My commute takes an hour."
      },
      {
        id: "en-awkward",
        term: "awkward",
        type: "courant",
        register: "courant",
        sens: "G\xEAnant, embarrassant \u2014 ou maladroit (personne).",
        eq: { fr: "g\xEAnant", pt: "constrangedor", es: "inc\xF3modo" },
        ex: "There was an awkward silence."
      },
      {
        id: "en-grab-a-coffee",
        term: "grab a coffee",
        type: "familier",
        register: "familier",
        sens: "Prendre un caf\xE9 rapidement (grab = attraper, ici \xAB prendre vite \xBB).",
        eq: { fr: "prendre un caf\xE9", pt: "tomar um caf\xE9", es: "tomar un caf\xE9" },
        ex: "Let\u2019s grab a coffee later."
      },
      {
        id: "en-chill",
        m: "chill*",
        term: "to chill",
        type: "familier",
        register: "familier",
        sens: "Se d\xE9tendre, relaxer \u2014 ou \xAB calme-toi \xBB.",
        eq: { fr: "se d\xE9tendre", pt: "descontrair", es: "relajarse" },
        ex: "I\u2019m just chilling at home."
      },
      {
        id: "en-keep-in-touch",
        term: "keep in touch",
        type: "courant",
        register: "courant",
        sens: "Rester en contact.",
        eq: { fr: "rester en contact", pt: "manter contacto", es: "mantener el contacto" },
        ex: "Keep in touch after you move!"
      }
    ];
  }
});

// app/js/data/pt.js
var pt_default;
var init_pt = __esm({
  "app/js/data/pt.js"() {
    pt_default = [
      {
        id: "pt-bue",
        term: "bu\xE9",
        type: "argot",
        register: "argot",
        sens: "Tr\xE8s, beaucoup (argot jeune, tr\xE8s courant \xE0 Lisbonne et Porto).",
        eq: { fr: "trop / plein de", en: "loads / really", es: "mazo" },
        ex: "Isso \xE9 bu\xE9 fixe."
      },
      {
        id: "pt-fixe",
        term: "fixe",
        type: "argot",
        register: "argot",
        sens: "Cool, sympa, bien.",
        eq: { fr: "sympa", en: "cool", es: "guay" },
        ex: "O filme foi fixe."
      },
      {
        id: "pt-giro",
        alts: ["gira", "giros", "giras"],
        term: "giro",
        type: "familier",
        register: "familier",
        sens: "Joli, mignon (une personne, un objet).",
        eq: { fr: "mignon", en: "cute", es: "mono" },
        ex: "A tua casa \xE9 muito gira."
      },
      {
        id: "pt-rapariga",
        term: "rapariga",
        type: "familier",
        register: "familier",
        sens: "Au Portugal : une fille, une jeune femme. Au Br\xE9sil, le mot est vulgaire (prostitu\xE9e) \u2014 pi\xE8ge classique.",
        eq: { fr: "une fille", en: "a girl", es: "una chica" },
        ex: "A rapariga do caf\xE9 \xE9 simp\xE1tica."
      },
      {
        id: "pt-propina",
        term: "propina",
        type: "faux-ami",
        register: "courant",
        sens: "Au Portugal : les frais de scolarit\xE9. Au Br\xE9sil et en espagnol : un pot-de-vin / un pourboire.",
        eq: { fr: "frais de scolarit\xE9", en: "tuition fees", es: "matr\xEDcula" },
        ex: "A propina da universidade \xE9 alta."
      },
      {
        id: "pt-bicha",
        term: "bicha",
        type: "faux-ami",
        register: "courant",
        sens: "Au Portugal : la file d\u2019attente. Au Br\xE9sil, c\u2019est une insulte homophobe \u2014 \xE0 ne jamais confondre.",
        eq: { fr: "la file d\u2019attente", en: "the queue", es: "la cola" },
        ex: "Estou na bicha para pagar."
      },
      {
        id: "pt-casa-de-banho",
        term: "casa de banho",
        type: "courant",
        register: "courant",
        sens: "Les toilettes, la salle de bain (au Br\xE9sil : banheiro).",
        eq: { fr: "les toilettes", en: "the bathroom", es: "el ba\xF1o" },
        ex: "Onde fica a casa de banho?"
      },
      {
        id: "pt-pequeno-almoco",
        term: "pequeno-almo\xE7o",
        type: "courant",
        register: "courant",
        sens: "Le petit-d\xE9jeuner (au Br\xE9sil : caf\xE9 da manh\xE3).",
        eq: { fr: "le petit-d\xE9jeuner", en: "breakfast", es: "el desayuno" },
        ex: "O pequeno-almo\xE7o est\xE1 inclu\xEDdo."
      },
      {
        id: "pt-autocarro",
        term: "autocarro",
        type: "courant",
        register: "courant",
        sens: "Le bus (au Br\xE9sil : \xF4nibus).",
        eq: { fr: "le bus", en: "the bus", es: "el autob\xFAs" },
        ex: "Vou de autocarro para o trabalho."
      },
      {
        id: "pt-telemovel",
        term: "telem\xF3vel",
        type: "courant",
        register: "courant",
        sens: "Le t\xE9l\xE9phone portable (au Br\xE9sil : celular).",
        eq: { fr: "le portable", en: "the mobile phone", es: "el m\xF3vil" },
        ex: "O meu telem\xF3vel ficou sem bateria."
      },
      {
        id: "pt-estar-a",
        alts: ["estou a", "estas a", "esta a", "estamos a", "estao a", "estava a"],
        term: "estar a + infinitif",
        type: "grammaire",
        register: "courant",
        sens: "Forme progressive du Portugal : \xAB estou a trabalhar \xBB = je suis en train de travailler. Au Br\xE9sil on dit \xAB estou trabalhando \xBB.",
        eq: { fr: "\xEAtre en train de", en: "to be + verb-ing", es: "estar + g\xE9rondif" },
        ex: "Estou a estudar portugu\xEAs."
      },
      {
        id: "pt-nao-me-apetece",
        term: "n\xE3o me apetece",
        type: "courant",
        register: "courant",
        sens: "\xC7a ne me dit rien, je n\u2019ai pas envie \u2014 pas \xAB je ne m\u2019en souviens pas \xBB.",
        eq: { fr: "\xE7a ne me dit rien", en: "I don\u2019t feel like it", es: "no me apetece" },
        ex: "N\xE3o me apetece sair hoje."
      },
      {
        id: "pt-pois",
        term: "pois",
        type: "familier",
        register: "familier",
        sens: "Oui, ben oui, en effet (marque l\u2019accord ou la r\xE9flexion).",
        eq: { fr: "ben oui", en: "yeah", es: "pues" },
        ex: "Pois, tens raz\xE3o."
      },
      {
        id: "pt-qual-que",
        term: "qual qu\xEA",
        type: "familier",
        register: "familier",
        sens: "Mais non, pas du tout !",
        eq: { fr: "mais non !", en: "no way", es: "qu\xE9 va" },
        ex: "Qual qu\xEA, isso n\xE3o \xE9 verdade."
      },
      {
        id: "pt-ja-agora",
        term: "j\xE1 agora",
        type: "familier",
        register: "familier",
        sens: "Tant qu\u2019on y est, au fait (pour ajouter une demande).",
        eq: { fr: "tant qu\u2019on y est", en: "while I\u2019m at it", es: "ya que estamos" },
        ex: "J\xE1 agora, podes trazer p\xE3o?"
      },
      {
        id: "pt-deixa-estar",
        term: "deixa estar",
        type: "familier",
        register: "familier",
        sens: "Laisse tomber, ce n\u2019est pas grave.",
        eq: { fr: "laisse tomber", en: "leave it", es: "d\xE9jalo" },
        ex: "Deixa estar, eu fa\xE7o isso."
      },
      {
        id: "pt-nao-faz-mal",
        term: "n\xE3o faz mal",
        type: "courant",
        register: "courant",
        sens: "Ce n\u2019est pas grave, pas de souci.",
        eq: { fr: "ce n\u2019est pas grave", en: "no worries", es: "no pasa nada" },
        ex: "Chegaste tarde, mas n\xE3o faz mal."
      },
      {
        id: "pt-se-faz-favor",
        term: "se faz favor",
        type: "courant",
        register: "courant",
        sens: "S\u2019il vous pla\xEEt (formule portugaise ; \xAB por favor \xBB est plus neutre).",
        eq: { fr: "s\u2019il vous pla\xEEt", en: "please", es: "por favor" },
        ex: "Um caf\xE9, se faz favor."
      },
      {
        id: "pt-saudade",
        term: "saudade",
        type: "courant",
        register: "courant",
        sens: "Le manque nostalgique de quelqu\u2019un ou de quelque chose d\u2019absent \u2014 mot sans \xE9quivalent exact.",
        eq: { fr: "le manque (nostalgique)", en: "a deep longing", es: "la a\xF1oranza" },
        ex: "Tenho saudades de casa."
      },
      {
        id: "pt-desenrascanco",
        term: "desenrascan\xE7o",
        type: "familier",
        register: "familier",
        sens: "La d\xE9brouillardise : se sortir d\u2019une mauvaise situation avec les moyens du bord.",
        eq: { fr: "la d\xE9brouillardise", en: "resourcefulness", es: "el apa\xF1o" },
        ex: "Com desenrascan\xE7o, resolve-se tudo."
      },
      {
        id: "pt-apanhar",
        term: "apanhar",
        type: "familier",
        register: "familier",
        sens: "Attraper \u2014 mais aussi prendre (le bus), attraper froid, prendre un coup de soleil.",
        eq: { fr: "attraper / prendre", en: "to catch", es: "coger" },
        ex: "Vou apanhar o autocarro \xE0s oito."
      },
      {
        id: "pt-marcar",
        term: "marcar",
        type: "faux-ami",
        register: "courant",
        sens: "Fixer un rendez-vous, r\xE9server, composer un num\xE9ro \u2014 et non \xAB marquer (un but) \xBB (= marcar um golo) au sens premier.",
        eq: { fr: "fixer / r\xE9server", en: "to book / set up", es: "concertar" },
        ex: "Vou marcar uma consulta."
      },
      {
        id: "pt-puxar-empurrar",
        m: "puxar",
        alts: ["empurr*"],
        term: "puxar / empurrar",
        type: "faux-ami",
        register: "courant",
        sens: "PUXAR = tirer, EMPURRAR = pousser. Sur les portes, l\u2019inverse du fran\xE7ais : pi\xE8ge quotidien.",
        eq: { fr: "tirer / pousser", en: "pull / push", es: "tirar / empujar" },
        ex: "Est\xE1 escrito puxar na porta."
      },
      {
        id: "pt-gajo",
        term: "gajo",
        type: "argot",
        register: "argot",
        sens: "Un mec, un type (Portugal). \xAB Gaja \xBB = une nana.",
        eq: { fr: "un mec", en: "a guy", es: "un t\xEDo" },
        ex: "Aquele gajo \xE9 meu vizinho."
      },
      {
        id: "pt-estoirado",
        term: "estoirado",
        type: "argot",
        register: "argot",
        sens: "\xC9puis\xE9, crev\xE9.",
        eq: { fr: "crev\xE9", en: "knackered", es: "hecho polvo" },
        ex: "Estou estoirado do trabalho."
      },
      {
        id: "pt-fino",
        term: "um fino",
        type: "familier",
        register: "familier",
        sens: "Une bi\xE8re pression (et non \xAB un fin \xBB). Au Br\xE9sil on dit \xAB chope \xBB.",
        eq: { fr: "une bi\xE8re pression", en: "a draft beer", es: "una ca\xF1a" },
        ex: "Vamos beber um fino?"
      },
      {
        id: "pt-cimbalino",
        term: "cimbalino",
        type: "familier",
        register: "familier",
        sens: "L\u2019expresso, \xE0 Porto (\xE0 Lisbonne on dit \xAB bica \xBB).",
        eq: { fr: "un expresso", en: "an espresso", es: "un caf\xE9 solo" },
        ex: "Quero um cimbalino, por favor."
      },
      {
        id: "pt-sandes",
        term: "sandes",
        type: "familier",
        register: "familier",
        sens: "Un sandwich (tr\xE8s courant au comptoir).",
        eq: { fr: "un sandwich", en: "a sandwich", es: "un bocadillo" },
        ex: "Comi uma sandes de presunto."
      },
      {
        id: "pt-multibanco",
        term: "multibanco",
        type: "courant",
        register: "courant",
        sens: "Le r\xE9seau de distributeurs automatiques \u2014 et la carte bancaire portugaise.",
        eq: { fr: "le distributeur", en: "the ATM", es: "el cajero" },
        ex: "H\xE1 um multibanco na esquina."
      },
      {
        id: "pt-senha",
        term: "senha",
        type: "courant",
        register: "courant",
        sens: "Un ticket (file d\u2019attente), un code, un mot de passe \u2014 pas seulement \xAB un signe \xBB.",
        eq: { fr: "un ticket / un code", en: "a ticket / a PIN", es: "un ticket / una clave" },
        ex: "Tire uma senha para ser atendido."
      },
      {
        id: "pt-carta-conducao",
        term: "carta de condu\xE7\xE3o",
        type: "courant",
        register: "courant",
        sens: "Le permis de conduire (au Br\xE9sil : carteira de habilita\xE7\xE3o).",
        eq: { fr: "le permis de conduire", en: "the driving licence", es: "el carn\xE9 de conducir" },
        ex: "Preciso de renovar a carta de condu\xE7\xE3o."
      },
      {
        id: "pt-chavena",
        term: "ch\xE1vena",
        type: "courant",
        register: "courant",
        sens: "Une tasse (au Br\xE9sil : x\xEDcara).",
        eq: { fr: "une tasse", en: "a cup", es: "una taza" },
        ex: "Uma ch\xE1vena de ch\xE1, por favor."
      },
      {
        id: "pt-ter-de",
        alts: ["tenho de", "tens de", "tem de", "temos de", "tinha de"],
        term: "ter de",
        type: "grammaire",
        register: "courant",
        sens: "Devoir (obligation) : \xAB tenho de ir \xBB = je dois partir.",
        eq: { fr: "devoir", en: "to have to", es: "tener que" },
        ex: "Tenho de sair agora."
      },
      {
        id: "pt-ainda",
        term: "ainda",
        type: "courant",
        register: "courant",
        sens: "Encore, toujours. \xAB Ainda n\xE3o \xBB = pas encore \u2014 pi\xE8ge fr\xE9quent.",
        eq: { fr: "encore", en: "still / yet", es: "todav\xEDa" },
        ex: "Ainda n\xE3o comi."
      },
      {
        id: "pt-por-acaso",
        term: "por acaso",
        type: "familier",
        register: "familier",
        sens: "Par hasard \u2014 et tr\xE8s souvent \xAB tiens, d\u2019ailleurs \xBB dans la conversation.",
        eq: { fr: "par hasard", en: "by any chance", es: "por casualidad" },
        ex: "Por acaso sabes onde \xE9?"
      },
      {
        id: "pt-pa",
        term: "p\xE1",
        type: "argot",
        register: "argot",
        sens: "Interjection tr\xE8s courante au Portugal : \xAB mec \xBB, \xAB poto \xBB, pour interpeller.",
        eq: { fr: "mec", en: "mate", es: "t\xEDo" },
        ex: "P\xE1, isso n\xE3o se faz."
      },
      {
        id: "pt-vamos-a-isso",
        term: "vamos a isso",
        type: "familier",
        register: "familier",
        sens: "Allons-y, on y va.",
        eq: { fr: "allons-y", en: "let\u2019s do it", es: "vamos all\xE1" },
        ex: "Vamos a isso, j\xE1 \xE9 tarde."
      },
      {
        id: "pt-estar-com-pressa",
        m: "com pressa",
        term: "estar com pressa",
        type: "courant",
        register: "courant",
        sens: "\xCAtre press\xE9 (et non \xAB avoir de la h\xE2te \xBB litt\xE9ralement).",
        eq: { fr: "\xEAtre press\xE9", en: "to be in a hurry", es: "tener prisa" },
        ex: "Desculpe, estou com pressa."
      }
    ];
  }
});

// app/js/data/es.js
var es_default;
var init_es = __esm({
  "app/js/data/es.js"() {
    es_default = [
      {
        id: "es-me-da-igual",
        term: "me da igual",
        type: "courant",
        register: "courant",
        sens: "\xC7a m\u2019est \xE9gal, peu importe.",
        eq: { fr: "\xE7a m\u2019est \xE9gal", en: "I don\u2019t mind", pt: "tanto me faz" },
        ex: "Me da igual lo que digan."
      },
      {
        id: "es-vale",
        term: "vale",
        type: "familier",
        register: "familier",
        sens: "D\u2019accord, OK (mot le plus utilis\xE9 de l\u2019espagnol oral).",
        eq: { fr: "d\u2019accord", en: "okay", pt: "est\xE1 bem" },
        ex: "Vale, nos vemos a las ocho."
      },
      {
        id: "es-guay",
        term: "guay",
        type: "argot",
        register: "argot",
        sens: "Cool, super, sympa.",
        eq: { fr: "cool", en: "cool", pt: "fixe" },
        ex: "Esa pel\xEDcula es muy guay."
      },
      {
        id: "es-tio",
        term: "t\xEDo",
        type: "familier",
        register: "familier",
        sens: "Mec, gars (ou \xAB pote \xBB comme interjection).",
        eq: { fr: "mec", en: "dude", pt: "gajo" },
        ex: "T\xEDo, no te lo vas a creer."
      },
      {
        id: "es-curro",
        term: "el curro",
        type: "argot",
        register: "argot",
        sens: "Le boulot, le travail.",
        eq: { fr: "le boulot", en: "the job", pt: "o trabalho" },
        ex: "Hoy tengo mucho curro."
      },
      {
        id: "es-liado",
        term: "liado",
        type: "familier",
        register: "familier",
        sens: "Occup\xE9, d\xE9bord\xE9 \u2014 ou \xAB embrouill\xE9 \xBB selon le contexte.",
        eq: { fr: "d\xE9bord\xE9", en: "busy", pt: "atarefado" },
        ex: "Estoy muy liado esta semana."
      },
      {
        id: "es-echar-una-mano",
        m: "ech* una mano",
        term: "echar una mano",
        type: "expression",
        register: "courant",
        sens: "Donner un coup de main (pas \xAB jeter une main \xBB).",
        eq: { fr: "donner un coup de main", en: "to give a hand", pt: "dar uma ajuda" },
        ex: "\xBFMe echas una mano con esto?"
      },
      {
        id: "es-hecho-polvo",
        m: "hech* polvo",
        term: "estar hecho polvo",
        type: "expression",
        register: "familier",
        sens: "\xCAtre \xE9puis\xE9, ou d\xE9moli (moralement, physiquement).",
        eq: { fr: "\xEAtre crev\xE9", en: "to be knackered", pt: "estar estoirado" },
        ex: "Despu\xE9s del viaje estoy hecho polvo."
      },
      {
        id: "es-que-morro",
        term: "qu\xE9 morro",
        type: "familier",
        register: "familier",
        sens: "Quel culot, quel toupet.",
        eq: { fr: "quel culot", en: "what a nerve", pt: "que lata" },
        ex: "\xA1Qu\xE9 morro tienes!"
      },
      {
        id: "es-dar-planton",
        m: "planton",
        term: "dar plant\xF3n",
        type: "expression",
        register: "familier",
        sens: "Poser un lapin, ne pas venir \xE0 un rendez-vous.",
        eq: { fr: "poser un lapin", en: "to stand someone up", pt: "deixar \xE0 espera" },
        ex: "Me dio plant\xF3n otra vez."
      },
      {
        id: "es-de-baja",
        m: "de baja",
        term: "estar de baja",
        type: "courant",
        register: "courant",
        sens: "\xCAtre en arr\xEAt maladie (cong\xE9 m\xE9dical).",
        eq: { fr: "\xEAtre en arr\xEAt maladie", en: "to be on sick leave", pt: "estar de baixa" },
        ex: "Lleva dos semanas de baja."
      },
      {
        id: "es-embarazada",
        term: "embarazada",
        type: "faux-ami",
        register: "courant",
        sens: "Enceinte \u2014 et non \xAB embarrass\xE9e \xBB (= avergonzada). Le pi\xE8ge le plus c\xE9l\xE8bre de l\u2019espagnol.",
        eq: { fr: "enceinte", en: "pregnant", pt: "gr\xE1vida" },
        ex: "Mi hermana est\xE1 embarazada."
      },
      {
        id: "es-largo",
        term: "largo",
        type: "faux-ami",
        register: "courant",
        sens: "Long \u2014 et non \xAB large \xBB (= ancho).",
        eq: { fr: "long", en: "long", pt: "comprido" },
        ex: "Es un camino muy largo."
      },
      {
        id: "es-ancho",
        term: "ancho",
        type: "faux-ami",
        register: "courant",
        sens: "Large, vaste \u2014 et non \xAB anche \xBB en fran\xE7ais.",
        eq: { fr: "large", en: "wide", pt: "largo" },
        ex: "La calle es muy ancha."
      },
      {
        id: "es-rato",
        term: "un rato",
        type: "courant",
        register: "courant",
        sens: "Un moment, un petit moment \u2014 et non \xAB un rat \xBB.",
        eq: { fr: "un moment", en: "a while", pt: "um bocado" },
        ex: "Esp\xE9rame un rato."
      },
      {
        id: "es-vaso",
        term: "un vaso",
        type: "faux-ami",
        register: "courant",
        sens: "Un verre (\xE0 boire) \u2014 et non \xAB un vase \xBB (= un jarr\xF3n).",
        eq: { fr: "un verre", en: "a glass", pt: "um copo" },
        ex: "Ponme un vaso de agua."
      },
      {
        id: "es-taller",
        term: "el taller",
        type: "faux-ami",
        register: "courant",
        sens: "L\u2019atelier, le garage (m\xE9canique) \u2014 et non \xAB un tailleur \xBB (= sastre).",
        eq: { fr: "l\u2019atelier", en: "the workshop", pt: "a oficina" },
        ex: "Llev\xE9 el coche al taller."
      },
      {
        id: "es-carpeta",
        term: "la carpeta",
        type: "faux-ami",
        register: "courant",
        sens: "Le dossier, la chemise cartonn\xE9e \u2014 et non \xAB une carpette \xBB (= felpudo).",
        eq: { fr: "le dossier", en: "the folder", pt: "a pasta" },
        ex: "Guarda los papeles en la carpeta."
      },
      {
        id: "es-pelo",
        term: "el pelo",
        type: "faux-ami",
        register: "courant",
        sens: "Le cheveu, les cheveux \u2014 et non \xAB un poil \xBB (= un pelo en fran\xE7ais... attention : en espagnol \xAB pelo \xBB = cheveu).",
        eq: { fr: "le cheveu", en: "hair", pt: "o cabelo" },
        ex: "Tengo el pelo largo."
      },
      {
        id: "es-apellido",
        term: "el apellido",
        type: "courant",
        register: "courant",
        sens: "Le nom de famille (et non un \xAB appel \xBB).",
        eq: { fr: "le nom de famille", en: "the surname", pt: "o apelido" },
        ex: "\xBFCu\xE1l es tu apellido?"
      },
      {
        id: "es-ahorita",
        term: "ahorita",
        type: "familier",
        register: "familier",
        sens: "Tout de suite\u2026 ou dans un moment, selon le pays : en Am\xE9rique latine, c\u2019est souvent tr\xE8s vague.",
        eq: { fr: "tout de suite / dans un moment", en: "right now / in a bit", pt: "j\xE1 / daqui a pouco" },
        ex: "Ahorita te llamo."
      },
      {
        id: "es-que-tal",
        term: "qu\xE9 tal",
        type: "courant",
        register: "courant",
        sens: "Comment \xE7a va ? / Et toi ? (salutation, pas une question sur la taille).",
        eq: { fr: "comment \xE7a va ?", en: "how\u2019s it going?", pt: "tudo bem?" },
        ex: "\xA1Hola! \xBFQu\xE9 tal?"
      },
      {
        id: "es-no-pasa-nada",
        term: "no pasa nada",
        type: "courant",
        register: "courant",
        sens: "Ce n\u2019est pas grave, il n\u2019y a pas de probl\xE8me.",
        eq: { fr: "ce n\u2019est pas grave", en: "it\u2019s fine", pt: "n\xE3o faz mal" },
        ex: "Llegas tarde, pero no pasa nada."
      },
      {
        id: "es-venga",
        term: "venga",
        type: "familier",
        register: "familier",
        sens: "Allez ! (encouragement, ou \xAB bon, allez \xBB pour conclure).",
        eq: { fr: "allez !", en: "come on", pt: "vamos" },
        ex: "Venga, que llegamos tarde."
      },
      {
        id: "es-ostras",
        term: "ostras",
        type: "familier",
        register: "familier",
        sens: "Mince ! (euph\xE9misme pour \xE9viter un juron).",
        eq: { fr: "mince !", en: "shoot!", pt: "raiospartam" },
        ex: "\xA1Ostras, se me olvid\xF3!"
      },
      {
        id: "es-joder",
        term: "joder",
        type: "vulgaire",
        register: "vulgaire",
        sens: "Juron tr\xE8s courant \xE0 l\u2019oral : \xAB putain \xBB, \xAB merde \xBB. \xC0 \xE9viter en contexte formel.",
        eq: { fr: "putain", en: "fuck", pt: "foda-se" },
        ex: "Joder, qu\xE9 cansado estoy."
      },
      {
        id: "es-vale-la-pena",
        term: "vale la pena",
        type: "courant",
        register: "courant",
        sens: "\xC7a vaut la peine (litt\xE9ralement \xAB \xE7a vaut la douleur \xBB).",
        eq: { fr: "\xE7a vaut le coup", en: "it\u2019s worth it", pt: "vale a pena" },
        ex: "El viaje vale la pena."
      },
      {
        id: "es-echar-de-menos",
        m: "ech* de menos",
        term: "echar de menos",
        type: "expression",
        register: "courant",
        sens: "Manquer \xE0 quelqu\u2019un, regretter son absence (construction invers\xE9e par rapport au fran\xE7ais).",
        eq: { fr: "manquer (\xE0 quelqu\u2019un)", en: "to miss someone", pt: "ter saudades" },
        ex: "Te echo de menos."
      },
      {
        id: "es-tener-ganas",
        m: "ganas de",
        term: "tener ganas de",
        type: "courant",
        register: "courant",
        sens: "Avoir envie de.",
        eq: { fr: "avoir envie de", en: "to feel like", pt: "ter vontade de" },
        ex: "Tengo ganas de verte."
      },
      {
        id: "es-hasta-las-narices",
        m: "hasta las narices",
        term: "estar hasta las narices",
        type: "familier",
        register: "familier",
        sens: "En avoir marre, en avoir plein le dos.",
        eq: { fr: "en avoir marre", en: "to be fed up", pt: "estar farto" },
        ex: "Estoy hasta las narices de esperar."
      },
      {
        id: "es-pan-comido",
        m: "pan comido",
        term: "ser pan comido",
        type: "expression",
        register: "familier",
        sens: "\xCAtre tr\xE8s facile (\xAB du pain mang\xE9 \xBB).",
        eq: { fr: "\xEAtre du g\xE2teau", en: "to be a piece of cake", pt: "ser canja" },
        ex: "El examen fue pan comido."
      },
      {
        id: "es-en-las-nubes",
        m: "en las nubes",
        term: "estar en las nubes",
        type: "expression",
        register: "courant",
        sens: "\xCAtre dans la lune, distrait.",
        eq: { fr: "\xEAtre dans la lune", en: "to have your head in the clouds", pt: "estar na lua" },
        ex: "Siempre est\xE1s en las nubes."
      },
      {
        id: "es-ojo-de-la-cara",
        m: "ojo de la cara",
        term: "costar un ojo de la cara",
        type: "expression",
        register: "familier",
        sens: "Co\xFBter les yeux de la t\xEAte.",
        eq: { fr: "co\xFBter les yeux de la t\xEAte", en: "to cost an arm and a leg", pt: "custar os olhos da cara" },
        ex: "El piso cuesta un ojo de la cara."
      },
      {
        id: "es-no-pegar-ojo",
        m: "peg* ojo",
        term: "no pegar ojo",
        type: "expression",
        register: "familier",
        sens: "Ne pas fermer l\u2019\u0153il de la nuit.",
        eq: { fr: "ne pas fermer l\u2019\u0153il", en: "not to sleep a wink", pt: "n\xE3o pregar olho" },
        ex: "Anoche no pegu\xE9 ojo."
      },
      {
        id: "es-quedarse-de-piedra",
        m: "de piedra",
        term: "quedarse de piedra",
        type: "expression",
        register: "familier",
        sens: "Rester sid\xE9r\xE9, p\xE9trifi\xE9 de surprise.",
        eq: { fr: "rester sid\xE9r\xE9", en: "to be stunned", pt: "ficar de pedra" },
        ex: "Me qued\xE9 de piedra con la noticia."
      },
      {
        id: "es-meter-la-pata",
        m: "met* la pata",
        term: "meter la pata",
        type: "expression",
        register: "familier",
        sens: "Faire une bourde, commettre une gaffe.",
        eq: { fr: "faire une bourde", en: "to put your foot in it", pt: "meter os p\xE9s pelas m\xE3os" },
        ex: "Met\xED la pata en la reuni\xF3n."
      },
      {
        id: "es-molar",
        term: "molar",
        type: "argot",
        register: "argot",
        sens: "Plaisanter, kiffer, \xEAtre cool.",
        eq: { fr: "kiffer", en: "to be into", pt: "curtir" },
        ex: "Me mola tu idea."
      },
      {
        id: "es-flipar",
        m: "flip*",
        term: "flipar",
        type: "argot",
        register: "argot",
        sens: "Halluciner, \xEAtre scotch\xE9, flipper.",
        eq: { fr: "halluciner", en: "to freak out", pt: "ficar em p\xE2nico" },
        ex: "Flip\xE9 con esa historia."
      },
      {
        id: "es-chungo",
        term: "chungo",
        type: "argot",
        register: "argot",
        sens: "Pourri, louche, compliqu\xE9 (situation, objet).",
        eq: { fr: "louche / pourri", en: "dodgy", pt: "esquisito" },
        ex: "Esa situaci\xF3n est\xE1 chunga."
      },
      {
        id: "es-que-rollo",
        term: "qu\xE9 rollo",
        type: "argot",
        register: "argot",
        sens: "Quelle gal\xE8re, quelle barbe (un truc ennuyeux ou p\xE9nible).",
        eq: { fr: "quelle gal\xE8re", en: "what a drag", pt: "que seca" },
        ex: "\xA1Qu\xE9 rollo de espera!"
      }
    ];
  }
});

// app/js/data/fr_plus.js
var fr_plus_default;
var init_fr_plus = __esm({
  "app/js/data/fr_plus.js"() {
    fr_plus_default = [
      { id: "frp-reunion", term: "\xEAtre en r\xE9union", m: "en reunion", type: "courant", register: "courant", sens: "\xCAtre occup\xE9 par une r\xE9union de travail.", eq: { en: "to be in a meeting", pt: "estar em reuni\xE3o", es: "estar en una reuni\xF3n" }, ex: "Je ne peux pas parler, je suis en r\xE9union." },
      { id: "frp-attente", term: "mettre en attente", m: "en attente", type: "courant", register: "courant", sens: "Faire patienter un interlocuteur au t\xE9l\xE9phone.", eq: { en: "to put on hold", pt: "p\xF4r em espera", es: "poner en espera" }, ex: "Je vous mets en attente deux minutes." },
      { id: "frp-prendre-appel", term: "prendre un appel", m: "prendre un appel", type: "courant", register: "courant", sens: "R\xE9pondre au t\xE9l\xE9phone, d\xE9crocher.", eq: { en: "to take a call", pt: "atender uma chamada", es: "atender una llamada" }, ex: "Je dois prendre un appel, deux secondes." },
      { id: "frp-rappeler", term: "je vous rappelle", m: "vous rappelle", type: "courant", register: "courant", sens: "Je vous t\xE9l\xE9phone \xE0 nouveau plus tard.", eq: { en: "I'll call you back", pt: "volto a ligar-lhe", es: "le devuelvo la llamada" }, ex: "Je vous rappelle d\xE8s que j'ai l'info." },
      { id: "frp-faire-le-point", term: "faire le point", m: "fait le point", type: "courant", register: "courant", sens: "Faire un \xE9tat des lieux, r\xE9capituler o\xF9 on en est.", eq: { en: "to touch base", pt: "fazer o ponto da situa\xE7\xE3o", es: "poner las cosas en claro" }, ex: "On fait le point demain matin." },
      { id: "frp-relancer", term: "relancer un client", m: "relanc*", type: "courant", register: "courant", sens: "Reprendre contact pour obtenir une r\xE9ponse.", eq: { en: "to follow up", pt: "fazer seguimento", es: "hacer seguimiento" }, ex: "Il faut relancer ce client, il n'a pas r\xE9pondu." },
      { id: "frp-heures-supp", term: "heures suppl\xE9mentaires", m: "heures suppl*", type: "courant", register: "courant", sens: "Heures travaill\xE9es au-del\xE0 de l'horaire normal.", eq: { en: "overtime", pt: "horas extraordin\xE1rias", es: "horas extras" }, ex: "J'ai fait des heures suppl\xE9mentaires cette semaine." },
      { id: "frp-pause-dej", term: "la pause d\xE9jeuner", m: "pause dejeu*", type: "familier", register: "familier", sens: "La pause du midi.", eq: { en: "lunch break", pt: "pausa para o almo\xE7o", es: "pausa del almuerzo" }, ex: "On se voit \xE0 la pause d\xE9jeuner." },
      { id: "frp-ordre-du-jour", term: "l'ordre du jour", m: "l'ordre du jour", type: "courant", register: "courant", sens: "La liste des points \xE0 traiter en r\xE9union.", eq: { en: "the agenda", pt: "a ordem de trabalhos", es: "el orden del d\xEDa" }, ex: "Ce point n'est pas \xE0 l'ordre du jour." },
      { id: "frp-compte-rendu", term: "un compte rendu", m: "compte rendu", type: "courant", register: "courant", sens: "Le r\xE9sum\xE9 \xE9crit d'une r\xE9union.", eq: { en: "the minutes", pt: "a ata", es: "el acta" }, ex: "Tu peux m'envoyer le compte rendu ?" },
      { id: "frp-periode-essai", term: "la p\xE9riode d'essai", m: "periode d'essai", type: "courant", register: "courant", sens: "Le d\xE9but du contrat, o\xF9 chacune des parties peut rompre facilement.", eq: { en: "probation period", pt: "per\xEDodo experimental", es: "periodo de prueba" }, ex: "Ma p\xE9riode d'essai se termine en mars." },
      { id: "frp-demissionner", term: "d\xE9missionner", m: "demissionn*", type: "courant", register: "courant", sens: "Quitter volontairement son emploi.", eq: { en: "to resign", pt: "demitir-se", es: "dimitir" }, ex: "Il a d\xE9missionn\xE9 la semaine derni\xE8re." },
      { id: "frp-augmentation", term: "\xEAtre augment\xE9", m: "augment*", type: "courant", register: "courant", sens: "Obtenir une hausse de salaire.", eq: { en: "to get a raise", pt: "ser aumentado", es: "que le suban el sueldo" }, ex: "Je n'ai pas \xE9t\xE9 augment\xE9 cette ann\xE9e." },
      { id: "frp-objectifs", term: "atteindre les objectifs", m: "objectif*", type: "courant", register: "courant", sens: "R\xE9aliser les r\xE9sultats demand\xE9s.", eq: { en: "to hit the targets", pt: "atingir os objetivos", es: "cumplir los objetivos" }, ex: "On a atteint les objectifs du trimestre." },
      { id: "frp-client-mecontent", term: "un client m\xE9content", m: "client mecontent", type: "courant", register: "courant", sens: "Un client insatisfait, \xE0 calmer.", eq: { en: "an unhappy customer", pt: "um cliente insatisfeito", es: "un cliente descontento" }, ex: "G\xE9rer un client m\xE9content, \xE7a s'apprend." },
      { id: "frp-decouvert", term: "\xEAtre \xE0 d\xE9couvert", m: "a decouvert", type: "courant", register: "courant", sens: "Avoir un solde bancaire n\xE9gatif.", eq: { en: "to be overdrawn", pt: "estar a descoberto", es: "estar en n\xFAmeros rojos" }, ex: "Je suis \xE0 d\xE9couvert jusqu'au 5." },
      { id: "frp-virement", term: "un virement", m: "virement", type: "courant", register: "courant", sens: "Transfert d'argent entre comptes.", eq: { en: "a bank transfer", pt: "uma transfer\xEAncia", es: "una transferencia" }, ex: "J'ai fait le virement ce matin." },
      { id: "frp-prelevement", term: "un pr\xE9l\xE8vement", m: "prelevement", type: "courant", register: "courant", sens: "Un d\xE9bit automatique sur le compte.", eq: { en: "a direct debit", pt: "um d\xE9bito direto", es: "una domiciliaci\xF3n" }, ex: "Le pr\xE9l\xE8vement du loyer passe demain." },
      { id: "frp-impaye", term: "une facture impay\xE9e", m: "impaye*", type: "courant", register: "courant", sens: "Une facture qui n'a pas \xE9t\xE9 r\xE9gl\xE9e.", eq: { en: "an unpaid invoice", pt: "uma fatura por pagar", es: "una factura impagada" }, ex: "Il reste une facture impay\xE9e." },
      { id: "frp-date-limite", term: "la date limite", m: "date limite", type: "courant", register: "courant", sens: "Le dernier jour pour agir.", eq: { en: "the deadline", pt: "o prazo", es: "la fecha l\xEDmite" }, ex: "La date limite, c'est vendredi." },
      { id: "frp-frais-caches", term: "des frais cach\xE9s", m: "frais caches", type: "courant", register: "courant", sens: "Des co\xFBts annonc\xE9s nulle part.", eq: { en: "hidden fees", pt: "custos ocultos", es: "gastos ocultos" }, ex: "Attention aux frais cach\xE9s." },
      { id: "frp-rembourser", term: "rembourser", m: "rembours*", type: "courant", register: "courant", sens: "Rendre l'argent re\xE7u ou d\xE9pens\xE9.", eq: { en: "to refund", pt: "reembolsar", es: "reembolsar" }, ex: "Ils m'ont rembours\xE9 sous huit jours." },
      { id: "frp-emprunter", term: "emprunter de l'argent", m: "emprunt*", type: "courant", register: "courant", sens: "Se faire pr\xEAter de l'argent (le moteur confond avec \xAB emporter \xBB).", eq: { en: "to borrow money", pt: "pedir dinheiro emprestado", es: "pedir dinero prestado" }, ex: "Il m'a emprunt\xE9 vingt euros." },
      { id: "frp-fins-de-mois", term: "les fins de mois", m: "fins de mois", type: "expression", register: "courant", sens: "La fin du mois, quand l'argent manque.", eq: { en: "to make ends meet", pt: "chegar ao fim do m\xEAs", es: "llegar a fin de mes" }, ex: "Les fins de mois sont dures." },
      { id: "frp-plusieurs-fois", term: "payer en plusieurs fois", m: "plusieurs fois", type: "courant", register: "courant", sens: "Payer en plusieurs \xE9ch\xE9ances.", eq: { en: "to pay in instalments", pt: "pagar em presta\xE7\xF5es", es: "pagar a plazos" }, ex: "On peut payer en plusieurs fois ?" },
      { id: "frp-mal-tete", term: "avoir mal \xE0 la t\xEAte", m: "mal a la tete", type: "courant", register: "courant", sens: "Avoir une douleur au cr\xE2ne.", eq: { en: "to have a headache", pt: "dor de cabe\xE7a", es: "dolor de cabeza" }, ex: "J'ai mal \xE0 la t\xEAte depuis ce matin." },
      { id: "frp-enrhume", term: "\xEAtre enrhum\xE9", m: "enrhum*", type: "courant", register: "courant", sens: "Avoir le nez qui coule, un rhume.", eq: { en: "to have a cold", pt: "estar constipado", es: "estar resfriado" }, ex: "Je suis enrhum\xE9, je ne viendrai pas." },
      { id: "frp-ordonnance", term: "une ordonnance", m: "ordonnance", type: "courant", register: "courant", sens: "Le papier du m\xE9decin pour obtenir des m\xE9dicaments.", eq: { en: "a prescription", pt: "uma receita m\xE9dica", es: "una receta" }, ex: "Il faut une ordonnance pour ce m\xE9dicament." },
      { id: "frp-chez-le-medecin", term: "rendez-vous chez le m\xE9decin", m: "chez le medecin", type: "courant", register: "courant", sens: "Un rendez-vous m\xE9dical.", eq: { en: "a doctor's appointment", pt: "uma consulta m\xE9dica", es: "una cita m\xE9dica" }, ex: "J'ai rendez-vous chez le m\xE9decin \xE0 quatre heures." },
      { id: "frp-urgences", term: "les urgences", m: "urgences", type: "courant", register: "courant", sens: "Le service hospitalier des cas graves.", eq: { en: "the emergency room", pt: "as urg\xEAncias", es: "las urgencias" }, ex: "On l'a emmen\xE9 aux urgences." },
      { id: "frp-ca-fait-mal", term: "\xE7a fait mal", m: "fait mal", type: "courant", register: "courant", sens: "\xC7a provoque une douleur (et non \xAB \xE7a fait mauvais \xBB).", eq: { en: "it hurts", pt: "d\xF3i", es: "duele" }, ex: "A\xEFe, \xE7a fait mal !" },
      { id: "frp-gueri", term: "\xEAtre gu\xE9ri", m: "gueri*", type: "courant", register: "courant", sens: "Ne plus \xEAtre malade.", eq: { en: "to be better", pt: "estar curado", es: "estar curado" }, ex: "Il est gu\xE9ri depuis hier." },
      { id: "frp-regime", term: "faire un r\xE9gime", m: "regime", type: "courant", register: "courant", sens: "Manger moins ou autrement pour maigrir.", eq: { en: "to be on a diet", pt: "estar a fazer dieta", es: "estar a dieta" }, ex: "Je fais un r\xE9gime depuis janvier." },
      { id: "frp-tournee", term: "la tourn\xE9e", m: "la tournee", type: "familier", register: "familier", sens: "Le tour de boissons que quelqu'un offre au bar.", eq: { en: "this round", pt: "a rodada", es: "la ronda" }, ex: "C'est ma tourn\xE9e, qu'est-ce que tu prends ?" },
      { id: "frp-trinquer", term: "trinquer", m: "trinqu*", type: "courant", register: "courant", sens: "Choquer les verres avant de boire (aussi : subir les cons\xE9quences).", eq: { en: "to clink glasses", pt: "brindar", es: "brindar" }, ex: "On trinque \xE0 ta nouvelle maison !" },
      { id: "frp-a-la-votre", term: "\xE0 la v\xF4tre", m: "a la votre", type: "courant", register: "courant", sens: "Formule pour porter un toast.", eq: { en: "cheers", pt: "\xE0 vossa", es: "salud" }, ex: "\xC0 la v\xF4tre !" },
      { id: "frp-addition", term: "l'addition", m: "l'addition", type: "courant", register: "courant", sens: "La note \xE0 payer au restaurant (et non \xAB l'ajout \xBB).", eq: { en: "the bill", pt: "a conta", es: "la cuenta" }, ex: "On peut avoir l'addition, s'il vous pla\xEEt ?" },
      { id: "frp-service-compris", term: "service compris", m: "service compris", type: "courant", register: "courant", sens: "Le pourboire est d\xE9j\xE0 inclus dans le prix.", eq: { en: "service included", pt: "servi\xE7o inclu\xEDdo", es: "servicio incluido" }, ex: "C'est service compris, pas besoin de laisser plus." },
      { id: "frp-pression", term: "une bi\xE8re pression", m: "pression", type: "courant", register: "courant", sens: "Une bi\xE8re servie du f\xFBt (pas une bouteille).", eq: { en: "a draft beer", pt: "um fino", es: "una ca\xF1a" }, ex: "Deux bi\xE8res pression, s'il vous pla\xEEt." },
      { id: "frp-du-corps", term: "avoir du corps", m: "du corps", type: "courant", register: "courant", sens: "Se dit d'un vin ample, puissant en bouche.", eq: { en: "to be full-bodied", pt: "ter corpo", es: "tener cuerpo" }, ex: "Ce rouge a du corps, il tient en bouche." },
      { id: "frp-bouchonne", term: "un vin bouchonn\xE9", m: "bouchonne*", type: "courant", register: "courant", sens: "Vin g\xE2t\xE9 par un bouchon d\xE9fectueux (go\xFBt de moisi).", eq: { en: "a corked wine", pt: "um vinho com rolha", es: "un vino con corcho" }, ex: "Ce vin est bouchonn\xE9, il faut le renvoyer." },
      { id: "frp-vin-sec", term: "un vin sec", m: "vin sec", type: "courant", register: "courant", sens: "Vin sans sucre r\xE9siduel (l'inverse de moelleux).", eq: { en: "a dry wine", pt: "um vinho seco", es: "un vino seco" }, ex: "Je pr\xE9f\xE8re un vin sec et vif." },
      { id: "frp-hors-jeu", term: "hors-jeu", m: "hors-jeu", type: "courant", register: "courant", sens: "Position irr\xE9guli\xE8re d'un attaquant devant le dernier d\xE9fenseur.", eq: { en: "offside", pt: "fora de jogo", es: "fuera de juego" }, ex: "L'arbitre a siffl\xE9 hors-jeu." },
      { id: "frp-penalty", term: "un penalty", m: "penalty", type: "courant", register: "courant", sens: "Tir au but accord\xE9 apr\xE8s une faute dans la surface.", eq: { en: "a penalty", pt: "uma grande penalidade", es: "un penalti" }, ex: "Il a rat\xE9 son penalty." },
      { id: "frp-carton-jaune", term: "un carton jaune", m: "carton jaune", type: "courant", register: "courant", sens: "Avertissement donn\xE9 par l'arbitre.", eq: { en: "a yellow card", pt: "um cart\xE3o amarelo", es: "una tarjeta amarilla" }, ex: "Il prend un carton jaune pour contestation." },
      { id: "frp-match-nul", term: "un match nul", m: "match nul", type: "courant", register: "courant", sens: "Match o\xF9 les deux \xE9quipes ont le m\xEAme score.", eq: { en: "a draw", pt: "um empate", es: "un empate" }, ex: "Un match nul un partout." },
      { id: "frp-temps-additionnel", term: "le temps additionnel", m: "temps additionnel", type: "courant", register: "courant", sens: "Les minutes ajout\xE9es pour les arr\xEAts de jeu.", eq: { en: "injury time", pt: "os descontos", es: "el tiempo a\xF1adido" }, ex: "Ils ont \xE9galis\xE9 dans le temps additionnel." },
      { id: "frp-tirs-au-but", term: "les tirs au but", m: "tirs au but", type: "courant", register: "courant", sens: "\xC9preuve finale pour d\xE9partager deux \xE9quipes.", eq: { en: "the penalty shootout", pt: "as grandes penalidades", es: "la tanda de penaltis" }, ex: "Ils se sont qualifi\xE9s aux tirs au but." },
      { id: "frp-passe-decisive", term: "une passe d\xE9cisive", m: "passes decisiv*", type: "courant", register: "courant", sens: "La passe qui am\xE8ne le but.", eq: { en: "an assist", pt: "uma assist\xEAncia", es: "una asistencia" }, ex: "Il a fait deux passes d\xE9cisives." },
      { id: "frp-a-domicile", term: "jouer \xE0 domicile", m: "a domicile", type: "courant", register: "courant", sens: "Jouer sur son propre terrain.", eq: { en: "to play at home", pt: "jogar em casa", es: "jugar en casa" }, ex: "Ils jouent \xE0 domicile samedi." },
      { id: "frp-seum", term: "avoir le seum", m: "le seum", type: "argot", register: "argot", sens: "\xCAtre d\xE9go\xFBt\xE9, rong\xE9 par la d\xE9ception (et la rage).", eq: { en: "to be gutted", pt: "estar lixado", es: "estar mosqueado" }, ex: "Il a le seum, ils ont perdu \xE0 la derni\xE8re seconde." },
      { id: "frp-venere", term: "\xEAtre v\xE9n\xE8re", m: "venere", type: "argot", register: "argot", sens: "\xCAtre tr\xE8s \xE9nerv\xE9 (verlan de \xAB \xE9nerv\xE9 \xBB).", eq: { en: "to be furious", pt: "estar furioso", es: "estar cabreado" }, ex: "Il est v\xE9n\xE8re contre son patron." },
      { id: "frp-cest-grave", term: "c'est grave", m: "c'est grave", type: "familier", register: "familier", sens: "Soit \xAB c'est s\xE9rieux \xBB, soit \xAB oui, carr\xE9ment \xBB (renforcement).", eq: { en: "that's serious", pt: "\xE9 grave", es: "es grave" }, ex: "C'est grave ce qu'il a dit." },
      { id: "frp-prendre-la-tete", term: "se prendre la t\xEAte", m: "prends pas la tete", type: "familier", register: "familier", sens: "Se compliquer la vie, trop r\xE9fl\xE9chir ou se disputer.", eq: { en: "to overthink it", pt: "complicar a cabe\xE7a", es: "comerse la cabeza" }, ex: "Ne te prends pas la t\xEAte, c'est simple." },
      { id: "frp-a-bout", term: "\xEAtre \xE0 bout", m: "a bout", type: "familier", register: "familier", sens: "Ne plus en pouvoir, \xEAtre \xE0 la limite.", eq: { en: "to be at the end of your rope", pt: "estar no limite", es: "estar al l\xEDmite" }, ex: "Je suis \xE0 bout, je n'ai plus de patience." },
      { id: "frp-craquer", term: "craquer", m: "craqu*", type: "familier", register: "familier", sens: "C\xE9der sous la pression, ou ne plus r\xE9sister \xE0 une envie.", eq: { en: "to crack", pt: "rebentar", es: "estallar" }, ex: "J'ai craqu\xE9 et j'ai achet\xE9 les chaussures." },
      { id: "frp-souffler", term: "souffler un peu", m: "souffler", type: "familier", register: "familier", sens: "Prendre un moment de repos.", eq: { en: "to take a breather", pt: "respirar um pouco", es: "tomar aire" }, ex: "Laisse-moi souffler cinq minutes." },
      { id: "frp-la-peche", term: "avoir la p\xEAche", m: "la peche", type: "familier", register: "familier", sens: "\xCAtre en pleine forme, plein d'\xE9nergie.", eq: { en: "to be full of beans", pt: "estar em grande forma", es: "estar lleno de energ\xEDa" }, ex: "Ce matin, j'ai la p\xEAche." },
      { id: "frp-degoute", term: "\xEAtre d\xE9go\xFBt\xE9", m: "degoute*", type: "familier", register: "familier", sens: "\xCAtre tr\xE8s d\xE9\xE7u, \xE9c\u0153ur\xE9 par une situation.", eq: { en: "to be gutted", pt: "estar desolado", es: "estar disgustado" }, ex: "Je suis d\xE9go\xFBt\xE9, j'ai rat\xE9 le train de dix secondes." },
      { id: "frp-ca-menerve", term: "\xE7a m'\xE9nerve", m: "\xE7a m'enerve", type: "courant", register: "courant", sens: "\xC7a m'agace fortement.", eq: { en: "it drives me mad", pt: "irrita-me", es: "me saca de quicio" }, ex: "\xC7a m'\xE9nerve quand il r\xE9pond pas." },
      { id: "frp-prendre-sur-soi", term: "prendre sur soi", m: "pris sur moi", type: "expression", register: "courant", sens: "Se contenir, ravaler sa col\xE8re ou sa peine.", eq: { en: "to keep it together", pt: "aguentar e n\xE3o responder", es: "aguantar" }, ex: "J'ai pris sur moi et je n'ai rien dit." },
      { id: "frp-soulage", term: "\xEAtre soulag\xE9", m: "soulag*", type: "courant", register: "courant", sens: "\xCAtre lib\xE9r\xE9 d'un poids, d'une inqui\xE9tude.", eq: { en: "to be relieved", pt: "estar aliviado", es: "estar aliviado" }, ex: "Je suis soulag\xE9, tout s'est bien pass\xE9." },
      { id: "frp-mdr", term: "mdr", m: "mdr", type: "argot", register: "familier", sens: "Mort de rire (rires en textos).", eq: { en: "lol", pt: "kkk", es: "jaja" }, ex: "mdr t'es s\xE9rieux ?" },
      { id: "frp-ptdr", term: "ptdr", m: "ptdr", type: "argot", register: "familier", sens: "P\xE9t\xE9 de rire, encore plus fort que mdr.", eq: { en: "lmao", pt: "kkkk", es: "jajaja" }, ex: "ptdr j'ai failli tomber." },
      { id: "frp-jpp", term: "jpp", m: "jpp", type: "argot", register: "familier", sens: "J'en peux plus (fatigue ou exasp\xE9ration).", eq: { en: "I can't even", pt: "n\xE3o aguento mais", es: "no puedo m\xE1s" }, ex: "jpp de ce boulot." },
      { id: "frp-wesh", term: "wesh", m: "wesh", type: "argot", register: "argot", sens: "Salut / h\xE9, interpellation entre potes.", eq: { en: "yo", pt: "ent\xE3o", es: "qu\xE9 pasa" }, ex: "Wesh, \xE7a va ?" },
      { id: "frp-ca-dit-quoi", term: "\xE7a dit quoi ?", m: "\xE7a dit quoi", type: "familier", register: "familier", sens: "Quoi de neuf ? Qu'est-ce que tu deviens ?", eq: { en: "what's up?", pt: "tudo bem?", es: "\xBFqu\xE9 tal?" }, ex: "\xC7a dit quoi depuis le temps ?" },
      { id: "frp-a-toute", term: "\xE0 toute", m: "a toute", type: "familier", register: "familier", sens: "\xC0 tout \xE0 l'heure, \xE0 bient\xF4t.", eq: { en: "see you soon", pt: "at\xE9 j\xE1", es: "hasta ahora" }, ex: "\xC0 toute, je suis en bas." },
      { id: "frp-tinquiete", term: "t'inqui\xE8te", m: "t'inquiete", type: "familier", register: "familier", sens: "Ne t'inqui\xE8te pas, c'est rien.", eq: { en: "don't worry", pt: "n\xE3o te preocupes", es: "tranquilo" }, ex: "T'inqui\xE8te, j'ai l'habitude." },
      { id: "frp-sur-le-banc", term: "\xEAtre sur le banc", m: "sur le banc", type: "courant", register: "courant", sens: "\xCAtre rempla\xE7ant, ne pas \xEAtre titulaire.", eq: { en: "to be on the bench", pt: "estar no banco", es: "estar en el banquillo" }, ex: "Il est sur le banc depuis trois matchs." }
    ];
  }
});

// app/js/data/en_plus.js
var en_plus_default;
var init_en_plus = __esm({
  "app/js/data/en_plus.js"() {
    en_plus_default = [
      { id: "enp-follow-up", term: "to follow up", m: "follow* up", type: "courant", register: "courant", sens: "Relancer, faire un suivi apr\xE8s un premier contact.", eq: { fr: "relancer", pt: "fazer seguimento", es: "hacer seguimiento" }, ex: "I'll follow up with the client tomorrow." },
      { id: "enp-reach-out", term: "to reach out", m: "reach* out", type: "courant", register: "courant", sens: "Prendre contact, tendre la main (tr\xE8s courant en entreprise).", eq: { fr: "prendre contact", pt: "entrar em contacto", es: "ponerse en contacto" }, ex: "Feel free to reach out if you need help." },
      { id: "enp-loop-in", term: "to loop someone in", m: "loop* in", type: "courant", register: "courant", sens: "Mettre quelqu'un dans la boucle, l'inclure dans l'\xE9change.", eq: { fr: "mettre dans la boucle", pt: "meter na conversa", es: "meter en copia" }, ex: "Let me loop in my manager on this." },
      { id: "enp-circle-back", term: "to circle back", m: "circle* back", type: "courant", register: "courant", sens: "Revenir sur un sujet plus tard (jargon de r\xE9union).", eq: { fr: "revenir sur le sujet", pt: "voltar ao assunto", es: "retomar el tema" }, ex: "Let's circle back to that next week." },
      { id: "enp-heads-up", term: "a heads-up", m: "heads-up", type: "courant", register: "familier", sens: "Un avertissement pr\xE9alable, un pr\xE9venir.", eq: { fr: "un pr\xE9venir", pt: "um aviso pr\xE9vio", es: "un aviso" }, ex: "Thanks for the heads-up." },
      { id: "enp-asap", term: "ASAP", m: "asap", type: "courant", register: "courant", sens: "D\xE8s que possible (as soon as possible).", eq: { fr: "d\xE8s que possible", pt: "o quanto antes", es: "cuanto antes" }, ex: "Send me the file ASAP, please." },
      { id: "enp-swamped", term: "to be swamped", m: "swamped", type: "courant", register: "familier", sens: "\xCAtre d\xE9bord\xE9, submerg\xE9 de travail.", eq: { fr: "\xEAtre d\xE9bord\xE9", pt: "estar atolado", es: "estar desbordado" }, ex: "I'm swamped this week, can it wait?" },
      { id: "enp-all-nighter", term: "to pull an all-nighter", m: "all-nighter", type: "familier", register: "familier", sens: "Passer une nuit blanche (\xE0 travailler ou r\xE9viser).", eq: { fr: "passer une nuit blanche", pt: "passar a noite em claro", es: "pasar la noche en vela" }, ex: "I pulled an all-nighter to finish it." },
      { id: "enp-wrap-up", term: "to wrap up", m: "wrap* up", type: "courant", register: "courant", sens: "Conclure, terminer (une r\xE9union, un projet).", eq: { fr: "conclure", pt: "encerrar", es: "cerrar" }, ex: "Let's wrap up in five minutes." },
      { id: "enp-off-the-record", term: "off the record", m: "off the record", type: "courant", register: "courant", sens: "Officieusement, ce qui ne doit pas \xEAtre cit\xE9.", eq: { fr: "officieusement", pt: "extraoficialmente", es: "extraoficialmente" }, ex: "Off the record, the project is late." },
      { id: "enp-touch-base", term: "to touch base", m: "touch* base", type: "courant", register: "courant", sens: "Faire un point rapide avec quelqu'un.", eq: { fr: "faire un point", pt: "fazer um ponto de situa\xE7\xE3o", es: "ponerse en contacto" }, ex: "Let's touch base on Friday." },
      { id: "enp-push-back", term: "to push back", m: "push* back", type: "courant", register: "courant", sens: "Contester, s'opposer \u2014 ou repousser une \xE9ch\xE9ance.", eq: { fr: "contester", pt: "contestar", es: "rechazar" }, ex: "The client pushed back on the price." },
      { id: "enp-low-hanging", term: "low-hanging fruit", m: "low-hanging fruit", type: "expression", register: "courant", sens: "Les gains faciles, ce qui est rapidement rentable.", eq: { fr: "les gains faciles", pt: "os frutos ao alcance", es: "lo m\xE1s f\xE1cil de conseguir" }, ex: "Start with the low-hanging fruit." },
      { id: "enp-crash", term: "to crash", m: "crash*", type: "courant", register: "courant", sens: "Planter, s'arr\xEAter brutalement (app, jeu).", eq: { fr: "planter", pt: "crashar", es: "crashear" }, ex: "The game crashed right before the boss." },
      { id: "enp-lag", term: "lag", m: "lag", type: "courant", register: "courant", sens: "La latence, les ralentissements en ligne.", eq: { fr: "la latence", pt: "o lag", es: "el lag" }, ex: "There's too much lag to play." },
      { id: "enp-nerf", term: "to nerf", m: "nerf*", type: "argot", register: "argot", sens: "Affaiblir volontairement (personnage, arme) dans un jeu.", eq: { fr: "affaiblir (un personnage)", pt: "enfraquecer", es: "debilitar" }, ex: "They nerfed my main character again." },
      { id: "enp-buff", term: "to buff", m: "buff*", type: "argot", register: "argot", sens: "Renforcer volontairement (personnage, arme).", eq: { fr: "renforcer (un personnage)", pt: "refor\xE7ar", es: "mejorar" }, ex: "The patch buffed the mages." },
      { id: "enp-afk", term: "AFK", m: "afk", type: "argot", register: "familier", sens: "Absent du clavier (away from keyboard).", eq: { fr: "absent du clavier", pt: "ausente do teclado", es: "ausente del teclado" }, ex: "Sorry, I was AFK for a minute." },
      { id: "enp-on-a-roll", term: "to be on a roll", m: "on a roll", type: "expression", register: "familier", sens: "\xCAtre en veine, encha\xEEner les r\xE9ussites.", eq: { fr: "\xEAtre en veine", pt: "estar numa boa fase", es: "estar en racha" }, ex: "We're on a roll, keep going." },
      { id: "enp-bail-on", term: "to bail on someone", m: "bail* on", type: "argot", register: "familier", sens: "Laisser tomber quelqu'un, annuler au dernier moment.", eq: { fr: "laisser tomber quelqu\u2019un", pt: "deixar algu\xE9m pendurado", es: "dejar plantado" }, ex: "He bailed on me again last night." },
      { id: "enp-vent", term: "to vent", m: "vent", type: "familier", register: "familier", sens: "Vider son sac, exprimer sa col\xE8re (et non \xAB ventiler \xBB).", eq: { fr: "vider son sac", pt: "desabafar", es: "desahogarse" }, ex: "I need to vent about my boss." },
      { id: "enp-gutted", term: "to be gutted", m: "gutted", type: "familier", register: "familier", sens: "\xCAtre an\xE9anti, d\xE9go\xFBt\xE9 par une d\xE9ception.", eq: { fr: "\xEAtre d\xE9go\xFBt\xE9", pt: "estar arrasado", es: "estar destrozado" }, ex: "I was gutted when they lost." },
      { id: "enp-dodgy", term: "dodgy", m: "dodgy", type: "argot", register: "familier", sens: "Louche, pas net, de mauvaise qualit\xE9.", eq: { fr: "louche", pt: "duvidoso", es: "chungo" }, ex: "That website looks dodgy." },
      { id: "enp-skint", term: "skint", m: "skint", type: "argot", register: "argot", sens: "Fauch\xE9, sans un rond (argot britannique).", eq: { fr: "fauch\xE9", pt: "sem dinheiro", es: "tieso" }, ex: "I can't come out, I'm skint." },
      { id: "enp-chuffed", term: "chuffed", m: "chuffed", type: "argot", register: "familier", sens: "Ravi, tr\xE8s content (argot britannique).", eq: { fr: "ravi", pt: "radiante", es: "encantado" }, ex: "She was chuffed with the present." },
      { id: "enp-nip-out", term: "to nip out", m: "nip* out", type: "familier", register: "familier", sens: "Sortir tr\xE8s vite, faire un saut dehors.", eq: { fr: "sortir vite fait", pt: "dar uma sa\xEDda r\xE1pida", es: "salir un momento" }, ex: "I'm just nipping out for bread." },
      { id: "enp-hang-of-it", term: "to get the hang of it", m: "hang of it", type: "expression", register: "courant", sens: "Prendre le coup, comprendre le fonctionnement.", eq: { fr: "prendre le coup", pt: "apanhar o jeito", es: "cogerle el truco" }, ex: "You'll get the hang of it quickly." },
      { id: "enp-wing-it", term: "to wing it", m: "wing* it", type: "expression", register: "familier", sens: "Improviser, se d\xE9brouiller sans pr\xE9paration.", eq: { fr: "improviser", pt: "improvisar", es: "improvisar" }, ex: "I didn't prepare, I'll wing it." },
      { id: "enp-eye-on", term: "to keep an eye on", m: "an eye on", type: "courant", register: "courant", sens: "Surveiller, garder un \u0153il sur.", eq: { fr: "surveiller", pt: "ficar de olho em", es: "vigilar" }, ex: "Keep an eye on the kids, please." },
      { id: "enp-come-up-with", term: "to come up with", m: "came up with", type: "courant", register: "courant", sens: "Trouver, avoir une id\xE9e (et non \xAB venir avec \xBB).", eq: { fr: "trouver une id\xE9e", pt: "ter uma ideia", es: "ocurr\xEDrsele algo" }, ex: "She came up with a great idea." },
      { id: "enp-run-out-of", term: "to run out of", m: "ran out of", type: "courant", register: "courant", sens: "\xCAtre \xE0 court de, ne plus avoir.", eq: { fr: "\xEAtre \xE0 court de", pt: "ficar sem", es: "quedarse sin" }, ex: "We ran out of milk this morning." },
      { id: "enp-sorted", term: "to be sorted", m: "sorted", type: "familier", register: "familier", sens: "C'est r\xE9gl\xE9, c'est pris en charge.", eq: { fr: "c\u2019est r\xE9gl\xE9", pt: "est\xE1 resolvido", es: "est\xE1 resuelto" }, ex: "Don't worry, it's sorted." },
      { id: "enp-grab-a-bite", term: "to grab a bite", m: "grab* a bite", type: "familier", register: "familier", sens: "Manger un morceau, sur le pouce.", eq: { fr: "manger un morceau", pt: "comer qualquer coisa", es: "picar algo" }, ex: "Do you want to grab a bite after work?" },
      { id: "enp-pop-in", term: "to pop in", m: "pop* in", type: "familier", register: "familier", sens: "Passer rapidement chez quelqu'un.", eq: { fr: "passer vite fait", pt: "dar um salto", es: "pasarse" }, ex: "I'll pop in tomorrow morning." },
      { id: "enp-catch-up", term: "to catch up", m: "catch* up", type: "courant", register: "courant", sens: "Se rattraper, se tenir au courant, prendre des nouvelles.", eq: { fr: "prendre des nouvelles", pt: "p\xF4r a conversa em dia", es: "ponerse al d\xEDa" }, ex: "Let's catch up over a coffee." },
      { id: "enp-show-up", term: "to show up", m: "show* up", type: "courant", register: "familier", sens: "Se pointer, arriver (souvent sans pr\xE9venir).", eq: { fr: "se pointer", pt: "aparecer", es: "aparecer" }, ex: "He showed up two hours late." },
      { id: "enp-look-forward-to", term: "to look forward to", m: "look* forward to", type: "courant", register: "courant", sens: "Attendre avec impatience (et non \xAB regarder en avant \xBB).", eq: { fr: "attendre avec impatience", pt: "aguardar com expectativa", es: "tener ganas de" }, ex: "I'm looking forward to seeing you." },
      { id: "enp-put-up-with", term: "to put up with", m: "put* up with", type: "courant", register: "courant", sens: "Supporter, tol\xE9rer quelque chose de p\xE9nible.", eq: { fr: "supporter", pt: "aturar", es: "soportar" }, ex: "I can't put up with that noise." },
      { id: "enp-turn-down", term: "to turn down", m: "turn* down", type: "courant", register: "courant", sens: "Refuser (une offre) \u2014 ou baisser le volume.", eq: { fr: "refuser", pt: "recusar", es: "rechazar" }, ex: "She turned down the job offer." },
      { id: "enp-back-out", term: "to back out", m: "back* out", type: "courant", register: "courant", sens: "Se retirer, se d\xE9dire d'un accord.", eq: { fr: "se retirer", pt: "desistir", es: "echarse atr\xE1s" }, ex: "They backed out of the deal." }
    ];
  }
});

// app/js/data/pt_plus.js
var pt_plus_default;
var init_pt_plus = __esm({
  "app/js/data/pt_plus.js"() {
    pt_plus_default = [
      { id: "ptp-andar-de-metro", term: "andar de metro", m: "andar de metro", type: "courant", register: "courant", sens: "Prendre le m\xE9tro (et non \xAB marcher du m\xE9tro \xBB).", eq: { fr: "prendre le m\xE9tro", en: "to take the metro", es: "coger el metro" }, ex: "Prefiro andar de metro ao centro." },
      { id: "ptp-atrasado", term: "estar atrasado", m: "atrasad*", type: "courant", register: "courant", sens: "\xCAtre en retard (train, personne, paiement).", eq: { fr: "\xEAtre en retard", en: "to be late", es: "ir con retraso" }, ex: "O comboio est\xE1 atrasado vinte minutos." },
      { id: "ptp-passe", term: "o passe", m: "o passe", type: "courant", register: "courant", sens: "L'abonnement mensuel de transport (pi\xE8ge : \xAB passe \xBB n'est pas un laissez-passer).", eq: { fr: "l\u2019abonnement de transport", en: "the monthly travel pass", es: "el abono de transporte" }, ex: "Carreguei o passe para o m\xEAs todo." },
      { id: "ptp-marcar-consulta", term: "marcar consulta", m: "marcar consulta", type: "courant", register: "courant", sens: "Prendre rendez-vous (m\xE9decin, service).", eq: { fr: "prendre rendez-vous", en: "to book an appointment", es: "pedir cita" }, ex: "Tenho de marcar consulta no centro de sa\xFAde." },
      { id: "ptp-centro-saude", term: "o centro de sa\xFAde", m: "centro de saude", type: "courant", register: "courant", sens: "Le centre m\xE9dical public de quartier.", eq: { fr: "le centre de sant\xE9", en: "the health centre", es: "el centro de salud" }, ex: "O centro de sa\xFAde abre \xE0s oito." },
      { id: "ptp-receita", term: "a receita", m: "receita", type: "faux-ami", register: "courant", sens: "Ordonnance m\xE9dicale \u2014 mais aussi \xAB recette \xBB (de cuisine). Le contexte d\xE9cide.", eq: { fr: "l\u2019ordonnance", en: "the prescription", es: "la receta" }, ex: "O m\xE9dico deu-me uma receita para os antibi\xF3ticos." },
      { id: "ptp-atestado", term: "o atestado m\xE9dico", m: "atestado", type: "courant", register: "courant", sens: "Certificat m\xE9dical, justificatif d'absence.", eq: { fr: "le certificat m\xE9dical", en: "the medical certificate", es: "el parte m\xE9dico" }, ex: "Levei o atestado m\xE9dico ao trabalho." },
      { id: "ptp-baixa-medica", term: "a baixa m\xE9dica", m: "baixa medica", type: "courant", register: "courant", sens: "L'arr\xEAt de travail pour maladie.", eq: { fr: "l\u2019arr\xEAt maladie", en: "sick leave", es: "la baja m\xE9dica" }, ex: "Estou de baixa m\xE9dica at\xE9 sexta." },
      { id: "ptp-numero-utente", term: "o n\xFAmero de utente", m: "de utente", type: "courant", register: "courant", sens: "Le num\xE9ro d'usager du syst\xE8me de sant\xE9 (SNS).", eq: { fr: "le num\xE9ro d\u2019assur\xE9 social", en: "the health service number", es: "el n\xFAmero de la seguridad social" }, ex: "Qual \xE9 o seu n\xFAmero de utente?" },
      { id: "ptp-cartao-cidadao", term: "o cart\xE3o de cidad\xE3o", m: "cartao de cidadao", type: "courant", register: "courant", sens: "La carte d'identit\xE9 portugaise (remplace le billet d'identit\xE9).", eq: { fr: "la carte d\u2019identit\xE9", en: "the ID card", es: "el DNI" }, ex: "Mostre o cart\xE3o de cidad\xE3o, por favor." },
      { id: "ptp-nif", term: "o NIF", m: "nif", type: "courant", register: "courant", sens: "Le num\xE9ro fiscal portugais, demand\xE9 partout.", eq: { fr: "le num\xE9ro fiscal", en: "the tax number", es: "el n\xFAmero fiscal" }, ex: "Ponha o NIF na fatura, se faz favor." },
      { id: "ptp-financas", term: "as Finan\xE7as", m: "financas", type: "courant", register: "courant", sens: "L'administration fiscale portugaise.", eq: { fr: "les imp\xF4ts", en: "the tax office", es: "Hacienda" }, ex: "Tenho de ir \xE0s Finan\xE7as resolver isto." },
      { id: "ptp-seguranca-social", term: "a Seguran\xE7a Social", m: "seguranca social", type: "courant", register: "courant", sens: "La s\xE9curit\xE9 sociale portugaise.", eq: { fr: "la s\xE9curit\xE9 sociale", en: "social security", es: "la seguridad social" }, ex: "A Seguran\xE7a Social paga o subs\xEDdio." },
      { id: "ptp-recibo-verde", term: "recibos verdes", m: "recibos verdes", type: "courant", register: "courant", sens: "Le statut de travailleur ind\xE9pendant (factures vertes).", eq: { fr: "le statut de freelance", en: "self-employed invoicing", es: "el r\xE9gimen de aut\xF3nomos" }, ex: "Trabalho por recibos verdes h\xE1 dois anos." },
      { id: "ptp-arrendamento", term: "o contrato de arrendamento", m: "arrendamento", type: "courant", register: "courant", sens: "Le bail de location.", eq: { fr: "le bail de location", en: "the lease", es: "el contrato de alquiler" }, ex: "Assinei o contrato de arrendamento ontem." },
      { id: "ptp-senhorio", term: "o senhorio", m: "senhorio", type: "courant", register: "courant", sens: "Le propri\xE9taire qui loue le logement.", eq: { fr: "le propri\xE9taire", en: "the landlord", es: "el casero" }, ex: "O senhorio quer aumentar a renda." },
      { id: "ptp-renda", term: "a renda", m: "a renda", type: "courant", register: "courant", sens: "Le loyer (et non \xAB le revenu \xBB).", eq: { fr: "le loyer", en: "the rent", es: "el alquiler" }, ex: "A renda \xE9 750 euros por m\xEAs." },
      { id: "ptp-caucao", term: "a cau\xE7\xE3o", m: "caucao", type: "courant", register: "courant", sens: "Le d\xE9p\xF4t de garantie vers\xE9 \xE0 l'entr\xE9e.", eq: { fr: "la caution", en: "the deposit", es: "la fianza" }, ex: "Paguei dois meses de cau\xE7\xE3o." },
      { id: "ptp-condominio", term: "o condom\xEDnio", m: "condominio", type: "courant", register: "courant", sens: "Les charges de l'immeuble, et l'assembl\xE9e des copropri\xE9taires.", eq: { fr: "les charges de copropri\xE9t\xE9", en: "the building fees", es: "la comunidad de vecinos" }, ex: "O condom\xEDnio subiu este ano." },
      { id: "ptp-aviso-previo", term: "o aviso pr\xE9vio", m: "aviso previo", type: "courant", register: "courant", sens: "Le d\xE9lai de pr\xE9avis (pour quitter un logement ou un emploi).", eq: { fr: "le pr\xE9avis", en: "the notice period", es: "el preaviso" }, ex: "Tem de dar um m\xEAs de aviso pr\xE9vio." },
      { id: "ptp-ordenado", term: "o ordenado", m: "ordenado", type: "courant", register: "courant", sens: "Le salaire mensuel (et non \xAB ordonn\xE9 \xBB).", eq: { fr: "le salaire", en: "the salary", es: "el sueldo" }, ex: "O ordenado cai no dia 25." },
      { id: "ptp-subsidio", term: "o subs\xEDdio", m: "subsidio", type: "courant", register: "courant", sens: "Prime ou allocation (au Portugal : prime de vacances et de No\xEBl).", eq: { fr: "la prime", en: "the allowance", es: "el subsidio" }, ex: "Recebi o subs\xEDdio de f\xE9rias." },
      { id: "ptp-horas-extra", term: "horas extra", m: "horas extra", type: "courant", register: "courant", sens: "Heures suppl\xE9mentaires.", eq: { fr: "les heures suppl\xE9mentaires", en: "overtime", es: "las horas extras" }, ex: "Fiz horas extra toda a semana." },
      { id: "ptp-folga", term: "a folga", m: "folga", type: "courant", register: "courant", sens: "Le jour de repos dans un planning.", eq: { fr: "le jour de repos", en: "the day off", es: "el d\xEDa libre" }, ex: "A minha folga \xE9 \xE0 ter\xE7a." },
      { id: "ptp-ferias", term: "as f\xE9rias", m: "ferias", type: "courant", register: "courant", sens: "Les cong\xE9s pay\xE9s (et non \xAB les foires \xBB).", eq: { fr: "les cong\xE9s", en: "the holidays", es: "las vacaciones" }, ex: "Vou de f\xE9rias em agosto." },
      { id: "ptp-turno", term: "o turno", m: "turno", type: "courant", register: "courant", sens: "L'\xE9quipe/le service en travail post\xE9.", eq: { fr: "l\u2019\xE9quipe (travail post\xE9)", en: "the shift", es: "el turno" }, ex: "Trabalho por turnos, esta semana \xE9 o turno da noite." },
      { id: "ptp-bater-ponto", term: "bater o ponto", m: "bater o ponto", type: "courant", register: "courant", sens: "Pointer \xE0 l'entr\xE9e et \xE0 la sortie du travail.", eq: { fr: "pointer", en: "to clock in", es: "fichar" }, ex: "Esqueci-me de bater o ponto hoje." },
      { id: "ptp-patrao", term: "o patr\xE3o", m: "patrao", type: "familier", register: "familier", sens: "Le patron (un peu familier).", eq: { fr: "le patron", en: "the boss", es: "el jefe" }, ex: "O patr\xE3o n\xE3o est\xE1 hoje." },
      { id: "ptp-colega", term: "o colega de trabalho", m: "colega", type: "courant", register: "courant", sens: "Le coll\xE8gue (attention : \xAB colega \xBB peut aussi \xEAtre un pote).", eq: { fr: "le coll\xE8gue", en: "the colleague", es: "el compa\xF1ero" }, ex: "O meu colega de trabalho \xE9 muito simp\xE1tico." },
      { id: "ptp-reuniao", term: "a reuni\xE3o", m: "reuniao", type: "courant", register: "courant", sens: "La r\xE9union.", eq: { fr: "la r\xE9union", en: "the meeting", es: "la reuni\xF3n" }, ex: "A reuni\xE3o \xE9 \xE0s dez." },
      { id: "ptp-reclamacao", term: "a reclama\xE7\xE3o", m: "reclamacao", type: "courant", register: "courant", sens: "La r\xE9clamation (et non \xAB r\xE9clamation bruyante \xBB).", eq: { fr: "la r\xE9clamation", en: "the complaint", es: "la reclamaci\xF3n" }, ex: "Fiz uma reclama\xE7\xE3o por escrito." },
      { id: "ptp-livro-reclamacoes", term: "o livro de reclama\xE7\xF5es", m: "livro de reclamacoes", type: "courant", register: "courant", sens: "Le registre officiel de r\xE9clamations, obligatoire au Portugal.", eq: { fr: "le registre des r\xE9clamations", en: "the complaints book", es: "el libro de reclamaciones" }, ex: "Quero o livro de reclama\xE7\xF5es, por favor." },
      { id: "ptp-de-acordo", term: "estar de acordo", m: "de acordo", type: "courant", register: "courant", sens: "\xCAtre d'accord, valider.", eq: { fr: "\xEAtre d\u2019accord", en: "to agree", es: "estar de acuerdo" }, ex: "Estou de acordo contigo." },
      { id: "ptp-fazer-sentido", term: "fazer sentido", m: "faz sentido", type: "courant", register: "courant", sens: "Avoir du sens, \xEAtre logique (calque de l'anglais, tr\xE8s courant).", eq: { fr: "avoir du sens", en: "to make sense", es: "tener sentido" }, ex: "Isso n\xE3o faz sentido nenhum." },
      { id: "ptp-dar-conta", term: "dar conta de", m: "dar conta", type: "expression", register: "courant", sens: "Venir \xE0 bout de, s'occuper de (aussi : se rendre compte).", eq: { fr: "venir \xE0 bout de", en: "to handle it", es: "dar abasto" }, ex: "N\xE3o consigo dar conta de tudo." },
      { id: "ptp-ter-a-ver", term: "ter a ver com", m: "nada a ver", type: "expression", register: "courant", sens: "Avoir un rapport avec.", eq: { fr: "avoir rapport \xE0", en: "to have to do with", es: "tener que ver con" }, ex: "Isso n\xE3o tem nada a ver comigo." },
      { id: "ptp-por-a-mesa", term: "p\xF4r a mesa", m: "por a mesa", type: "expression", register: "courant", sens: "Mettre la table.", eq: { fr: "mettre la table", en: "to set the table", es: "poner la mesa" }, ex: "Ajuda-me a p\xF4r a mesa." },
      { id: "ptp-levar-lixo", term: "levar o lixo", m: "o lixo", type: "courant", register: "courant", sens: "Sortir les poubelles.", eq: { fr: "sortir les poubelles", en: "to take out the bin", es: "sacar la basura" }, ex: "J\xE1 levaste o lixo?" },
      { id: "ptp-passar-a-ferro", term: "passar a ferro", m: "passar a ferro", type: "expression", register: "courant", sens: "Repasser le linge (et non \xAB passer le fer \xBB).", eq: { fr: "repasser", en: "to iron", es: "planchar" }, ex: "Detesto passar a ferro." },
      { id: "ptp-fazer-compras", term: "fazer as compras", m: "fazer as compras", type: "courant", register: "courant", sens: "Faire les courses.", eq: { fr: "faire les courses", en: "to do the shopping", es: "hacer la compra" }, ex: "Vou fazer as compras depois do trabalho." },
      { id: "ptp-estacionar", term: "estacionar", m: "estacionar", type: "courant", register: "courant", sens: "Se garer, stationner.", eq: { fr: "se garer", en: "to park", es: "aparcar" }, ex: "\xC9 imposs\xEDvel estacionar aqui." },
      { id: "ptp-multa", term: "a multa", m: "multa", type: "courant", register: "courant", sens: "L'amende.", eq: { fr: "l\u2019amende", en: "the fine", es: "la multa" }, ex: "Levei uma multa de tr\xE2nsito." },
      { id: "ptp-transito", term: "o tr\xE2nsito", m: "transito", type: "courant", register: "courant", sens: "La circulation (et non \xAB le transit \xBB).", eq: { fr: "la circulation", en: "the traffic", es: "el tr\xE1fico" }, ex: "Est\xE1 muito tr\xE2nsito na VCI." },
      { id: "ptp-buzinar", term: "buzinar", m: "buzin*", type: "courant", register: "courant", sens: "Klaxonner.", eq: { fr: "klaxonner", en: "to honk", es: "tocar el claxon" }, ex: "N\xE3o buzinem, \xE9 proibido." },
      { id: "ptp-greve", term: "a greve", m: "greve", type: "courant", register: "courant", sens: "La gr\xE8ve.", eq: { fr: "la gr\xE8ve", en: "the strike", es: "la huelga" }, ex: "Amanh\xE3 h\xE1 greve dos transportes." },
      { id: "ptp-obras", term: "as obras", m: "obras", type: "courant", register: "courant", sens: "Les travaux (et non \xAB les \u0153uvres \xBB).", eq: { fr: "les travaux", en: "the roadworks", es: "las obras" }, ex: "H\xE1 obras na minha rua h\xE1 meses." },
      { id: "ptp-esquina", term: "a esquina", m: "esquina", type: "courant", register: "courant", sens: "Le coin de rue.", eq: { fr: "le coin de rue", en: "the corner", es: "la esquina" }, ex: "O caf\xE9 \xE9 ali na esquina." },
      { id: "ptp-devagar", term: "devagar", m: "devagar", type: "courant", register: "courant", sens: "Doucement, lentement.", eq: { fr: "doucement", en: "slowly", es: "despacio" }, ex: "Fala devagar, por favor." },
      { id: "ptp-ja-volto", term: "j\xE1 volto", m: "ja volto", type: "courant", register: "courant", sens: "Je reviens tout de suite.", eq: { fr: "je reviens", en: "be right back", es: "ahora vuelvo" }, ex: "Espera a\xED, j\xE1 volto." },
      { id: "ptp-quanto-custa", term: "quanto custa?", m: "quanto custa", type: "courant", register: "courant", sens: "Combien \xE7a co\xFBte ?", eq: { fr: "combien \xE7a co\xFBte ?", en: "how much is it?", es: "\xBFcu\xE1nto cuesta?" }, ex: "Quanto custa o passe mensal?" }
    ];
  }
});

// app/js/data/es_plus.js
var es_plus_default;
var init_es_plus = __esm({
  "app/js/data/es_plus.js"() {
    es_plus_default = [
      { id: "esp-cuenta", term: "pedir la cuenta", m: "la cuenta", type: "courant", register: "courant", sens: "Demander l'addition (et non \xAB demander le compte \xBB).", eq: { fr: "demander l\u2019addition", en: "to ask for the bill", pt: "pedir a conta" }, ex: "Camarero, \xBFnos trae la cuenta, por favor?" },
      { id: "esp-propina", term: "la propina", m: "propina", type: "faux-ami", register: "courant", sens: "Le pourboire. Pi\xE8ge : au Portugal \xAB propina \xBB = frais de scolarit\xE9, au Br\xE9sil = pot-de-vin.", eq: { fr: "le pourboire", en: "the tip", pt: "a gorjeta" }, ex: "Dejamos dos euros de propina." },
      { id: "esp-bano", term: "el ba\xF1o", m: "el bano", type: "courant", register: "courant", sens: "Les toilettes (et non \xAB le bain \xBB).", eq: { fr: "les toilettes", en: "the toilet", pt: "a casa de banho" }, ex: "\xBFD\xF3nde est\xE1 el ba\xF1o?" },
      { id: "esp-coger", term: "coger el metro", m: "coger", type: "faux-ami", register: "familier", sens: "Prendre le m\xE9tro. Pi\xE8ge majeur : en Am\xE9rique latine \xAB coger \xBB est vulgaire (baiser) \u2014 l\xE0-bas on dit \xAB tomar \xBB.", eq: { fr: "prendre le m\xE9tro", en: "to take the metro", pt: "apanhar o metro" }, ex: "Cogemos el metro en Sol." },
      { id: "esp-hacer-compra", term: "hacer la compra", m: "hacer la compra", type: "courant", register: "courant", sens: "Faire les courses (au singulier, ce sont les courses du quotidien).", eq: { fr: "faire les courses", en: "to do the shopping", pt: "fazer as compras" }, ex: "Tengo que hacer la compra esta tarde." },
      { id: "esp-botas", term: "ponerse las botas", m: "las botas", type: "expression", register: "familier", sens: "Se r\xE9galer, en profiter \xE0 fond (manger ou s'amuser).", eq: { fr: "se r\xE9galer", en: "to have a feast", pt: "encher a pan\xE7a" }, ex: "En la boda nos pusimos las botas." },
      { id: "esp-tomar-pelo", term: "tomar el pelo", m: "tomando el pelo", type: "expression", register: "familier", sens: "Se moquer de quelqu'un, le faire marcher.", eq: { fr: "faire marcher quelqu\u2019un", en: "to pull someone\u2019s leg", pt: "gozar com algu\xE9m" }, ex: "\xBFMe est\xE1s tomando el pelo?" },
      { id: "esp-hecho-lio", term: "estar hecho un l\xEDo", m: "hecho un lio", type: "expression", register: "familier", sens: "\xCAtre embrouill\xE9, ne plus rien comprendre.", eq: { fr: "\xEAtre embrouill\xE9", en: "to be all confused", pt: "estar baralhado" }, ex: "Estoy hecho un l\xEDo con los papeles." },
      { id: "esp-pasarlo-bien", term: "pasarlo bien", m: "pasamos muy bien", type: "courant", register: "courant", sens: "S'amuser, passer un bon moment.", eq: { fr: "s\u2019amuser", en: "to have a good time", pt: "divertir-se" }, ex: "Lo pasamos muy bien en la playa." },
      { id: "esp-una-vuelta", term: "dar una vuelta", m: "una vuelta", type: "courant", register: "courant", sens: "Faire un tour, se balader.", eq: { fr: "faire un tour", en: "to go for a walk", pt: "dar uma volta" }, ex: "\xBFDamos una vuelta por el centro?" },
      { id: "esp-de-tapas", term: "ir de tapas", m: "de tapas", type: "courant", register: "courant", sens: "Aller manger des tapas en encha\xEEnant les bars.", eq: { fr: "aller manger des tapas", en: "to go for tapas", pt: "ir comer tapas" }, ex: "Esta noche vamos de tapas." },
      { id: "esp-sobremesa", term: "la sobremesa", m: "sobremesa", type: "courant", register: "courant", sens: "Le temps qu'on passe \xE0 table apr\xE8s le repas, \xE0 discuter.", eq: { fr: "le moment apr\xE8s le repas", en: "after-dinner chat", pt: "a conversa depois da refei\xE7\xE3o" }, ex: "La sobremesa dur\xF3 dos horas." },
      { id: "esp-de-repente", term: "de repente", m: "de repente", type: "faux-ami", register: "courant", sens: "Soudain, d'un coup (attention : ne veut pas dire \xAB de temps en temps \xBB).", eq: { fr: "soudain", en: "suddenly", pt: "de repente" }, ex: "De repente empez\xF3 a llover." },
      { id: "esp-a-lo-mejor", term: "a lo mejor", m: "a lo mejor", type: "courant", register: "courant", sens: "Peut-\xEAtre bien (et non \xAB au mieux \xBB).", eq: { fr: "peut-\xEAtre", en: "maybe", pt: "talvez" }, ex: "A lo mejor vengo ma\xF1ana." },
      { id: "esp-por-si-acaso", term: "por si acaso", m: "por si acaso", type: "courant", register: "courant", sens: "Au cas o\xF9, par pr\xE9caution.", eq: { fr: "au cas o\xF9", en: "just in case", pt: "por precau\xE7\xE3o" }, ex: "Lleva el paraguas por si acaso." },
      { id: "esp-en-seguida", term: "en seguida", m: "en seguida", type: "courant", register: "courant", sens: "Tout de suite (et non \xAB en suivant \xBB).", eq: { fr: "tout de suite", en: "right away", pt: "j\xE1 a seguir" }, ex: "Ahora mismo, en seguida voy." },
      { id: "esp-tener-razon", term: "tener raz\xF3n", m: "razon", type: "courant", register: "courant", sens: "Avoir raison.", eq: { fr: "avoir raison", en: "to be right", pt: "ter raz\xE3o" }, ex: "Tienes raz\xF3n, no hab\xEDa pensado en eso." },
      { id: "esp-ponerse-rojo", term: "ponerse rojo", m: "puso rojo", type: "courant", register: "courant", sens: "Rougir, devenir rouge (de honte ou de col\xE8re).", eq: { fr: "rougir", en: "to go red", pt: "ficar vermelho" }, ex: "Se puso rojo cuando le preguntaron." },
      { id: "esp-en-blanco", term: "quedarse en blanco", m: "en blanco", type: "expression", register: "courant", sens: "Avoir un trou de m\xE9moire, rester sans r\xE9ponse.", eq: { fr: "avoir un trou de m\xE9moire", en: "to draw a blank", pt: "ficar em branco" }, ex: "Me qued\xE9 en blanco en el examen." },
      { id: "esp-trozo-de-pan", term: "ser un trozo de pan", m: "trozo de pan", type: "expression", register: "familier", sens: "\xCAtre tr\xE8s gentil, avoir un c\u0153ur en or.", eq: { fr: "\xEAtre tr\xE8s gentil", en: "to be a sweetheart", pt: "ser um doce de pessoa" }, ex: "Mi vecino es un trozo de pan." },
      { id: "esp-regadera", term: "estar como una regadera", m: "regadera", type: "expression", register: "familier", sens: "\xCAtre cingl\xE9, avoir un grain.", eq: { fr: "\xEAtre cingl\xE9", en: "to be nuts", pt: "ser maluco" }, ex: "Ese hombre est\xE1 como una regadera." },
      { id: "esp-al-grano", term: "ir al grano", m: "al grano", type: "expression", register: "courant", sens: "Aller droit au but, sans d\xE9tour.", eq: { fr: "aller droit au but", en: "to get to the point", pt: "ir direto ao assunto" }, ex: "Vamos al grano, no tengo mucho tiempo." },
      { id: "esp-de-quicio", term: "sacar de quicio", m: "de quicio", type: "expression", register: "familier", sens: "Faire sortir quelqu'un de ses gonds.", eq: { fr: "faire sortir de ses gonds", en: "to drive someone up the wall", pt: "tirar do s\xE9rio" }, ex: "Ese ruido me saca de quicio." },
      { id: "esp-tomar-el-sol", term: "tomar el sol", m: "tomar el sol", type: "courant", register: "courant", sens: "Prendre le soleil, bronzer.", eq: { fr: "prendre le soleil", en: "to sunbathe", pt: "apanhar sol" }, ex: "Nos gusta tomar el sol en la playa." },
      { id: "esp-siesta", term: "hacer la siesta", m: "la siesta", type: "courant", register: "courant", sens: "Faire la sieste.", eq: { fr: "faire la sieste", en: "to take a nap", pt: "tirar uma sesta" }, ex: "Despu\xE9s de comer hago la siesta." },
      { id: "esp-de-moda", term: "estar de moda", m: "de moda", type: "courant", register: "courant", sens: "\xCAtre \xE0 la mode.", eq: { fr: "\xEAtre \xE0 la mode", en: "to be trendy", pt: "estar na moda" }, ex: "Ese bar est\xE1 muy de moda." },
      { id: "esp-segunda-mano", term: "de segunda mano", m: "segunda mano", type: "courant", register: "courant", sens: "D'occasion, d\xE9j\xE0 utilis\xE9.", eq: { fr: "d\u2019occasion", en: "second-hand", pt: "em segunda m\xE3o" }, ex: "Compr\xE9 el coche de segunda mano." },
      { id: "esp-ahorrar", term: "ahorrar", m: "ahorr*", type: "courant", register: "courant", sens: "\xC9conomiser, mettre de c\xF4t\xE9 (et non \xAB ahurir \xBB).", eq: { fr: "\xE9conomiser", en: "to save money", pt: "poupar" }, ex: "Intento ahorrar cada mes." },
      { id: "esp-gastar", term: "gastar", m: "gast*", type: "faux-ami", register: "courant", sens: "D\xE9penser (et non \xAB g\xE2ter \xBB).", eq: { fr: "d\xE9penser", en: "to spend", pt: "gastar" }, ex: "Gast\xE9 demasiado este fin de semana." },
      { id: "esp-prestamo", term: "el pr\xE9stamo", m: "prestamo", type: "courant", register: "courant", sens: "Le pr\xEAt bancaire (et non \xAB le pr\xEAt\xE9 \xBB).", eq: { fr: "le pr\xEAt bancaire", en: "the loan", pt: "o empr\xE9stimo" }, ex: "Pedimos un pr\xE9stamo al banco." },
      { id: "esp-nomina", term: "la n\xF3mina", m: "nomina", type: "courant", register: "courant", sens: "Le bulletin de paie, et le salaire vers\xE9.", eq: { fr: "le bulletin de paie", en: "the payslip", pt: "o recibo de vencimento" }, ex: "La n\xF3mina llega el d\xEDa 30." },
      { id: "esp-sueldo", term: "el sueldo", m: "sueldo", type: "courant", register: "courant", sens: "Le salaire.", eq: { fr: "le salaire", en: "the salary", pt: "o ordenado" }, ex: "Es un sueldo bajo para Madrid." },
      { id: "esp-jefe", term: "el jefe", m: "jefe", type: "courant", register: "courant", sens: "Le chef, le responsable.", eq: { fr: "le chef", en: "the boss", pt: "o chefe" }, ex: "Mi jefe me pidi\xF3 el informe." },
      { id: "esp-companero", term: "el compa\xF1ero", m: "companero", type: "courant", register: "courant", sens: "Le coll\xE8gue (ou le camarade).", eq: { fr: "le coll\xE8gue", en: "the colleague", pt: "o colega" }, ex: "Un compa\xF1ero de trabajo me ayud\xF3." },
      { id: "esp-plazo", term: "el plazo", m: "plazo", type: "courant", register: "courant", sens: "Le d\xE9lai (et non \xAB la place \xBB).", eq: { fr: "le d\xE9lai", en: "the deadline", pt: "o prazo" }, ex: "El plazo termina el viernes." },
      { id: "esp-papeleo", term: "el papeleo", m: "papeleo", type: "courant", register: "courant", sens: "La paperasse administrative.", eq: { fr: "la paperasse", en: "the paperwork", pt: "a papelada" }, ex: "Odio el papeleo del alquiler." },
      { id: "esp-cita-previa", term: "la cita previa", m: "cita previa", type: "courant", register: "courant", sens: "Le rendez-vous obligatoire (administration, m\xE9decin).", eq: { fr: "le rendez-vous pr\xE9alable", en: "the appointment", pt: "a marca\xE7\xE3o pr\xE9via" }, ex: "Necesitas cita previa para el m\xE9dico." },
      { id: "esp-empadronarse", term: "empadronarse", m: "empadron*", type: "courant", register: "courant", sens: "S'inscrire sur les registres de sa mairie (obligatoire en Espagne).", eq: { fr: "s\u2019inscrire \xE0 la mairie", en: "to register with the town hall", pt: "inscrever-se na junta de freguesia" }, ex: "Tienes que empadronarte en tu barrio." },
      { id: "esp-duele", term: "duele", m: "duele", type: "courant", register: "courant", sens: "\xC7a fait mal (douleur).", eq: { fr: "\xE7a fait mal", en: "it hurts", pt: "d\xF3i" }, ex: "Me duele la cabeza." },
      { id: "esp-quedamos", term: "quedamos", m: "quedamos", type: "courant", register: "courant", sens: "On se retrouve / on se voit (fixer un rendez-vous).", eq: { fr: "on se retrouve", en: "shall we meet up", pt: "combinamos" }, ex: "Quedamos a las ocho en el bar." }
    ];
  }
});

// app/js/nuances.js
function normalize(text) {
  let out = "";
  for (const ch of text.toLowerCase()) {
    if (ch === "\u2019" || ch === "\u2018" || ch === "\u02BC") out += "'";
    else out += ACCENTS[ch] || ch;
  }
  return out;
}
function patterns(entry) {
  const base = normalize(entry.m || entry.term);
  const set = /* @__PURE__ */ new Set([base]);
  const noArt = base.replace(ARTICLES, "");
  if (noArt && noArt !== base) set.add(noArt);
  for (const a of entry.alts || []) set.add(normalize(a));
  for (const p of [...set]) {
    if (/^[a-z']{5,}$/.test(p)) set.add(p.slice(0, -1) + "*");
  }
  return [...set].sort((a, b) => b.replace(/\*/g, "").length - a.replace(/\*/g, "").length);
}
function toRegex(pat) {
  const body = pat.replace(/[.*+?^${}()|[\]\\]/g, (c) => c === "*" ? "\0" : "\\" + c).split("\0").join("[a-z0-9']{0,14}");
  return new RegExp(`(?<![a-z0-9'])${body}(?![a-z0-9'])`, "g");
}
function findNuances(text, lang) {
  const list = BY_LANG[lang];
  if (!text || !list) return [];
  const hay = normalize(text);
  const hits = [];
  const taken = new Array(hay.length).fill(false);
  for (const entry of list) {
    for (const re of entry._pats) {
      re.lastIndex = 0;
      let m;
      while (m = re.exec(hay)) {
        const i = m.index;
        const end = i + m[0].length;
        if (!m[0].length) {
          re.lastIndex++;
          continue;
        }
        let clash = false;
        for (let k = i; k < end; k++) if (taken[k]) {
          clash = true;
          break;
        }
        if (clash) continue;
        for (let k = i; k < end; k++) taken[k] = true;
        hits.push({ entry, start: i, end, match: text.slice(i, end) });
      }
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}
var tag, NUANCES, LABELS, ACCENTS, ARTICLES, BY_LANG;
var init_nuances = __esm({
  "app/js/nuances.js"() {
    init_fr();
    init_en();
    init_pt();
    init_es();
    init_fr_plus();
    init_en_plus();
    init_pt_plus();
    init_es_plus();
    tag = (list, lang) => list.map((e) => ({ ...e, _lang: lang }));
    NUANCES = [...tag(fr_default, "fr"), ...tag(fr_plus_default, "fr"), ...tag(en_default, "en"), ...tag(en_plus_default, "en"), ...tag(pt_default, "pt"), ...tag(pt_plus_default, "pt"), ...tag(es_default, "es"), ...tag(es_plus_default, "es")];
    LABELS = { expression: "expression", argot: "argot", familier: "familier", "faux-ami": "faux ami", grammaire: "grammaire", vulgaire: "vulgaire", courant: "usage courant" };
    ACCENTS = { \u00E0: "a", \u00E1: "a", \u00E2: "a", \u00E3: "a", \u00E4: "a", \u00E5: "a", \u00E8: "e", \u00E9: "e", \u00EA: "e", \u00EB: "e", \u00EC: "i", \u00ED: "i", \u00EE: "i", \u00EF: "i", \u00F2: "o", \u00F3: "o", \u00F4: "o", \u00F5: "o", \u00F6: "o", \u00F9: "u", \u00FA: "u", \u00FB: "u", \u00FC: "u", \u00E7: "c", \u00F1: "n", \u00FD: "y", \u00FF: "y" };
    ARTICLES = /^(el|la|los|las|un|una|le|les|the|o|a|os|as|to)\s+/;
    BY_LANG = { fr: [...fr_default, ...fr_plus_default], en: [...en_default, ...en_plus_default], pt: [...pt_default, ...pt_plus_default], es: [...es_default, ...es_plus_default] };
    for (const lang of Object.keys(BY_LANG)) {
      BY_LANG[lang] = BY_LANG[lang].map((n) => ({ ...n, _lang: lang, _pats: patterns(n).map(toRegex) })).sort((a, b) => b._pats[0].source.length - a._pats[0].source.length);
    }
  }
});

// app/js/detect.js
function detectLang(text) {
  if (!text || !text.trim()) return null;
  const low = text.toLowerCase();
  const words = low.replace(/[.,!?;:«»"()¿¡]/g, " ").replace(/\s+/g, " ").trim().split(" ");
  const score = { fr: 0, en: 0, pt: 0, es: 0 };
  const counted = /* @__PURE__ */ new Set();
  for (const w of words) {
    if (counted.has(w)) continue;
    counted.add(w);
    for (const lang of Object.keys(STOP)) {
      if (STOP[lang].includes(w)) score[lang] += 1 / (WEIGHT[w] || 1);
    }
  }
  for (const lang of Object.keys(MARKS)) if (MARKS[lang].test(text)) score[lang] += 2.5;
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] < 1.4) return null;
  if (ranked[0][1] - ranked[1][1] < 0.6) return null;
  return ranked[0][0];
}
var STOP, MARKS, WEIGHT;
var init_detect = __esm({
  "app/js/detect.js"() {
    STOP = {
      fr: ["le", "la", "les", "des", "une", "un", "est", "pas", "que", "qui", "quoi", "pour", "dans", "avec", "je", "tu", "il", "elle", "on", "nous", "vous", "ils", "mais", "sur", "au", "aux", "ce", "cette", "mon", "ton", "son", "du", "de", "et", "en", "y", "\xE7a", "c\u2019est", "j'ai", "n'est", "tr\xE8s", "bien", "plus", "tout", "faire", "\xEAtre", "avoir", "oui", "non", "merci", "aujourd\u2019hui", "maintenant", "toujours", "jamais", "parce", "quand", "o\xF9", "aussi", "encore", "rien", "beaucoup", "peu", "\xE7a"],
      en: ["the", "is", "are", "and", "of", "to", "in", "you", "that", "it", "for", "on", "with", "this", "have", "not", "was", "be", "as", "at", "but", "they", "we", "my", "your", "do", "don't", "it's", "want", "can", "will", "from", "would", "should", "there", "their", "what", "when", "where", "because", "about", "just", "really", "still", "never", "always", "thanks", "please", "i", "am", "were", "been", "does", "did", "had", "has", "cannot", "could", "must", "might", "so", "if", "or", "up", "out", "off", "into", "than", "then", "them", "these", "those", "he", "she", "his", "her", "its", "our", "us", "me", "an", "no"],
      pt: ["n\xE3o", "uma", "um", "com", "para", "muito", "voc\xEA", "tamb\xE9m", "mas", "os", "as", "das", "do", "da", "dos", "que", "estou", "est\xE1", "est\xE1s", "sou", "ao", "pelo", "pela", "mais", "como", "quando", "onde", "isso", "isto", "aqui", "tem", "tenho", "vou", "bem", "obrigado", "obrigada", "por", "pois", "j\xE1", "ainda", "agora", "nunca", "sempre", "porque", "quem", "vamos", "quero", "posso", "h\xE1", "nada", "tudo", "e", "\xE9", "se", "nos", "me", "lhe", "mim", "si"],
      es: ["el", "los", "las", "una", "un", "con", "para", "muy", "usted", "tambi\xE9n", "pero", "es", "son", "de", "del", "que", "estoy", "est\xE1", "est\xE1s", "soy", "al", "m\xE1s", "como", "cuando", "donde", "esto", "eso", "aqu\xED", "tiene", "tengo", "voy", "bien", "gracias", "por", "yo", "mi", "vale", "igual", "luego", "hasta", "nos", "vamos", "quiero", "puedo", "hay", "nada", "todo", "porque", "ahora", "siempre", "nunca", "quien", "y", "o", "s\xED", "no", "me", "te", "le", "lo"]
    };
    MARKS = {
      pt: /[ãõ]|(nh|lh)|ções\b|ção\b/i,
      es: /[ñ¿¡]|ción\b|ñ/i,
      fr: /[àâèêëîïôûùüœ]|(qu'|c'est|j'ai|n'est)/i,
      en: /\b(th|wh)[a-z]+\b/i
    };
    WEIGHT = {};
    for (const lang of Object.keys(STOP)) for (const w of new Set(STOP[lang])) WEIGHT[w] = (WEIGHT[w] || 0) + 1;
  }
});

// app/js/autotest.js
var autotest_exports = {};
__export(autotest_exports, {
  run: () => run
});
async function run({ translate: translate2 }) {
  const report = { data: [], detect: [], engine: [], ok: true, ms: {} };
  const ids = /* @__PURE__ */ new Set();
  for (const n of NUANCES) {
    const problems = [];
    if (!n.id || ids.has(n.id)) problems.push("id manquant ou dupliqu\xE9");
    ids.add(n.id);
    if (!n.sens || n.sens.length < 12) problems.push("sens trop court");
    if (!n.eq) problems.push("\xE9quivalents manquants");
    else {
      const expected = LANGS.map((l) => l.code).filter((c) => c !== n._lang);
      for (const t of ["fr", "en", "pt", "es"]) {
        if (t !== n._lang && !n.eq[t]) problems.push("eq manquant : " + t);
      }
    }
    if (n.ex && !findNuances(n.ex, n._lang).some((h) => h.entry.id === n.id)) problems.push("exemple non reconnu");
    if (problems.length) report.data.push({ id: n.id, term: n.term, problems });
  }
  report.dataCount = NUANCES.length;
  for (const s of SAMPLES) {
    const got = detectLang(s.text);
    report.detect.push({ text: s.text.slice(0, 34), want: s.lang, got, ok: got === s.lang });
  }
  report.nuanceHit = findNuances("Je suis crev\xE9, j'ai boss\xE9 toute la nuit et \xE7a me saoule.", "fr").map((h) => h.entry.term);
  for (const t of TRANSLATIONS) {
    const t0 = performance.now();
    try {
      await translate2({ from: t.from, to: t.to, text: t.text });
      const cold = Math.round(performance.now() - t0);
      const r = await translate2({ from: t.from, to: t.to, text: t.text });
      const ok = t.mustInclude.test(r.text);
      report.engine.push({ pair: `${t.from}>${t.to}`, out: r.text, cold, ms: r.ms, ok });
      if (!ok) report.ok = false;
    } catch (e) {
      report.engine.push({ pair: `${t.from}>${t.to}`, error: String(e).slice(0, 120), ok: false });
      report.ok = false;
    }
    report.ms[`${t.from}>${t.to}`] = Math.round(performance.now() - t0);
  }
  report.ok = report.ok && !report.data.length && report.detect.every((d) => d.ok);
  return report;
}
var SAMPLES, TRANSLATIONS;
var init_autotest = __esm({
  "app/js/autotest.js"() {
    init_nuances();
    init_engine();
    init_detect();
    SAMPLES = [
      { text: "Bonjour, je voudrais un caf\xE9 et un croissant.", lang: "fr" },
      { text: "I'm knackered, I can't be bothered tonight.", lang: "en" },
      { text: "N\xE3o me apetece sair hoje, estou estoirado.", lang: "pt" },
      { text: "Me da igual, vale, nos vemos a las ocho.", lang: "es" }
    ];
    TRANSLATIONS = [
      { from: "fr", to: "en", text: "Je suis arriv\xE9 \xE0 Porto hier soir.", mustInclude: /porto/i },
      { from: "en", to: "fr", text: "The meeting starts at nine.", mustInclude: /(neuf|9)/i },
      { from: "fr", to: "es", text: "O\xF9 est la gare, s\u2019il vous pla\xEEt ?", mustInclude: /(estaci|dónde|donde)/i },
      { from: "pt", to: "en", text: "Preciso de ajuda com isto.", mustInclude: /help|assist|need/i }
    ];
  }
});

// app/js/main.js
init_engine();
init_nuances();
init_detect();

// app/js/ai.js
var MODEL = "gemini-3.8-flash";
var NAMES = { fr: "fran\xE7ais", en: "anglais", pt: "portugais", es: "espagnol" };
function prompt(from, to, hints) {
  const lignes = [
    `Tu es traducteur professionnel. Traduis le texte du ${NAMES[from]} vers le ${NAMES[to]}.`,
    "R\xE8gles : sens exact ; registre et ton conserv\xE9s (familier reste familier) ;",
    "jamais de traduction mot \xE0 mot d\u2019une expression idiomatique \u2014 emploie l\u2019\xE9quivalent naturel ;",
    "ponctuation et retours \xE0 la ligne conserv\xE9s ; aucun commentaire, aucune guillemet autour du r\xE9sultat."
  ];
  if (hints && hints.length) {
    lignes.push("Expressions rep\xE9r\xE9es dans le texte, avec leur \xE9quivalent valid\xE9 \xE0 employer :");
    for (const h of hints) lignes.push(`- \xAB ${h.term} \xBB \u2192 \xAB ${h.eq} \xBB`);
  }
  return lignes.join("\n");
}
async function aiTranslate({ text, from, to, key, hints = [], timeout = 45e3 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(key)}`;
  const body = {
    systemInstruction: { parts: [{ text: prompt(from, to, hints) }] },
    contents: [{ role: "user", parts: [{ text }] }],
    generationConfig: { temperature: 0.1, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } }
  };
  const ctrl = new AbortController();
  const timer2 = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts || [];
    const out = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
    if (!out) throw new Error("r\xE9ponse vide");
    return out;
  } finally {
    clearTimeout(timer2);
  }
}

// app/js/store.js
var KEY = "motjuste.v1";
var DEFAULT = { srcLang: "fr", tgtLang: "en", auto: true, rules: [], history: [], ai: { on: false, key: "" } };
function load() {
  try {
    return { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch (e) {
    return { ...DEFAULT };
  }
}
function save(state2) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...state2, history: (state2.history || []).slice(0, 40) }));
  } catch (e) {
  }
}
function addHistory(state2, from, to, src, out) {
  if (!src.trim() || !out.trim()) return;
  const h = state2.history || [];
  if (h[0] && h[0].src === src && h[0].to === to) return;
  h.unshift({ from, to, src: src.slice(0, 400), out: out.slice(0, 400), at: Date.now() });
  state2.history = h.slice(0, 40);
}
function tmFind(state2, from, to, src) {
  const key = src.trim();
  if (!key) return null;
  const hit = (state2.tm || []).find((e) => e.from === from && e.to === to && e.src === key);
  return hit ? hit.tgt : null;
}
function tmAdd(state2, from, to, src, tgt) {
  const key = src.trim();
  if (!key || !tgt.trim()) return;
  const tm = (state2.tm || []).filter((e) => !(e.from === from && e.to === to && e.src === key));
  tm.unshift({ from, to, src: key, tgt: tgt.trim(), at: Date.now() });
  state2.tm = tm.slice(0, 300);
}
function tmDel(state2, at) {
  state2.tm = (state2.tm || []).filter((e) => e.at !== at);
}
function applyRules(rules, from, to, text) {
  let out = text;
  for (const r of rules || []) {
    if (r.from !== from || r.to !== to || !r.wrong) continue;
    try {
      out = out.replace(new RegExp(r.wrong.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), r.right);
    } catch (e) {
    }
  }
  return out;
}

// app/js/main.js
var $ = (id) => document.getElementById(id);
var el = {
  src: $("src"),
  out: $("out"),
  srcMeta: $("src-meta"),
  latency: $("latency"),
  langsSrc: $("langs-src"),
  langsTgt: $("langs-tgt"),
  swap: $("btn-swap"),
  clear: $("btn-clear"),
  copy: $("btn-copy"),
  speak: $("btn-speak"),
  mic: $("btn-mic"),
  status: $("btn-status"),
  statusDot: $("status-dot"),
  statusText: $("status-text"),
  nuances: $("nuances"),
  nuancesList: $("nuances-list"),
  nuancesSub: $("nuances-sub"),
  alerts: $("alerts"),
  panel: $("panel"),
  panelClose: $("panel-close"),
  settings: $("btn-settings"),
  pairGrid: $("pair-grid"),
  cacheInfo: $("cache-info"),
  prepare: $("btn-prepare"),
  dlBar: $("dl-bar"),
  dlFill: $("dl-fill"),
  dlLabel: $("dl-label"),
  rules: $("rules"),
  ruleWrong: $("rule-wrong"),
  ruleRight: $("rule-right"),
  ruleAdd: $("rule-add"),
  toast: $("toast"),
  remember: $("btn-remember"),
  tms: $("tms"),
  aiOn: $("ai-on"),
  aiKey: $("ai-key"),
  aiState: $("ai-state"),
  modeBadge: $("mode-badge")
};
var state = load();
var SPEECH_LANG = { fr: "fr-FR", en: "en-GB", pt: "pt-PT", es: "es-ES" };
var PLACEHOLDER = '<span class="placeholder">La traduction appara\xEEt ici, instantan\xE9ment.</span>';
var token = 0;
var engineOut = "";
var lastSrc = "";
var timer = null;
var warmStarted = false;
function renderLangs() {
  for (const [target, current] of [["srcLang", el.langsSrc], ["tgtLang", el.langsTgt]]) {
    current.innerHTML = "";
    for (const lang of LANGS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "lang";
      b.textContent = lang.short;
      b.title = lang.name;
      b.setAttribute("aria-pressed", String(state[target] === lang.code));
      b.onclick = () => {
        if (state[target] === lang.code) return;
        state[target] = lang.code;
        if (state.srcLang === state.tgtLang) {
          const other = LANGS.find((l) => l.code !== lang.code).code;
          if (target === "srcLang") state.tgtLang = other;
          else state.srcLang = other;
        }
        state.auto = false;
        persist();
        renderLangs();
        refreshStatus();
        schedule(0);
      };
      current.appendChild(b);
    }
  }
}
function persist() {
  save({ ...state, history: state.history || [] });
}
function setStatus(kind, text) {
  el.status.dataset.state = kind;
  el.statusText.textContent = text;
}
async function refreshStatus() {
  if (!("caches" in window)) {
    setStatus("ready", "Pr\xEAt");
    return;
  }
  const ok = await hasCurrentPair();
  if (!ok) {
    setStatus("setup", cacheFailed() ? "Stockage refus\xE9" : "Pr\xE9parer hors ligne");
    return;
  }
  setStatus(navigator.onLine ? "ready" : "offline", navigator.onLine ? "Hors ligne pr\xEAt" : "Hors ligne");
}
async function hasCurrentPair() {
  const pairs = await cachedPairs();
  if (needsPivot(state.srcLang, state.tgtLang)) {
    return pairs.has(`${state.srcLang}-en`) && pairs.has(`en-${state.tgtLang}`);
  }
  return pairs.has(`${state.srcLang}-${state.tgtLang}`);
}
function splitSentences(text) {
  const parts = text.match(/[^.!?…\n]+[.!?…]*\s*/g);
  return (parts || [text]).map((s) => s.trim()).filter(Boolean);
}
function schedule(delay = 220) {
  clearTimeout(timer);
  timer = setTimeout(runTranslate, delay);
}
async function runTranslate() {
  const text = el.src.value.trim();
  const my = ++token;
  renderNuances(text);
  if (!text) {
    el.out.innerHTML = PLACEHOLDER;
    el.latency.textContent = "";
    refreshStatus();
    return;
  }
  if (state.srcLang === state.tgtLang) {
    el.out.textContent = text;
    return;
  }
  const memo = tmFind(state, state.srcLang, state.tgtLang, text);
  if (memo) {
    el.out.textContent = memo;
    engineOut = memo;
    el.latency.textContent = "0 ms \xB7 m\xE9moire";
    renderAlerts(findNuances(text, state.srcLang), memo);
    if (!el.panel.hidden) openPanel();
    return;
  }
  if (state.ai && state.ai.on && state.ai.key && navigator.onLine) {
    const hits = findNuances(text, state.srcLang);
    const hints = hits.filter((h) => h.entry.eq && h.entry.eq[state.tgtLang]).slice(0, 8).map((h) => ({ term: h.match, eq: h.entry.eq[state.tgtLang] }));
    setStatus("busy", "Traduction soign\xE9e\u2026");
    const t0 = performance.now();
    try {
      const out = await aiTranslate({ text, from: state.srcLang, to: state.tgtLang, key: state.ai.key, hints });
      if (my !== token) return;
      const final = applyRules(state.rules, state.srcLang, state.tgtLang, out);
      el.out.textContent = final;
      engineOut = final;
      el.latency.textContent = `${Math.round(performance.now() - t0)} ms \xB7 IA en ligne`;
      renderAlerts(hits, final);
      addHistory(state, state.srcLang, state.tgtLang, text, final);
      persist();
      refreshStatus();
      if (!el.panel.hidden) openPanel();
      return;
    } catch (e) {
      if (my !== token) return;
      toast("IA indisponible \u2014 traduction locale");
      console.warn("IA KO", e);
    }
  }
  const sentences = splitSentences(text);
  el.out.innerHTML = "";
  const spans = sentences.map(() => {
    const s = document.createElement("span");
    s.className = "sentence pending";
    s.textContent = "\u2026";
    el.out.appendChild(s);
    return s;
  });
  setStatus("busy", "Traduction\u2026");
  let total = 0;
  try {
    for (let i = 0; i < sentences.length; i++) {
      const r = await translate({
        from: state.srcLang,
        to: state.tgtLang,
        text: sentences[i],
        onProgress: (loaded, size) => setStatus("busy", `Mod\xE8le ${Math.round(loaded / size * 100)} %`),
        onStage: () => setStatus("busy", "Traduction\u2026")
      });
      if (my !== token) return;
      spans[i].classList.remove("pending");
      spans[i].textContent = applyRules(state.rules, state.srcLang, state.tgtLang, r.text);
      total += r.ms;
      refreshStatus();
    }
    renderAlerts(lastHits, el.out.textContent);
    el.latency.textContent = `${total} ms \xB7 100 % local${needsPivot(state.srcLang, state.tgtLang) ? " \xB7 via anglais" : ""}`;
    engineOut = el.out.textContent;
    lastSrc = text;
    el.remember.hidden = true;
    addHistory(state, state.srcLang, state.tgtLang, text, el.out.textContent);
    persist();
    refreshStatus();
    setTimeout(refreshStatus, 900);
    if (!el.panel.hidden) openPanel();
    if (!warmStarted) {
      warmStarted = true;
    }
  } catch (e) {
    if (my !== token) return;
    const msg = String(e && e.message ? e.message : e);
    const reseau = /fetch|network|Failed|offline|abort/i.test(msg);
    el.out.innerHTML = `<span class="placeholder">${reseau ? `Impossible de charger le moteur ${state.srcLang.toUpperCase()} \u2192 ${state.tgtLang.toUpperCase()} : pas de r\xE9seau. Le mod\xE8le se t\xE9l\xE9charge une seule fois, quand tu es connect\xE9.` : `Le moteur ${state.srcLang.toUpperCase()} \u2192 ${state.tgtLang.toUpperCase()} n'a pas pu d\xE9marrer. R\xE9essaie, ou ouvre les r\xE9glages pour le t\xE9l\xE9charger.`}</span>`;
    el.latency.textContent = "";
    setStatus("setup", reseau ? "Hors ligne, mod\xE8le absent" : "Mod\xE8le \xE0 pr\xE9parer");
    console.error(e);
  }
}
var lastHits = [];
var MOTS_VIDES = /* @__PURE__ */ new Set(["the", "and", "for", "with", "that", "this", "you", "your", "out", "but", "not", "are", "was", "have", "to", "be", "of", "in", "on", "it", "is", "a", "an", "de", "la", "el", "le", "les", "des", "une", "que", "qui", "pour", "dans", "avec", "est", "pas", "com", "uma", "para", "muito", "los", "las", "una", "con", "por", "pero", "muy", "del", "al", "y", "e", "o", "se", "sur", "au", "du", "mais", "plus", "tout", "son", "sa", "ses"]);
function sansAccent(s) {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9' ]/g, " ").replace(/\s+/g, " ").trim();
}
function dejaRendu(eq, sortie) {
  if (!sortie) return false;
  const o = ` ${sansAccent(sortie)} `;
  const mots = sansAccent(eq).split(" ").filter((w) => w.length > 2 && !MOTS_VIDES.has(w));
  if (!mots.length) return o.includes(` ${sansAccent(eq)} `);
  const trouves = mots.filter((w) => o.includes(` ${w} `) || o.includes(` ${w}s `) || o.includes(` ${w}es `)).length;
  return trouves / mots.length >= 0.6;
}
function renderAlerts(hits, sortie) {
  const utiles = (hits || []).filter((h) => h.entry.eq && h.entry.eq[state.tgtLang] && !dejaRendu(h.entry.eq[state.tgtLang], sortie));
  if (!utiles.length) {
    el.alerts.hidden = true;
    el.alerts.innerHTML = "";
    return;
  }
  el.alerts.hidden = false;
  el.alerts.innerHTML = '<span class="alerts-label">\xC0 corriger</span>' + utiles.map((h) => `<button class="alert-chip" type="button" data-copy="${esc(h.entry.eq[state.tgtLang])}" title="copier"><b>${esc(h.match)}</b> ${esc(h.entry.eq[state.tgtLang])}</button>`).join("");
}
function renderNuances(text) {
  const hits = findNuances(text, state.srcLang);
  lastHits = hits;
  renderAlerts(hits, el.out.textContent);
  if (!hits.length) {
    el.nuances.hidden = true;
    el.nuancesList.innerHTML = "";
    el.alerts.hidden = true;
    el.alerts.innerHTML = "";
    return;
  }
  el.nuances.hidden = false;
  renderAlerts(hits);
  el.nuancesSub.textContent = `${hits.length} ${hits.length > 1 ? "expressions rep\xE9r\xE9es" : "expression rep\xE9r\xE9e"} \xB7 \xE9quivalents naturels dans chaque langue`;
  const targets = LANGS.map((l) => l.code).filter((c) => c !== state.srcLang);
  targets.sort((a, b) => a === state.tgtLang ? -1 : b === state.tgtLang ? 1 : 0);
  el.nuancesList.innerHTML = "";
  hits.slice(0, 12).forEach((hit, i) => {
    const e = hit.entry;
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.type = e.type;
    const rows = targets.filter((t) => e.eq && e.eq[t]).map((t) => `<button class="eq-row${t === state.tgtLang ? " target" : ""}" data-copy="${esc(e.eq[t])}" title="copier"><span class="eq-lang">${t.toUpperCase()}</span><span class="eq-txt">${esc(e.eq[t])}</span></button>`).join("");
    const badges = [`<span class="badge accent">${esc(LABELS[e.type] || e.type)}</span>`];
    if (e.register && e.register !== e.type) badges.push(`<span class="badge">${esc(e.register)}</span>`);
    card.innerHTML = `
      <span class="card-index">${String(i + 1).padStart(2, "0")}</span>
      <h3 class="card-term">${esc(hit.match)}</h3>
      <div class="badges">${badges.join("")}</div>
      <p class="card-sens">${esc(e.sens)}</p>
      <div class="eq">${rows}</div>
      ${e.ex ? `<p class="card-ex">\xAB ${esc(e.ex)} \xBB</p>` : ""}`;
    el.nuancesList.appendChild(card);
  });
}
document.addEventListener("click", async (ev) => {
  const chip = ev.target.closest(".alert-chip");
  if (!chip) return;
  try {
    await navigator.clipboard.writeText(chip.dataset.copy || "");
    toast("\xC9quivalent copi\xE9");
  } catch (e) {
    toast("Copie impossible");
  }
});
el.nuancesList.addEventListener("click", async (ev) => {
  const btn = ev.target.closest(".eq-row");
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(btn.dataset.copy || "");
    toast("\xC9quivalent copi\xE9");
  } catch (e) {
    toast("Copie impossible");
  }
});
var esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
el.out.addEventListener("input", () => {
  const changed = el.out.textContent.trim() !== engineOut.trim();
  el.remember.hidden = !changed;
  el.out.classList.toggle("edited", changed);
});
el.remember.addEventListener("click", () => {
  const tgt = el.out.textContent.trim();
  if (!tgt || !lastSrc) return;
  tmAdd(state, state.srcLang, state.tgtLang, lastSrc, tgt);
  persist();
  engineOut = tgt;
  el.remember.hidden = true;
  el.out.classList.remove("edited");
  toast("Correction enregistr\xE9e \u2014 elle reviendra telle quelle");
  renderTm();
});
function renderAi() {
  const ai = state.ai || { on: false, key: "" };
  el.aiOn.checked = !!ai.on;
  if (!el.aiKey.value) el.aiKey.value = ai.key || "";
  el.aiState.textContent = ai.key ? ai.on ? "Actif : les phrases passent par Gemini quand tu es en ligne." : "Cl\xE9 enregistr\xE9e, mode d\xE9sactiv\xE9." : "Cl\xE9 non enregistr\xE9e.";
  el.modeBadge.hidden = !(ai.on && ai.key && navigator.onLine);
}
el.aiOn.addEventListener("change", () => {
  state.ai = { ...state.ai || {}, on: el.aiOn.checked };
  persist();
  renderAi();
  schedule(0);
});
el.aiKey.addEventListener("change", () => {
  state.ai = { ...state.ai || {}, key: el.aiKey.value.trim() };
  persist();
  renderAi();
  schedule(0);
});
function renderTm() {
  if (!el.tms) return;
  const list = state.tm || [];
  el.tms.innerHTML = list.length ? "" : '<li class="hint" style="padding:10px 0">Aucune phrase en m\xE9moire pour l\u2019instant.</li>';
  for (const e of list.slice(0, 40)) {
    const li = document.createElement("li");
    li.innerHTML = `<span><b>${esc(e.src.slice(0, 70))}</b><br><span class="hint">${esc(e.tgt.slice(0, 80))}</span></span><button type="button" class="x" data-at="${e.at}" aria-label="supprimer">\xD7</button>`;
    el.tms.appendChild(li);
  }
}
el.tms.addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-at]");
  if (!b) return;
  tmDel(state, Number(b.dataset.at));
  persist();
  renderTm();
});
async function openPanel() {
  el.panel.hidden = false;
  await renderPairs();
  renderRules();
  renderTm();
  renderAi();
  const c = await cachedBytes();
  el.cacheInfo.textContent = c.files ? `${c.files} fichiers de mod\xE8les en cache \xB7 ${c.mo} Mo stock\xE9s sur cet appareil.` : "Aucun mod\xE8le stock\xE9 pour l\u2019instant.";
}
async function renderPairs() {
  const pairs = await cachedPairs();
  el.pairGrid.innerHTML = "";
  for (const [pair, size] of Object.entries(PAIR_SIZES)) {
    const [from, to] = pair.split("-");
    const div = document.createElement("div");
    div.className = "pair";
    div.dataset.pair = pair;
    const cached = pairs.has(pair);
    div.dataset.state = cached ? "cached" : "missing";
    div.innerHTML = `<span>${from.toUpperCase()} \u2192 ${to.toUpperCase()}</span><span class="tick">${cached ? `${size} Mo \u2713` : `${size} Mo`}</span>`;
    el.pairGrid.appendChild(div);
  }
}
function renderRules() {
  el.rules.innerHTML = "";
  for (const [i, r] of (state.rules || []).entries()) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${esc(r.wrong)}</span><span class="arrow">\u2192</span><span class="right">${esc(r.right)}</span><button type="button" aria-label="Supprimer">\u2715</button>`;
    li.querySelector("button").onclick = () => {
      state.rules.splice(i, 1);
      persist();
      renderRules();
      schedule(0);
    };
    el.rules.appendChild(li);
  }
}
async function prepareAll() {
  el.prepare.disabled = true;
  el.dlBar.hidden = false;
  const pairs = await cachedPairs();
  const todo = Object.keys(PAIR_SIZES).filter((p) => !pairs.has(p));
  let done = 0;
  for (const pair of todo) {
    const [from, to] = pair.split("-");
    const cell = el.pairGrid.querySelector(`[data-pair="${pair}"]`);
    if (cell) cell.dataset.state = "loading";
    el.dlLabel.textContent = `T\xE9l\xE9chargement ${from.toUpperCase()} \u2192 ${to.toUpperCase()} (${done + 1}/${todo.length})`;
    try {
      await translate({
        from,
        to,
        text: "Bonjour.",
        onProgress: (loaded, size) => {
          const pct = Math.round(loaded / size * 100);
          el.dlFill.style.width = `${pct}%`;
          el.dlLabel.textContent = `${from.toUpperCase()} \u2192 ${to.toUpperCase()} \xB7 ${pct} %`;
        }
      });
    } catch (e) {
      console.error(e);
    }
    done++;
    el.dlFill.style.width = "100%";
    await renderPairs();
  }
  el.dlLabel.textContent = todo.length ? "Tous les mod\xE8les sont pr\xEAts : l\u2019app fonctionne sans r\xE9seau." : "Tout \xE9tait d\xE9j\xE0 pr\xEAt.";
  el.prepare.disabled = false;
  await openPanel();
  refreshStatus();
}
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.toast.hidden = true;
  }, 1800);
}
async function warm() {
  if (warmStarted) return;
  if (!await hasCurrentPair()) return;
  warmStarted = true;
  try {
    await translate({ from: state.srcLang, to: state.tgtLang, text: "Bonjour." });
  } catch (e) {
    warmStarted = false;
  }
}
el.src.addEventListener("input", () => {
  const text = el.src.value;
  el.srcMeta.textContent = `${text.length} caract\xE8re${text.length > 1 ? "s" : ""}`;
  if (state.auto) {
    const guess = detectLang(text);
    if (guess && guess !== state.srcLang && guess !== state.tgtLang) {
      state.srcLang = guess;
      renderLangs();
      persist();
    } else if (guess && guess === state.tgtLang) {
      const prev = state.srcLang;
      state.srcLang = guess;
      state.tgtLang = prev;
      renderLangs();
      persist();
    }
  }
  el.clear.disabled = !text;
  schedule();
});
el.swap.onclick = () => {
  const { srcLang, tgtLang } = state;
  state.srcLang = tgtLang;
  state.tgtLang = srcLang;
  state.auto = false;
  const oldOut = el.out.textContent.startsWith("La traduction") ? "" : el.out.textContent;
  const oldSrc = el.src.value;
  el.src.value = oldOut || oldSrc;
  el.srcMeta.textContent = `${el.src.value.length} caract\xE8re${el.src.value.length > 1 ? "s" : ""}`;
  persist();
  renderLangs();
  refreshStatus();
  schedule(0);
};
el.clear.onclick = () => {
  el.src.value = "";
  el.srcMeta.textContent = "0 caract\xE8re";
  el.out.innerHTML = PLACEHOLDER;
  el.latency.textContent = "";
  el.nuances.hidden = true;
  el.clear.disabled = true;
  renderNuances("");
  el.src.focus();
  refreshStatus();
};
el.copy.onclick = async () => {
  const txt = el.out.textContent.trim();
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    toast("Traduction copi\xE9e");
  } catch (e) {
    toast("Copie impossible");
  }
};
el.speak.onclick = () => {
  const txt = el.out.textContent.trim();
  if (!txt || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(txt);
  u.lang = SPEECH_LANG[state.tgtLang] || "fr-FR";
  const voices = speechSynthesis.getVoices();
  const match = voices.find((v) => v.lang.replace("_", "-").toLowerCase().startsWith(u.lang.slice(0, 2).toLowerCase()));
  if (match) u.voice = match;
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
};
el.mic.onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const rec = new SR();
  rec.lang = SPEECH_LANG[state.srcLang] || "fr-FR";
  rec.interimResults = false;
  rec.onresult = (ev) => {
    const txt = ev.results[0][0].transcript;
    el.src.value = (el.src.value ? el.src.value + " " : "") + txt;
    el.src.dispatchEvent(new Event("input"));
  };
  rec.onerror = () => toast("Dict\xE9e indisponible (connexion requise par le navigateur)");
  rec.start();
  toast("Parle maintenant\u2026");
};
el.settings.onclick = openPanel;
el.panelClose.onclick = () => {
  el.panel.hidden = true;
};
el.panel.addEventListener("click", (e) => {
  if (e.target === el.panel) el.panel.hidden = true;
});
el.status.onclick = () => {
  if (!el.panel.hidden) el.panel.hidden = true;
  else openPanel();
};
el.prepare.onclick = prepareAll;
el.ruleAdd.onclick = () => {
  const wrong = el.ruleWrong.value.trim();
  const right = el.ruleRight.value.trim();
  if (!wrong || !right) return;
  state.rules = [...state.rules || [], { from: state.srcLang, to: state.tgtLang, wrong, right }];
  el.ruleWrong.value = "";
  el.ruleRight.value = "";
  persist();
  renderRules();
  schedule(0);
  toast("Correction enregistr\xE9e");
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") el.panel.hidden = true;
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") schedule(0);
});
window.addEventListener("online", refreshStatus);
window.addEventListener("offline", refreshStatus);
if (window.SpeechRecognition || window.webkitSpeechRecognition) el.mic.hidden = false;
el.clear.disabled = !el.src.value;
el.srcMeta.textContent = `${el.src.value.length} caract\xE8re${el.src.value.length > 1 ? "s" : ""}`;
renderLangs();
renderRules();
renderAi();
refreshStatus();
renderNuances("");
if ("requestIdleCallback" in window) requestIdleCallback(warm, { timeout: 2500 });
else setTimeout(warm, 1200);
var qs = new URLSearchParams(location.search);
if (qs.get("from") && LANGS[qs.get("from")]) state.srcLang = qs.get("from");
if (qs.get("to") && LANGS[qs.get("to")]) state.tgtLang = qs.get("to");
if (qs.get("panel")) openPanel();
if (!qs.get("from") && qs.get("q")) {
  const guess = detectLang(qs.get("q"));
  if (guess && guess !== state.tgtLang) state.srcLang = guess;
}
if (qs.get("q")) {
  el.src.value = qs.get("q");
  el.clear.disabled = false;
  el.srcMeta.textContent = `${el.src.value.length} caract\xE8re${el.src.value.length > 1 ? "s" : ""}`;
  renderLangs();
  renderNuances(el.src.value);
  runTranslate();
}
if (location.search.includes("autotest")) {
  Promise.resolve().then(() => (init_autotest(), autotest_exports)).then((m) => m.run({ el, state, translate, findNuances, detectLang })).then((r) => {
    window.__AUTOTEST__ = r;
  });
}
