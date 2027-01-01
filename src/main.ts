// Orquestación: estado de la interfaz, controles, bucle de animación y recorrido.
import './style.css';
import { $, esc } from './dom';
import { loadSystems, resetSystem, type System } from './systems';
import { SCALES, mtof, noteName, tune, type ScaleId, type Tuning } from './music';
import { Synth } from './audio';
import { Renderer } from './render';
import { Panel } from './panel';
import { advance } from './clock';

const TOUR_SECONDS = 24; // por sistema, como mínimo
const TOUR_TAIL = 2; // s tras la primera nota del planeta más lento
const TOUR_ALL_SECONDS = 45; // final con todos a la vez
const AMP_ONE = 0.16; // nivel de cada nota con un sistema
const AMP_ALL = 0.035; // con todos sonando a la vez
const DECAY_ALL = 0.4; // colas más cortas con todos: ~150 voces a ×1 en vez de ~380
const AUDIO_LATENCY = 0.05; // s: margen para programar en el futuro del reloj de audio
// Un planeta que suena más de ~12 veces por segundo ya es un zumbido: no se programan
// más notas suyas (el tope global de voces está en audio.ts).
const MIN_NOTE_GAP = 0.08; // s entre notas del mismo planeta
const SPEED_SNAP = 0.03; // en log10: imán alrededor de ×1 en el deslizador
const SPEED_LOG_MIN = -1.5; // min y max de #speed en index.html (log10 del multiplicador)
const SPEED_LOG_MAX = 2;
const K_MIN = 0.05; // min y max de #k en index.html
const K_MAX = 1;
// Tras parar, los destellos tardan en apagarse (FLASH_TAU de render.ts: a los 1,5 s queda un
// 1 %): hasta entonces se sigue dibujando aunque nada más se mueva.
const FLASH_SETTLE_MS = 1500;

interface UiState {
  current: number; // sistema visible
  all: boolean; // todos a la vez
  playing: boolean;
  sound: boolean;
  tour: boolean;
  tourT: number; // s transcurridos en la etapa actual del recorrido
  mult: number; // multiplicador sobre la velocidad recomendada (baseSpeed) de cada sistema
  volume: number;
  ambient: boolean;
}

// Con «reducir movimiento» no se arranca la animación orbital: la vista nace estática y el
// usuario la pone en marcha con «Seguir» si quiere (además de atenuar el parpadeo en render.ts).
const reduceMotionMql = matchMedia('(prefers-reduced-motion: reduce)');

const state: UiState = { current: 0, all: false, playing: !reduceMotionMql.matches, sound: false, tour: false, tourT: 0, mult: 1, volume: 0.7, ambient: false };
const tuning: Tuning = { kAuto: true, k: 1, scale: 'penta', top: 84 };
let systems: System[] = [];

// ── Ajustes persistidos (localStorage) ───────────────────────────────
const STORE_KEY = 'orbitas:ajustes';
const SCALE_IDS = Object.keys(SCALES) as ScaleId[];

function loadSettings(): void {
  let saved: Record<string, unknown> | null;
  try {
    saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Record<string, unknown> | null;
  } catch {
    return; // JSON corrupto o acceso denegado: se arranca con los valores por defecto
  }
  if (!saved || typeof saved !== 'object') return; // «null», un número…: JSON válido, pero no nuestros ajustes
  if (typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1) state.volume = saved.volume;
  if (typeof saved.ambient === 'boolean') state.ambient = saved.ambient;
  if (typeof saved.mult === 'number' && saved.mult >= 10 ** SPEED_LOG_MIN && saved.mult <= 10 ** SPEED_LOG_MAX) state.mult = saved.mult;
  if (typeof saved.kAuto === 'boolean') tuning.kAuto = saved.kAuto;
  if (typeof saved.k === 'number' && saved.k >= K_MIN && saved.k <= K_MAX) tuning.k = saved.k;
  if (typeof saved.scale === 'string' && SCALE_IDS.includes(saved.scale as ScaleId)) tuning.scale = saved.scale as ScaleId;
  if (typeof saved.top === 'number' && Number.isInteger(saved.top) && saved.top >= 60 && saved.top <= 96) tuning.top = saved.top;
}

