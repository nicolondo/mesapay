# Fuentes del estudio de competencia

Estos CSV son el conjunto **publicable** que entregó la verificación
independiente (`ESQUEMA.md` documenta el contrato de lectura y `CAMBIOS.md`
lo que cambió frente al primer levantamiento). Son la única fuente de cifras
de `/comparativa` y del PDF.

## Cómo actualizar

1. Reemplaza los CSV con la versión nueva (mismos nombres, mismas columnas
   base, columnas nuevas al final).
2. `node scripts/build-competencia.mjs` — valida y regenera
   `src/content/competencia/estudio.json`.
3. `node scripts/build-competencia-pdf.mjs` — regenera el PDF de
   `public/comparativa/`.
4. `npx vitest run src/content/competencia/` — el guardarraíl comprueba que
   los CSV pasan la validación y que el JSON no quedó viejo.

El script falla, con archivo y línea, si falta una celda de la taxonomía, si
un valor no es `si|parcial|no|no_verificado`, si una cifra publicada no trae
URL y fecha, si un ejemplo de costo no trae sus condiciones, si una fila «no
calculable» no explica el motivo, o si un «no» de la matriz no trae la
exclusión expresa de la fuente.

## Qué NO viene del verificador

- `taxonomia.csv`, `perfiles.csv`, `meta.csv` y `pendientes.csv`: los
  mantiene este repositorio. En `meta.csv`, `verificado` pasa a `si` sólo
  cuando el dueño lo autorice: mientras sea `no`, la página responde
  `noindex` y el PDF sale marcado como borrador.
- `mesapay_funcionalidades.csv`: el inventario de MESAPAY reducido a
  `id, valor, nota` pública. El script rechaza cualquier ruta de código.
