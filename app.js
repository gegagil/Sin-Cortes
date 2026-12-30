'use strict';
/* Sin Cortes: reproductor de música propio. Sin anuncios, sin cuentas, sin red.
   Las canciones se guardan en IndexedDB de este dispositivo; sw.js guarda la app para abrirla sin Internet;
   Media Session pone los controles en la pantalla de bloqueo. */
(() => {
  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const LS_KEY = 'sincortes:v1';
  const AUDIO_EXT = /\.(mp3|m4a|aac|flac|ogg|oga|opus|wav|weba)$/i;
  const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', weba: 'audio/webm' };

  const state = {
    tracks: [],        // metadatos, en el orden en que se agregaron
    queue: [],         // ids en el orden en que suenan
    currentId: null,
    shuffle: false,
    repeat: 'off',     // off | all | one
    query: '',
    demo: false,       // true mientras solo hay pistas de ejemplo
    offlineReady: false,
  };

  /* ------------------------------------------------------------------ almacenamiento */
  const store = {
    db: null,
    mem: { tracks: new Map(), audio: new Map(), covers: new Map() },
    open() {
      return new Promise((resolve) => {
        let req;
        try { req = indexedDB.open('sincortes', 1); } catch (e) { return resolve(false); }
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore('tracks', { keyPath: 'id' });
          db.createObjectStore('audio');
          db.createObjectStore('covers');
        };
        req.onsuccess = () => { this.db = req.result; resolve(true); };
        req.onerror = () => resolve(false);
        req.onblocked = () => resolve(false);
      });
    },
    tx(names, mode, work) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(names, mode);
        let out;
        tx.oncomplete = () => resolve(out);
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('No se pudo guardar'));
        out = work(tx);
      });
    },
    get(name, key) {
      return new Promise((resolve, reject) => {
        const req = this.db.transaction(name).objectStore(name).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },
    async allTracks() {
      if (!this.db) return [...this.mem.tracks.values()];
      return new Promise((resolve, reject) => {
        const req = this.db.transaction('tracks').objectStore('tracks').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    },
    async add(meta, audioBlob, coverBlob) {
      if (!this.db) {
        this.mem.tracks.set(meta.id, meta);
        this.mem.audio.set(meta.id, audioBlob);
        if (coverBlob) this.mem.covers.set(meta.id, coverBlob);
        return;
      }
      await this.tx(['tracks', 'audio', 'covers'], 'readwrite', (tx) => {
        tx.objectStore('tracks').put(meta);
        tx.objectStore('audio').put(audioBlob, meta.id);
        if (coverBlob) tx.objectStore('covers').put(coverBlob, meta.id);
      });
    },
    audio(id) { return this.db ? this.get('audio', id) : Promise.resolve(this.mem.audio.get(id)); },
    cover(id) { return this.db ? this.get('covers', id) : Promise.resolve(this.mem.covers.get(id)); },
    async remove(id) {
      if (!this.db) { for (const m of Object.values(this.mem)) m.delete(id); return; }
      await this.tx(['tracks', 'audio', 'covers'], 'readwrite', (tx) => {
        for (const n of ['tracks', 'audio', 'covers']) tx.objectStore(n).delete(id);
      });
    },
  };

  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; }
  }
  function savePrefs() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        shuffle: state.shuffle,
        repeat: state.repeat,
        lastId: state.demo ? null : state.currentId,
        lastPos: Math.floor(audio.currentTime || 0),
      }));
    } catch (e) { /* sin almacenamiento: se pierde solo la posición */ }
  }

  /* ------------------------------------------------------------------ utilidades */
  const fmtTime = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  const fmtTotal = (s) => {
    const min = Math.max(1, Math.round(s / 60));
    return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
  };
  const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  const fold = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const trackById = (id) => state.tracks.find((t) => t.id === id);
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `t${Date.now()}${Math.random().toString(16).slice(2)}`);

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function rng(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ------------------------------------------------------------------ etiquetas ID3 (MP3) */
  const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

  function decodeText(bytes, enc) {
    let label = 'iso-8859-1';
    if (enc === 1) {
      if (bytes[0] === 0xfe && bytes[1] === 0xff) { label = 'utf-16be'; bytes = bytes.subarray(2); }
      else { label = 'utf-16le'; if (bytes[0] === 0xff && bytes[1] === 0xfe) bytes = bytes.subarray(2); }
    } else if (enc === 2) label = 'utf-16be';
    else if (enc === 3) label = 'utf-8';
    try {
      return new TextDecoder(label).decode(bytes).split('\u0000').map((s) => s.trim()).filter(Boolean).join(', ');
    } catch (e) { return ''; }
  }
  // fin de una cadena terminada en nulo, según la codificación (UTF-16 termina en doble nulo alineado)
  function endOfString(b, from, enc) {
    if (enc === 1 || enc === 2) {
      for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return [i, i + 2];
      return [b.length, b.length];
    }
    const i = b.indexOf(0, from);
    return i < 0 ? [b.length, b.length] : [i, i + 1];
  }

  async function readTags(file) {
    const out = {};
    try {
      const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
      if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return out; // sin "ID3"
      const ver = head[3], flags = head[5];
      const size = Math.min(syncsafe(head, 6), 16 * 1024 * 1024);
      let b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
      if ((flags & 0x80) && ver < 4) { // desincronización de toda la etiqueta
        const clean = new Uint8Array(b.length);
        let n = 0;
        for (let i = 0; i < b.length; i++) { clean[n++] = b[i]; if (b[i] === 0xff && b[i + 1] === 0) i++; }
        b = clean.subarray(0, n);
      }
      let p = 0;
      if ((flags & 0x40) && ver >= 3) { // cabecera extendida
        p = ver === 4 ? syncsafe(b, 0) : 4 + ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]);
      }
      const idLen = ver === 2 ? 3 : 4, hdr = ver === 2 ? 6 : 10;
      const names = ver === 2
        ? { TT2: 'title', TP1: 'artist', TAL: 'album', PIC: 'pic' }
        : { TIT2: 'title', TPE1: 'artist', TALB: 'album', APIC: 'pic' };
      while (p + hdr <= b.length) {
        if (b[p] === 0) break; // relleno
        const id = String.fromCharCode(...b.subarray(p, p + idLen));
        let len;
        if (ver === 2) len = (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5];
        else if (ver === 4) len = syncsafe(b, p + 4);
        else len = ((b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7]) >>> 0;
        const body = b.subarray(p + hdr, p + hdr + len);
        p += hdr + len;
        if (!len || body.length < len) break;
        const key = names[id];
        if (!key) continue;
        const enc = body[0];
        if (key !== 'pic') { if (!out[key]) out[key] = decodeText(body.subarray(1), enc); continue; }
        if (out.cover) continue;
        let q = 1, mime;
        if (ver === 2) { mime = 'image/' + String.fromCharCode(...body.subarray(1, 4)).toLowerCase().replace('jpg', 'jpeg'); q = 4; }
        else { const z = body.indexOf(0, 1); if (z < 0) continue; mime = decodeText(body.subarray(1, z), 0) || 'image/jpeg'; q = z + 1; }
        q += 1; // tipo de imagen
        q = endOfString(body, q, enc)[1]; // descripción
        if (q < body.length && /^image\//.test(mime)) out.cover = new Blob([body.slice(q)], { type: mime });
      }
    } catch (e) { /* etiquetas ilegibles: se usa el nombre del archivo */ }
    return out;
  }

  function fromFilename(name) {
    let base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\s*\d{1,3}\s*[-.)]\s*/, '').trim();
    const parts = base.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
    return { title: base || name };
  }

  function probeDuration(blob) {
    return new Promise((resolve) => {
      const a = new Audio();
      const url = URL.createObjectURL(blob);
      let settled = false;
      const done = (d) => {
        if (settled) return;
        settled = true;
        a.removeAttribute('src');
        URL.revokeObjectURL(url);
        resolve(d);
      };
      a.preload = 'metadata';
      a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
      a.onerror = () => done(-1);
      setTimeout(() => done(0), 8000);
      a.src = url;
    });
  }

  /* ------------------------------------------------------------------ guardar canciones */
  // data: Blob o File con el audio. o: { key, matchSize?, name, type?, title?, artist?, album?, license?, link?, order? }
  // Devuelve 'added', 'repeated' o 'failed'. Lanza QuotaExceededError si no queda espacio.
  async function saveTrack(data, o) {
    if (state.tracks.some((t) => t.file === o.key && (o.matchSize == null || t.size === o.matchSize))) return 'repeated';
    const ext = (o.name.match(/\.([^./]+)$/) || [])[1];
    const type = (/^audio\//.test(o.type || '') ? o.type : '') || MIME[(ext || '').toLowerCase()] || 'audio/mpeg';
    const blob = new Blob([await data.arrayBuffer()], { type });
    const duration = await probeDuration(blob);
    if (duration < 0) return 'failed';
    const tags = await readTags(blob);
    const guess = fromFilename(o.name.split('/').pop());
    const meta = {
      id: newId(),
      title: tags.title || o.title || guess.title,
      artist: tags.artist || o.artist || guess.artist || '',
      album: tags.album || o.album || '',
      duration,
      size: blob.size,
      file: o.key,
      hasCover: !!tags.cover,
      addedAt: Date.now() + (o.order || 0) / 1000,
    };
    if (o.license) meta.license = o.license;
    if (o.link) meta.link = o.link;
    await store.add(meta, blob, tags.cover);
    if (state.demo) leaveDemo();
    state.tracks.push(meta);
    return 'added';
  }
  function afterAdding() {
    rebuildQueue();
    if (!state.currentId) load(state.queue[0], { play: false });
    else preloadNext();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    renderList();
  }
  const NO_SPACE = 'El dispositivo no tiene más espacio para guardar música. Libera espacio y vuelve a intentarlo.';
  const NO_STORE = 'Este navegador no deja guardar datos: la música se queda solo mientras esta página siga abierta.';

  async function importFiles(fileList) {
    const files = [...fileList].filter((f) => /^audio\//.test(f.type) || AUDIO_EXT.test(f.name));
    if (!files.length) { setNotice('Esos archivos no son de audio. Elige MP3, M4A, FLAC, OGG o WAV.'); return; }
    const btn = $('btnAdd');
    btn.disabled = true;
    let added = 0, repeated = 0, full = false;
    const failed = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setNotice(`Guardando ${i + 1} de ${files.length}: ${f.name}`);
      try {
        const r = await saveTrack(f, { key: f.name, matchSize: f.size, name: f.name, type: f.type, order: i });
        if (r === 'added') added++; else if (r === 'repeated') repeated++; else failed.push(f.name);
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { full = true; break; }
        failed.push(f.name);
      }
    }
    btn.disabled = false;
    if (added) afterAdding(); else renderList();
    const parts = [];
    if (added) parts.push(added === 1 ? 'Se guardó 1 canción.' : `Se guardaron ${added} canciones.`);
    if (repeated) parts.push(repeated === 1 ? '1 ya estaba en tu música.' : `${repeated} ya estaban en tu música.`);
    if (failed.length) parts.push(`No se pudo abrir: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ` y ${failed.length - 3} más` : ''}. El formato no funciona en este dispositivo o el archivo está dañado.`);
    if (full) parts.push(NO_SPACE);
    if (!store.db && added) parts.push(NO_STORE);
    setNotice(parts.join(' '), added && !failed.length && !full && store.db ? 5000 : 0);
  }

  /* ------------------------------------------------------------------ música libre (Internet Archive) */
  // Solo se buscan grabaciones publicadas con licencia Creative Commons o dominio público.
  const IA = 'https://archive.org';
  const IA_SCOPE = 'mediatype:audio AND licenseurl:*creativecommons.org* AND NOT collection:(librivoxaudio OR podcasts OR audio_bookspoetry OR audio_religion OR audio_news OR radioprograms)';
  const MP3_FORMATS = ['VBR MP3', '320Kbps MP3', '256Kbps MP3', '192Kbps MP3', '160Kbps MP3', '128Kbps MP3', 'MP3', '96Kbps MP3', '64Kbps MP3'];
  const first = (v) => (Array.isArray(v) ? v[0] : v) || '';
  const finder = { results: null, item: null, busy: false };

  function licenseName(url) {
    const m = /creativecommons\.org\/licenses\/([a-z-]+)(?:\/(\d(?:\.\d)?))?/i.exec(url || '');
    if (m) return `CC ${m[1].toUpperCase()}${m[2] ? ` ${m[2]}` : ''}`;
    if (/publicdomain\/zero/i.test(url || '')) return 'CC0';
    if (/publicdomain/i.test(url || '')) return 'Dominio público';
    return 'Licencia libre';
  }
  function parseLength(v) {
    if (!v) return 0;
    if (/:/.test(v)) return String(v).split(':').reduce((s, x) => s * 60 + Number(x), 0) || 0;
    return Number(v) || 0;
  }
  async function iaJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`http ${res.status}`);
    return res.json();
  }
  async function iaSearch(terms) {
    const clean = terms.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ').replace(/\s+/g, ' ').trim();
    const p = new URLSearchParams({ q: `${IA_SCOPE} AND (${clean})`, rows: '30', page: '1', output: 'json' });
    for (const f of ['identifier', 'title', 'creator', 'licenseurl']) p.append('fl[]', f);
    p.append('sort[]', 'downloads desc');
    const data = await iaJson(`${IA}/advancedsearch.php?${p}`);
    return ((data.response && data.response.docs) || []).map((d) => ({
      id: d.identifier, title: first(d.title) || d.identifier, creator: first(d.creator), license: licenseName(first(d.licenseurl)),
    }));
  }
  async function iaTracks(item) {
    const data = await iaJson(`${IA}/metadata/${encodeURIComponent(item.id)}`);
    const files = data.files || [];
    const fmt = MP3_FORMATS.find((f) => files.some((x) => x.format === f));
    const md = data.metadata || {};
    return {
      ...item,
      title: first(md.title) || item.title,
      creator: first(md.creator) || item.creator,
      license: md.licenseurl ? licenseName(first(md.licenseurl)) : item.license,
      tracks: !fmt ? [] : files.filter((x) => x.format === fmt).map((x) => ({
        name: x.name, title: x.title || fromFilename(x.name.split('/').pop()).title, creator: x.creator || x.artist || '',
        length: parseLength(x.length), size: Number(x.size) || 0, state: '',
      })),
    };
  }
  const iaKey = (item, tr) => `ia:${item.id}/${tr.name}`;
  async function iaSave(item, tr, order) {
    const path = tr.name.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${IA}/download/${encodeURIComponent(item.id)}/${path}`);
    if (!res.ok) throw new Error(`http ${res.status}`);
    return saveTrack(await res.blob(), {
      key: iaKey(item, tr), name: tr.name, type: 'audio/mpeg', title: tr.title, artist: tr.creator || item.creator,
      album: item.title, license: item.license, link: `${IA}/details/${item.id}`, order,
    });
  }
  function iaProblem(e) {
    if (!navigator.onLine) return 'Para buscar y bajar música hace falta Internet. Lo que ya guardaste suena sin señal.';
    if (e && e.name === 'QuotaExceededError') return NO_SPACE;
    if (e && /^http/.test(e.message || '')) return 'Internet Archive no respondió bien. Inténtalo otra vez en un momento.';
    return 'Desde esta página no se puede conectar con Internet Archive. El buscador funciona en la app instalada desde su propia dirección web.';
  }

  function finderStatus(text) {
    const s = $('finderStatus');
    s.textContent = text || '';
    s.hidden = !text;
  }
  function renderFinder() {
    const body = $('finderBody');
    body.textContent = '';
    if (finder.item) return renderFinderItem(body, finder.item);
    if (!finder.results) {
      const ideas = el('div', 'ideas');
      for (const w of ['jazz', 'piano', 'electrónica', 'rock', 'guitarra', 'ambient', 'clásica', 'cumbia']) {
        const b = el('button', 'idea', w);
        b.type = 'button';
        b.dataset.idea = w;
        ideas.append(b);
      }
      body.append(ideas);
      return;
    }
    const list = el('ol', 'rows');
    finder.results.forEach((r, i) => {
      const li = el('li', 'row');
      const b = el('button', 'row-main');
      b.type = 'button';
      b.dataset.result = String(i);
      const title = el('span', 'row-title', r.title);
      title.append(el('span', 'tag', r.license));
      b.append(title);
      if (r.creator) b.append(el('span', 'row-sub', r.creator));
      li.append(b);
      list.append(li);
    });
    body.append(list);
  }
  function renderFinderItem(body, item) {
    const head = el('div', 'item-head');
    const back = el('button', 'back', 'Volver a los resultados');
    back.type = 'button';
    back.dataset.back = '1';
    const h = el('h3', '', item.title);
    const by = el('p', '', [item.creator, item.license].filter(Boolean).join(' · '));
    const src = el('p');
    const a = el('a', '', 'Ver la página original en Internet Archive');
    a.href = `${IA}/details/${encodeURIComponent(item.id)}`;
    a.target = '_blank';
    a.rel = 'noopener';
    src.append(a);
    head.append(back, h, by, src);
    body.append(head);
    if (!item.tracks.length) { body.append(el('p', 'finder-note', 'Esta grabación no tiene archivos MP3 para guardar.')); return; }
    const pending = item.tracks.filter((t) => trackState(item, t) === '').length;
    if (pending > 1) {
      const tools = el('div', 'item-tools');
      const all = el('button', 'add', `Guardar las ${pending}`);
      all.type = 'button';
      all.dataset.saveAll = '1';
      all.disabled = finder.busy;
      tools.append(all);
      body.append(tools);
    }
    const list = el('ol', 'rows');
    item.tracks.forEach((t, i) => {
      const li = el('li', 'row');
      const main = el('div', 'row-main');
      main.append(el('span', 'row-title', t.title));
      const sub = [t.creator, t.length ? fmtTime(t.length) : '', t.size ? fmtSize(t.size) : ''].filter(Boolean).join(' · ');
      if (sub) main.append(el('span', 'row-sub', sub));
      const st = trackState(item, t);
      const b = el('button', 'save', { '': 'Guardar', busy: 'Bajando', saved: 'Guardada', failed: 'Reintentar' }[st]);
      b.type = 'button';
      b.dataset.save = String(i);
      b.disabled = st === 'busy' || st === 'saved' || (finder.busy && st !== 'busy');
      li.append(main, b);
      list.append(li);
    });
    body.append(list);
  }
  function trackState(item, t) {
    if (t.state === 'busy' || t.state === 'failed') return t.state;
    return state.tracks.some((x) => x.file === iaKey(item, t)) ? 'saved' : '';
  }
  async function finderSave(indexes) {
    const item = finder.item;
    if (!item || finder.busy) return;
    finder.busy = true;
    let added = 0, problem = '';
    for (let n = 0; n < indexes.length; n++) {
      const t = item.tracks[indexes[n]];
      t.state = 'busy';
      finderStatus(indexes.length > 1 ? `Bajando ${n + 1} de ${indexes.length}: ${t.title}` : `Bajando: ${t.title}`);
      if (finder.item === item) renderFinder();
      try {
        const r = await iaSave(item, t, n);
        t.state = r === 'failed' ? 'failed' : '';
        if (r === 'added') added++;
        if (r === 'failed') problem = `«${t.title}» no se pudo abrir en este dispositivo.`;
      } catch (e) {
        t.state = 'failed';
        problem = iaProblem(e);
        if (!(e && /^http/.test(e.message || ''))) break; // sin red o sin espacio: no tiene caso seguir
      }
    }
    finder.busy = false;
    if (added) afterAdding();
    const done = added === 1 ? 'Se guardó 1 canción en tu música.' : added ? `Se guardaron ${added} canciones en tu música.` : '';
    finderStatus([done, problem, added && !store.db ? NO_STORE : ''].filter(Boolean).join(' '));
    if (finder.item === item) renderFinder();
  }
  async function finderSearch(terms) {
    terms = terms.trim();
    if (!terms || finder.busy) return;
    $('finderQuery').value = terms;
    finder.item = null;
    finderStatus('Buscando');
    try {
      finder.results = await iaSearch(terms);
      finderStatus(finder.results.length ? '' : 'No hay música libre con esas palabras. Prueba con un género o con menos palabras.');
    } catch (e) { finderStatus(iaProblem(e)); }
    renderFinder();
  }
  function bindFinder() {
    const dlg = $('finder');
    $('btnFind').addEventListener('click', () => { renderFinder(); if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); });
    $('finderClose').addEventListener('click', () => { if (dlg.close) dlg.close(); else dlg.removeAttribute('open'); });
    $('finderForm').addEventListener('submit', (e) => { e.preventDefault(); finderSearch($('finderQuery').value); });
    $('finderBody').addEventListener('click', async (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.dataset.idea) return finderSearch(t.dataset.idea);
      if (t.dataset.back) { finder.item = null; finderStatus(''); return renderFinder(); }
      if (t.dataset.result) {
        if (finder.busy) return;
        const r = finder.results[Number(t.dataset.result)];
        finderStatus('Abriendo');
        try { finder.item = await iaTracks(r); finderStatus(''); } catch (err) { finderStatus(iaProblem(err)); }
        return renderFinder();
      }
      if (t.dataset.saveAll) return finderSave(finder.item.tracks.map((x, i) => i).filter((i) => trackState(finder.item, finder.item.tracks[i]) === ''));
      if (t.dataset.save) return finderSave([Number(t.dataset.save)]);
    });
  }

  let noticeTimer = 0;
  function setNotice(text, autoHideMs) {
    const el = $('notice');
    clearTimeout(noticeTimer);
    el.textContent = text || '';
    el.hidden = !text;
    if (text && autoHideMs) noticeTimer = setTimeout(() => { el.hidden = true; }, autoHideMs);
  }

  /* ------------------------------------------------------------------ pistas de ejemplo (sintetizadas aquí mismo) */
  const demoUrls = new Map();

  function wavBlob(samples, sr) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
    return new Blob([buf], { type: 'audio/wav' });
  }

  // events: [inicio s, nota MIDI, duración s, volumen]
  function synth(events, seconds, opt) {
    const sr = 22050, out = new Float32Array(Math.ceil(seconds * sr));
    for (const [t0, midi, dur, gain] of events) {
      const f = 440 * Math.pow(2, (midi - 69) / 12), w = (2 * Math.PI * f) / sr;
      const n = Math.floor(dur * sr), start = Math.floor(t0 * sr), k = opt.decay / dur;
      for (let i = 0; i < n && start + i < out.length; i++) {
        const t = i / sr;
        const env = Math.min(1, t / 0.008) * Math.exp(-t * k) * Math.min(1, (dur - t) / 0.03);
        const s = opt.pure ? Math.sin(w * i) : Math.sin(w * i) + 0.28 * Math.sin(2 * w * i) + 0.1 * Math.sin(3 * w * i);
        out[start + i] += s * env * gain;
      }
    }
    const d = Math.round(opt.echo * sr);
    for (let i = d; i < out.length; i++) out[i] += out[i - d] * 0.3;
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    const tail = Math.floor(0.6 * sr);
    for (let i = 0; i < out.length; i++) {
      out[i] = (out[i] / (peak || 1)) * 0.8 * Math.min(1, (out.length - i) / tail);
    }
    return { blob: wavBlob(out, sr), duration: out.length / sr };
  }

  function buildDemos() {
    const defs = [];
    { // arpegio La menor, Fa, Do, Sol
      const chords = [[57, 60, 64, 69], [53, 57, 60, 65], [48, 52, 55, 60], [55, 59, 62, 67]], pat = [0, 1, 2, 3, 2, 1, 2, 3], step = 0.19, ev = [];
      for (let r = 0; r < 3; r++) chords.forEach((c, ci) => {
        const base = (r * 4 + ci) * 8 * step;
        ev.push([base, c[0] - 12, step * 7.5, 0.9]);
        pat.forEach((pi, i) => ev.push([base + i * step, c[pi] + 12, step * 2.2, 0.55]));
      });
      defs.push({ title: 'Onda corta', ev, sec: 96 * step + 1.6, opt: { decay: 3, echo: step * 1.5 } });
    }
    { // melodía pentatónica en Re menor sobre un bajo
      const mel = [62, null, 65, 67, 69, null, 67, 65, 62, null, 60, 62, 65, null, null, null, 69, null, 72, 69, 67, null, 65, 67, 69, 67, 65, 62, 60, null, 62, null];
      const bass = [38, 38, 41, 36], step = 0.26, ev = [];
      for (let r = 0; r < 2; r++) {
        mel.forEach((m, i) => { if (m) ev.push([(r * 32 + i) * step, m + (r ? 12 : 0), step * 1.8, 0.6]); });
        for (let i = 0; i < 32; i += 2) ev.push([(r * 32 + i) * step, bass[Math.floor(i / 8)], step * 1.6, 0.9]);
      }
      defs.push({ title: 'Lado B', ev, sec: 64 * step + 1.6, opt: { decay: 3.5, echo: step * 3 } });
    }
    { // acordes lentos
      const chords = [[50, 57, 62, 65, 69], [46, 53, 58, 62, 65], [53, 57, 60, 65, 69], [48, 55, 60, 64, 67]], bar = 2.3, ev = [];
      for (let r = 0; r < 2; r++) chords.forEach((c, ci) => c.forEach((n, i) => ev.push([(r * 4 + ci) * bar + i * 0.11, n, bar * 1.25, 0.5])));
      defs.push({ title: 'Sobremesa', ev, sec: 8 * bar + 2, opt: { decay: 2.2, echo: 0.41, pure: true } });
    }
    return defs.map((d, i) => {
      const { blob, duration } = synth(d.ev, d.sec, d.opt);
      const id = `demo-${i + 1}`;
      demoUrls.set(id, URL.createObjectURL(blob));
      return { id, title: d.title, artist: 'Pista de ejemplo', album: '', duration, size: blob.size, demo: true, hasCover: false };
    });
  }

  function enterDemo() {
    state.demo = true;
    state.tracks = buildDemos();
  }
  function leaveDemo() {
    const wasDemoPlaying = state.currentId && demoUrls.has(state.currentId);
    state.demo = false;
    state.tracks = [];
    if (wasDemoPlaying) { audio.pause(); audio.removeAttribute('src'); audio.load(); state.currentId = null; }
    for (const u of demoUrls.values()) URL.revokeObjectURL(u);
    demoUrls.clear();
  }

  /* ------------------------------------------------------------------ carátulas */
  const INKS = [
    ['#e8402f', '#171a36', '#eef0f5'], ['#171a36', '#e8402f', '#f3c93b'], ['#2b4bd8', '#eef0f5', '#e8402f'],
    ['#f3c93b', '#171a36', '#e8402f'], ['#eef0f5', '#2b4bd8', '#171a36'], ['#0f8a6d', '#f3c93b', '#171a36'],
  ];
  function drawCover(t) {
    const S = 512, c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d'), r = rng(hash(`${t.title}|${t.artist}`));
    const [bg, a, b] = INKS[Math.floor(r() * INKS.length)];
    g.fillStyle = bg; g.fillRect(0, 0, S, S);
    const kind = Math.floor(r() * 4);
    if (kind === 0) { // disco grande y franjas
      g.fillStyle = a; g.beginPath(); g.arc(S * (0.3 + r() * 0.4), S * 0.4, S * (0.26 + r() * 0.1), 0, 7); g.fill();
      g.fillStyle = b; const n = 3 + Math.floor(r() * 3), h = S * 0.035;
      for (let i = 0; i < n; i++) g.fillRect(0, S * 0.68 + i * h * 2, S, h);
    } else if (kind === 1) { // surcos desde una esquina
      const cx = r() < 0.5 ? 0 : S, cy = r() < 0.5 ? 0 : S;
      for (let i = 9; i > 0; i--) { g.fillStyle = i % 2 ? a : bg; g.beginPath(); g.arc(cx, cy, i * S * 0.085, 0, 7); g.fill(); }
      g.fillStyle = b; g.beginPath(); g.arc(S - cx + (cx ? 1 : -1) * S * 0.24, S - cy + (cy ? 1 : -1) * S * 0.24, S * 0.09, 0, 7); g.fill();
    } else if (kind === 2) { // media luna y banda diagonal
      g.fillStyle = a; g.beginPath(); g.arc(S / 2, S * 0.62, S * 0.36, Math.PI, 0); g.fill();
      g.save(); g.translate(S / 2, S / 2); g.rotate(-0.5 - r() * 0.4); g.fillStyle = b; g.fillRect(-S, -S * 0.06 + (r() - 0.5) * S * 0.2, S * 2, S * 0.09); g.restore();
    } else { // retícula de puntos con uno grande
      const n = 5, cell = S / (n + 1), big = Math.floor(r() * n * n);
      for (let i = 0; i < n * n; i++) {
        g.fillStyle = i === big ? b : a;
        g.beginPath(); g.arc(cell * (1 + (i % n)), cell * (1 + Math.floor(i / n)), i === big ? cell * 0.62 : cell * 0.2, 0, 7); g.fill();
      }
    }
    return new Promise((res) => c.toBlob((blob) => res(blob), 'image/png'));
  }

  let coverNow = { id: null, url: '', type: '' };
  async function showCover(t) {
    let blob = null;
    try { blob = t.hasCover ? await store.cover(t.id) : null; } catch (e) { /* sin carátula guardada */ }
    if (!blob) blob = await drawCover(t);
    if (state.currentId !== t.id || !blob) return;
    if (coverNow.url) URL.revokeObjectURL(coverNow.url);
    coverNow = { id: t.id, url: URL.createObjectURL(blob), type: blob.type || 'image/png' };
    $('cover').src = coverNow.url;
    setMediaMetadata(t);
  }

  /* ------------------------------------------------------------------ cola y reproducción */
  const urls = new Map(); // id → blob: URL de las canciones cargadas (la actual y la siguiente)

  function rebuildQueue() {
    const ids = state.tracks.map((t) => t.id);
    if (state.shuffle) {
      for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
      const at = ids.indexOf(state.currentId);
      if (at > 0) { ids.splice(at, 1); ids.unshift(state.currentId); }
    }
    state.queue = ids;
  }
  function neighbor(dir, manual) {
    const q = state.queue, i = q.indexOf(state.currentId);
    if (!q.length) return null;
    if (i < 0) return q[0];
    const j = i + dir;
    if (j >= 0 && j < q.length) return q[j];
    return manual || state.repeat === 'all' ? q[(j + q.length) % q.length] : null;
  }
  async function urlFor(id) {
    if (demoUrls.has(id)) return demoUrls.get(id);
    if (urls.has(id)) return urls.get(id);
    const blob = await store.audio(id);
    if (!blob) throw new Error('missing');
    if (urls.has(id)) return urls.get(id);
    const u = URL.createObjectURL(blob);
    urls.set(id, u);
    return u;
  }
  // Deja lista la canción siguiente: al terminar la actual el cambio es inmediato, también con la pantalla bloqueada.
  function preloadNext() {
    const next = neighbor(1, true);
    for (const [id, u] of urls) if (id !== state.currentId && id !== next) { URL.revokeObjectURL(u); urls.delete(id); }
    if (next && next !== state.currentId) urlFor(next).catch(() => {});
  }

  let pendingSeek = 0;
  function load(id, opt) {
    const t = trackById(id);
    if (!t) return;
    state.currentId = id;
    renderNow(t);
    markCurrent();
    setMediaMetadata(t);
    showCover(t);
    const ready = demoUrls.get(id) || urls.get(id);
    if (ready) return begin(id, ready, opt);
    urlFor(id).then((u) => { if (state.currentId === id) begin(id, u, opt); })
      .catch(() => setNotice(`No se encontró el archivo de «${t.title}» en este dispositivo. Quítala y agrégala otra vez.`));
  }
  function begin(id, url, opt) {
    pendingSeek = (opt && opt.position) || 0;
    audio.src = url;
    if (opt && opt.play) audio.play().catch(() => {});
    preloadNext();
    savePrefs();
  }
  function togglePlay() {
    if (!state.currentId) { if (state.queue[0]) load(state.queue[0], { play: true }); return; }
    if (!audio.getAttribute('src')) return load(state.currentId, { play: true });
    if (audio.paused) audio.play().catch(() => {}); else audio.pause();
  }
  function next(manual) {
    const id = neighbor(1, manual);
    if (id) load(id, { play: true });
    else if (state.queue[0]) load(state.queue[0], { play: false }); // fin de la lista sin repetir
  }
  function prev() {
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    const id = neighbor(-1, true);
    if (id) load(id, { play: true });
  }

  /* ------------------------------------------------------------------ pantalla de bloqueo (Media Session) */
  const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
  function setMediaMetadata(t) {
    if (!ms || !window.MediaMetadata) return;
    const art = coverNow.id === t.id && coverNow.url ? [{ src: coverNow.url, sizes: '512x512', type: coverNow.type }] : [];
    try { ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist || '', album: t.album || '', artwork: art }); } catch (e) { /* sin soporte */ }
  }
  function setPosition() {
    if (!ms || !ms.setPositionState || !isFinite(audio.duration) || !audio.duration) return;
    try { ms.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate || 1, position: Math.min(audio.currentTime, audio.duration) }); } catch (e) { /* sin soporte */ }
  }
  function bindMediaSession() {
    if (!ms) return;
    const on = (name, fn) => { try { ms.setActionHandler(name, fn); } catch (e) { /* acción no disponible */ } };
    on('play', () => audio.play().catch(() => {}));
    on('pause', () => audio.pause());
    on('stop', () => audio.pause());
    on('previoustrack', prev);
    on('nexttrack', () => next(true));
    on('seekto', (d) => { if (d.seekTime != null) { audio.currentTime = d.seekTime; setPosition(); } });
    on('seekbackward', (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); });
    on('seekforward', (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); });
  }

  /* ------------------------------------------------------------------ interfaz */
  function renderNow(t) {
    const title = $('nowTitle');
    title.textContent = t.title;
    title.dataset.long = t.title.length > 44 ? '2' : t.title.length > 20 ? '1' : '0';
    $('nowArtist').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || '\u00a0';
    $('timeEnd').textContent = fmtTime(t.duration);
    $('timeNow').textContent = '0:00';
    setSeek(0);
    renderEyebrow();
    document.title = `${t.title} · Sin Cortes`;
  }
  function renderEyebrow() {
    const i = state.queue.indexOf(state.currentId);
    const where = i >= 0 ? ` · ${i + 1} de ${state.queue.length}` : '';
    $('nowEyebrow').textContent = (audio.paused ? (audio.currentTime > 0 ? 'En pausa' : 'Listo para sonar') : 'Sonando') + where;
  }
  function setSeek(frac) {
    const bar = $('seekbar');
    bar.value = Math.round(frac * 1000);
    bar.style.setProperty('--fill', `${(frac * 100).toFixed(2)}%`);
  }
  function markCurrent() {
    for (const li of $('tracks').children) li.classList.toggle('current', li.dataset.id === state.currentId);
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  const X_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function renderList() {
    const list = $('tracks'), q = fold(state.query.trim());
    list.textContent = '';
    let shown = 0;
    state.tracks.forEach((t, i) => {
      if (q && !fold(`${t.title} ${t.artist} ${t.album}`).includes(q)) return;
      shown++;
      const li = el('li', 'track');
      li.dataset.id = t.id;
      const btn = el('button', 'track-play');
      btn.type = 'button';
      btn.setAttribute('aria-label', `Reproducir ${t.title}${t.artist ? `, de ${t.artist}` : ''}`);
      const num = el('span', 'num');
      num.append(el('span', 'num-text', String(i + 1)));
      const eq = el('span', 'eq');
      eq.append(el('i'), el('i'), el('i'));
      num.append(eq);
      const main = el('span', 't-main');
      const title = el('span', 't-title', t.title);
      if (t.demo) title.append(el('span', 'tag', 'Ejemplo'));
      else if (t.license) title.append(el('span', 'tag', t.license));
      main.append(title);
      const sub = [t.artist, t.album].filter(Boolean).join(' · ');
      if (sub) main.append(el('span', 't-sub', sub));
      btn.append(num, main, el('span', 't-dur', t.duration ? fmtTime(t.duration) : ''));
      li.append(btn);
      if (!t.demo) {
        const x = el('button', 'track-x');
        x.type = 'button';
        x.setAttribute('aria-label', `Quitar ${t.title}`);
        x.innerHTML = X_ICON;
        li.append(x);
      }
      list.append(li);
    });
    markCurrent();
    $('emptySearch').hidden = shown > 0 || !q;
    $('searchWrap').hidden = state.tracks.length < 6 && !q;
    const n = state.tracks.length;
    if (state.demo) $('libMeta').textContent = `${n} pistas de ejemplo. Se van cuando agregues la tuya.`;
    else {
      const secs = state.tracks.reduce((s, t) => s + (t.duration || 0), 0), bytes = state.tracks.reduce((s, t) => s + (t.size || 0), 0);
      $('libMeta').textContent = `${n} ${n === 1 ? 'canción' : 'canciones'} · ${fmtTotal(secs)} · ${fmtSize(bytes)} en este dispositivo`;
    }
    renderEyebrow();
  }

  async function removeTrack(id) {
    const t = trackById(id);
    if (!t) return;
    const wasCurrent = state.currentId === id, wasPlaying = !audio.paused;
    const after = wasCurrent ? neighbor(1, false) : null;
    try { await store.remove(id); } catch (e) { setNotice(`No se pudo quitar «${t.title}». Inténtalo otra vez.`); return; }
    state.tracks = state.tracks.filter((x) => x.id !== id);
    if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
    if (wasCurrent) { audio.pause(); audio.removeAttribute('src'); audio.load(); state.currentId = null; }
    if (!state.tracks.length) enterDemo();
    rebuildQueue();
    if (wasCurrent) {
      const target = after && after !== id && trackById(after) ? after : state.queue[0];
      if (target) load(target, { play: wasPlaying && !state.demo });
    } else preloadNext();
    renderList();
    savePrefs();
  }

  function renderHelp() {
    const lock = '<h3>Con el teléfono bloqueado</h3><p>La música sigue sonando con la pantalla apagada. Los botones de pausa, anterior y siguiente salen en la pantalla de bloqueo y en los audífonos.</p>';
    $('helpBody').innerHTML = state.offlineReady
      ? '<h3>Sin Internet</h3><p>La app y las canciones que agregues quedan guardadas en este dispositivo. Ábrela desde su icono aunque no tengas señal.</p>'
        + '<h3>Ponla en la pantalla de inicio</h3><ol><li>Android (Chrome): menú ⋮, luego «Agregar a pantalla principal» o «Instalar app».</li><li>iPhone (Safari): botón Compartir, luego «Agregar a inicio».</li></ol>' + lock
      : '<h3>Esta copia necesita Internet</h3><p>Aquí el navegador no deja guardar la app para abrirla sin señal. Para eso tiene que estar publicada en su propia dirección web; desde ahí se instala en la pantalla de inicio y funciona sin Internet.</p>' + lock;
  }
  function setStatus() {
    const chip = $('statusChip');
    chip.dataset.state = state.offlineReady ? 'ready' : 'online';
    $('statusText').textContent = state.offlineReady ? 'Lista sin Internet' : 'Solo con Internet';
  }

  function bindUi() {
    $('btnPlay').addEventListener('click', togglePlay);
    $('btnNext').addEventListener('click', () => next(true));
    $('btnPrev').addEventListener('click', prev);
    $('btnShuffle').addEventListener('click', () => { state.shuffle = !state.shuffle; rebuildQueue(); syncToggles(); preloadNext(); renderEyebrow(); savePrefs(); });
    $('btnRepeat').addEventListener('click', () => {
      state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat];
      syncToggles(); preloadNext(); savePrefs();
    });
    $('btnAdd').addEventListener('click', () => $('filePicker').click());
    $('filePicker').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; if (files.length) importFiles(files); });
    $('search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });

    $('tracks').addEventListener('click', (e) => {
      const li = e.target.closest('.track');
      if (!li) return;
      const id = li.dataset.id;
      if (e.target.closest('.track-play')) {
        if (id === state.currentId && audio.getAttribute('src')) togglePlay(); else load(id, { play: true });
      } else if (e.target.closest('.track-x')) {
        const box = el('span', 'confirm');
        const yes = el('button', 'yes', 'Quitar'), no = el('button', 'no', 'No');
        yes.type = no.type = 'button';
        box.append(yes, no);
        e.target.closest('.track-x').replaceWith(box);
        yes.focus();
      } else if (e.target.closest('.yes')) removeTrack(id);
      else if (e.target.closest('.no')) renderList();
    });

    const bar = $('seekbar');
    let dragging = false;
    bar.addEventListener('input', () => {
      dragging = true;
      const d = isFinite(audio.duration) ? audio.duration : (trackById(state.currentId) || {}).duration || 0;
      bar.style.setProperty('--fill', `${bar.value / 10}%`);
      $('timeNow').textContent = fmtTime((bar.value / 1000) * d);
    });
    bar.addEventListener('change', () => {
      dragging = false;
      if (isFinite(audio.duration)) audio.currentTime = (bar.value / 1000) * audio.duration;
    });

    let lastSave = 0;
    audio.addEventListener('timeupdate', () => {
      if (!dragging && isFinite(audio.duration) && audio.duration) {
        setSeek(audio.currentTime / audio.duration);
        $('timeNow').textContent = fmtTime(audio.currentTime);
      }
      if (Math.abs(audio.currentTime - lastSave) > 5) { lastSave = audio.currentTime; savePrefs(); }
    });
    audio.addEventListener('loadedmetadata', () => {
      if (isFinite(audio.duration)) $('timeEnd').textContent = fmtTime(audio.duration);
      if (pendingSeek && pendingSeek < audio.duration - 2) audio.currentTime = pendingSeek;
      pendingSeek = 0;
      setPosition();
    });
    const onPlayState = () => {
      document.body.classList.toggle('is-playing', !audio.paused);
      $('btnPlay').setAttribute('aria-label', audio.paused ? 'Reproducir' : 'Pausar');
      if (ms) ms.playbackState = audio.paused ? 'paused' : 'playing';
      renderEyebrow();
      setPosition();
    };
    audio.addEventListener('play', onPlayState);
    audio.addEventListener('pause', () => { onPlayState(); savePrefs(); });
    audio.addEventListener('seeked', setPosition);
    audio.addEventListener('ended', () => next(false));
    audio.addEventListener('error', () => {
      const t = trackById(state.currentId);
      if (t && audio.getAttribute('src')) setNotice(`No se pudo reproducir «${t.title}». El archivo está dañado o su formato no funciona en este dispositivo.`);
    });

    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, button, dialog') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'ArrowRight') audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5);
      else if (e.key === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 5);
    });
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });
    addEventListener('pagehide', savePrefs);

    const dlg = $('helpDialog');
    $('statusChip').addEventListener('click', () => { renderHelp(); if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); });
    $('helpClose').addEventListener('click', () => { if (dlg.close) dlg.close(); else dlg.removeAttribute('open'); });
  }

  function syncToggles() {
    audio.loop = state.repeat === 'one';
    $('btnShuffle').setAttribute('aria-pressed', String(state.shuffle));
    const rep = $('btnRepeat');
    rep.setAttribute('aria-pressed', String(state.repeat !== 'off'));
    rep.dataset.mode = state.repeat;
    rep.setAttribute('aria-label', { off: 'Repetir: apagado', all: 'Repetir: toda la lista', one: 'Repetir: esta canción' }[state.repeat]);
  }

  async function registerOffline() {
    try {
      if (!('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) throw new Error('unsupported');
      await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      state.offlineReady = true;
    } catch (e) { state.offlineReady = false; }
    setStatus();
  }

  /* ------------------------------------------------------------------ arranque */
  async function start(saved) {
    saved = saved || {};
    const prefs = loadPrefs();
    state.shuffle = !!prefs.shuffle;
    state.repeat = ['off', 'all', 'one'].includes(prefs.repeat) ? prefs.repeat : 'off';
    state.query = saved.q || '';
    $('search').value = state.query;
    bindUi();
    bindFinder();
    bindMediaSession();
    syncToggles();

    let tracks = [];
    if (await store.open()) {
      try { tracks = await store.allTracks(); } catch (e) { tracks = []; }
    }
    tracks.sort((a, b) => a.addedAt - b.addedAt);
    if (tracks.length) state.tracks = tracks; else enterDemo();
    const wantId = saved.id || prefs.lastId;
    const first = trackById(wantId) ? wantId : state.tracks[0].id;
    state.currentId = first;
    rebuildQueue();
    renderList();
    load(first, { play: false, position: trackById(wantId) ? (saved.pos != null ? saved.pos : prefs.lastPos) || 0 : 0 });
    registerOffline();
  }

  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => ({ id: state.demo ? null : state.currentId, pos: Math.floor(audio.currentTime || 0), q: state.query }));
  if (hot && hot.ready) hot.ready(start); else start((hot && hot.data) || {});
})();
