import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 3000);

function page(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>
${body}
</body>
</html>
`;
}

const DASHBOARD = page(
  'Dashboard',
  `<h1>Dashboard</h1>
<p><a href="/settings/billing">Billing settings</a></p>`,
);

const BILLING = page(
  'Billing',
  `<h1>Billing</h1>
<p id="plan">Current plan: Free</p>
<button type="button" id="upgrade">Upgrade to Pro</button>
<script>
  document.getElementById('upgrade').addEventListener('click', function () {
    document.getElementById('plan').textContent = 'Pro plan is active';
    document.querySelector('h1').textContent = 'Billing updated';
  });
</script>`,
);

function send(res, status, contentType, body) {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(body);
}

const HTML = 'text/html; charset=utf-8';
const TEXT = 'text/plain; charset=utf-8';

const server = createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET' && pathname === '/') {
    return send(res, 200, HTML, DASHBOARD);
  }
  if (req.method === 'GET' && pathname === '/settings/billing') {
    return send(res, 200, HTML, BILLING);
  }
  if (req.method === 'GET' && pathname === '/healthz') {
    return send(res, 200, TEXT, 'ok');
  }
  return send(res, 404, TEXT, 'Not found');
});

server.listen(PORT, () => {
  console.log(`listening on http://localhost:${PORT}`);
});
