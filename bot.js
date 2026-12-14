// Bot voli weekend: apre il Fare Finder di Ryanair in un browser invisibile e
// legge le offerte che la pagina stessa carica. Solo uso personale.
// Uso: node bot.js                    tutti i weekend dei prossimi 3 mesi abbondanti
//      node bot.js --a-turno          i 4 weekend più vicini e, a rotazione, un terzo degli altri (per il giro di ogni ora)
//      node bot.js --weekend 4        solo i primi 4 weekend
//      node bot.js --solo-pagina      rifà la dashboard senza cercare
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG = {
  aeroporti: ['BGY', 'MXP'], // Ryanair non compare tra i voli di Linate
  budget: 40,
  weekend: Number(process.argv[process.argv.indexOf('--weekend') + 1]) || 15,
  vicini: 4, // con --a-turno questi si controllano sempre
  turni: 3,
  pausaMs: 1500, // pausa tra una pagina e l'altra, per non caricare il sito
};

// Giorni contati dal giovedì. Gli orari sono di partenza, in ora locale.
const COMBINAZIONI = [
  { id: 'gio-sab', out: 0, ret: 2, outDa: '17:30', outA: '23:59', retDa: '16:00' },
  { id: 'gio-dom', out: 0, ret: 3, outDa: '17:30', outA: '23:59', retDa: '00:00' },
  { id: 'ven-dom', out: 1, ret: 3, outDa: '17:30', outA: '23:59', retDa: '16:00' },
  { id: 'ven-lun', out: 1, ret: 4, outDa: '17:30', outA: '23:59', retDa: '16:00' },
  { id: 'sab-dom', out: 2, ret: 3, outDa: '00:00', outA: '12:00', retDa: '17:30' },
  { id: 'sab-lun', out: 2, ret: 4, outDa: '00:00', outA: '12:00', retDa: '16:00' },
];

const DATA = path.join(__dirname, 'data');
const attendi = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const piu = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const leggi = (f, vuoto) => {
  const p = path.join(DATA, f);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : vuoto;
};

class Bloccato extends Error {}

