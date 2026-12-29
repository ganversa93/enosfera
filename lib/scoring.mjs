// ══ Logica di calcolo dei punteggi di degustazione — pura, senza DOM ══
// Estratta da index.html (recalcAIS/calcFISAR/calcONAV) perché un file
// senza dipendenze dal browser può essere importato sia dall'app sia
// dai test (tests/scoring.test.mjs, node --test). index.html continua a
// leggere/scrivere il form e chiama queste funzioni solo per il calcolo:
// a parità di input il risultato deve restare identico a prima.

// AIS: media dei voti su una scala che somma 53 punti massimi (le voci
// della scheda ufficiale), riportata a centesimi.
export function aisScoreFromRatings(ratings) {
  if (!ratings.length) return 0;
  const sum = ratings.reduce((a, b) => a + b, 0);
  return Math.round((sum / 53) * 100);
}

// FISAR: tre sezioni (aspetto/profumo/gusto) ciascuna con un proprio
// sotto-totale normalizzato, sommate fino a un massimo di 100.
// `values` è un array di { v, sec: 'asp'|'pro'|'gu', optional? }.
export function fisarScoreFromValues(values) {
  let asp = 0, aspMax = 0, pro = 0, gu = 0;
  values.forEach(({ v, sec, optional }) => {
    if (sec === 'asp') { if (!optional || v >= 0) { asp += Math.max(0, v); aspMax += 5; } }
    if (sec === 'pro') { pro += Math.max(0, v); }
    if (sec === 'gu')  { gu  += Math.max(0, v); }
  });
  const aspScore = aspMax > 0 ? Math.round((asp / aspMax) * 20) : 0;
  const proScore = Math.round((pro / 30) * 30);
  const guScore  = Math.round((gu  / 50) * 50);
  const total    = Math.min(100, aspScore + proScore + guScore);
  return { aspScore, proScore, guScore, total };
}

// ONAV: quattro sottogruppi (vista/olfatto/gusto/giudizio) che sommano
// esattamente a 100 (18+30+44+8) — somma diretta, senza normalizzare.
// `values` è un array di { v, touched, sec: 'vista'|'olfatto'|'gusto'|'giudizio' }.
export function onavScoreFromValues(values) {
  let vista = 0, olfatto = 0, gusto = 0, giudizio = 0;
  values.forEach(({ v, touched, sec }) => {
    const val = touched ? v : 0;
    if (sec === 'vista')         vista += val;
    else if (sec === 'olfatto')  olfatto += val;
    else if (sec === 'gusto')    gusto += val;
    else if (sec === 'giudizio') giudizio += val;
  });
  const total = Math.min(100, vista + olfatto + gusto + giudizio);
  return { vista, olfatto, gusto, giudizio, total };
}
