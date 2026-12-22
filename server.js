require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const app = express();
app.set('trust proxy', 1); // hospedagem (Render/Railway) fica atrás de proxy: pega o IP real
app.use('/api/admin/foto', express.json({ limit: '8mb' })); // só a foto do cardápio aceita corpo grande
app.use(express.json({ limit: '100kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN', 'Strict-Transport-Security': 'max-age=31536000' });
  if (req.path.startsWith('/painel') || req.path.startsWith('/api') || req.path === '/pedido.html') res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});
const PUB = path.join(__dirname, 'public');
let INDEX = null;
app.get(['/', '/index.html'], (req, res) => { // coloca o endereço do site nas tags de compartilhamento (WhatsApp, redes)
  INDEX = INDEX || fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  res.type('html').send(INDEX.replace(/__BASE__/g, BASE));
});
app.use('/img', express.static(path.join(PUB, 'img'), { maxAge: '7d' }));
app.use(express.static(PUB));
// Painel do dono: pasta separada, fora do site. Endereço: /painel
app.use('/painel', express.static(path.join(__dirname, 'painel')));
app.get('/admin.html', (q, r) => r.redirect('/painel/'));

const env = process.env;
// DATA_DIR: pasta que não se apaga na hospedagem (disco/volume). Guarda pedidos, cardápio e fotos.
const DATA = env.DATA_DIR || __dirname;
const FOTOS = path.join(DATA, 'fotos');
fs.mkdirSync(FOTOS, { recursive: true });
// fotos que já vêm no projeto (seed-fotos/) são copiadas pra pasta de fotos da hospedagem a cada início (as que o dono sobe pelo painel têm nome diferente e não são tocadas)
const SEED = path.join(__dirname, 'seed-fotos');
if (fs.existsSync(SEED)) for (const f of fs.readdirSync(SEED)) fs.copyFileSync(path.join(SEED, f), path.join(FOTOS, f));
const MENU_ARQ = path.join(DATA, 'menu.json');
if (!fs.existsSync(MENU_ARQ)) fs.copyFileSync(path.join(__dirname, 'menu.json'), MENU_ARQ);
let MENU = JSON.parse(fs.readFileSync(MENU_ARQ, 'utf8'));
MENU.aberto = MENU.aberto !== false;
const ARQ = path.join(DATA, 'pedidos.json');
app.use('/fotos', express.static(FOTOS));
const LOJA = env.LOJA_NOME || 'Açaí Prime';
const BASE = (env.SITE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, '');
const real = v => 'R$' + Number(v).toFixed(2).replace('.', ',');
const num = v => Number(v).toFixed(2).replace('.', ',');
const STATUS = ['Aguardando aceite', 'Pedido aceito', 'Pedido pronto', 'Saiu para entrega', 'Entregue'];
const STATUS_RET = ['Aguardando aceite', 'Pedido aceito', 'Pedido pronto', 'Pronto pra retirar', 'Retirado'];

const ler = () => {
  if (!fs.existsSync(ARQ)) return [];
  try { return JSON.parse(fs.readFileSync(ARQ, 'utf8')); }
  catch (e) { console.error('pedidos.json corrompido; guardei uma cópia e comecei lista nova:', e.message); try { fs.copyFileSync(ARQ, ARQ + '.corrompido-' + Date.now()); } catch (_) {} return []; }
};
// grava em arquivo temporário e troca: se o servidor cair no meio, o arquivo bom não se perde
const gravar = (arq, obj) => { const tmp = arq + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2)); fs.renameSync(tmp, arq); };
const salvar = l => gravar(ARQ, l);
const txt = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n); // uma linha só, com limite de tamanho

function limparFone(f) {
  let n = String(f || '').replace(/\D/g, '');
  if (n.length === 10 || n.length === 11) n = '55' + n;
  return n;
}
function dataBR(d) {
  return new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }).replace(',', '');
}

