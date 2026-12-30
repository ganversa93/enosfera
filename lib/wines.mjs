// ══ Trasformazioni pure sui dati vino — senza DOM, senza Supabase ══
// Estratte da index.html per lo stesso motivo di lib/scoring.mjs: un
// file senza dipendenze dal browser è importabile sia dall'app sia dai
// test (tests/wines.test.mjs, node --test).

// Normalizza una riga (parziale o completa, a seconda di quali colonne
// sono state selezionate — vedi LIGHT_WINE_COLUMNS/HEAVY_WINE_COLUMNS in
// index.html) nella forma camelCase usata dal resto dell'app. Un campo
// non selezionato nella query resta undefined: è così che si distingue
// "non ancora scaricato" da "scaricato e vuoto" (null).
export function mapWineRow(row) {
  return {
    ...row,
    aisParams:   row.ais_params,
    fisarParams: row.fisar_params,
    fisarDescParams: row.fisar_desc_params,
    aisDescParams: row.ais_desc_params,
    aisScore:    row.ais_score,
    fisarScore:  row.fisar_score,
    onavParams:  row.onav_params,
    onavScore:   row.onav_score,
    onvNote:     row.onv_note,
    fisDescParams: row.fis_params,
    olfNote:     row.olf_note,
    gustNote:    row.gust_note,
    fpNote:      row.fp_note,
    degSchema:   row.deg_schema,
    tastingDate:  row.tasting_date,
    tastingPlace: row.tasting_place,
    shopCategory: row.shop_category,
    frontImg:    row.front_img,
    backImg:     row.back_img,
    // 'cellar_positions' in row (non row.cellar_positions || []): una
    // query parziale che non ha selezionato questa colonna non deve
    // produrre un default "svuotato" — altrimenti unito con
    // Object.assign su un vino già in cache (vedi ensureWineHeavyLoaded
    // in index.html) ne cancellerebbe silenziosamente la posizione reale.
    cellarPositions: 'cellar_positions' in row ? (row.cellar_positions || []) : undefined,
    wineryId:    'winery_id' in row ? (row.winery_id || null) : undefined,
  };
}

// Prossimo blocco di card da aggiungere al DOM per l'infinite scroll
// "visivo" della griglia (renderGrid/appendGridBatch in index.html): i
// dati sono già tutti in memoria, qui si decide solo quanti renderizzare
// alla volta. Resa pura per poterla testare senza un browser.
export function nextGridBatch(list, renderedCount, batchSize) {
  return list.slice(renderedCount, renderedCount + batchSize);
}
