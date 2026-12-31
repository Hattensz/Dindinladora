'use strict';
/* Teste de fumaça: precisa de um Postgres de TESTE em DATABASE_URL.
   Ex.: DATABASE_URL=postgres://.../dindinladora_test npm test */
const assert = require('assert');
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
const { app, initDb, pool } = require('../server');

async function main() {
  await initDb();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const stamp = Date.now();
  const email = `teste${stamp}@example.com`;
  const email2 = `outra${stamp}@example.com`;
  let cookie = '';
  const call = async (path, opts = {}, useCookie = true) => {
    const res = await fetch(base + path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json', 'X-Dindinladora': '1',
        ...(useCookie && cookie ? { Cookie: cookie } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie && useCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  try {
    // sem login não entra
    assert.strictEqual((await call('/api/me', {}, false)).status, 401);

    // cadastro devolve código de recuperação uma vez, nunca a senha/hash
    const reg = await call('/api/auth/register', {
      method: 'POST', body: { name: 'Teste', email, password: 'senha-super-secreta' },
    });
    assert.strictEqual(reg.status, 201, JSON.stringify(reg.data));
    assert.match(reg.data.recoveryCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.ok(!JSON.stringify(reg.data).includes('senha-super-secreta'));
    assert.ok(!JSON.stringify(reg.data).includes('password_hash'));

    // no banco fica só hash bcrypt
    const { rows } = await pool.query('SELECT password_hash, recovery_hash FROM users WHERE email=$1', [email]);
    assert.match(rows[0].password_hash, /^\$2[aby]\$/);
    assert.ok(!rows[0].password_hash.includes('senha-super-secreta'));

    // salva estado e ganha XP/conquistas
    const today = new Date().toISOString().slice(0, 10);
    const state = {
      tx: [
        { id: 't1', t: 'in', c: 100000, d: today, cat: 'Salário', n: 'Salário', a: 'a1' },
        { id: 't2', t: 'out', c: 20000, d: today, cat: 'Mercado', n: 'Feira', a: 'a1' },
        { id: 't3', t: 'xf', c: 10000, d: today, cat: 'Transferência', n: 'Guardar', a: 'a1', b: 'a2' },
      ],
      acc: [
        { id: 'a1', name: 'Conta', kind: 'banco', o: 0 },
        { id: 'a2', name: 'Cofre', kind: 'cofre', o: 0 },
      ],
      rec: [{ id: 'r1', t: 'out', c: 5000, cat: 'Assinaturas', n: 'Streaming', a: 'a1', every: 30, next: today, on: true }],
      cfg: { demoOff: true },
    };
    const put = await call('/api/state', { method: 'PUT', body: state });
    assert.strictEqual(put.status, 200, JSON.stringify(put.data));
    assert.ok(put.data.progress.xp > 0, 'XP deveria ser maior que zero');
    assert.ok(put.data.newlyUnlocked.some((a) => a.id === 'primeiro-lancamento'));
    assert.ok(put.data.newlyUnlocked.some((a) => a.id === 'guardou-no-cofre'));

    const me = await call('/api/me');
    assert.strictEqual(me.data.state.tx.length, 3);
    assert.strictEqual(me.data.user.email, email);

    // outra conta não vê os dados da primeira
    const cookie1 = cookie; cookie = '';
    const reg2 = await call('/api/auth/register', {
      method: 'POST', body: { name: 'Outra', email: email2, password: 'outra-senha-123' },
    });
    assert.strictEqual(reg2.status, 201);
    const me2 = await call('/api/me');
    assert.strictEqual(me2.data.state.tx.length, 0, 'contas precisam ser isoladas');

    // senha errada não entra; certa entra
    cookie = '';
    assert.strictEqual((await call('/api/auth/login', {
      method: 'POST', body: { email, password: 'errada-errada' },
    })).status, 401);
    assert.strictEqual((await call('/api/auth/login', {
      method: 'POST', body: { email, password: 'senha-super-secreta' },
    })).status, 200);

    // recuperação com o código troca a senha e gera código novo
    cookie = '';
    const reset = await call('/api/auth/reset', {
      method: 'POST',
      body: { email, recoveryCode: reg.data.recoveryCode, password: 'nova-senha-456' },
    });
    assert.strictEqual(reset.status, 200, JSON.stringify(reset.data));
    assert.notStrictEqual(reset.data.recoveryCode, reg.data.recoveryCode);
    cookie = '';
    assert.strictEqual((await call('/api/auth/login', {
      method: 'POST', body: { email, password: 'nova-senha-456' },
    })).status, 200);

    console.log('SMOKE OK: cadastro, hash, isolamento, XP, login e recuperação funcionando.');
  } finally {
    server.close();
    await pool.end().catch(() => {});
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