// ---------- PIX (BR Code / copia e cola) ----------
function crc16(str) {
  let crc = 0xffff;
  for (const c of Buffer.from(str, 'utf8')) {
    crc ^= c << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
    crc &= 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
const tlv = (id, v) => id + String(Buffer.byteLength(v, 'utf8')).padStart(2, '0') + v;
const semAcento = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
function pixCopiaCola(valor, txid) {
  const conta = tlv('00', 'br.gov.bcb.pix') + tlv('01', env.PIX_CHAVE || '');
  let p = tlv('00', '01') + tlv('26', conta) + tlv('52', '0000') + tlv('53', '986') +
    tlv('54', Number(valor).toFixed(2)) + tlv('58', 'BR') +
    tlv('59', semAcento(env.PIX_NOME || LOJA).slice(0, 25)) +
    tlv('60', semAcento(env.PIX_CIDADE || 'ITATINGA').slice(0, 15)) +
    tlv('62', tlv('05', String(txid).replace(/\W/g, '').slice(0, 25) || '***')) + '6304';
  return p + crc16(p);
}

// ---------- WhatsApp ----------
// WHATSAPP_PROVEDOR=proprio (grátis): o SEU número manda as mensagens. Conecte lendo o QR Code no painel (/painel).
let wa = null, waQr = null, waOk = false;
async function iniciarWhatsApp() {
  const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
  const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA, 'whatsapp-sessao'));
  const { version } = await fetchLatestBaileysVersion();
  wa = makeWASocket({ version, auth: state, browser: ['Açaí Prime', 'Chrome', '1.0'], logger: require('pino')({ level: 'silent' }) });
  wa.ev.on('creds.update', saveCreds);
  wa.ev.on('connection.update', async u => {
    if (u.qr) { waQr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 }); waOk = false; console.log('WhatsApp: leia o QR Code no painel /painel'); }
    if (u.connection === 'open') { waOk = true; waQr = null; console.log('WhatsApp conectado!'); }
    if (u.connection === 'close') {
      waOk = false;
      const saiu = u.lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut;
      if (saiu) fs.rmSync(path.join(DATA, 'whatsapp-sessao'), { recursive: true, force: true });
      setTimeout(iniciarWhatsApp, 3000);
    }
  });
}
const PROV = (env.WHATSAPP_PROVEDOR || 'proprio').toLowerCase();
if (PROV === 'proprio') iniciarWhatsApp().catch(e => console.error('WhatsApp:', e.message));

async function enviarWhatsApp(para, texto) {
  if (PROV === 'teste') return console.log(`\n--- WhatsApp (teste) para ${para} ---\n${texto}\n`);
  if (PROV === 'proprio') {
    if (!waOk) throw new Error('WhatsApp não conectado. Leia o QR Code no painel.');
    const [r] = await wa.onWhatsApp(para);
    if (!r?.exists) throw new Error('Número sem WhatsApp: ' + para);
    return wa.sendMessage(r.jid, { text: texto });
  }
  if (PROV === 'zapi') {
    const r = await fetch(`https://api.z-api.io/instances/${env.ZAPI_INSTANCIA}/token/${env.ZAPI_TOKEN}/send-text`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Client-Token': env.ZAPI_CLIENT_TOKEN || '' },
      body: JSON.stringify({ phone: para, message: texto })
    });
    if (!r.ok) throw new Error('Z-API: ' + (await r.text()));
    return;
  }
  throw new Error('WHATSAPP_PROVEDOR inválido: ' + PROV);
}
// Fila de envio: uma mensagem por vez, com pausa curta entre elas (parece mais humano e reduz risco de bloqueio)
// e nova tentativa se o WhatsApp cair por um instante. Depois de 5 falhas a mensagem é descartada (use o botão 💬 do painel).
const fila = []; let enviando = false;
function avisar(para, texto) { fila.push({ para, texto, t: 0 }); if (!enviando) processarFila(); return Promise.resolve(); }
async function processarFila() {
  enviando = true;
  while (fila.length) {
    const m = fila[0];
    try { await enviarWhatsApp(m.para, m.texto); fila.shift(); }
    catch (e) {
      console.error('WhatsApp falhou:', e.message);
      if (++m.t >= 5) fila.shift(); else await new Promise(r => setTimeout(r, 20000));
      continue;
    }
    if (PROV === 'proprio') await new Promise(r => setTimeout(r, 1500 + Math.random() * 2500));
  }
  enviando = false;
}
const TEMPORARIO = !env.DATABASE_URL && !env.DATA_DIR && !!(env.RENDER || env.RAILWAY_ENVIRONMENT || env.NODE_ENV === 'production');
if (TEMPORARIO) console.warn('ATENÇÃO: DATA_DIR não definido na hospedagem. Pedidos, fotos e a sessão do WhatsApp serão APAGADOS a cada reinício. Crie um disco e defina DATA_DIR.');

