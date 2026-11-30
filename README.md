# Ingeniarte · ¿Cuánto cuesta?

Quiz en vivo para celulares. El servidor (`server.js`) muestra la página y conecta en tiempo real al anfitrión con los participantes. No usa librerías externas.

## Direcciones

- Participantes: `https://TU-APP.onrender.com`
- Anfitrión (pantalla proyectada): `https://TU-APP.onrender.com/host`

## Publicar en Render

1. Sube `index.html`, `server.js` y `package.json` a un repositorio de GitHub.
2. En Render: **New → Web Service** → elige el repositorio.
3. Runtime: **Node**. Build Command: `npm install`. Start Command: `npm start`. Plan: **Free**.
4. Oprime **Deploy**. Render te da el enlace.

## Probar en tu computador

```
npm start
```

Abre `http://localhost:3000/host`.
