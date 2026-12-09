import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { contasAtivas, lerConta, lerTodasAsContas, sincronizarContas, type LeitorGraph } from '../src/email-leitor.js';
import type { MensagemGraph, PaginaDelta } from '../src/graph.js';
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
});

// Endereços fictícios (o repositório é público).
const CONTAS = [
  { apelido: 'wta', endereco: 'dono@wta.exemplo', empresa: 'WTA Logistics', tipo: 'microsoft365' as const },
  { apelido: 'kamex', endereco: 'dono@kamex.exemplo', empresa: 'Kamex Trading', tipo: 'microsoft365' as const },
];

function msg(id: string, extra: Partial<MensagemGraph> = {}): MensagemGraph {
  return {
    id,
    subject: `Assunto ${id}`,
    from: { emailAddress: { name: 'Cliente', address: 'Cliente@Fora.exemplo' } },
    toRecipients: [{ emailAddress: { name: 'Dono', address: 'dono@wta.exemplo' } }],
    body: { contentType: 'text', content: 'corpo' },
    receivedDateTime: '2026-12-01T10:00:00Z',
    ...extra,
  };
}

/** Graph falso: devolve as páginas por URL e guarda quais URLs foram pedidas. */
function graphFalso(paginas: (url: string) => PaginaDelta[]): LeitorGraph & { urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    async *lerDelta(_locatario: string, url: string) {
      urls.push(url);
      for (const p of paginas(url)) yield p;
    },
  };
}

describe('leitor de e-mail (somente leitura)', () => {
  it('sincroniza as contas da configuração e liga a empresa', async () => {
    await sincronizarContas(db, CONTAS);
    const { rows } = await db.query(
      `SELECT apelido, e.nome empresa FROM contas_canal c LEFT JOIN empresas e ON e.id = c.empresa_id ORDER BY apelido`,
    );
    expect(rows).toEqual([
      { apelido: 'kamex', empresa: 'Kamex Trading' },
      { apelido: 'wta', empresa: 'WTA Logistics' },
    ]);
    expect((await contasAtivas(db, ['wta', 'kamex'])).map((c) => c.apelido)).toEqual(['wta', 'kamex']);
  });

  it('conta que sai da configuração deixa de ser lida', async () => {
    await sincronizarContas(db, CONTAS);
    await sincronizarContas(db, [CONTAS[1]!]);
    expect((await contasAtivas(db, [])).map((c) => c.apelido)).toEqual(['kamex']);
  });

  it('grava e-mails, guarda o deltaLink e não duplica na segunda rodada', async () => {
    await sincronizarContas(db, [CONTAS[0]!]);
    const graph = graphFalso((url) =>
      url.includes('/inbox/') || url === 'delta-inbox'
        ? [{ value: [msg('a'), msg('b')], '@odata.deltaLink': 'delta-inbox' }]
        : [{ value: [msg('c', { from: { emailAddress: { address: 'dono@wta.exemplo' } } })], '@odata.deltaLink': 'delta-env' }],
    );
    const [conta] = await contasAtivas(db, []);
    expect(await lerConta(db, graph, conta!, { historicoDias: 90 })).toEqual({ apelido: 'wta', novos: 3 });

    const [depois] = await contasAtivas(db, []);
    expect(depois!.cursores).toEqual({ inbox: 'delta-inbox', sentitems: 'delta-env' });
    expect(await lerConta(db, graph, depois!, { historicoDias: 90 })).toEqual({ apelido: 'wta', novos: 0 });
    expect(graph.urls.slice(2)).toEqual(['delta-inbox', 'delta-env']);

    const { rows } = await db.query(`SELECT id_externo, pasta, remetente_email, de_mim FROM emails ORDER BY id_externo`);
    expect(rows).toEqual([
      { id_externo: 'a', pasta: 'inbox', remetente_email: 'cliente@fora.exemplo', de_mim: false },
      { id_externo: 'b', pasta: 'inbox', remetente_email: 'cliente@fora.exemplo', de_mim: false },
      { id_externo: 'c', pasta: 'sentitems', remetente_email: 'dono@wta.exemplo', de_mim: true },
    ]);
  });

  it('primeira leitura busca só o histórico configurado', async () => {
    await sincronizarContas(db, [CONTAS[0]!]);
    const graph = graphFalso(() => [{ value: [], '@odata.deltaLink': 'd' }]);
    const [conta] = await contasAtivas(db, []);
    await lerConta(db, graph, conta!, { historicoDias: 90, agora: new Date('2026-12-09T00:00:00Z') });
    expect(decodeURIComponent(graph.urls[0]!)).toContain('receivedDateTime ge 2026-09-10T00:00:00.000Z');
  });

  it('e-mail apagado na origem só é marcado, nunca apagado', async () => {
    await sincronizarContas(db, [CONTAS[0]!]);
    let rodada = 0;
    const graph = graphFalso(() =>
      rodada++ < 2 ? [{ value: [msg('a')], '@odata.deltaLink': 'd' }] : [{ value: [{ id: 'a', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': 'd' }],
    );
    const [conta] = await contasAtivas(db, []);
    await lerConta(db, graph, conta!, { historicoDias: 90 });
    await lerConta(db, graph, conta!, { historicoDias: 90 });
    const { rows } = await db.query(`SELECT id_externo, removido_na_origem FROM emails`);
    expect(rows).toEqual([{ id_externo: 'a', removido_na_origem: true }]);
  });

  it('erro numa conta fica registrado, não guarda cursor e não para as outras', async () => {
    await sincronizarContas(db, CONTAS);
    const graph: LeitorGraph = {
      async *lerDelta(locatario: string) {
        if (locatario === 'wta.exemplo') throw new Error('Graph 403 ErrorAccessDenied');
        yield { value: [msg('k')], '@odata.deltaLink': 'd' };
      },
    };
    const r = await lerTodasAsContas(db, graph, ['wta', 'kamex'], 90);
    expect(r).toEqual([
      { apelido: 'wta', novos: 0, erro: 'Graph 403 ErrorAccessDenied' },
      { apelido: 'kamex', novos: 1 },
    ]);
    const { rows } = await db.query(`SELECT apelido, cursores, ultimo_erro FROM contas_canal ORDER BY apelido`);
    expect(rows).toEqual([
      { apelido: 'kamex', cursores: { inbox: 'd', sentitems: 'd' }, ultimo_erro: null },
      { apelido: 'wta', cursores: {}, ultimo_erro: 'Graph 403 ErrorAccessDenied' },
    ]);
  });
});
