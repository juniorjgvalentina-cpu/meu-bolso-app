const { randomBytes } = require('crypto');

// Cabecalhos de seguranca basicos (sem dependencia externa).
// Nao liga CSP de proposito: as telas usam scripts dentro do HTML.
function cabecalhosSeguranca(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
}

// Limitador de tentativas em memoria, por IP. Gratuito e sem biblioteca.
// (Se o servidor reiniciar, o contador zera - serve pra frear abuso, nao
// como trava absoluta.)
function limitar({ janelaMs, maximo, mensagem }) {
  const hits = new Map();
  setInterval(() => {
    const agora = Date.now();
    for (const [chave, v] of hits) if (v.expira <= agora) hits.delete(chave);
  }, 60 * 1000).unref();

  return function (req, res, next) {
    const chave = req.ip || 'sem-ip';
    const agora = Date.now();
    let v = hits.get(chave);
    if (!v || v.expira <= agora) {
      v = { n: 0, expira: agora + janelaMs };
      hits.set(chave, v);
    }
    v.n++;
    if (v.n > maximo) {
      res.setHeader('Retry-After', Math.ceil((v.expira - agora) / 1000));
      return res.status(429).json({ erro: mensagem || 'Muitas tentativas. Espere um pouco e tente de novo.' });
    }
    next();
  };
}

// Ticket de uso unico (60s) pra baixar arquivo sem pôr o token de acesso na URL.
const tickets = new Map();
function criarTicket(dados) {
  const id = randomBytes(24).toString('hex');
  tickets.set(id, { dados, expira: Date.now() + 60 * 1000 });
  return id;
}
function usarTicket(id) {
  const t = tickets.get(id);
  if (!t) return null;
  tickets.delete(id); // uso unico
  return t.expira > Date.now() ? t.dados : null;
}
setInterval(() => {
  const agora = Date.now();
  for (const [id, t] of tickets) if (t.expira <= agora) tickets.delete(id);
}, 30 * 1000).unref();

module.exports = { cabecalhosSeguranca, limitar, criarTicket, usarTicket };
