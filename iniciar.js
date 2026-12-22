require('dotenv').config();

(async () => {
  if (!process.env.DATABASE_URL) {
    console.warn('DATABASE_URL não definida: rodando sem banco de dados.');
    return require('./server.js');
  }
  const banco = require('./banco');
  try { await banco.restaurar(); }
  catch (e) { console.error('Não consegui conectar no banco:', e.message); process.exit(1); } // não sobe vazio
  require('./server.js');
  let ocupado = false;
  setInterval(async () => { if (ocupado) return; ocupado = true; await banco.sincronizar(); ocupado = false; }, 2000);
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => banco.sincronizar().finally(() => process.exit(0)));
})();
