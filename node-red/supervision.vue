<template>
  <div class="alarmseal" lang="fr">
    <header class="as-bar">
      <a class="as-brand" href="#supervision"><span class="as-logo" aria-hidden="true">∿</span>AlarmSeal</a>
      <nav aria-label="Supervision">
        <a href="#supervision">Supervision</a><a href="#journal">Journal</a><a href="#diagnostic">Diagnostic</a>
      </nav>
      <span class="as-machine"><span aria-hidden="true"></span>Moteur 01</span>
    </header>

    <section class="as-hero" id="supervision" aria-labelledby="as-title">
      <div>
        <p class="as-kicker">Surveillance conditionnelle industrielle</p>
        <h1 id="as-title">Supervision du moteur</h1>
      </div>
      <div class="as-linkbox">
        <span class="as-mode">{{ modeLabel }}</span>
        <span :class="['as-pill', connection.tone]"><i></i>{{ connection.label }}</span>
        <span class="as-muted">Dernière réception · {{ time(telemetry?.received_at) }}</span>
      </div>
    </section>

    <section class="as-metrics" aria-label="Indicateurs principaux">
      <article class="as-card" v-for="card in metrics" :key="card.label">
        <div class="as-card-label"><span :class="['as-icon', 'as-icon-' + card.icon]" aria-hidden="true">{{ card.symbol }}</span>{{ card.label }}</div>
        <strong :class="['as-value', card.tone, { 'as-value-text': card.text }]">{{ card.value }}<small v-if="card.unit">{{ card.unit }}</small></strong>
        <p>{{ card.note }}</p>
      </article>
    </section>

    <div class="as-columns">
      <section class="as-panel as-chart" aria-labelledby="as-curve">
        <div class="as-panel-head">
          <div><h2 id="as-curve">Température récente</h2><p>Mesures courantes · heure de réception</p></div>
          <span class="as-panel-tag">°C</span>
        </div>
        <div class="as-plot">
          <canvas ref="plot" role="img" :aria-label="plotDescription"></canvas>
          <p v-if="!validHistory" class="as-chart-empty">En attente de mesures valides</p>
        </div>
        <div class="as-legend"><span><i></i>Mesure</span><span><i></i>Alerte à 70 °C</span><span><i></i>Retour à 65 °C</span></div>
      </section>

      <section class="as-panel as-system" aria-labelledby="as-system-title">
        <div class="as-panel-head"><div><h2 id="as-system-title">État du système</h2><p>Liaison et journal embarqué</p></div></div>
        <dl>
          <div><dt>Alerte ESP32</dt><dd>{{ motor }}</dd></div>
          <div><dt>Broker MQTT</dt><dd><span :class="['as-pill', state?.broker ? 'as-good' : 'as-neutral']"><i></i>{{ state?.broker ? 'Connecté' : 'Indisponible' }}</span></dd></div>
          <div><dt>Récupérés et vérifiés</dt><dd>{{ state?.counts?.recovered ?? '—' }}</dd></div>
          <div><dt>Messages rejetés</dt><dd>{{ state?.counts?.rejected ?? '—' }}</dd></div>
          <div><dt>Événements manquants</dt><dd>{{ state?.sync?.missing ?? '—' }}</dd></div>
          <div><dt>Pertes déclarées</dt><dd>{{ state?.dropped ?? '—' }}</dd></div>
        </dl>
        <p v-if="syncNotice" class="as-note" role="status">{{ syncNotice }}</p>
      </section>
    </div>

    <section class="as-panel as-diagnostic" id="diagnostic" aria-labelledby="as-diagnostic-title">
      <div><h2 id="as-diagnostic-title">Diagnostic du voyant</h2><p>Test de 3 secondes · l’alerte locale reste prioritaire.</p></div>
      <div class="as-action">
        <span role="status" :class="['as-pill', command.tone]">{{ command.label }}</span>
        <button type="button" :disabled="!state?.can_command || sending || webOffline" @click="testLed"><span aria-hidden="true">◉</span> Tester le voyant</button>
      </div>
    </section>

    <section class="as-panel as-journal" id="journal" aria-labelledby="as-journal-title">
      <div class="as-panel-head"><div><h2 id="as-journal-title">Journal des événements</h2><p>Transitions d’alerte validées par le serveur</p></div><span class="as-panel-tag">{{ state?.counts?.verified ?? 0 }} vérifiés</span></div>
      <div class="as-table-wrap" tabindex="0" role="region" aria-label="Tableau des événements vérifiés">
        <table>
          <thead><tr><th scope="col">N°</th><th scope="col">Type</th><th scope="col">Température</th><th scope="col">Vibrations</th><th scope="col">Origine</th><th scope="col">Réception</th><th scope="col">Verdict</th></tr></thead>
          <tbody>
            <tr v-if="!state?.events?.length"><td colspan="7" class="as-empty">Aucun événement vérifié reçu.</td></tr>
            <tr v-for="event in state?.events" :key="event.seq">
              <td class="as-number">{{ event.seq }}</td><td>{{ eventName(event) }}</td><td>{{ temperature(event.temperature_deci_c) }}</td>
              <td>{{ vibration(event.vibration_index) }}</td><td>{{ origin(event.offline) }}</td><td>{{ dateTime(event.received_at) }}</td>
              <td><span class="as-pill as-good">{{ event.offline ? 'Récupérée — Vérifiée' : 'Vérifiée' }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="as-panel as-journal as-rejections" aria-labelledby="as-rejections-title">
      <div class="as-panel-head"><div><h2 id="as-rejections-title">Messages rejetés</h2><p>Copies modifiées, formats invalides et ruptures de chaîne</p></div></div>
      <div class="as-table-wrap" tabindex="0" role="region" aria-label="Tableau des messages rejetés">
        <table>
          <thead><tr><th scope="col">N°</th><th scope="col">Type</th><th scope="col">Température</th><th scope="col">Vibrations</th><th scope="col">Réception</th><th scope="col">Verdict</th><th scope="col">Motif</th></tr></thead>
          <tbody>
            <tr v-if="!state?.rejections?.length"><td colspan="7" class="as-empty">Aucun message rejeté.</td></tr>
            <tr v-for="(event, index) in state?.rejections" :key="index">
              <td class="as-number">{{ event.seq ?? '—' }}</td><td>{{ eventName(event) }}</td><td>{{ temperature(event.temperature_deci_c) }}</td>
              <td>{{ vibration(event.vibration_index) }}</td><td>{{ dateTime(event.received_at) }}</td>
              <td><span class="as-pill as-bad">Intégrité non vérifiée — Rejetée</span></td><td>{{ rejectionName(event.reason) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<script>
export default {
  data() {
    return {
      sending: false, commandError: '', observer: null, webOffline: false,
      timeFormat: new Intl.DateTimeFormat('fr-FR', { timeStyle: 'medium' }),
      shortTime: new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      fullTime: new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'medium' }),
      numberFormat: new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 })
    };
  },
  computed: {
    state() { return this.msg?.payload; },
    modeLabel() {
      if (this.state?.mode === 'demo') return 'Démonstration · simulateur';
      if (this.state?.mode === 'public-demo') return 'Démonstration · broker public';
      return this.state?.mode === 'real' ? 'Mode réel · intégration Wokwi' : 'Initialisation';
    },
    telemetry() { return this.state?.telemetry; },
    connection() {
      const connections = {
        waiting: { label: 'En attente de données', tone: 'as-neutral' },
        online: { label: 'En ligne', tone: 'as-good' },
        stale: { label: 'Périmée', tone: 'as-warn' },
        recovering: { label: 'Reprise en cours', tone: 'as-info' },
        incomplete: { label: 'Reprise incomplète', tone: 'as-bad' }
      };
      if (this.webOffline) return { label: 'Serveur inaccessible', tone: 'as-warn' };
      return connections[this.state?.connection] ?? connections.waiting;
    },
    motor() { return this.telemetry ? (this.telemetry.alarm_active ? 'Alerte' : 'Normal') : 'Inconnu'; },
    validHistory() { return this.state?.history?.some(point => Number.isFinite(point.temperature_deci_c)); },
    plotDescription() {
      if (!this.validHistory) return 'Aucune température valide.';
      return 'Courbe des températures reçues avec seuils à 65 et 70 degrés Celsius.';
    },
    metrics() {
      const m = this.telemetry;
      const temp = !!m?.temperature_valid;
      const vib = !!m?.vibration_valid;
      const measures = Boolean(m);
      return [
        { label: 'Température', icon: 'temp', symbol: '♨', value: temp ? this.numberFormat.format(m.temperature_deci_c / 10) : measures ? 'Mesure invalide' : '—',
          unit: temp ? '°C' : '', text: measures && !temp, note: 'Alerte ≥ 70 °C · Retour ≤ 65 °C', tone: measures && !temp ? 'as-warn' : '' },
        { label: 'Indice vibratoire', icon: 'wave', symbol: '∿', value: vib ? m.vibration_index : measures ? 'Mesure invalide' : '—',
          unit: vib ? '/100' : '', text: measures && !vib, note: 'Alerte ≥ 70 · Retour ≤ 60', tone: measures && !vib ? 'as-warn' : '' },
        { label: 'État du moteur', icon: 'motor', symbol: '◈', value: this.motor, text: true, note: 'Dernier état communiqué par l’ESP32',
          tone: measures ? (m.alarm_active ? 'as-bad' : 'as-good') : 'as-neutral' },
        { label: 'État de la liaison', icon: 'link', symbol: '⌁', value: this.connection.label, text: true, tone: this.connection.tone,
          note: this.webOffline || this.state?.connection === 'stale' ? 'Dernières données conservées' :
            'Péremption après ' + this.numberFormat.format((this.state?.stale_ms ?? 10000) / 1000) + ' s sans télémétrie' }
      ];
    },
    command() {
      const commandStatuses = {
        pending: { label: 'En attente', tone: 'as-info' },
        test_lance: { label: 'Test lancé', tone: 'as-good' },
        alerte_prioritaire: { label: 'Alerte prioritaire', tone: 'as-warn' },
        refusee: { label: 'Refusée', tone: 'as-bad' },
        timeout: { label: 'Pas de réponse', tone: 'as-warn' }
      };
      if (this.commandError) return { label: this.commandError, tone: 'as-bad' };
      if (this.sending) return commandStatuses.pending;
      return commandStatuses[this.state?.command?.status] ?? { label: 'Aucun test lancé', tone: 'as-neutral' };
    },
    syncNotice() {
      return ({
        missing: 'Reprise incomplète. Des numéros annoncés manquent au journal.',
        summary_timeout: 'Reprise incomplète. Le résumé authentifié n’a pas été reçu.',
        chain_break: 'Reprise incomplète. Le dernier code annoncé diffère du code enregistré.',
        rollback: 'Reprise incomplète. Le dernier numéro annoncé est antérieur au journal.',
        server_restart: 'Reprise interrompue par un redémarrage du serveur.'
      })[this.state?.sync?.reason];
    }
  },
  watch: {
    state() { this.webOffline = false; this.$nextTick(() => this.draw()); }
  },
  mounted() {
    this.observer = new ResizeObserver(() => this.draw());
    this.observer.observe(this.$refs.plot);
    this.$socket.on('disconnect', this.disconnectView);
    this.draw();
  },
  beforeUnmount() {
    this.observer?.disconnect();
    this.$socket.off('disconnect', this.disconnectView);
  },
  methods: {
    disconnectView() { this.webOffline = true; },
    time(value) { return value == null ? '—' : this.timeFormat.format(value); },
    dateTime(value) { return value == null ? '—' : this.fullTime.format(value); },
    temperature(value) { return value == null ? '—' : this.numberFormat.format(value / 10) + ' °C'; },
    vibration(value) { return value == null ? '—' : value + '/100'; },
    origin(value) { return value == null ? '—' : value ? 'Hors ligne' : 'En ligne'; },
    eventName(event) {
      return ({
        temp_over: 'Surchauffe', temp_clear: 'Fin de surchauffe',
        vib_over: 'Vibration excessive', vib_clear: 'Fin d’alerte vibratoire',
        telemetry: 'Télémétrie', 'sync/summary': 'Résumé de reprise',
        'command/result': 'Résultat de commande', events: 'Événement'
      })[event.type ?? event.topic] ?? '—';
    },
    rejectionName(reason) {
      return ({ hmac: 'HMAC invalide', format: 'Format invalide', sequence_gap: 'Numéro inattendu',
        sequence_conflict: 'Conflit de numéro', chain_break: 'Chaîne interrompue' })[reason] ?? '—';
    },
    async testLed() {
      this.commandError = '';
      this.sending = true;
      try {
        const response = await fetch('/api/alarmseal/test-led', { method: 'POST' });
        if (!response.ok) this.commandError = response.status === 409 ? 'Commande indisponible' : 'Échec de la demande';
      } catch {
        this.commandError = 'Serveur inaccessible';
      } finally {
        this.sending = false;
      }
    },
    draw() {
      const canvas = this.$refs.plot;
      if (!canvas) return;
      const points = this.state?.history ?? [];
      const values = points.flatMap(point => point.temperature_deci_c == null ? [] : [point.temperature_deci_c / 10]);
      const min = Math.floor(Math.min(30, ...values) / 10) * 10;
      const max = Math.ceil(Math.max(90, ...values) / 10) * 10;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!width || !height) return;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      const ctx = canvas.getContext('2d');
      ctx.scale(ratio, ratio);
      const left = 38, right = width - 18, top = 12, bottom = height - 25;
      const y = v => bottom - (v - min) / (max - min) * (bottom - top);
      const first = points.at(0)?.received_at;
      const last = points.at(-1)?.received_at;
      const span = last - first;
      const x = ms => span ? left + (ms - first) / span * (right - left) : (left + right) / 2;
      const horizontal = (value, color, dashed = false) => {
        ctx.setLineDash(dashed ? [5, 5] : []);
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(left, y(value));
        ctx.lineTo(right, y(value));
        ctx.stroke();
      };
      ctx.font = '12px Inter, system-ui, sans-serif';
      ctx.fillStyle = '#64748B';
      for (let index = 0; index <= 4; index++) {
        const tick = Math.round(min + index * (max - min) / 4);
        horizontal(tick, '#E2E8F0');
        ctx.fillText(tick, 4, y(tick) + 4);
      }
      horizontal(70, '#B35A21', true);
      horizontal(65, '#16835F', true);
      ctx.setLineDash([]);
      if (points.length) {
        const steps = span >= 120000 && width > 440 ? 4 : span >= 60000 ? 2 : 1;
        for (let index = 0; index <= steps; index++) {
          const t = first + span * index / steps;
          if ((!span && index) || (index && this.shortTime.format(t) === this.shortTime.format(first + span * (index - 1) / steps))) continue;
          const label = this.shortTime.format(t);
          const pos = Math.min(width - ctx.measureText(label).width - 1, x(t) - ctx.measureText(label).width / 2);
          ctx.fillText(label, pos, height - 4);
        }
      }
      ctx.strokeStyle = '#5068FF';
      ctx.fillStyle = '#5068FF';
      ctx.lineWidth = 2.3;
      let previous = null;
      for (const point of points) {
        if (point.temperature_deci_c == null) { previous = null; continue; }
        const py = y(point.temperature_deci_c / 10), px = x(point.received_at);
        ctx.beginPath();
        if (previous && point.received_at - previous.received_at < (this.state?.stale_ms ?? 10000)) {
          ctx.moveTo(x(previous.received_at), y(previous.temperature_deci_c / 10));
          ctx.lineTo(px, py);
          ctx.stroke();
        } else {
          ctx.arc(px, py, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
        previous = point;
      }
    }
  }
};
</script>

