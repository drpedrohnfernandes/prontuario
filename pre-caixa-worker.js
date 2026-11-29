/* ============================================================
   CAIXA DE ENTRADA DA PRÉ-CONSULTA (Cloudflare Worker)
   ------------------------------------------------------------
   Guarda, por pouco tempo, as pré-consultas que os pacientes enviam,
   até o Principal buscar. Tudo chega aqui JÁ CRIPTOGRAFADO no aparelho
   do paciente: este serviço não tem a chave e não consegue ler nada.

   Precisa de duas coisas na Cloudflare:
   1. Um espaço KV ligado a este Worker com o nome  CAIXA
   2. Um segredo chamado  SEGREDO  (o código que o Principal mostra)
   ============================================================ */

const FORMULARIO_PADRAO = 'https://drpedrohnfernandes.github.io/prontuario/pre.html';
const DIAS_GUARDA = 90;          // depois disso o envio some sozinho
const MAX_BYTES = 150000;        // tamanho máximo de um envio
const ENVIOS_POR_HORA = 8;       // por aparelho/rede, contra abuso
const MAX_PENDENTES = 100;       // quantos o Principal busca por vez

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS}
});
const erro = (status, msg) => json({erro: msg}, status);

async function sha256Hex(txt) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(txt));
  return [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('');
}
// Compara sem revelar, pelo tempo de resposta, quantos caracteres estavam certos
async function iguais(a, b) {
  const [x, y] = await Promise.all([sha256Hex(String(a)), sha256Hex(String(b))]);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
async function autorizado(req, env) {
  const h = req.headers.get('Authorization') || '';
  if (!h.startsWith('Bearer ')) return false;
  return iguais(h.slice(7).trim(), env.SEGREDO);
}
const b64ok = (s, min, max) => typeof s === 'string' && s.length >= min && s.length <= max && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
const txt = (s, max) => typeof s === 'string' ? s.slice(0, max) : '';

async function lerJson(req) {
  const bruto = await req.text();
  if (bruto.length > MAX_BYTES) return {grande: true};
  try { return {obj: JSON.parse(bruto)}; } catch (e) { return {}; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const caminho = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: CORS});

    // Abrir o endereço da caixa no navegador leva ao formulário do paciente
    if (req.method === 'GET' && caminho === '/') {
      let destino = env.FORMULARIO || '';
      if (!destino && env.CAIXA) { try { destino = JSON.parse(await env.CAIXA.get('chave') || '{}').formulario || ''; } catch (e) {} }
      return Response.redirect((destino || FORMULARIO_PADRAO) + '#c=' + url.host, 302);
    }
    if (!env.CAIXA) return erro(503, 'Falta ligar o espaço KV com o nome CAIXA a este Worker.');
    if (!env.SEGREDO) return erro(503, 'Falta criar o segredo SEGREDO neste Worker.');

    try {
      /* ----- público: chave para criptografar e envio do paciente ----- */
      if (req.method === 'GET' && caminho === '/chave') {
        const c = await env.CAIXA.get('chave');
        if (!c) return erro(404, 'O Principal ainda não foi conectado a esta caixa.');
        return new Response(c, {headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS}});
      }
      if (req.method === 'POST' && caminho === '/enviar') {
        const {obj: p, grande} = await lerJson(req);
        if (grande) return erro(413, 'O envio ficou grande demais.');
        if (!p || p.v !== 1 || !/^[a-f0-9]{16}$/.test(p.kid || '') || !b64ok(p.epk, 80, 100) || !b64ok(p.salt, 20, 28) || !b64ok(p.iv, 16, 16) || !b64ok(p.ct, 24, MAX_BYTES)) return erro(400, 'Envio em formato inválido.');
        const atual = await env.CAIXA.get('chave');
        if (!atual) return erro(404, 'O Principal ainda não foi conectado a esta caixa.');
        const ip = req.headers.get('CF-Connecting-IP') || 'sem-ip';
        const chaveLim = 'r:' + (await sha256Hex(ip + '|' + env.SEGREDO)).slice(0, 24) + ':' + Math.floor(Date.now() / 3600000);
        const n = Number(await env.CAIXA.get(chaveLim)) || 0;
        if (n >= ENVIOS_POR_HORA) return erro(429, 'Muitos envios em pouco tempo. Tente de novo mais tarde.');
        await env.CAIXA.put(chaveLim, String(n + 1), {expirationTtl: 7200});
        const id = Date.now().toString(36) + '-' + [...crypto.getRandomValues(new Uint8Array(6))].map(x => x.toString(16).padStart(2, '0')).join('');
        const em = new Date().toISOString();
        await env.CAIXA.put('m:' + id, JSON.stringify({v: 1, kid: p.kid, epk: p.epk, salt: p.salt, iv: p.iv, ct: p.ct}), {expirationTtl: DIAS_GUARDA * 86400, metadata: {em}});
        return json({ok: true, id, em}, 201);
      }

      /* ----- só o Principal (com o segredo) ----- */
      if (!(await autorizado(req, env))) return erro(401, 'Segredo incorreto.');

      if (req.method === 'PUT' && caminho === '/chave') {
        const {obj: c} = await lerJson(req);
        const pub = c && c.pub;
        if (!c || !/^[a-f0-9]{16}$/.test(c.kid || '') || !pub || pub.kty !== 'EC' || pub.crv !== 'P-256' || !txt(pub.x, 60) || !txt(pub.y, 60)) return erro(400, 'Chave em formato inválido.');
        await env.CAIXA.put('chave', JSON.stringify({v: 1, kid: c.kid, pub: {kty: 'EC', crv: 'P-256', x: txt(pub.x, 60), y: txt(pub.y, 60)}, medico: txt(c.medico, 120), crm: txt(c.crm, 40), telefone: txt(c.telefone, 40), formulario: /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._~-]+)*\/pre\.html$/.test(c.formulario || '') ? c.formulario : '', em: new Date().toISOString()}));
        return json({ok: true});
      }
      if (req.method === 'GET' && caminho === '/estado') {
        const lst = await env.CAIXA.list({prefix: 'm:', limit: 1000});
        const c = await env.CAIXA.get('chave');
        return json({ok: true, pendentes: lst.keys.length, kid: c ? JSON.parse(c).kid : null});
      }
      if (req.method === 'GET' && caminho === '/caixa') {
        const lst = await env.CAIXA.list({prefix: 'm:', limit: MAX_PENDENTES});
        const itens = [];
        for (const k of lst.keys) {
          const v = await env.CAIXA.get(k.name);
          if (!v) continue;
          let pacote; try { pacote = JSON.parse(v); } catch (e) { continue; }
          itens.push({id: k.name.slice(2), em: (k.metadata && k.metadata.em) || null, pacote});
        }
        return json({ok: true, itens, mais: !lst.list_complete});
      }
      const m = caminho.match(/^\/caixa\/([a-z0-9-]{6,40})$/);
      if (req.method === 'DELETE' && m) {
        await env.CAIXA.delete('m:' + m[1]);
        return json({ok: true});
      }
      return erro(404, 'Endereço não encontrado.');
    } catch (e) {
      return erro(500, 'Erro interno da caixa de entrada.');
    }
  }
};
