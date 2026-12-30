# Sin Cortes

Reproductor de música sin anuncios, sin cuentas y sin conexión. Es una app web que se instala en la pantalla de inicio del teléfono.

- Agregas tus propios archivos de audio (MP3, M4A, FLAC, OGG, WAV) y quedan guardados en el dispositivo.
- «Buscar música libre» busca en Internet Archive grabaciones con licencia Creative Commons o de dominio público y las guarda en el dispositivo.
- Una vez instalada abre y suena sin Internet.
- Con el teléfono bloqueado la música sigue y los controles salen en la pantalla de bloqueo.

## Archivos

| Archivo | Para qué sirve |
| --- | --- |
| `index.html`, `app.css`, `app.js` | La app. No hay paso de compilación. |
| `sw.js` | Guarda la app en el dispositivo para abrirla sin red. Al cambiar cualquier archivo, sube el número de `CACHE`. |
| `manifest.webmanifest`, `icons/` | Nombre e iconos para instalarla. |
| `fonts/` | Tipografías Big Shoulders Display e Instrument Sans, con sus licencias (SIL Open Font License). |

## Probarla en la computadora

```
python3 -m http.server 8000
```

y abre `http://localhost:8000`.
