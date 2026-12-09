import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cifrar, decifrar } from '../src/cofre.js';
import type { Db } from '../src/db.js';
import { contasAtivas, sincronizarContas } from '../src/email-leitor.js';
import { ESCOPOS_LEITURA, LoginMicrosoft } from '../src/microsoft-login.js';
import { registrarPainel } from '../src/painel.js';
import { paginaEmail, registrarPainelEmail } from '../src/painel-email.js';
import { criarSessao } from '../src/sessao.js';
import { iniciarBanco, limparBanco } from './apoio/banco.js';

let db: Db;
let parar: () => Promise<void>;
beforeAll(async () => {
  ({ db, parar } = await iniciarBanco());
});
afterAll(async () => {
  await parar();
});
beforeEach(async () => {
  await limparBanco(db);
  await sincronizarContas(db, [{ apelido: 'wta', endereco: 'dono@wta.exemplo', empresa: 'WTA Logistics', tipo: 'microsoft365' }]);
});

const SEGREDO = 'x'.repeat(40);

/** fetch falso: responde por trecho da URL, na ordem; guarda as chamadas. */
function falso(rotas: Array<[string, unknown, number?]>) {
  const chamadas: { url: string; corpo: string }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    chamadas.push({ url: String(url), corpo: String(init?.body ?? '') });
    const i = rotas.findIndex(([trecho]) => String(url).includes(trecho));
    if (i < 0) throw new Error(`sem rota para ${url}`);
    const [, json, status] = rotas.splice(i, 1)[0]!;
    return new Response(JSON.stringify(json), { status: status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, chamadas };
}

const CODIGO = ['/devicecode', { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 }] as [string, unknown];
const PENDENTE = ['/token', { error: 'authorization_pending' }, 400] as [string, unknown, number];
const TOKENS = ['/token', { access_token: 'acesso1', refresh_token: 'atual1', expires_in: 3600 }] as [string, unknown];

function login(f: typeof fetch) {
  return new LoginMicrosoft({ db, clientId: 'app', segredo: SEGREDO, fetch: f, esperar: async () => {} });
}

describe('cofre', () => {
  it('cifra e decifra; segredo errado não abre', () => {
    const c = cifrar('token-secreto', SEGREDO);
    expect(c).not.toContain('token-secreto');
    expect(decifrar(c, SEGREDO)).toBe('token-secreto');
    expect(() => decifrar(c, 'y'.repeat(40))).toThrow();
  });
});

describe('login pelo celular (código)', () => {
  it('pede só escopos de leitura, espera o login e guarda o token cifrado da conta certa', async () => {
    const { f, chamadas } = falso([CODIGO, PENDENTE, TOKENS, ['/me', { mail: 'Dono@WTA.exemplo' }]]);
    const l = login(f);
    const { pendente, concluido } = await l.iniciar('wta');
    expect(pendente).toMatchObject({ codigo: 'ABCD-1234', estado: 'aguardando' });
    await concluido;
    expect(pendente.estado).toBe('conectada');
    expect(decodeURIComponent(chamadas[0]!.corpo.replace(/\+/g, ' '))).toContain(`scope=${ESCOPOS_LEITURA}`);
    expect(ESCOPOS_LEITURA).not.toMatch(/ReadWrite|Send/);

    const { rows } = await db.query(`SELECT token_cifrado, conectada_como FROM contas_canal WHERE apelido = 'wta'`);
    expect(rows[0].conectada_como).toBe('dono@wta.exemplo');
    expect(decifrar(rows[0].token_cifrado, SEGREDO)).toBe('atual1');
    expect((await contasAtivas(db, [], true)).map((c) => c.apelido)).toEqual(['wta']);
  });

  it('recusa quem entrou com outra conta e não guarda nada', async () => {
    const { f } = falso([CODIGO, TOKENS, ['/me', { mail: 'outro@kas.exemplo' }]]);
    const { pendente, concluido } = await login(f).iniciar('wta');
    await concluido;
    expect(pendente.estado).toBe('erro');
    expect(pendente.mensagem).toContain('outro@kas.exemplo');
    expect((await contasAtivas(db, [], true))).toEqual([]);
  });

  it('explica quando a empresa exige aprovação do administrador', async () => {
    const { f } = falso([CODIGO, ['/token', { error: 'invalid_grant', error_description: 'AADSTS65001: consent' }, 400]]);
    const { pendente, concluido } = await login(f).iniciar('wta');
    await concluido;
    expect(pendente.mensagem).toContain('aprovação do administrador');
  });

  it('conta fora da configuração não gera código', async () => {
    const { f } = falso([]);
    await expect(login(f).iniciar('kas')).rejects.toThrow(/não está configurada/);
  });

  it('renova o acesso com o token guardado e grava o novo token de atualização', async () => {
    await db.query(`UPDATE contas_canal SET token_cifrado = $1 WHERE apelido = 'wta'`, [cifrar('antigo', SEGREDO)]);
    const { f, chamadas } = falso([['/token', { access_token: 'novo-acesso', refresh_token: 'novo-atual', expires_in: 3600 }]]);
    const fonte = login(f).fonteToken();
    expect(await fonte('wta')).toBe('novo-acesso');
    expect(await fonte('wta')).toBe('novo-acesso'); // cache
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0]!.corpo).toContain('refresh_token=antigo');
    const { rows } = await db.query(`SELECT token_cifrado FROM contas_canal WHERE apelido = 'wta'`);
    expect(decifrar(rows[0].token_cifrado, SEGREDO)).toBe('novo-atual');
  });

  it('token revogado: limpa e pede para entrar de novo', async () => {
    await db.query(`UPDATE contas_canal SET token_cifrado = $1 WHERE apelido = 'wta'`, [cifrar('antigo', SEGREDO)]);
    const { f } = falso([['/token', { error: 'invalid_grant', error_description: 'AADSTS700082: expired' }, 400]]);
    await expect(login(f).fonteToken()('wta')).rejects.toMatchObject({ codigo: 'AADSTS700082' });
    expect(await contasAtivas(db, [], true)).toEqual([]);
  });

  it('desconectar apaga só o token', async () => {
    await db.query(`UPDATE contas_canal SET token_cifrado = 'x', conectada_como = 'dono@wta.exemplo' WHERE apelido = 'wta'`);
    await login(falso([]).f).desconectar('wta');
    const { rows } = await db.query(`SELECT token_cifrado, conectada_como, ativo FROM contas_canal`);
    expect(rows).toEqual([{ token_cifrado: null, conectada_como: null, ativo: true }]);
  });
});

