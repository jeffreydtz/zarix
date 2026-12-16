# ZARIX TFI v2.13 — fuentes de figuras conservadas

Esta carpeta ya no contiene el Word/xlsx ni el plan v2.13. El documento TIF vigente está en [`docs/tif/Zarix_TIF_Jeffrey_Dietz.docx`](../Zarix_TIF_Jeffrey_Dietz.docx). Las fuentes de diagramas actuales están en [`docs/tif/v2.28`](../v2.28/README.md).

Se conservan acá:

- `diagramas/` y `figures/` — snapshot histórico que v2.28 todavía cita para figuras que coincidían con lo impreso (PT01/PT05/PT07/PT09, UC-General, DOM-*, ARQ-*, CFG-01).
- `assets/` — logo UAI usado al generar esas figuras.
- `casos_prueba.csv` — matriz de casos que leen `scripts/test-technical-traceability.py` y `scripts/build-technical-traceability.py` (`npm run test:technical`).
- `evidence/` — evidencia de verificación de v2.13 (incluye `firmas_observadas.json` y el resto de dumps citados por la tesis). Los snapshots `.ts`/`.tsx` de esa carpeta son archivo histórico; `tsconfig.json` los excluye para que `tsc` no los compile contra el código actual.
- `modelo_financiero.csv`, `matriz_negocio_v2.13.csv`, `guia_defensa_v2.13.md` — modelo, matriz de negocio y guía de defensa de v2.13.
