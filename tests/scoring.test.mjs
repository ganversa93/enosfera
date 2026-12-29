// node --test tests/scoring.test.mjs
// Nessuna dipendenza esterna: usa solo node:test + node:assert, coerente
// con "niente package manager" per il codice di produzione — questi test
// sono infrastruttura di sviluppo, non vengono pubblicati con l'app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aisScoreFromRatings, fisarScoreFromValues, onavScoreFromValues } from '../lib/scoring.mjs';

test('AIS: nessun voto dato → 0', () => {
  assert.equal(aisScoreFromRatings([]), 0);
});

test('AIS: somma dei voti riportata a centesimi su 53 punti massimi', () => {
  // scheda piena a punteggio massimo: qualunque combinazione che somma 53
  assert.equal(aisScoreFromRatings([53]), 100);
  assert.equal(aisScoreFromRatings([26, 27]), 100); // arrotondato per eccesso da 99.99..
});

test('AIS: punteggio a metà scala', () => {
  // 26.5/53 = 50% esatto
  assert.equal(aisScoreFromRatings([13, 13.5]), 50);
});

test('FISAR: scheda vuota (tutti zero) → 0', () => {
  const values = [
    { v: 0, sec: 'asp' }, { v: 0, sec: 'pro' }, { v: 0, sec: 'gu' },
  ];
  const { total } = fisarScoreFromValues(values);
  assert.equal(total, 0);
});

test('FISAR: campo opzionale (effervescenza) con v=-1 (N/A) non entra nel massimo aspetto', () => {
  const withNA = fisarScoreFromValues([
    { v: 5, sec: 'asp' }, { v: -1, sec: 'asp', optional: true },
  ]);
  // aspMax = 5 (solo il campo non-N/A conta), asp = 5 → aspScore = round(5/5*20) = 20
  assert.equal(withNA.aspScore, 20);

  const withValue = fisarScoreFromValues([
    { v: 5, sec: 'asp' }, { v: 3, sec: 'asp', optional: true },
  ]);
  // aspMax = 10, asp = 8 → round(8/10*20) = 16
  assert.equal(withValue.aspScore, 16);
});

test('FISAR: valori negativi non opzionali non vanno sotto zero nel conteggio', () => {
  const { proScore } = fisarScoreFromValues([{ v: -5, sec: 'pro' }]);
  assert.equal(proScore, 0);
});

test('FISAR: totale clampato a 100 anche se le sezioni sommerebbero di più', () => {
  const { total } = fisarScoreFromValues([
    { v: 5, sec: 'asp' }, // aspScore max 20
    { v: 30, sec: 'pro' }, // proScore max 30
    { v: 50, sec: 'gu' }, // guScore max 50
  ]);
  assert.equal(total, 100);
});

test('ONAV: campi non toccati non contano, anche se avessero un valore residuo', () => {
  const { total } = onavScoreFromValues([
    { v: 6, touched: false, sec: 'vista' },
    { v: 8, touched: true, sec: 'olfatto' },
  ]);
  assert.equal(total, 8);
});

test('ONAV: somma diretta dei quattro sottogruppi, senza normalizzare', () => {
  const { vista, olfatto, gusto, giudizio, total } = onavScoreFromValues([
    { v: 18, touched: true, sec: 'vista' },
    { v: 30, touched: true, sec: 'olfatto' },
    { v: 44, touched: true, sec: 'gusto' },
    { v: 8, touched: true, sec: 'giudizio' },
  ]);
  assert.equal(vista, 18);
  assert.equal(olfatto, 30);
  assert.equal(gusto, 44);
  assert.equal(giudizio, 8);
  assert.equal(total, 100);
});

test('ONAV: totale clampato a 100 anche oltre il massimo teorico', () => {
  const { total } = onavScoreFromValues([
    { v: 18, touched: true, sec: 'vista' },
    { v: 30, touched: true, sec: 'olfatto' },
    { v: 44, touched: true, sec: 'gusto' },
    { v: 20, touched: true, sec: 'giudizio' }, // oltre l'8 previsto dalla scheda ufficiale
  ]);
  assert.equal(total, 100);
});
