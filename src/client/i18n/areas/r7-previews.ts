import type { AreaCatalog } from ".";

/** Texts added by seventh December 2026 audit (attachments and previews). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["1 row", "1 fila", "1 ligne", "1 Zeile", "1 linha", "1 row"],
  ["{n} rows", "{n} filas", "{n} lignes", "{n} Zeilen", "{n} linhas", "{n} na row"],
  ["1 column", "1 columna", "1 colonne", "1 Spalte", "1 coluna", "1 column"],
  ["{n} columns", "{n} columnas", "{n} colonnes", "{n} Spalten", "{n} colunas", "{n} na column"],
  ["Showing the first {n} columns.", "Se muestran las primeras {n} columnas.", "Affichage des {n} premières colonnes.", "Die ersten {n} Spalten werden angezeigt.", "Mostrando as primeiras {n} colunas.", "Ipinapakita ang unang {n} na column."],
  ["This file has too many columns for a table, so it shows as text.", "Este archivo tiene demasiadas columnas para una tabla, así que se muestra como texto.", "Ce fichier a trop de colonnes pour un tableau : il s'affiche donc en texte.", "Diese Datei hat zu viele Spalten für eine Tabelle und wird daher als Text angezeigt.", "Este arquivo tem colunas demais para uma tabela, por isso é exibido como texto.", "Masyadong marami ang column ng file na ito para sa table, kaya ipinapakita ito bilang text."],
  ["More attachments couldn't be loaded: {error}", "No se pudieron cargar más archivos adjuntos: {error}", "Impossible de charger plus de pièces jointes : {error}", "Weitere Anhänge konnten nicht geladen werden: {error}", "Não foi possível carregar mais anexos: {error}", "Hindi ma-load ang iba pang attachment: {error}"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;