function mensagemPedido(p, paraLoja) {
  const L = '------------------------------';
  const linhas = [
    paraLoja ? `🔔 *NOVO PEDIDO* no *${LOJA}*!` : `✅ Seu pedido no *${LOJA}* foi *aceito*! Já estamos preparando. 💜`,
    '',
    `*Link p/ acompanhar status:* ${BASE}/pedido.html?id=${p.token}`,
    '',
    `*Pedido:* ${p.numero} (${dataBR(p.data)})`,
    `*Tipo:* ${p.retirada ? 'Retirada' : 'Delivery'}`,
    `*Estimativa:* ${env.ESTIMATIVA || '30 - 50 minutos'}`,
    L,
    `*NOME:* ${p.nome}`,
    `*Fone:* ${p.telefone.replace(/^55/, '')}`
  ];
  if (!p.retirada) {
    linhas.push(`*Endereço:* ${p.endereco}`, `*Bairro:* ${p.bairro}`);
    if (p.complemento) linhas.push(`*Complemento:* ${p.complemento}`);
  }
  linhas.push(L);
  for (const it of p.itens) { linhas.push(`➡️ *${it.qtd}x ${it.nome} ${real(it.total)}*`); if (it.sabor) linhas.push(`_## ${it.sabor}_`); }
  if (p.obs) linhas.push(`_Obs: ${p.obs}_`);
  linhas.push(L,
    `*Itens (${p.itens.reduce((s, i) => s + i.qtd, 0)}):* ${real(p.subtotal)}`,
    `*Entrega:* ${real(p.entrega)}`, '',
    `*TOTAL:* ${real(p.total)}`, L,
    `*Pagamento:* ${p.pagamento}`);
  if (p.pagamento === 'Dinheiro') {
    linhas.push(p.troco ? `*Troco para:* ${num(p.troco)} (levar ${real(p.troco - p.total)} p/ o cliente)` : '*Troco:* não precisa');
  } else if (p.pagamento === 'Pix') {
    linhas.push(`*Chave Pix:* ${env.PIX_CHAVE || '(configure PIX_CHAVE)'}`, paraLoja ? '_Confira o Pix antes de mandar._' : '_O QR Code está no link de acompanhamento._');
  } else {
    linhas.push(paraLoja ? '_Mandar a maquininha com o motoboy._' : '_O motoboy leva a maquininha._');
  }
  if (paraLoja && p.pagamento === 'Pix') linhas.push('', '💠 *O cliente informou que PAGOU o Pix.* Confira no seu banco antes de aceitar.');
  if (paraLoja) linhas.push('', `👉 Aceite no painel: ${BASE}/painel/`);
  return linhas.join('\n');
}


// ---------- Limites (anti-abuso) ----------
// Contador simples em memória: máx. `max` ações por `ms` para cada chave.
const baldes = new Map();
function estourou(chave, max, ms) {
  const agora = Date.now();
  const l = (baldes.get(chave) || []).filter(t => agora - t < ms);
  if (l.length >= max) { baldes.set(chave, l); return true; }
  l.push(agora); baldes.set(chave, l); return false;
}
setInterval(() => { const a = Date.now(); for (const [k, l] of baldes) if (!l.some(t => a - t < 3600e3)) baldes.delete(k); }, 600e3).unref();
const SENHA_PADRAO = 'troque-essa-senha';
if (!env.ADMIN_SENHA || env.ADMIN_SENHA === SENHA_PADRAO) console.warn('ATENÇÃO: defina uma ADMIN_SENHA própria no .env. O painel fica bloqueado até lá.');

// ---------- Rotas ----------
app.get('/api/menu', (req, res) => res.json({ ...MENU, aberto: MENU.aberto !== false, pix: !!env.PIX_CHAVE, contato: limparFone(env.LOJA_CONTATO), produtos: MENU.produtos.filter(p => p.ativo !== false) }));