<style>
body:has(.alarmseal), .v-main:has(.alarmseal), .v-application:has(.alarmseal) { background: #f4f5f7 !important; }
.v-main:has(.alarmseal) { padding: 0 !important; }
.v-main:has(.alarmseal) .nrdb-ui-page .v-container,
.v-main:has(.alarmseal) .nrdb-ui-page .v-row { max-width: none; padding: 0; margin: 0; }
.v-main:has(.alarmseal) .nrdb-ui-group { margin: 0; padding: 0; box-shadow: none; border: none; background: transparent; }
.v-main:has(.alarmseal) .nrdb-ui-widget { background: transparent; padding: 0; }
body:has(.alarmseal) .pwa-toast { display: none; }
.alarmseal {
  --as-brand: #5068ff;
  --as-ink: #172033;
  --as-muted: #64748b;
  --as-border: #e2e8f0;
  --as-paper: #fff;
  box-sizing: border-box;
  width: min(100%, 1440px);
  max-width: 100%;
  margin: 0 auto;
  padding: 0 clamp(18px, 3.7vw, 58px) 42px;
  font: 400 15px/1.46 Inter, 'Segoe UI', system-ui, sans-serif;
  color: var(--as-ink);
}
.alarmseal *, .alarmseal *::before, .alarmseal *::after { box-sizing: inherit; }
.alarmseal :where(h1,h2,p,dl,dd) { margin: 0; }
.alarmseal :where(h2) { font-size: 1.29rem; font-weight: 750; line-height: 1.2; letter-spacing: -.025em; }
.alarmseal :where(a,button):focus-visible, .as-table-wrap:focus-visible { outline: 2px solid #273ac3; outline-offset: 4px; }
.alarmseal :where(section) { scroll-margin-top: 20px; }
.as-bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; min-height: 65px; border-bottom: 1px solid #dbe0eb; }
.as-brand { display: inline-flex; align-items: center; gap: 9px; color: var(--as-ink); text-decoration: none; font-size: 1.22rem; font-weight: 800; letter-spacing: -.04em; }
.as-logo { display: grid; place-items: center; width: 31px; height: 31px; border-radius: 7px; color: white; background: var(--as-brand); font-size: 25px; line-height: 1; }
.as-bar nav { display: flex; gap: clamp(12px, 3vw, 34px); align-self: stretch; }
.as-bar nav a { display: grid; place-items: center; color: #536078; font-weight: 600; font-size: .88rem; text-decoration: none; border-bottom: 2px solid transparent; }
.as-bar nav a:first-child { color: #364bdf; border-color: var(--as-brand); }
.as-bar nav a:hover { color: #3449d9; }
.as-machine { display: inline-flex; align-items: center; gap: 8px; font-size: .85rem; font-weight: 700; white-space: nowrap; }
.as-machine span { width: 10px; height: 10px; border: 1.5px solid var(--as-brand); border-radius: 2px; transform: rotate(45deg); }
.as-hero { display: grid; grid-template-columns: minmax(0,1fr) minmax(220px,266px); gap: 28px; align-items: end; margin: 31px 0 22px; }
.as-kicker { color: #465478; font-size: .9rem; font-weight: 650; margin-bottom: 5px !important; }
.alarmseal h1 { font-size: clamp(2.55rem, 5.3vw, 5.05rem); font-weight: 780; letter-spacing: -.074em; line-height: .99; color: var(--as-brand); }
.as-linkbox { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 7px 11px; padding: 12px 14px; border: 1px solid #a5afff; background: #f8f9ff; align-self: center; }
.as-linkbox::after { content: ''; position: absolute; width: 29px; height: 3px; right: -1px; bottom: -1px; background: var(--as-brand); }
.as-mode { color: #3e4bb1; font-size: .8rem; font-weight: 700; width: 100%; }
.as-muted { color: var(--as-muted); font-size: .81rem; }
.as-metrics { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 14px; margin-bottom: 16px; }
.as-card, .as-panel { background: var(--as-paper); border: 1px solid var(--as-border); border-radius: 9px; box-shadow: 0 1px 2px #17203308; }
.as-card { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-height: 124px; padding: 13px 16px; }
.as-card-label { display: flex; align-items: center; gap: 9px; font-size: .9rem; font-weight: 700; }
.as-icon { display: grid; place-items: center; width: 26px; height: 26px; color: #3e51df; background: #edf0ff; border-radius: 6px; font: 700 1.08rem/1 system-ui; }
.as-icon-temp { position: relative; font-size: 0; }
.as-icon-temp::before { content: ''; position: absolute; width: 6px; height: 12px; top: 5px; left: 10px; border: 1.5px solid currentColor; border-radius: 4px; }
.as-icon-temp::after { content: ''; position: absolute; width: 8px; height: 8px; top: 13px; left: 9px; border: 1.5px solid currentColor; border-radius: 50%; background: #edf0ff; }
.as-value { font-size: 2.29rem; font-weight: 780; letter-spacing: -.058em; line-height: 1.06; font-variant-numeric: tabular-nums; }
.as-value small { margin-left: 5px; font-size: 1rem; color: #56637c; font-weight: 650; letter-spacing: -.015em; }
.as-value-text { font-size: clamp(1.15rem, 2.15vw, 1.68rem); line-height: 1.12; letter-spacing: -.038em; margin: 4px 0 3px; }
.alarmseal :where(.as-card p,.as-panel p) { color: #59677e; font-size: .83rem; }
.as-card p { margin-top: auto; }
.as-columns { display: grid; grid-template-columns: minmax(0,2fr) minmax(0,1fr); gap: 16px; margin-bottom: 16px; }
.as-panel { padding: 16px 18px; min-width: 0; }
.as-panel-head { display: flex; gap: 12px; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; }
.as-panel-head p, .as-diagnostic p { margin-top: 4px !important; }
.as-panel-tag { flex-shrink: 0; color: #4254cf; font-size: .79rem; font-weight: 750; border: 1px solid #dce2ff; background: #f4f6ff; border-radius: 5px; padding: 3px 7px; }
.as-plot { position: relative; }
.as-plot canvas { display: block; width: 100%; height: 171px; }
.as-chart-empty { position: absolute; left: 51%; top: 48%; transform: translate(-50%,-50%); color: #4a5670 !important; font-weight: 620; background: #fff; padding: 6px 8px; white-space: nowrap; }
.as-legend { display: flex; flex-wrap: wrap; gap: 5px 16px; justify-content: center; margin-top: 7px; font-size: .8rem; color: #526078; font-weight: 560; }
.as-legend span { display: inline-flex; align-items: center; gap: 6px; }
.as-legend i { width: 14px; border-top: 2px solid #5068ff; }
.as-legend span:nth-child(2) i { border-color: #b35a21; border-top-style: dashed; }
.as-legend span:nth-child(3) i { border-color: #16835f; border-top-style: dashed; }
.as-system dl > div { display: flex; justify-content: space-between; gap: 12px; align-items: center; padding: 7px 0; border-top: 1px solid #edf0f5; font-size: .86rem; }
.as-system dt { color: #526078; }
.as-system dd { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.as-pill { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 3px 8px; border-radius: 5px; font-size: .77rem; line-height: 1.3; font-weight: 720; }
.as-pill i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.as-good { color: #135e47; }
.as-warn { color: #8b490e; }
.as-bad { color: #a13137; }
.as-info { color: #3449d9; }
.as-neutral { color: #526078; }
.as-pill.as-good { background: #e5f5ed; }
.as-pill.as-warn { background: #fff1df; }
.as-pill.as-bad { background: #fbe8e9; }
.as-pill.as-info { background: #ebefff; }
.as-pill.as-neutral { background: #eef1f6; }
.as-note { margin-top: 6px !important; padding: 6px 9px; border-left: 2px solid #b94143; background: #fff3f3; color: #872932 !important; }
.as-diagnostic { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; border-top: 2px solid #9daaff; }
.as-action { display: flex; align-items: center; gap: 12px; }
.as-action button { display: inline-flex; align-items: center; gap: 7px; min-height: 38px; background: #4055e7; padding: 7px 13px; border-radius: 6px; color: white; font: inherit; font-weight: 650; white-space: nowrap; cursor: pointer; }
.as-action button:hover:not(:disabled) { background: #2e40c5; }
.as-action button:disabled { color: #647189; background: #edf0f6; cursor: not-allowed; }
.as-journal { margin-bottom: 16px; }
.as-table-wrap { overflow: auto; }
.as-journal table { width: 100%; min-width: 755px; border-collapse: collapse; text-align: left; font-size: .87rem; font-variant-numeric: tabular-nums; }
.as-journal th { color: #53617a; background: #f5f7fa; font-size: .81rem; font-weight: 650; }
.as-journal td, .as-journal th { border-bottom: 1px solid #edf0f5; padding: 8px 10px; white-space: nowrap; }
.as-journal .as-empty { color: #59677e; padding: 12px 10px; }
.as-number { color: #4357d5; font-weight: 750; }
.as-rejections h2 { color: #922f37; }
@media (max-width: 900px) {
  .as-hero { grid-template-columns: minmax(0,1fr) minmax(200px,238px); }
  .as-metrics { grid-template-columns: repeat(2, minmax(0,1fr)); }
  .as-columns { grid-template-columns: minmax(0,1.5fr) minmax(0,1fr); }
}
@media (max-width: 650px) {
  .as-bar { flex-wrap: wrap; gap: 4px 10px; padding-top: 8px; }
  .as-bar nav { order: 3; width: 100%; min-height: 34px; }
  .as-hero { grid-template-columns: minmax(0,1fr); gap: 14px; margin: 20px 0 16px; }
  .as-linkbox { width: fit-content; max-width: 100%; }
  .as-columns { grid-template-columns: minmax(0,1fr); }
  .as-card { padding: 10px 11px; min-height: 108px; }
  .as-card-label { gap: 5px; }
  .as-panel { padding: 13px 12px; }
  .as-diagnostic { align-items: flex-start; flex-direction: column; }
  .as-plot canvas { height: 150px; }
}
</style>
