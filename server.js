const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { hashPassword, verifyPassword } = require('./auth');
const { openDatabase } = require('./database');

const root = __dirname;
const port = Number(process.env.PORT || 3000);
const sessionLifetime = 8 * 60 * 60 * 1000;
const maxBodySize = 1024 * 1024;
const sessions = new Map();
const loginAttempts = new Map();
const publicFiles = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/admin.html', 'admin.html'],
  ['/css/style.css', 'css/style.css'],
  ['/js/main.js', 'js/main.js'],
  ['/js/admin.js', 'js/admin.js']
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  response.end(JSON.stringify(value));
}

function readJson(request, limit = maxBodySize) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;

    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        if (!rejected) reject(new HttpError(413, 'Conteúdo enviado excede o limite permitido.'));
        rejected = true;
        return;
      }
      if (!rejected) chunks.push(chunk);
    });
    request.on('end', () => {
      if (rejected) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError(400, 'Envie um JSON válido.'));
      }
    });
    request.on('error', reject);
  });
}

function text(value, field, maxLength, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string') throw new HttpError(400, `Campo inválido: ${field}.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new HttpError(400, `O campo ${field} deve ter entre 1 e ${maxLength} caracteres.`);
  }
  return normalized;
}

function recordId(value) {
  const id = text(value, 'id', 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new HttpError(400, 'Identificador inválido.');
  return id;
}

function date(value, field) {
  const normalized = text(value, field, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
  if (!match) throw new HttpError(400, `Data inválida: ${field}.`);
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (parsed.toISOString().slice(0, 10) !== normalized) throw new HttpError(400, `Data inválida: ${field}.`);
  return normalized;
}

function optionalUrl(value) {
  const url = text(value, 'link', 500, true);
  if (!url) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'Informe um link válido.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new HttpError(400, 'O link deve usar HTTP ou HTTPS.');
  return parsed.href;
}

function list(value, field, maxItems, mapper) {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new HttpError(400, `Lista inválida: ${field}.`);
  }
  const result = value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `Item inválido em ${field}.`);
    }
    return mapper(item);
  });
  const ids = result.map(item => item.id);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, `Há identificadores duplicados em ${field}.`);
  return result;
}

function validateContent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Formato de conteúdo inválido.');
  }

  const members = list(value.members, 'integrantes', 200, member => {
    const email = text(member.email, 'e-mail', 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Informe um e-mail válido para cada integrante.');
    return {
      id: recordId(member.id),
      name: text(member.name, 'nome', 120),
      role: text(member.role, 'função', 100),
      unit: text(member.unit, 'unidade', 120),
      email
    };
  });

  if (!value.sipat || typeof value.sipat !== 'object' || Array.isArray(value.sipat)) {
    throw new HttpError(400, 'Dados da SIPAT inválidos.');
  }
  const sipat = {
    title: text(value.sipat.title, 'título da SIPAT', 180),
    period: text(value.sipat.period, 'período da SIPAT', 160),
    description: text(value.sipat.description, 'descrição da SIPAT', 500),
    schedule: list(value.sipat.schedule, 'programação da SIPAT', 100, item => ({
      id: recordId(item.id),
      date: text(item.date, 'data/horário da atividade', 100),
      title: text(item.title, 'título da atividade', 180),
      description: text(item.description, 'descrição da atividade', 1000)
    }))
  };

  const news = list(value.news, 'notícias', 200, item => ({
    id: recordId(item.id),
    icon: text(item.icon, 'ícone da notícia', 8),
    category: text(item.category, 'categoria da notícia', 80),
    title: text(item.title, 'título da notícia', 180),
    summary: text(item.summary, 'resumo da notícia', 1000),
    date: date(item.date, 'data da notícia'),
    url: optionalUrl(item.url)
  }));

  const events = list(value.events, 'eventos', 200, item => ({
    id: recordId(item.id),
    date: date(item.date, 'data do evento'),
    time: text(item.time, 'horário do evento', 40),
    location: text(item.location, 'local do evento', 160),
    title: text(item.title, 'título do evento', 180),
    category: text(item.category, 'categoria do evento', 80)
  }));

  return { members, sipat, news, events };
}

function cookies(request) {
  return Object.fromEntries((request.headers.cookie || '').split(';').map(part => {
    const separator = part.indexOf('=');
    if (separator < 0) return ['', ''];
    return [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
  }));
}

function currentSession(request) {
  const token = cookies(request).cipa_session;
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin || !request.headers.host) throw new HttpError(403, 'Origem da requisição não autorizada.');
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new HttpError(403, 'Origem da requisição não autorizada.');
  }
  if (parsed.host.toLowerCase() !== request.headers.host.toLowerCase()) {
    throw new HttpError(403, 'Origem da requisição não autorizada.');
  }
}

function requireJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    throw new HttpError(415, 'O conteúdo deve ser enviado como JSON.');
  }
}

