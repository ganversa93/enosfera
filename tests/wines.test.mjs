// node --test tests/wines.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapWineRow, nextGridBatch } from '../lib/wines.mjs';

test('mapWineRow: riga completa viene rimappata in camelCase', () => {
  const w = mapWineRow({
    id: 'w1', name: 'Barolo', ais_params: { limp: 5 }, ais_score: 90,
    deg_schema: 'ais', cellar_positions: [{ l1: 'Cantina' }], winery_id: 'wy1',
  });
  assert.equal(w.aisParams.limp, 5);
  assert.equal(w.aisScore, 90);
  assert.equal(w.degSchema, 'ais');
  assert.deepEqual(w.cellarPositions, [{ l1: 'Cantina' }]);
  assert.equal(w.wineryId, 'wy1');
});

test('mapWineRow: cellarPositions assente diventa array vuoto, non undefined', () => {
  const w = mapWineRow({ id: 'w1', name: 'Barolo' });
  assert.deepEqual(w.cellarPositions, []);
});

test('mapWineRow: wineryId assente diventa null, non undefined', () => {
  const w = mapWineRow({ id: 'w1', name: 'Barolo' });
  assert.equal(w.wineryId, null);
});

test('mapWineRow: una colonna non selezionata (fetch leggero) resta undefined, non null', () => {
  // ais_params non è nella riga: significa "non ancora scaricato" — va
  // distinto da null ("scaricato e il vino non ha quella scheda").
  const light = mapWineRow({ id: 'w1', name: 'Barolo', deg_schema: 'ais' });
  assert.equal(light.aisParams, undefined);

  const heavyButEmpty = mapWineRow({ id: 'w1', ais_params: null });
  assert.equal(heavyButEmpty.aisParams, null);
});

test('nextGridBatch: restituisce il blocco successivo rispettando la dimensione', () => {
  const list = Array.from({ length: 75 }, (_, i) => ({ id: i }));
  const b1 = nextGridBatch(list, 0, 30);
  assert.equal(b1.length, 30);
  assert.equal(b1[0].id, 0);
  const b2 = nextGridBatch(list, 30, 30);
  assert.equal(b2.length, 30);
  assert.equal(b2[0].id, 30);
  const b3 = nextGridBatch(list, 60, 30);
  assert.equal(b3.length, 15); // ultimo blocco, più corto
});

test('nextGridBatch: oltre la fine della lista restituisce un array vuoto', () => {
  const list = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(nextGridBatch(list, 2, 30), []);
  assert.deepEqual(nextGridBatch(list, 100, 30), []);
});