function saveSettings(): void {
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({ volume: state.volume, ambient: state.ambient, mult: state.mult, ...tuning }),
    );
  } catch {
    // Modo privado o almacenamiento lleno: los ajustes simplemente no sobreviven a la recarga.
  }
}
let synth: Synth | null = null; // el AudioContext solo puede nacer tras un gesto del usuario

const panel = new Panel();
const canvas = $<HTMLCanvasElement>('#canvas');
const renderer = new Renderer(canvas);
const select = $<HTMLSelectElement>('#system-select');
const tourProgress = $('#tour-progress');
const tourStep = $('#tour-step');
const buttons = {
  sound: $('#btn-sound'),
  play: $('#btn-play'),
  tour: $('#btn-tour'),
  all: $('#btn-all'),
};

// ── Refresco de la interfaz ──────────────────────────────────────────
const currentSystem = () => systems[state.current];
const activeSystems = () => (state.all ? systems : [currentSystem()]);

function showTuning(): void {
  panel.showTuning({ sys: currentSystem(), all: state.all, mult: state.mult, playing: state.playing, tuning, volume: state.volume });
}

// La afinación cambia notas y textos del panel: se recalcula y se repinta todo junto.
function retune(): void {
  tune(systems, tuning);
  if (state.all) panel.showAll(systems);
  else panel.showSystem(currentSystem());
  showTuning();
}

function syncButtons(): void {
  const press = (btn: HTMLElement, on: boolean) => btn.setAttribute('aria-pressed', String(on));
  press(buttons.all, state.all);
  press(buttons.tour, state.tour);
  // «Pausa/Seguir» y el sonido cambian de texto con el estado: sin aria-pressed, que el lector
  // sumaba al texto nuevo («Seguir, pulsado»). El relleno de activo lo pone la clase .on.
  buttons.play.classList.toggle('on', !state.playing);
  buttons.sound.classList.toggle('on', state.sound);
  buttons.play.textContent = state.playing ? 'Pausa' : 'Seguir';
  buttons.play.title = state.playing ? 'Pausa (espacio)' : 'Seguir (espacio)';
  buttons.sound.textContent = state.sound ? 'Silenciar' : 'Activar sonido';
  canvas.classList.toggle('pick', state.all);
  tourStep.hidden = !state.tour || state.all; // en la cuadrícula final pisaría el último nombre
  tourStep.textContent = `${state.current + 1} de ${systems.length}`;
  select.value = String(state.current);
  renderer.invalidate();
  void syncWakeLock();
}

// Estado de botones y lecturas. La ficha (#info) no cambia con Pausa o Sonido: la repinta
// retune(), que solo se llama al cambiar de sistema o de afinación.
function sync(): void {
  syncButtons();
  showTuning();
}

// ── Pantalla encendida ───────────────────────────────────────────────
// Con el sonido y las órbitas en marcha se pide que la pantalla no se apague: al bloquearse el
// móvil la página se oculta y la música se corta. El navegador suelta el bloqueo al ocultar la
// pestaña; se vuelve a pedir al regresar. Si no lo hay o lo niega (batería baja), no pasa nada.
let wakeLock: WakeLockSentinel | null = null;
let wakePending = false;
const wantsAwake = () => state.sound && state.playing && !document.hidden;

async function syncWakeLock(): Promise<void> {
  if (!wantsAwake()) {
    void wakeLock?.release();
    wakeLock = null;
    return;
  }
  if (wakePending || (wakeLock && !wakeLock.released) || !('wakeLock' in navigator)) return;
  wakePending = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    return;
  } finally {
    wakePending = false;
  }
  if (!wantsAwake()) void syncWakeLock(); // se paró mientras se concedía
}

// ── Navegación ───────────────────────────────────────────────────────
// Enlace profundo: el sistema visible va en el hash (#trappist-1) y se lee al arrancar. El
// sistema no se guarda en localStorage (solo los ajustes de afinación), así que no hay
// conflicto: un enlace abre siempre el sistema que nombra, con los ajustes de quien lo abre.
const slug = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Índice del sistema que nombra el hash, o -1 si no hay hash o no es de ninguno. */
function systemFromHash(): number {
  const wanted = location.hash.slice(1).toLowerCase();
  return wanted ? systems.findIndex((s) => slug(s.name) === wanted) : -1;
}