app.post('/api/pedido', async (req, res) => {
  try {
    if (MENU.aberto === false) return res.status(403).json({ erro: 'Estamos fechados no momento. Volte mais tarde! 💜' });
    const b = req.body || {};
    const fone = limparFone(b.telefone);
    if (estourou('ip:' + req.ip, 20, 10 * 60e3) || estourou('fone:' + fone, 3, 30 * 60e3))
      return res.status(429).json({ erro: 'Muitos pedidos em pouco tempo. Aguarde alguns minutos e tente de novo.' });
    const retirada = !!b.retirada;
    const nome = txt(b.nome, 60), endereco = txt(b.endereco, 120), bairro = txt(b.bairro, 60), complemento = txt(b.complemento, 60), obs = txt(b.obs, 300);
    if (nome.length < 2 || fone.length < 12 || fone.length > 13 || !Array.isArray(b.itens) || !b.itens.length || b.itens.length > 30 || (!retirada && (!endereco || !bairro)))
      return res.status(400).json({ erro: 'Preencha nome, WhatsApp, endereço e bairro, e escolha pelo menos 1 item.' });
    if (!['Pix', 'Dinheiro', 'Cartão'].includes(b.pagamento)) return res.status(400).json({ erro: 'Forma de pagamento inválida.' });
    if (b.pagamento === 'Pix' && !env.PIX_CHAVE) return res.status(400).json({ erro: 'Pix indisponível no momento. Escolha outra forma de pagamento.' });

    const itens = [];
    for (const it of b.itens) {
      const p = MENU.produtos.find(x => x.id === it.id && x.ativo !== false);
      if (!p) continue;
      const qtd = Math.max(1, Math.min(50, parseInt(it.qtd) || 1));
      const sabs = Array.isArray(p.sabores) ? p.sabores : (MENU.sabores || []);
      const sabor = sabs.length ? (sabs.includes(it.sabor) ? it.sabor : sabs[0]) : ''; // produto sem lista (ex: Primes) já vem pronto
      itens.push({ nome: p.nome, sabor, qtd, total: p.preco * qtd });
    }
    if (!itens.length) return res.status(400).json({ erro: 'Item inválido.' });
    const subtotal = itens.reduce((s, i) => s + i.total, 0);
    const entrega = retirada ? 0 : MENU.taxaEntrega;
    const total = subtotal + entrega;
    const troco = b.pagamento === 'Dinheiro' && b.troco ? Number(String(b.troco).replace(/[^\d,.]/g, '').replace(',', '.')) : 0;
    if (!Number.isFinite(troco)) return res.status(400).json({ erro: 'Valor do troco inválido.' });
    if (troco && troco < total) return res.status(400).json({ erro: `O troco precisa ser pra um valor maior que ${real(total)}.` });

    const lista = ler();
    let numero;
    do { numero = String(Date.now()).slice(-7) + String(crypto.randomInt(100)).padStart(2, '0'); } while (lista.some(x => x.numero === numero));
    const pedido = {
      numero, token: crypto.randomBytes(8).toString('hex'), data: new Date().toISOString(),
      status: 0, nome, telefone: fone, retirada, endereco, bairro,
      complemento, pagamento: b.pagamento, troco, obs, itens, subtotal, entrega, total
    };
    lista.push(pedido);
    salvar(lista);

    // O cliente só recebe a mensagem quando o dono ACEITA o pedido no painel.
    // Pix: a loja só é avisada quando o cliente toca em "Já fiz o pagamento" (rota /pago).
    if (env.LOJA_WHATSAPP && b.pagamento !== 'Pix') avisar(limparFone(env.LOJA_WHATSAPP), mensagemPedido(pedido, true));
    res.json({ ok: true, token: pedido.token });
  } catch (e) {
    console.error(e);
    res.status(500).json({ erro: 'Erro ao registrar o pedido.' });
  }
});

// Acompanhamento (cliente)
app.post('/api/pedido/:token/pago', (req, res) => {
  const lista = ler();
  const p = lista.find(x => x.token === req.params.token);
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  if (p.pagamento !== 'Pix' || p.cancelado) return res.status(400).json({ erro: 'Este pedido não tem Pix pendente.' });
  if (estourou('pago:' + p.token, 5, 10 * 60e3)) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde um pouco.' });
  if (!p.pagoInformado) {
    p.pagoInformado = true; p.pagoEm = new Date().toISOString(); salvar(lista);
    if (env.LOJA_WHATSAPP) avisar(limparFone(env.LOJA_WHATSAPP), mensagemPedido(p, true));
  }
  res.json({ ok: true });
});
app.get('/api/pedido/:token', async (req, res) => {
  const p = ler().find(x => x.token === req.params.token);
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  const out = { ...p, etapas: p.retirada ? STATUS_RET : STATUS, estimativa: env.ESTIMATIVA || '30 - 50 minutos' };
  delete out.telefone;
  out.contato = limparFone(env.LOJA_CONTATO);
  if (p.pagamento === 'Pix') {
    out.pixChave = env.PIX_CHAVE || '';
    out.pixCodigo = pixCopiaCola(p.total, p.numero);
    out.pixQr = await QRCode.toDataURL(out.pixCodigo, { margin: 1, width: 360 });
  }
  res.json(out);
});

