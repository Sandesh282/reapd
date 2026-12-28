const express = require('express');

const app = express();
const port = Number(process.env.PORT || 3000);

app.get('/health', (_req, res) => {
  res.status(200).type('text/plain').send('ok');
});

app.get('/', (_req, res) => {
  res.status(200).type('text/html').send(`<!doctype html><html><body><h1>reapd-fixture-express</h1><p>port=${port}</p></body></html>`);
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Express fixture listening on 0.0.0.0:${port}`);
});