/** `announce`: false si el cambio viene del propio <select>, que el lector ya lee. */
function choose(i: number, keepTour = false, announce = true): void {
  state.current = (i + systems.length) % systems.length;
  state.all = false;
  state.tourT = 0;
  if (!keepTour) state.tour = false;
  resetSystem(currentSystem());
  history.replaceState(null, '', `#${slug(currentSystem().name)}`);
  syncButtons();
  retune();
  const step = state.tour ? `, ${state.current + 1} de ${systems.length}` : '';
  panel.announce(announce ? currentSystem().name + step : '');
}

/** ‹ › y las flechas. Durante el recorrido pasan de etapa sin salir de él. */
function go(step: 1 | -1): void {
  if (!state.tour) return choose(state.current + step);
  if (step === 1) return nextStage();
  choose(state.all ? state.current : Math.max(0, state.current - 1), true);
}

function showAll(on: boolean): void {
  state.all = on;
  state.tourT = 0;
  activeSystems().forEach(resetSystem);
  syncButtons();
  retune();
  panel.announce(on ? `Los ${systems.length} sistemas a la vez` : currentSystem().name);
}

function setSpeed(mult: number): void {
  state.mult = mult;
  renderer.invalidate(); // la estela depende de la velocidad
  showTuning();
}

function setSound(on: boolean): void {
  synth ??= new Synth(state.volume);
  state.sound = on;
  if (state.sound) synth.wake();
  synth.setDrone(state.sound && state.ambient, tuning.top);
  if (!state.sound) synth.sleep(true); // cuando se apague la cola de lo que suena
  sync();
  // Las notas solo se programan con las órbitas en marcha: sin este aviso, activar el sonido
  // en pausa (así se arranca con «reducir movimiento») no hace nada y nadie explica por qué.
  if (state.sound && !state.playing) panel.announce('Sonido activado, pero la animación está en pausa: pulsa Seguir (espacio)');
}

