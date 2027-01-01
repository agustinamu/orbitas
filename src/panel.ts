// Panel lateral (ficha del sistema, como en el vídeo) y lecturas de la mesa de afinación.
import { $, esc, fmt } from './dom';
import { AUTO_SPAN, noteName, type Tuning } from './music';
import { MAX_ORBIT_SPREAD, type System } from './systems';

const HIT_MS = 140; // duración del resaltado de la fila al sonar
const PAUSED_HINT = 'en pausa: pulsa Seguir';

const fmtDays = (p: number) => fmt(p, p < 100 ? 2 : p < 1000 ? 1 : 0);

/** Qué significan «≈ 3:2» y «en ritmo», con la primera resonancia del propio sistema. */
function ratioHelp(sys: System): string {
  const ratio = sys.planets.find((p) => p.ratio)?.ratio;
  if (!ratio) return '';
  const [fast, slow] = ratio.split(':');
  return `<p><b>≈ ${ratio}</b>: mientras un planeta da ${fast} vueltas, el siguiente da ${slow}.${
    sys.inRhythm ? ' <b>En ritmo</b>: pasa algo así entre todos los vecinos.' : ''
  }</p>`;
}

export interface TuningView {
  sys: System; // sistema visible (para la velocidad en días y su k)
  all: boolean;
  mult: number;
  playing: boolean;
  tuning: Tuning;
  volume: number;
}

export class Panel {
  private info = $('#info');
  private how = $('#how');
  private live = $('#sr-status');
  private rows: HTMLElement[] = [];
  private timers: number[] = [];
  private el = {
    rate: $('#rate'),
    speed: $<HTMLInputElement>('#speed'),
    speedOut: $('#speed-out'),
    speedReset: $<HTMLButtonElement>('#speed-reset'),
    k: $<HTMLInputElement>('#k'),
    kOut: $('#k-out'),
    kHint: $('#k-hint'),
    vol: $<HTMLInputElement>('#vol'),
    volOut: $('#vol-out'),
  };

  // Anuncio puntual en la región «live» discreta (no en #info, que se reconstruye al afinar).
  // Con '' se vacía, para que el siguiente aviso se lea aunque repita el texto anterior.
  announce(msg: string): void {
    this.live.textContent = msg;
  }

  // Al reconstruir la ficha, cancela los resaltados de fila aún pendientes del sistema anterior:
  // sus setTimeout apuntarían a <li> que ya no existen (o a filas distintas tras el re-render).
  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  showSystem(sys: System): void {
    this.clearTimers();
    const wide = sys.planets.some((p) => p.name.length > 2); // «Mercurio» frente a «b»
    const badges = [
      sys.inRhythm ? '<span class="badge">en ritmo</span>' : '',
      sys.compressed
        ? `<span class="badge dim" title="La órbita exterior está más de ${MAX_ORBIT_SPREAD} veces más lejos que la interior: se comprimen para que quepan">escala comprimida</span>`
        : '',
    ].join('');
    this.info.innerHTML = `<h2>${esc(sys.name)}</h2>
      <p class="star">${esc(sys.star)}</p><p class="dist">${esc(sys.dist)}</p>
      <p class="fact">${esc(sys.fact)}</p>
      <div class="badges">${badges}</div>
      <ul class="planets${wide ? ' wide' : ''}">${sys.planets
        .map(
          (p) => `<li style="--c:${p.color}">
            <span class="name">${esc(p.name)}</span>
            <span class="period">${fmtDays(p.period)} días</span>
            <span class="ratio">${p.ratio ? `≈ ${p.ratio}` : ''}</span>
            <span class="note" title="${fmt(p.freq, 1)} Hz">${p.freq < 20 ? 'inaudible' : noteName(p.midi)}</span>
          </li>`,
        )
        .join('')}</ul>`;
    this.rows = [...this.info.querySelectorAll<HTMLElement>('li')];
    this.how.hidden = false;
    this.how.innerHTML = `<p>Cada planeta suena al cruzar la línea vertical.</p>${ratioHelp(sys)}`;
  }

  showAll(systems: System[]): void {
    this.clearTimers();
    const n = systems.reduce((a, s) => a + s.planets.length, 0);
    this.info.innerHTML = `<h2>Los ${systems.length} a la vez</h2>
      <p class="star">${n} planetas</p><p class="dist">Cada sistema a su propia velocidad</p>
      <p class="fact">Elige un sistema para escucharlo solo</p>`;
    this.rows = [];
    this.how.hidden = true; // taparía la cuadrícula
  }

  showError(retry: () => void): void {
    this.info.innerHTML = '<p class="error" role="alert">No se pudieron cargar los datos.</p><button type="button">Reintentar</button>';
    const button = $<HTMLButtonElement>('#info button');
    button.addEventListener('click', () => {
      button.disabled = true;
      retry();
    });
  }

  flash(i: number): void {
    const li = this.rows[i];
    if (!li) return;
    li.classList.add('hit');
    clearTimeout(this.timers[i]);
    this.timers[i] = window.setTimeout(() => li.classList.remove('hit'), HIT_MS);
  }

  // Los <output> no son región «live» (inundaban el lector al arrastrar o cambiar de sistema):
  // el mismo texto va en el aria-valuetext de su deslizador.
  showTuning({ sys, all, mult, playing, tuning, volume }: TuningView): void {
    const { el } = this;
    const daysPerSec = sys.baseSpeed * mult;
    const rate = all ? `velocidad × ${fmt(mult, mult < 10 ? 2 : 0)}` : `1 segundo = ${fmt(daysPerSec, daysPerSec < 10 ? 1 : 0)} días`;
    el.speedOut.textContent = rate;
    // En pausa no suena nada aunque el sonido esté activado (con «reducir movimiento» se
    // arranca así): se dice aquí, junto a las órbitas paradas.
    el.rate.textContent = playing ? rate : PAUSED_HINT;
    // En la cuadrícula pisaría la etiqueta del último sistema; ya está en la mesa de afinación.
    // El aviso de pausa sí se muestra: no está en ningún otro sitio.
    el.rate.hidden = all && playing;
    el.speed.value = String(Math.log10(mult));
    el.speed.setAttribute('aria-valuetext', rate);
    el.speedReset.disabled = mult === 1;

    // En auto con todos a la vez no hay un k único: cada sistema tiene el suyo.
    const k = tuning.kAuto ? (all ? null : sys.k) : tuning.k;
    el.k.disabled = tuning.kAuto;
    if (k !== null) el.k.value = String(k);
    const kText = k === null ? 'k auto' : `k = ${fmt(k, 2)}`;
    el.kOut.textContent = kText;
    el.k.setAttribute('aria-valuetext', kText);
    el.kHint.innerHTML =
      k === null
        ? `Cada sistema se comprime hasta caber en ${fmt(AUTO_SPAN / 12, 1)} octavas.`
        : `Órbita el doble de rápida → nota <b>${fmt(12 * k, 1)}</b> semitonos más aguda${k === 1 ? ' (relación real)' : ''}.`;
    const volText = `${Math.round(volume * 100)} %`;
    el.volOut.textContent = volText;
    el.vol.setAttribute('aria-valuetext', volText);
  }
}