async function apriBrowser() {
  const candidati = [
    process.env.BROWSER_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
  ];
  const exe = candidati.find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error('Nessun browser trovato (Edge o Chrome)');
  // Profilo nuovo a ogni giro: equivale alla navigazione in incognito.
  const profilo = fs.mkdtempSync(path.join(os.tmpdir(), 'voli-'));
  const proc = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profilo}`, '--window-size=1280,1600', 'about:blank'], { stdio: 'ignore', windowsHide: true });

  const filePorta = path.join(profilo, 'DevToolsActivePort');
  for (let i = 0; i < 60 && !fs.existsSync(filePorta); i++) await attendi(250);
  await attendi(300);
  const porta = fs.readFileSync(filePorta, 'utf8').split('\n')[0].trim();
  const schede = await (await fetch(`http://127.0.0.1:${porta}/json/list`)).json();
  const ws = new WebSocket(schede.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = ko; });

  let n = 0;
  const attese = new Map();
  const ascoltatori = new Set();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const a = attese.get(m.id);
      attese.delete(m.id);
      if (m.error) a.ko(new Error(m.error.message)); else a.ok(m.result);
    } else ascoltatori.forEach((f) => f(m));
  };
  const invia = (method, params = {}) => new Promise((ok, ko) => {
    attese.set(++n, { ok, ko });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await invia('Network.enable');
  await invia('Page.enable');
  await invia('Network.setBlockedURLs', { urls: ['*.jpg*', '*.png*', '*.webp*', '*.woff2*'] });

  const chiudi = async () => {
    const uscito = new Promise((r) => proc.once('exit', r));
    await Promise.race([invia('Browser.close').catch(() => {}), attendi(2000)]);
    await Promise.race([uscito, attendi(5000)]);
    if (proc.exitCode === null) proc.kill();
    try { fs.rmSync(profilo, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  };
  return { invia, ascoltatori, chiudi };
}

function indirizzo(q) {
  const p = new URLSearchParams({
    originIata: q.da, destinationIata: 'ANY', isReturn: 'true', isMacDestination: 'false', promoCode: '',
    adults: 1, teens: 0, children: 0, infants: 0, dateOut: q.dataOut, dateIn: q.dataRet, isExactDate: 'true',
    outboundFromHour: q.outDa, outboundToHour: q.outA, inboundFromHour: q.retDa, inboundToHour: '23:59',
    priceValueTo: CONFIG.budget, currency: 'EUR', isFlexibleDay: 'false',
  });
  return `https://www.ryanair.com/it/it/fare-finder?${p}`;
}

// Apre la pagina dei risultati e restituisce le offerte che la pagina riceve.
function leggiPagina(b, q) {
  return new Promise((ok, ko) => {
    const richieste = new Map();
    const offerte = [];
    let fine;
    const chiudi = (err) => {
      clearTimeout(fine); clearTimeout(limite); b.ascoltatori.delete(ascolta);
      if (err) ko(err); else ok(offerte);
    };
    const limite = setTimeout(() => chiudi(new Error('nessuna risposta entro 30 secondi')), 30000);
    const ascolta = async ({ method, params }) => {
      if (method === 'Network.responseReceived') {
        const { url, status } = params.response;
        if ([403, 429].includes(status) && (params.type === 'Document' || url.includes('/farfnd/'))) {
          return chiudi(new Bloccato(`il sito ha risposto ${status}`));
        }
        if (!url.includes('/roundTripFares')) return;
        const u = new URL(url).searchParams;
        if (u.get('departureAirportIataCode') !== q.da || u.get('outboundDepartureDateFrom') !== q.dataOut
          || u.get('inboundDepartureDateFrom') !== q.dataRet) return;
        if (status !== 200) return chiudi(new Error(`risposta ${status}`));
        richieste.set(params.requestId, true);
      } else if (method === 'Network.loadingFinished' && richieste.has(params.requestId)) {
        try {
          const r = await b.invia('Network.getResponseBody', { requestId: params.requestId });
          offerte.push(...(JSON.parse(r.body).fares || []));
          clearTimeout(fine);
          fine = setTimeout(() => chiudi(), 1500); // lascia arrivare eventuali pagine successive
        } catch (e) { chiudi(e); }
      }
    };
    b.ascoltatori.add(ascolta);
    b.invia('Page.navigate', { url: indirizzo(q) }).catch(chiudi);
  });
}

const ora = (t) => t.slice(11, 16);
const tratta = (v) => ({
  compagnia: 'Ryanair', volo: v.flightNumber, da: v.departureAirport.iataCode, a: v.arrivalAirport.iataCode,
  partenza: v.departureDate.slice(0, 16), arrivo: v.arrivalDate.slice(0, 16), prezzo: v.price.value,
});

function orariValidi(o, c) {
  const a = ora(o.outbound.departureDate);
  const r = ora(o.inbound.departureDate);
  return a >= c.outDa && a <= c.outA && r >= c.retDa;
}

async function cerca(b, q, c) {
  const trovate = await leggiPagina(b, q);
  const buone = trovate.filter((o) => orariValidi(o, c));
  // Il sito filtra solo a ore intere (17:30 diventa 17:00) e mostra un volo per meta:
  // se ne scarto uno troppo presto, riprovo dalle 18:00 per non perdere quello dopo.
  if (buone.length < trovate.length) {
    await attendi(CONFIG.pausaMs);
    const su = (h) => (h === '17:30' ? '18:00' : h);
    const viste = new Set(buone.map((o) => o.outbound.arrivalAirport.iataCode));
    const altre = await leggiPagina(b, { ...q, outDa: su(q.outDa), retDa: su(q.retDa) });
    buone.push(...altre.filter((o) => orariValidi(o, c) && !viste.has(o.outbound.arrivalAirport.iataCode)));
  }
  return buone;
}

// Mette i dati dentro la pagina: dashboard.html è un file unico che si apre ovunque.
function scriviPagina(risultato, storico) {
  const js = JSON.stringify({ ...risultato, storico }).replace(/</g, '\\u003c');
  const modello = fs.readFileSync(path.join(__dirname, 'modello.html'), 'utf8');
  const pagina = modello.replace('/*DATI*/', () => `window.DATI = ${js};`);
  fs.writeFileSync(path.join(__dirname, 'dashboard.html'), pagina);
  // Copia per Firebase Hosting: online va solo questa cartella, non il bot né i dati grezzi.
  fs.mkdirSync(path.join(__dirname, 'sito'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'sito', 'index.html'), pagina);
}

async function main() {
  if (process.argv.includes('--solo-pagina')) return scriviPagina(leggi('voli.json'), leggi('storico.json', {}));
  fs.mkdirSync(DATA, { recursive: true });
  const inizio = new Date();
  const prima = leggi('voli.json', { offerte: [] });
  const storico = leggi('storico.json', {});
  const vecchie = new Map(prima.offerte.map((o) => [o.id, o]));
  const offerte = new Map();
  const errori = [];
  const riuscite = new Set();
  let pagine = 0;
  let bloccato = false;

  const oggi = piu(new Date(), 0);
  let giovedi = piu(oggi, (4 - oggi.getDay() + 7) % 7 || 7);
  const giovedis = Array.from({ length: CONFIG.weekend }, (_, i) => piu(giovedi, i * 7));
  const aTurno = process.argv.includes('--a-turno'), turno = Math.floor(Date.now() / 36e5) % CONFIG.turni;
  const daFare = giovedis.filter((_, i) => !aTurno || i < CONFIG.vicini || i % CONFIG.turni === turno);
  const inProgramma = new Set(daFare.map(iso));
  // Salva anche a metà giro, così la dashboard si riempie un weekend alla volta.
  const salva = (inCorso) => {
    // Le ricerche non riuscite non cancellano ciò che si sapeva: resta, segnato come non riverificato.
    const tutte = new Map(offerte);
    for (const v of prima.offerte) {
      const chiave = `${v.da}_${v.andata.partenza.slice(0, 10)}_${v.ritorno.partenza.slice(0, 10)}`;
      if (!riuscite.has(chiave) && v.andata.partenza.slice(0, 10) >= iso(oggi)) tutte.set(v.id, inProgramma.has(v.weekend) ? { ...v, stato: 'non riverificata' } : v);
    }

    const risultato = {
      aggiornato: new Date().toISOString(), durataSec: Math.round((Date.now() - inizio) / 1000), budget: CONFIG.budget,
      weekend: giovedis.map(iso), ricerche: pagine, ricercheTotali: daFare.length * COMBINAZIONI.length * CONFIG.aeroporti.length,
      bloccato, inCorso, errori, offerte: [...tutte.values()].sort((x, y) => x.totale - y.totale),
    };
    fs.writeFileSync(path.join(DATA, 'voli.json'), JSON.stringify(risultato, null, 1));
    fs.writeFileSync(path.join(DATA, 'storico.json'), JSON.stringify(storico, null, 1));
    scriviPagina(risultato, storico);
    return risultato;
  };

  const b = await apriBrowser();
  try {
    giro: for (const g of daFare) {
      for (const c of COMBINAZIONI) for (const da of CONFIG.aeroporti) {
      const q = { da, dataOut: iso(piu(g, c.out)), dataRet: iso(piu(g, c.ret)), outDa: c.outDa, outA: c.outA, retDa: c.retDa };
      const nome = `${da} ${q.dataOut} > ${q.dataRet}`;
      try {
        const trovate = await cerca(b, q, c);
        pagine++;
        riuscite.add(`${da}_${q.dataOut}_${q.dataRet}`);
        for (const o of trovate) {
          const andata = tratta(o.outbound);
          const ritorno = tratta(o.inbound);
          const totale = Math.round((andata.prezzo + ritorno.prezzo) * 100) / 100;
          if (totale > CONFIG.budget) continue;
          const id = [da, andata.a, q.dataOut, q.dataRet].join('_');
          const v = vecchie.get(id);
          const arrivo = o.outbound.arrivalAirport;
          offerte.set(id, {
            id, weekend: iso(g), combinazione: c.id, da, a: andata.a, citta: arrivo.name, paese: arrivo.countryName,
            andata, ritorno, totale, stato: !v ? 'nuova' : totale < v.totale ? 'scesa' : 'uguale', prima: v?.totale ?? null, visto: new Date().toISOString(),
          });
          const s = (storico[id] ??= []);
          if (s.at(-1)?.prezzo !== totale) s.push({ quando: inizio.toISOString(), prezzo: totale });
        }
        console.log(`${nome}: ${trovate.length}`);
      } catch (e) {
        errori.push({ ricerca: nome, motivo: e.message });
        console.log(`${nome}: ERRORE ${e.message}`);
        if (e instanceof Bloccato) { bloccato = true; break giro; } // mai insistere su un blocco
      }
      await attendi(CONFIG.pausaMs);
      }
      salva(true);
    }
  } finally {
    await b.chiudi();
  }

  const risultato = salva(false);
  console.log(`Fine: ${risultato.offerte.length} offerte, ${pagine}/${risultato.ricercheTotali} ricerche, ${errori.length} errori, ${risultato.durataSec}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