function bindControls(): void {
  const on = <T extends HTMLElement>(sel: string, type: string, fn: (el: T) => void) => {
    const el = $<T>(sel);
    el.addEventListener(type, () => fn(el));
  };

  on<HTMLSelectElement>('#system-select', 'change', (el) => choose(Number(el.value), false, false));
  on('#btn-prev', 'click', () => go(-1));
  on('#btn-next', 'click', () => go(1));
  on('#btn-sound', 'click', () => setSound(!state.sound));
  on('#btn-play', 'click', () => {
    state.playing = !state.playing;
    sync();
  });
  on('#btn-restart', 'click', () => {
    activeSystems().forEach(resetSystem);
    renderer.invalidate();
  });
  on('#btn-all', 'click', () => {
    state.tour = false;
    showAll(!state.all);
  });
  on('#btn-tour', 'click', () => {
    state.tour = !state.tour;
    if (!state.tour) return sync();
    state.playing = true;
    if (!state.sound) setSound(true); // sin él, el recorrido pasaba entero en silencio
    choose(0, true);
  });

  on<HTMLInputElement>('#speed', 'input', (el) => {
    const v = Number(el.value);
    // Imán en ×1: sin él es casi imposible volver exactamente a la recomendada arrastrando.
    setSpeed(Math.abs(v) < SPEED_SNAP ? 1 : Math.pow(10, v));
  });
  // Los deslizadores guardan al soltar (change), no en cada paso del arrastre (input).
  on('#speed', 'change', saveSettings);
  const resetSpeed = () => {
    setSpeed(1);
    saveSettings();
  };
  on('#speed-reset', 'click', resetSpeed);
  on('#speed', 'dblclick', resetSpeed);

  on<HTMLInputElement>('#k', 'input', (el) => {
    tuning.k = Number(el.value);
    retune();
  });
  on('#k', 'change', saveSettings);
  on<HTMLInputElement>('#k-auto', 'change', (el) => {
    tuning.kAuto = el.checked;
    // Al pasar a manual se parte del k que tenía el sistema visible: sin saltos de afinación.
    if (!tuning.kAuto) tuning.k = state.all ? 1 : currentSystem().k;
    retune();
    saveSettings();
  });
  on<HTMLSelectElement>('#scale', 'change', (el) => {
    tuning.scale = el.value as ScaleId;
    retune();
    saveSettings();
  });
  on<HTMLSelectElement>('#top', 'change', (el) => {
    tuning.top = Number(el.value);
    retune();
    if (state.sound && state.ambient) synth?.setDrone(true, tuning.top); // el fondo sigue a la tónica
    saveSettings();
  });
  on<HTMLInputElement>('#vol', 'input', (el) => {
    state.volume = Number(el.value);
    synth?.setVolume(state.volume);
    showTuning();
  });
  on('#vol', 'change', saveSettings);
  on<HTMLInputElement>('#ambient', 'change', (el) => {
    state.ambient = el.checked;
    if (state.sound) synth?.setDrone(state.ambient, tuning.top);
    saveSettings();
  });

  // Desplazar la página con el dedo sobre un deslizador: el navegador mueve el valor al tocar y
  // después cancela el gesto para hacer scroll, sin devolverlo. Se restaura el de antes del toque.
  for (const el of document.querySelectorAll<HTMLInputElement>('input[type=range]')) {
    let before = el.value;
    el.addEventListener('pointerdown', () => (before = el.value));
    el.addEventListener('pointercancel', () => {
      el.value = before;
      el.dispatchEvent(new Event('input'));
      el.dispatchEvent(new Event('change'));
    });
  }

  canvas.addEventListener('click', (e) => {
    if (!state.all) return;
    const r = canvas.getBoundingClientRect();
    const cell = renderer.cellAt(e.clientX - r.left, e.clientY - r.top);
    if (cell) choose(cell.index);
  });

  document.addEventListener('keydown', (e) => {
    // Con modificador es un atajo del navegador (Alt+← es «atrás»).
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, select, textarea')) return;
    if (e.key === ' ') {
      if (target.closest('button')) return; // el espacio ya pulsa el botón enfocado
      e.preventDefault();
      // Mantener el espacio no alterna la pausa en ráfaga; mantener ←/→ sí recorre sistemas.
      if (!e.repeat) buttons.play.click();
    } else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
  });

  // Enlace a otro sistema abierto en esta misma pestaña: solo cambia el hash, no se recarga.
  window.addEventListener('hashchange', () => {
    const i = systemFromHash();
    if (i >= 0 && (i !== state.current || state.all)) choose(i);
  });

  // Pestaña oculta: rAF se detiene y la música se corta, pero el fondo ambiental seguía
  // sonando y el contexto de audio, consumiendo. Al volver se reanuda (también si iOS lo
  // dejó en «interrupted») solo si el sonido sigue activado.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) synth?.sleep();
    else if (state.sound) synth?.wake();
    void syncWakeLock();
  });

  // Si se activa «reducir movimiento» con la página abierta, se detiene la animación en marcha.
  reduceMotionMql.addEventListener('change', (e) => {
    if (e.matches && state.playing) {
      state.playing = false;
      sync();
    }
  });
}

// ── Bucle ────────────────────────────────────────────────────────────
let last = performance.now();
let lastMoved = -Infinity; // último fotograma con las órbitas en marcha
function frame(now: number): void {
  // La marca de rAF es el inicio del fotograma y puede ser anterior al performance.now()
  // de arriba (medido: de 1 a 7 ms). Sin el Math.max el primer dt salía negativo, el
  // tiempo de la simulación retrocedía y la estela pedía un degradado fuera de [0, 1].
  const dt = Math.min(0.1, Math.max(0, now - last) / 1000); // tras una pestaña oculta, no saltar de golpe
  last = now;
  if (state.playing) {
    lastMoved = now;
    step(dt, now);
    if (state.tour) stepTour(dt);
  }
  tourProgress.style.transform = `scaleX(${state.tour ? Math.min(1, state.tourT / stageSeconds()) : 0})`;
  renderer.draw(systems, state.current, state.all, state.mult, now, now - lastMoved < FLASH_SETTLE_MS);
  requestAnimationFrame(frame);
}