// Painel do dono
function auth(req, res, next) {
  const senha = env.ADMIN_SENHA || '';
  if (senha.length < 10 || senha === SENHA_PADRAO) return res.status(401).json({ erro: 'Defina uma ADMIN_SENHA própria, com pelo menos 10 caracteres, e reinicie o servidor.' });
  const tent = (baldes.get('erro:' + req.ip) || []).filter(t => Date.now() - t < 15 * 60e3);
  if (tent.length >= 10) return res.status(429).json({ erro: 'Muitas tentativas erradas. Aguarde 15 minutos.' });
  const a = Buffer.from(String(req.get('x-senha') || '')), b = Buffer.from(senha);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    tent.push(Date.now()); baldes.set('erro:' + req.ip, tent);
    return res.status(401).json({ erro: 'Senha errada.' });
  }
  next();
}
app.get('/api/admin/pedidos', auth, (req, res) => res.json(ler().slice(-100).reverse()));
app.post('/api/admin/pedido/:token/status', auth, (req, res) => {
  const lista = ler();
  const p = lista.find(x => x.token === req.params.token);
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  const novo = parseInt(req.body.status);
  if (!Number.isInteger(novo) || novo < 0 || novo > 4) return res.status(400).json({ erro: 'Status inválido.' });
  if (p.cancelado) return res.status(400).json({ erro: 'Este pedido foi recusado.' });
  if (novo === p.status) return res.json(p);
  const antes = p.status;
  p.status = novo;
  salvar(lista);
  const etapas = p.retirada ? STATUS_RET : STATUS;
  const msgs = {
    1: `✅ Seu pedido *${p.numero}* foi *aceito*! Já estamos preparando. 💜`,
    2: `🍇 Seu pedido *${p.numero}* está *pronto*!`,
    3: p.retirada ? `🛍️ Seu pedido *${p.numero}* está *pronto pra retirar*!` : `🛵 Seu pedido *${p.numero}* *saiu para entrega*! O ursinho já tá a caminho. 🐻‍❄️`,
    4: `💜 Pedido *${p.numero}* ${p.retirada ? 'retirado' : 'entregue'}. Obrigado por pedir no *${LOJA}*!`
  };
  (async () => {
    // Ao aceitar (saindo de 'aguardando'), o número da loja manda o resumo completo do pedido pro cliente.
    if (antes === 0 && novo >= 1) await avisar(p.telefone, mensagemPedido(p, false));
    if (novo > antes && novo >= 2 && msgs[novo]) await avisar(p.telefone, `${msgs[novo]}\n\n*Acompanhe:* ${BASE}/pedido.html?id=${p.token}`);
  })();
  res.json({ ...p, etapa: etapas[novo] });
});

app.post('/api/admin/pedido/:token/recusar', auth, (req, res) => {
  const lista = ler();
  const p = lista.find(x => x.token === req.params.token);
  if (!p) return res.status(404).json({ erro: 'Pedido não encontrado.' });
  if (p.cancelado || p.status >= 4) return res.status(400).json({ erro: 'Este pedido já foi finalizado.' });
  p.cancelado = true;
  p.motivo = String(req.body.motivo || '').trim().slice(0, 200);
  salvar(lista);
  avisar(p.telefone, `😕 Seu pedido *${p.numero}* no *${LOJA}* não pôde ser atendido.${p.motivo ? '\nMotivo: ' + p.motivo : ''}\nQualquer dúvida, é só responder aqui.`);
  res.json(p);
});

// Loja aberta/fechada
app.put('/api/admin/aberto', auth, (req, res) => {
  MENU.aberto = !!req.body.aberto;
  gravar(MENU_ARQ, MENU);
  res.json({ aberto: MENU.aberto });
});

