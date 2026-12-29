// features/repo-map/repo-map.js — FEATURE: mapa del repositorio (<qa-repo-map>).
// Aloja mapa-repo.html, que sigue siendo una página independiente: abierta por su cuenta funciona
// igual que siempre. Dentro de la app recibe tres cosas por `iframe.anfitrion`:
//   · las vistas de la app, para que el botón de su esquina sea el selector de vistas;
//   · la carpeta del proyecto conectado, que lee por la API de ficheros sin pedir permiso al navegador;
//   · las notas guardadas junto a la app, si son de ese proyecto.
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · La página no tiene acceso a la red (su CSP lo impide): las lecturas las hace esta feature.

import { ServerDirHandle } from '../common.js';
import { bindFeatureController, unbindFeatureController } from '../interactions.js';
import { createStyleManager, setupFactory } from '../../components/index.js';

const TAG_NAME = 'qa-repo-map';
const FEATURE_NAME = 'repoMap';
const CSS_URL = new URL('./repo-map.css', import.meta.url).href;
const NOTAS_JUNTO_A_LA_APP = 'mapa-repo.notas.json';
const controllers = new WeakMap();

/** Error cuyo texto se muestra tal cual en el mapa. */
const errorClaro = texto => Object.assign(new Error(texto), { claro: true });

/* ── Carpeta del servidor con la forma de un FileSystemDirectoryHandle de solo lectura ──
   Los handles de ../common.js leen siempre el contenido; el mapa necesita antes el tamaño y la
   fecha, para releer solo lo que cambió, y los bytes tal cual para enseñar imágenes. */

class ArchivoDelMapa {
  constructor({ path, name, size, mtime }) {
    Object.assign(this, { kind: 'file', path, name, size, mtime });
  }

  async getFile() {
    const pedir = async () => {
      const r = await fetch(`/api/fs/raw?path=${encodeURIComponent(this.path)}`, { cache: 'no-store' });
      if (r.status === 404) throw new DOMException('El archivo ya no está', 'NotFoundError');
      if (!r.ok) throw new Error(`No se pudo leer ${this.name}`);
      return r.blob();
    };
    return {
      name: this.name,
      size: this.size,
      lastModified: this.mtime,
      blob: pedir,
      text: async () => (await pedir()).text()
    };
  }
}

class CarpetaDelMapa {
  constructor(path, name) {
    Object.assign(this, { kind: 'directory', path, name, deLaApp: true });
  }

  async queryPermission() { return 'granted'; }
  async requestPermission() { return 'granted'; }
  async isSameEntry(otra) { return Boolean(otra?.deLaApp) && otra.path === this.path; }

  async *entries() {
    const r = await fetch(`/api/fs/list?path=${encodeURIComponent(this.path)}`, { cache: 'no-store' });
    const data = await r.json().catch(() => ({}));
    if (r.status === 404) throw new DOMException('La carpeta ya no está', 'NotFoundError');
    if (!r.ok || !data.ok) throw new Error(data.error || 'no se pudo listar la carpeta');
    for (const it of data.entries || []) {
      if (it.kind === 'directory') {
        // Un enlace a otra carpeta puede apuntar a una superior y no terminar nunca
        if (!it.link) yield [it.name, new CarpetaDelMapa(it.path, it.name)];
      } else if (it.size === undefined) {
        throw errorClaro('El servidor en marcha es de una versión anterior. Reinicia server.py y vuelve a abrir el proyecto.');
      } else {
        yield [it.name, new ArchivoDelMapa(it)];
      }
    }
  }
}

class QaRepoMap extends HTMLElement {
  constructor() {
    super();
    this._carpeta = null;
    this._pagina = null;      // lo que mapa-repo.html ofrece a la app cuando termina de cargar
    this._enPantalla = false;
    this._pendiente = false;  // cambió la carpeta y el mapa aún no la ha leído
    this.getVistas = () => [];
    this.onVista = null;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);
  }

  connectedCallback() { bindFeatureController(FEATURE_NAME, this); }
  disconnectedCallback() { unbindFeatureController(FEATURE_NAME, this); }

  /** Proyecto conectado en la app; lo mantiene al día features/interactions.js. */
  setProjectDir(dirHandle) {
    const nueva = !dirHandle ? null
      : dirHandle instanceof ServerDirHandle
        ? new CarpetaDelMapa(dirHandle.fullPath, dirHandle.name)
        : dirHandle;
    if (nueva === this._carpeta || (nueva?.deLaApp && nueva.path === this._carpeta?.path)) return;
    this._carpeta = nueva;
    this._pendiente = Boolean(nueva);
    if (this._enPantalla) this._ponerAlDia();
  }

  /** Muestra el mapa; la página se carga la primera vez que se abre y luego conserva su estado. */
  abrir() {
    this._enPantalla = true;
    if (!this._marco) this._montar();
    else if (this._pagina) {
      if (!this._ponerAlDia()) this._pagina.alVolver();
      this._marco.focus();
    }
  }

  apartar() {
    this._enPantalla = false;
  }

  _montar() {
    const marco = document.createElement('iframe');
    marco.title = 'Mapa del repositorio';
    marco.anfitrion = {
      vistas: () => this.getVistas(),
      abrirVista: id => this.onVista?.(id),
      carpeta: () => this._carpeta,
      enPantalla: () => this._enPantalla,
      notas: () => this._leerNotas(),
      alListo: pagina => {
        this._pagina = pagina;
        this._ponerAlDia();
        if (this._enPantalla) marco.focus();
      }
    };
    marco.src = this.getAttribute('src') || 'mapa-repo.html';
    this._marco = marco;
    this.shadowRoot.append(marco);
  }

  /** Lee la carpeta conectada si cambió desde la última vez. Devuelve si hizo falta. */
  _ponerAlDia() {
    if (!this._pagina || !this._pendiente) return false;
    this._pendiente = false;
    this._pagina.abrirCarpeta(this._carpeta);
    return true;
  }

  async _leerNotas() {
    try {
      const r = await fetch(NOTAS_JUNTO_A_LA_APP, { cache: 'no-store' });
      return r.ok ? await r.text() : '';
    } catch (_) {
      return '';
    }
  }
}

if (!customElements.get(TAG_NAME)) customElements.define(TAG_NAME, QaRepoMap);

export function createRepoMap(target = null, { getVistas = null, onVista = null } = {}) {
  const el = setupFactory(target, TAG_NAME, {}, controllers);
  if (!el) return null;
  if (getVistas) el.getVistas = getVistas;
  if (onVista) el.onVista = onVista;
  return el;
}