function step(dt: number, now: number): void {
  const audio = state.sound ? synth : null;
  const t0 = audio ? audio.now + AUDIO_LATENCY : 0;
  advance(activeSystems(), dt, state.mult, (sys, si, p, pi, frac) => {
    p.flash = now + frac * dt * 1000;
    if (!state.all) panel.flash(pi);
    if (!audio) return;
    const when = t0 + frac * dt;
    if (when - p.lastNote < MIN_NOTE_GAP) return;
    // Estéreo: con un sistema, los planetas de izquierda (rápidos) a derecha (lentos);
    // con todos, cada columna de la cuadrícula en su sitio.
    const n = sys.planets.length;
    const pan = state.all ? ((si % 6) / 5 - 0.5) * 1.2 : n > 1 ? (pi / (n - 1) - 0.5) * 0.9 : 0;
    if (audio.bell(p.freq, when, state.all ? AMP_ALL : AMP_ONE, pan, state.all ? DECAY_ALL : 1)) p.lastNote = when;
  });
}

// Cada etapa dura al menos hasta que suena el planeta más lento: con 24 s fijos no se oían
// Kepler-62 f, Kepler-90 h, Urano ni Neptuno (120 s). A menos de ×1 no se alarga más.
function stageSeconds(): number {
  if (state.all) return TOUR_ALL_SECONDS;
  const { pMax, baseSpeed } = currentSystem();
  return Math.max(TOUR_SECONDS, pMax / (baseSpeed * Math.max(1, state.mult)) + TOUR_TAIL);
}

function stepTour(dt: number): void {
  state.tourT += dt;
  if (state.tourT >= stageSeconds()) nextStage();
}

function nextStage(): void {
  if (state.all) {
    state.tour = false;
    sync();
    panel.announce('Fin del recorrido');
  } else if (state.current === systems.length - 1) showAll(true);
  else choose(state.current + 1, true);
}

// ── Arranque ─────────────────────────────────────────────────────────
function fillSelects(): void {
  // Un <optgroup> por número de planetas (los datos vienen ordenados así).
  const groups = new Map<number, string>();
  systems.forEach((s, i) => {
    const n = s.planets.length;
    groups.set(n, (groups.get(n) ?? '') + `<option value="${i}">${esc(s.name)}</option>`);
  });
  select.innerHTML = [...groups].map(([n, opts]) => `<optgroup label="${n} planetas">${opts}</optgroup>`).join('');

  const top = $<HTMLSelectElement>('#top');
  let opts = '';
  for (let m = 96; m >= 60; m--) opts += `<option value="${m}">${noteName(m)} · ${Math.round(mtof(m))} Hz</option>`;
  top.innerHTML = opts;
  top.value = String(tuning.top);
}

async function start(): Promise<void> {
  let loaded: Awaited<ReturnType<typeof loadSystems>>;
  try {
    loaded = await loadSystems();
  } catch (err) {
    console.error(err);
    panel.showError(() => void start());
    return;
  }
  const { file } = loaded;
  systems = loaded.systems;
  $('#data-credit').title = `${file.source}, consultado el ${file.retrieved}`;
  loadSettings(); // antes de fillSelects: la nota tónica fija el valor del <select> #top
  fillSelects();
  bindControls();
  // Refleja en los controles los ajustes recuperados (el resto los sincroniza showTuning).
  $<HTMLInputElement>('#vol').value = String(state.volume);
  $<HTMLInputElement>('#ambient').checked = state.ambient;
  $<HTMLSelectElement>('#scale').value = tuning.scale;
  $<HTMLInputElement>('#k-auto').checked = tuning.kAuto;
  // El «30» del HTML es solo el texto de antes de cargar: aquí manda el número real.
  buttons.all.textContent = `Los ${systems.length}`;
  buttons.tour.title = `Recorre los ${systems.length} sistemas como el vídeo`;
  for (const el of document.querySelectorAll<HTMLElement>('[inert]')) el.inert = false;
  // Si el hash nombra un sistema, se abre ese; si no existe, el de por defecto.
  state.current = Math.max(0, systemFromHash());
  syncButtons();
  retune();
  requestAnimationFrame(frame);
}

void start();