describe('/painel/email', () => {
  it('pede login, mostra a conta e o código para entrar pelo celular', async () => {
    const { f } = falso([CODIGO]);
    const l = new LoginMicrosoft({ db, clientId: 'app', segredo: SEGREDO, fetch: f, esperar: () => new Promise(() => {}) });
    const app = Fastify();
    registrarPainel(app, {
      senha: 's'.repeat(12),
      sessaoSegredo: SEGREDO,
      estado: async () => 'open',
      qrCode: async () => ({}),
      resumo: async () => ({ total: 0, ultimas: [] }) as never,
      resumoDiario: async () => ({}) as never,
    });
    registrarPainelEmail(app, { sessaoSegredo: SEGREDO, db, login: l, ordem: ['wta'] });
    expect((await app.inject({ url: '/painel/email' })).statusCode).toBe(302);

    const cookie = { cookie: `ana_sessao=${criarSessao(SEGREDO)}` };
    const antes = await app.inject({ url: '/painel/email', headers: cookie });
    expect(antes.body).toContain('dono@wta.exemplo');
    expect(antes.body).toContain('Não conectada');

    const r = await app.inject({ method: 'POST', url: '/painel/email/wta/conectar', headers: cookie });
    expect(r.statusCode).toBe(302);
    const depois = await app.inject({ url: '/painel/email', headers: cookie });
    expect(depois.body).toContain('ABCD-1234');
    expect(depois.body).toContain('http-equiv="refresh"');
    await app.close();
  });

  it('desligado explica o que falta', () => {
    expect(paginaEmail([], [], false)).toContain('MS_CLIENT_ID');
  });
});