// Resumo financeiro (só pedidos aceitos e não recusados; valores incluem a taxa de entrega)
app.get('/api/admin/resumo', auth, (req, res) => {
  const dia = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const addDias = (k, n) => { const d = new Date(k + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const hoje = dia(Date.now()), mes = hoje.slice(0, 7);
  const iniSem = addDias(hoje, -((new Date(hoje + 'T12:00:00Z').getUTCDay() + 6) % 7)); // segunda-feira
  const val = ler().filter(p => !p.cancelado && p.status >= 1);
  const soma = f => { const l = val.filter(p => f(dia(p.data))); const t = l.reduce((s, p) => s + p.total, 0); return { total: t, pedidos: l.length, ticket: l.length ? t / l.length : 0 }; };
  const porDia = {}, top = {}, pag = {};
  for (const p of val) {
    const k = dia(p.data); porDia[k] = (porDia[k] || 0) + p.total;
    if (k.slice(0, 7) === mes) { pag[p.pagamento] = (pag[p.pagamento] || 0) + p.total; for (const i of p.itens) top[i.sabor || i.nome] = (top[i.sabor || i.nome] || 0) + i.qtd; }
  }
  const dias = []; for (let i = 13; i >= 0; i--) { const k = addDias(hoje, -i); dias.push({ dia: k, total: porDia[k] || 0 }); }
  res.json({
    hoje: soma(k => k === hoje), semana: soma(k => k >= iniSem), mes: soma(k => k.slice(0, 7) === mes), dias,
    top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nome, qtd]) => ({ nome, qtd })),
    pagamentos: Object.entries(pag).map(([nome, total]) => ({ nome, total }))
  });
});

// Cardápio (só o dono)
app.get('/api/admin/whatsapp', auth, (req, res) => res.json({ provedor: PROV, conectado: waOk, qr: waQr, armazenamentoTemporario: TEMPORARIO }));
app.get('/api/admin/backup', auth, (req, res) => res.json({ geradoEm: new Date().toISOString(), menu: MENU, pedidos: ler() }));
app.get('/api/admin/menu', auth, (req, res) => res.json(MENU));
app.put('/api/admin/menu', auth, (req, res) => {
  const b = req.body || {};
  const produtos = (b.produtos || []).map(p => ({
    id: String(p.id || crypto.randomBytes(4).toString('hex')).replace(/\W/g, ''),
    nome: String(p.nome || '').trim().slice(0, 60), descricao: String(p.descricao || '').trim().slice(0, 140),
    preco: Math.round(Number(String(p.preco).replace(',', '.')) * 100) / 100,
    foto: /^\/fotos\/[\w.-]+$/.test(p.foto || '') ? p.foto : '', ativo: p.ativo !== false, categoria: txt(p.categoria, 40),
    sabores: (Array.isArray(p.sabores) ? p.sabores : String(p.sabores || '').split('\n')).map(x => txt(x, 40)).filter(Boolean).slice(0, 40)
  })).filter(p => p.nome && p.preco > 0);
  if (!produtos.length) return res.status(400).json({ erro: 'Precisa de pelo menos 1 produto com nome e preço.' });
  MENU = { aberto: MENU.aberto !== false, taxaEntrega: Math.max(0, Number(String(b.taxaEntrega).replace(',', '.')) || 0), produtos, sabores: MENU.sabores || [] };
  gravar(MENU_ARQ, MENU);
  res.json(MENU);
});
app.post('/api/admin/foto', auth, (req, res) => {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(req.body.dados || '');
  if (!m) return res.status(400).json({ erro: 'Envie uma foto JPG, PNG ou WEBP.' });
  const nome = crypto.randomBytes(6).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  fs.writeFileSync(path.join(FOTOS, nome), Buffer.from(m[2], 'base64'));
  res.json({ foto: '/fotos/' + nome });
});

app.get('/saude', (q, r) => r.send('ok'));
app.use('/api', (q, r) => r.status(404).json({ erro: 'Não encontrado.' }));
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ erro: 'Arquivo grande demais.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ erro: 'Requisição inválida.' });
  console.error(err); res.status(500).json({ erro: 'Erro interno.' });
});
process.on('unhandledRejection', e => console.error('Erro não tratado:', e));
process.on('uncaughtException', e => console.error('Erro inesperado:', e));
const porta = env.PORT || 3000;
app.listen(porta, () => console.log(`Loja no ar: http://localhost:${porta}  |  Painel: http://localhost:${porta}/painel/`));
