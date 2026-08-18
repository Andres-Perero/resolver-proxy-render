# VOE Proxy para Render (IP estable)

Resolve + proxy en el **mismo proceso** → mismo IP de salida → el token de VOE no se rompe como en Cloudflare Workers.

## Deploy en Render

1. Crea un **Web Service** en https://render.com
2. Conecta este repo o sube la carpeta `voe-render`
3. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance:** Free está bien para pruebas (se duerme a los 15 min de inactividad)
4. Tras el deploy, copia la URL, ej: `https://voe-proxy-xxxx.onrender.com`

## Player

En `player-voe.html` cambia:

```js
const API_BASE = 'https://TU-SERVICIO.onrender.com';
```

## Endpoints

- `GET /api/voe?url=https://voe.sx/e/ID` → JSON con `proxied_mp4` / `proxied`
- `GET /proxy?url=<url firmada>` → stream MP4 o m3u8 reescrito
- `GET /health`

## Nota free tier

Render free **se apaga** tras ~15 min sin tráfico. La primera petición puede tardar 30–60 s (cold start). Para uso continuo: plan de pago o un VPS barato.
