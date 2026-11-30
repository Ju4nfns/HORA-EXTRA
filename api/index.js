// Servidor único do sistema Hora Extra (Vercel Serverless Function).
// Banco: Supabase PostgreSQL via REST. Sem dependências npm.
const crypto = require('crypto');
const RURL = process.env.SUPABASE_URL || 'https://kkhobfznoipumixlfocz.supabase.co';
// Normalize clipboard whitespace before constructing HTTP headers.
const RTOK = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim().replace(/^["']|["']$/g, '').replace(/[\s\u200B-\u200D\uFEFF]/g, '');
const validKey = /^(?:sb_secret_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.test(RTOK);
const SENHA = process.env.COORD_PASSWORD || '';
const SEG = process.env.AUTH_SECRET || SENHA;
const TZ = process.env.APP_TZ || 'America/Sao_Paulo';

// Redis-compatible adapter. Each hash field is a separate PostgreSQL row.
async function db(method, filters, body, prefer) {
  const url = new URL(RURL.replace(/\/$/, '') + '/rest/v1/hora_extra_records');
  for (const [key, value] of Object.entries(filters || {})) url.searchParams.set(key, value);
  const headers = { apikey: RTOK, 'Content-Type': 'application/json' };
  if (!RTOK.startsWith('sb_')) headers.Authorization = 'Bearer ' + RTOK;
  if (prefer) headers.Prefer = prefer;
  let response;
  try { response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) }); } catch { throw new Error('Não foi possível conectar ao Supabase.'); }
  if (!response.ok) { console.error('Supabase request failed', method, response.status); throw new Error('Falha na comunicação com o banco (' + response.status + ').'); }
  const raw = await response.text();
  return raw ? JSON.parse(raw) : null;
}
async function R(op, k, ...args) {
  const filters = { redis_key: 'eq.' + k };
  if (op === 'GET' || op === 'HGET') {
    const rows = await db('GET', { ...filters, field: 'eq.' + (op === 'GET' ? '' : args[0]), select: 'value' });
    return rows.length ? JSON.stringify(rows[0].value) : null;
  }
  if (op === 'SET' || op === 'HSET') {
    const field = op === 'SET' ? '' : args[0];
    const value = JSON.parse(op === 'SET' ? args[0] : args[1]);
    await db('POST', { on_conflict: 'redis_key,field' }, { redis_key: k, field, value }, 'resolution=merge-duplicates,return=minimal');
    return op === 'SET' ? 'OK' : 1;
  }
  if (op === 'HGETALL') {
    const out = [];
    for (let offset = 0; ; ) {
      const rows = await db('GET', { ...filters, select: 'field,value', order: 'field.asc', limit: '100', offset: String(offset) });
      if (!rows.length) break;
      for (const row of rows) out.push(row.field, JSON.stringify(row.value));
      offset += rows.length;
    }
    return out;
  }
  if (op === 'HDEL') {
    for (let i = 0; i < args.length; i += 50) {
      const quoted = args.slice(i, i+50).map(x => JSON.stringify(String(x))).join(',');
      await db('DELETE', { ...filters, field: 'in.(' + quoted + ')' }, undefined, 'return=minimal');
    }
    return args.length;
  }
  throw new Error('Operação de banco não suportada.');
}
const parse = v => { try { return JSON.parse(v); } catch (e) { return null; } };
const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const slug = s => norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
const limpa = (v, n) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, n);
const tipoOk = t => { t = String(t || '').toUpperCase(); return t.includes('MOI') ? 'MOI' : t.includes('MOD') ? 'MOD' : ''; };
const hoje = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const sig = i => [i.dia, i.ini, i.fim].concat(i.atividade ? [i.atividade] : []).concat(i.turno ? [i.turno] : []).join('|');
const diaDe = p => p.dia || ((Object.values(p.itens || {}).find(i => i.vai) || {}).dia) || '';
// Identidade da pessoa: matrícula (se houver) ou nome. Usada para achar duplicidades.
const dupKey = i => i.matricula ? 'm' + slug(i.matricula) : 'n' + slug(i.nome);
const idLista = (enc, dia) => slug(enc) + '--' + (dia || 'sem-data');
const sign = p => crypto.createHmac('sha256', SEG).update(p).digest('base64url');
const novoToken = () => { const p = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 36e5 })).toString('base64url'); return p + '.' + sign(p); };
function tokenOk(t) {
  if (!t || !SEG) return false;
  const [p, s] = String(t).split('.');
  if (!p || !s) return false;
  const a = Buffer.from(sign(p)), b = Buffer.from(s);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch (e) { return false; }
}
async function hash(k) { const a = (await R('HGETALL', k)) || [], o = {}; for (let i = 0; i < a.length; i += 2) o[a[i]] = parse(a[i + 1]); return o; }
async function roster() { return parse(await R('GET', 'he:roster')) || { pessoas: [] }; }
async function nomesDe(k) { return (parse(await R('GET', k)) || {}).nomes || []; }
// Pessoas já listadas no mesmo dia por OUTRAS listas: { dupKey: [{enc, ini, fim}] }
function outrosDoDia(ps, dia, idAtual) {
  const m = {};
  Object.entries(ps).forEach(([id, p]) => {
    if (!p || id === idAtual || diaDe(p) !== dia) return;
    Object.values(p.itens || {}).forEach(i => { if (i.vai) (m[dupKey(i)] = m[dupKey(i)] || []).push({ enc: p.encarregado, ini: i.ini, fim: i.fim }); });
  });
  return m;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const send = (c, o) => res.status(c).json(o);
  if (req.method !== 'POST') return send(405, { erro: 'Método inválido' });
  if (!RURL || !validKey) {
    const nomes = 'SUPABASE_SERVICE_ROLE_KEY';
    return send(500, { erro: 'Banco não configurado. Variáveis de banco encontradas: ' + nomes + '. Se o banco já foi conectado, faça um Redeploy.' });
  }
  const b = (typeof req.body === 'string' ? parse(req.body) : req.body) || {};
  const auth = () => tokenOk(b.t);
  const nega = () => send(401, { erro: 'Sessão expirada. Entre novamente.' });
  try {
    switch (b.a) {
      case 'login': {
        if (!SENHA) return send(500, { erro: 'A variável COORD_PASSWORD não está configurada no Vercel.' });
        const x = Buffer.from(String(b.senha || '')), y = Buffer.from(SENHA);
        if (x.length !== y.length || !crypto.timingSafeEqual(x, y)) { await new Promise(r => setTimeout(r, 800)); return send(401, { erro: 'Senha incorreta.' }); }
        return send(200, { token: novoToken() });
      }
      case 'listas': {
        const [e, s] = await Promise.all([nomesDe('he:encarregados'), nomesDe('he:supervisores')]);
        return send(200, { encarregados: e, supervisores: s });
      }
      case 'importarnomes': {
        if (!auth()) return nega();
        const chave = b.tipo === 'encarregados' ? 'he:encarregados' : b.tipo === 'supervisores' ? 'he:supervisores' : null;
        if (!chave) return send(400, { erro: 'Tipo de lista inválido.' });
        const m = new Map();
        (Array.isArray(b.nomes) ? b.nomes : []).slice(0, 3000).forEach(n => { const x = limpa(n, 120); if (x && !m.has(slug(x))) m.set(slug(x), x); });
        const nomes = [...m.values()].sort((x, y) => x.localeCompare(y, 'pt'));
        if (!nomes.length) return send(400, { erro: 'Nenhum nome válido para importar.' });
        await R('SET', chave, JSON.stringify({ nomes, em: Date.now() }));
        return send(200, { ok: true, n: nomes.length });
      }
      case 'buscar': {
        const termos = norm(b.q).split(/\s+/).filter(Boolean);
        if (norm(b.q).trim().length < 2) return send(200, { res: [] });
        const [r, ps] = await Promise.all([roster(), hash('he:pedidos')]);
        const outros = b.dia ? outrosDoDia(ps, b.dia, idLista(limpa(b.enc, 80), b.dia)) : {};
        const achados = [];
        for (const p of r.pessoas) {
          const alvo = norm(p.nome + ' ' + (p.matricula || ''));
          if (termos.every(t => alvo.includes(t))) { achados.push({ pid: dupKey(p), nome: p.nome, funcao: p.funcao || '', matricula: p.matricula || '', tipo: p.tipo || '', jaEm: outros[dupKey(p)] || [] }); if (achados.length >= 12) break; }
        }
        return send(200, { res: achados });
      }
      case 'minha': {
        const ek = slug(limpa(b.enc, 80));
        const [ps, ds] = await Promise.all([hash('he:pedidos'), hash('he:decisoes')]), hj = hoje();
        let l = null;
        Object.entries(ps).forEach(([id, p]) => {
          if (!p || p.ek !== ek) return;
          const d = diaDe(p); if (b.dia ? d !== b.dia : (d && d < hj)) return;
          if (!l || (p.enviadoEm || 0) > (l.enviadoEm || 0)) l = { ...p, id };
        });
        if (l) { const dec = (ds[l.id] || {}).itens || {}; Object.entries(l.itens || {}).forEach(([k, i]) => { if (i.vai) { const x = dec[k]; i.status = x && x.sig === sig(i) ? x.status : 'pendente'; } }); }
        return send(200, { lista: l });
      }
      case 'enviar': {
        const enc = limpa(b.enc, 80);
        if (!enc) return send(400, { erro: 'Selecione o encarregado responsável.' });
        const pids = Array.isArray(b.pessoas) ? b.pessoas.slice(0, 300) : [], ex = Array.isArray(b.extras) ? b.extras.slice(0, 30) : [];
        if (!pids.length && !ex.length) return send(400, { erro: 'Adicione pelo menos uma pessoa.' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(b.dia || '') || !/^\d{2}:\d{2}$/.test(b.ini || '') || !/^\d{2}:\d{2}$/.test(b.fim || '')) return send(400, { erro: 'Preencha o dia e o horário da hora extra' });
        const at = String(b.atividade || '').replace(/\r/g, '').split('\n').map(l => l.trim().replace(/[ \t]+/g, ' ')).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
        if (!['Diurno','Noturno'].includes(b.turno)) return send(400, { erro: 'Selecione o turno da escala.' });
        if (!at) return send(400, { erro: 'Informe a atividade que será feita' });
        // Encarregado e supervisor: obrigatórios quando as listas foram importadas (usa o nome oficial da lista).
        const [ne, ns] = await Promise.all([nomesDe('he:encarregados'), nomesDe('he:supervisores')]);
        let encF = enc, supF = '';
        if (ne.length) { const f = ne.find(n => slug(n) === slug(enc)); if (!f) return send(400, { erro: 'Selecione o encarregado responsável.' }); encF = f; }
        if (ns.length) { const f = ns.find(n => slug(n) === slug(b.sup || '')); if (!f) return send(400, { erro: 'Selecione o supervisor responsável.' }); supF = f; }
        else supF = limpa(b.sup, 120);
        const r = await roster(), mp = new Map(r.pessoas.map(p => [dupKey(p), p])), itens = {};
        for (const pid of pids) {
          const p = mp.get(pid);
          if (!p) return send(400, { erro: 'Pessoa não encontrada no efetivo. Importe a planilha de novo.' });
          itens[pid] = { nome: p.nome, funcao: p.funcao || '', matricula: p.matricula || '', tipo: p.tipo || '' };
        }
        for (const x of ex) {
          const nome = limpa(x && x.nome, 120); if (!nome) continue;
          const it = { nome, funcao: limpa(x.funcao, 80), matricula: limpa(x.matricula, 30), tipo: tipoOk(x.tipo), extra: true };
          if (itens['x-' + slug(nome)] || itens[dupKey(it)]) return send(400, { erro: nome + ' foi adicionado duas vezes.' });
          itens['x-' + slug(nome)] = it;
        }
        Object.values(itens).forEach(i => Object.assign(i, { vai: true, dia: b.dia, ini: b.ini, fim: b.fim, atividade: at, turno: b.turno }));
        const id = idLista(encF, b.dia), ps = await hash('he:pedidos'), outros = outrosDoDia(ps, b.dia, id);
        const doc = JSON.stringify({ ek: slug(encF), encarregado: encF, sup: supF, dia: b.dia, turno: b.turno, itens, enviadoEm: Date.now() });
        if (doc.length > 900000) return send(400, { erro: 'Lista grande demais: reduza o texto da atividade ou o número de pessoas.' });
        await R('HSET', 'he:pedidos', id, doc);
        const duplicados = [];
        Object.values(itens).forEach(i => (outros[dupKey(i)] || []).forEach(o => duplicados.push({ nome: i.nome, enc: o.enc, ini: o.ini, fim: o.fim })));
        return send(200, { ok: true, duplicados });
      }
      case 'minhas': {
        const enc = limpa(b.enc, 80);
        if (!enc) return send(200, { listas: [] });
        const ek = slug(enc);
        const [ps, ds] = await Promise.all([hash('he:pedidos'), hash('he:decisoes')]);
        const listas = Object.entries(ps).filter(([, p]) => p && p.ek === ek).map(([id, p]) => {
          const dec = (ds[id] || {}).itens || {};
          const itens = Object.entries(p.itens || {}).filter(([, i]) => i.vai).map(([k, i]) => {
            const x = dec[k];
            return { nome: i.nome, funcao: i.funcao || '', matricula: i.matricula || '', tipo: i.tipo || '', extra: !!i.extra, status: x && x.sig === sig(i) ? x.status : 'pendente' };
          });
          const f = Object.values(p.itens || {}).find(i => i.vai) || {};
          return { id, encarregado: p.encarregado, sup: p.sup || '', turno: p.turno || '', dia: diaDe(p), ini: f.ini || '', fim: f.fim || '', atividade: f.atividade || '', enviadoEm: p.enviadoEm || 0, itens };
        }).filter(l => l.itens.length).sort((a, c) => (c.dia || '').localeCompare(a.dia || '') || c.enviadoEm - a.enviadoEm);
        return send(200, { listas });
      }
      case 'painel': {
        if (!auth()) return nega();
        const [todos, decisoes, r] = await Promise.all([hash('he:pedidos'), hash('he:decisoes'), roster()]);
        const [ne, ns] = await Promise.all([nomesDe('he:encarregados'), nomesDe('he:supervisores')]);
        return send(200, { todos, decisoes, pessoas: r.pessoas.length, nEnc: ne.length, nSup: ns.length });
      }
      case 'importar': {
        if (!auth()) return nega();
        const m = new Map();
        (Array.isArray(b.pessoas) ? b.pessoas : []).forEach(p => {
          const q = { nome: limpa(p && p.nome, 120), funcao: limpa(p && p.funcao, 80), matricula: limpa(p && p.matricula, 30), tipo: tipoOk(p && p.tipo) };
          if (q.nome) m.set(dupKey(q), q);
        });
        const ps = [...m.values()];
        if (!ps.length) return send(400, { erro: 'Nenhuma pessoa válida para importar.' });
        await R('SET', 'he:roster', JSON.stringify({ pessoas: ps, em: Date.now() }));
        return send(200, { ok: true, n: ps.length });
      }
      case 'decidir': {
        if (!auth()) return nega();
        if (!['aprovado', 'reprovado'].includes(b.status)) return send(400, { erro: 'Status inválido.' });
        const p = parse(await R('HGET', 'he:pedidos', b.id));
        if (!p) return send(404, { erro: 'Lista não encontrada.' });
        const cur = (parse(await R('HGET', 'he:decisoes', b.id)) || {}).itens || {};
        (b.keys || []).forEach(k => { const i = p.itens && p.itens[k]; if (i && i.vai) cur[k] = { status: b.status, sig: sig(i) }; });
        await R('HSET', 'he:decisoes', b.id, JSON.stringify({ itens: cur, em: Date.now() }));
        return send(200, { ok: true });
      }
      case 'apagar': {
        if (!auth()) return nega();
        const ps = await hash('he:pedidos');
        const ids = Object.entries(ps).filter(([, p]) => !b.dia || diaDe(p) === b.dia).map(x => x[0]);
        if (ids.length) { await R('HDEL', 'he:pedidos', ...ids); await R('HDEL', 'he:decisoes', ...ids); }
        return send(200, { n: ids.length });
      }
      default: return send(400, { erro: 'Ação inválida.' });
    }
  } catch (e) { return send(500, { erro: 'Não foi possível concluir a operação no servidor. Tente novamente.' }); }
};