function setSessionCookie(response, token) {
  const secure = process.env.CIPA_COOKIE_SECURE === 'true'
    || (process.env.CIPA_COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production');
  const secureFlag = secure ? '; Secure' : '';
  response.setHeader('Set-Cookie', `cipa_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetime / 1000}${secureFlag}`);
}

function clearSessionCookie(response) {
  const secure = process.env.CIPA_COOKIE_SECURE === 'true'
    || (process.env.CIPA_COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production');
  response.setHeader('Set-Cookie', `cipa_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
}

async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('A porta configurada é inválida.');
  const database = openDatabase();
  const userCount = database.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount === 0) {
    database.close();
    throw new Error('Nenhum usuário está cadastrado. Execute "npm run user:add -- <usuario>".');
  }
  const contentRow = database.prepare('SELECT payload FROM content WHERE id = 1').get();
  let content = validateContent(JSON.parse(contentRow.payload));
  let contentRevision = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const dummyHash = await hashPassword(randomBytes(32).toString('hex'));

  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');

    try {
      let requestUrl;
      let pathname;
      try {
        requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
        pathname = decodeURIComponent(requestUrl.pathname);
      } catch {
        throw new HttpError(400, 'Endereço de requisição inválido.');
      }

      if (pathname === '/api/content' && request.method === 'GET') {
        return sendJson(response, 200, content, { ETag: `"${contentRevision}"` });
      }

      if (pathname === '/api/auth/login' && request.method === 'POST') {
        requireSameOrigin(request);
        requireJson(request);
        const body = await readJson(request, 16 * 1024);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (username.length > 64 || password.length > 1024) throw new HttpError(400, 'Usuário ou senha inválidos.');

        const ip = request.socket.remoteAddress || 'unknown';
        const attemptKey = `${ip}:${username.toLowerCase()}`;
        let attempts = loginAttempts.get(attemptKey);
        const now = Date.now();
        if (attempts && attempts.blockedUntil > now) throw new HttpError(429, 'Muitas tentativas. Aguarde 15 minutos e tente novamente.');
        if (attempts && attempts.blockedUntil && attempts.blockedUntil <= now) attempts = null;
        if (attempts && attempts.count >= 5) {
          attempts.blockedUntil = now + 15 * 60 * 1000;
          attempts.lastAttempt = now;
          loginAttempts.set(attemptKey, attempts);
          throw new HttpError(429, 'Muitas tentativas. Aguarde 15 minutos e tente novamente.');
        }
        const currentAttempts = attempts || { count: 0, blockedUntil: 0, lastAttempt: now };
        currentAttempts.count += 1;
        currentAttempts.lastAttempt = now;
        loginAttempts.set(attemptKey, currentAttempts);

        const user = database.prepare('SELECT username, password_hash FROM users WHERE username = ?').get(username);
        const valid = await verifyPassword(password, user ? user.password_hash : dummyHash);
        if (!user || !valid) {
          if (currentAttempts.count >= 5) currentAttempts.blockedUntil = now + 15 * 60 * 1000;
          throw new HttpError(401, 'Usuário ou senha inválidos.');
        }

        loginAttempts.delete(attemptKey);
        const token = randomBytes(32).toString('base64url');
        sessions.set(token, { username: user.username, expiresAt: Date.now() + sessionLifetime });
        setSessionCookie(response, token);
        return sendJson(response, 200, { username: user.username });
      }

      if (pathname === '/api/auth/session' && request.method === 'GET') {
        const session = currentSession(request);
        if (!session) throw new HttpError(401, 'Sessão não autenticada.');
        return sendJson(response, 200, { username: session.username });
      }

      if (pathname === '/api/auth/logout' && request.method === 'POST') {
        requireSameOrigin(request);
        const session = currentSession(request);
        if (session) sessions.delete(session.token);
        clearSessionCookie(response);
        return sendJson(response, 200, { ok: true });
      }

      if (pathname === '/api/content' && request.method === 'PUT') {
        requireSameOrigin(request);
        if (!currentSession(request)) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
        if (!request.headers['if-match']) throw new HttpError(428, 'Recarregue o conteúdo antes de salvar.');
        if (request.headers['if-match'] !== `"${contentRevision}"`) {
          throw new HttpError(409, 'O conteúdo foi atualizado por outro membro. Recarregue o CMS antes de salvar.');
        }
        requireJson(request);
        const updatedContent = validateContent(await readJson(request));
        database.prepare('UPDATE content SET payload = ?, updated_at = ? WHERE id = 1')
          .run(JSON.stringify(updatedContent), new Date().toISOString());
        content = updatedContent;
        contentRevision = createHash('sha256').update(JSON.stringify(content)).digest('hex');
        return sendJson(response, 200, { ok: true }, { ETag: `"${contentRevision}"` });
      }

      if (pathname.startsWith('/api/')) throw new HttpError(404, 'Recurso não encontrado.');
      if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, 'Método não permitido.');

      const relativePath = publicFiles.get(pathname);
      if (!relativePath) throw new HttpError(404, 'Página não encontrada.');
      const file = path.join(root, relativePath);
      const data = await fs.readFile(file);
      const contentTypes = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8'
      };
      response.writeHead(200, {
        'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      response.end(request.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error instanceof HttpError) return sendJson(response, error.status, { error: error.message });
      console.error('Falha ao processar requisição:', error);
      return sendJson(response, 500, { error: 'Erro interno do servidor.' });
    }
  });

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    for (const [ip, attempt] of loginAttempts) {
      if (now - attempt.lastAttempt > 15 * 60 * 1000) loginAttempts.delete(ip);
    }
  }, 60 * 1000);
  cleanup.unref();

  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Portal CIPA disponível na porta ${port}.`);
  });
}

main().catch(error => {
  console.error(`Não foi possível iniciar o Portal CIPA: ${error.message}`);
  process.exitCode = 1;
});
