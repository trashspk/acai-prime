// Guarda no PostgreSQL uma cópia de tudo que o site grava em disco (pedidos, cardápio, fotos e sessão do WhatsApp).
// Ao ligar, restaura os arquivos do banco; depois envia cada mudança em até 2 segundos.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const DATA = process.env.DATA_DIR || __dirname;
const ALVOS = ['menu.json', 'pedidos.json', 'fotos', 'whatsapp-sessao'];
const salvos = new Map(); // nome -> hash do que já está no banco
let pool;

function conectar() {
  const url = new URL(process.env.DATABASE_URL);
  url.search = ''; // o certificado é configurado abaixo, não pela URL
  const ler = f => { const c = path.join(__dirname, f); return fs.existsSync(c) ? fs.readFileSync(c, 'utf8') : undefined; };
  const pem = ler('certificate.pem'), ca = ler('ca-certificate.crt');
  const ssl = pem ? { cert: pem, key: pem, ca } : false;
  const p = new Pool({ connectionString: url.toString(), ssl, max: 3, connectionTimeoutMillis: 10000 });
  p.on('error', e => console.error('Banco:', e.message));
  return p;
}
const hash = b => crypto.createHash('sha1').update(b).digest('hex');
function listar(rel, out = []) {
  const abs = path.join(DATA, rel);
  if (!fs.existsSync(abs)) return out;
  if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs)) listar(rel + '/' + f, out);
  else if (!rel.endsWith('.tmp')) out.push(rel);
  return out;
}
async function restaurar() {
  pool = conectar();
  await pool.query('CREATE TABLE IF NOT EXISTS arquivos (nome text PRIMARY KEY, dados bytea NOT NULL, atualizado timestamptz NOT NULL DEFAULT now())');
  const { rows } = await pool.query('SELECT nome, dados FROM arquivos');
  for (const r of rows) {
    const abs = path.resolve(DATA, r.nome);
    if (!abs.startsWith(path.resolve(DATA) + path.sep)) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, r.dados);
    salvos.set(r.nome, hash(r.dados));
  }
  console.log(`Banco conectado: ${rows.length} arquivo(s) restaurado(s).`);
}
async function enviar() {
  const atuais = new Set(ALVOS.flatMap(a => listar(a)));
  for (const nome of atuais) {
    let dados; try { dados = fs.readFileSync(path.join(DATA, nome)); } catch (e) { continue; }
    const h = hash(dados);
    if (salvos.get(nome) === h) continue;
    await pool.query('INSERT INTO arquivos (nome, dados) VALUES ($1, $2) ON CONFLICT (nome) DO UPDATE SET dados = $2, atualizado = now()', [nome, dados]);
    salvos.set(nome, h);
  }
  for (const nome of salvos.keys()) if (!atuais.has(nome)) { await pool.query('DELETE FROM arquivos WHERE nome = $1', [nome]); salvos.delete(nome); }
}
let fila = Promise.resolve();
const sincronizar = () => (fila = fila.then(enviar).catch(e => console.error('Banco: falha ao salvar, vou tentar de novo:', e.message)));
module.exports = { restaurar, sincronizar };
