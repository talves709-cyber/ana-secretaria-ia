import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { enviarResumoDoDia, formatarResumo, montarResumo } from '../src/resumo.js';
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

const AGORA = new Date('2026-12-09T10:30:00Z'); // quarta 07:30 SP
const SABADO = new Date('2026-12-12T10:30:00Z');
const NATAL = new Date('2026-12-25T10:30:00Z'); // sexta, feriado

async function empresa(nome: string): Promise<number> {
  const r = await db.query(`SELECT id FROM empresas WHERE nome = $1`, [nome]);
  return Number(r.rows[0].id);
}

async function demanda(
  titulo: string,
  empresaNome: string | null,
  extra: { prioridade?: string; etapa?: string; prazo?: string; etapaDesde?: string } = {},
): Promise<number> {
  const c = await db.query(`INSERT INTO clientes (nome) VALUES ('Cliente ' || $1) RETURNING id`, [titulo]);
  const r = await db.query(
    `INSERT INTO demandas (cliente_id, empresa_id, titulo, prioridade, etapa, prazo, etapa_desde)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now())) RETURNING id`,
    [
      c.rows[0].id,
      empresaNome ? await empresa(empresaNome) : null,
      titulo,
      extra.prioridade ?? 'media',
      extra.etapa ?? 'novo',
      extra.prazo ?? null,
      extra.etapaDesde ?? null,
    ],
  );
  return Number(r.rows[0].id);
}

describe('resumo executivo do dia', () => {
  it('separa por empresa, na ordem pedida, com urgentes, prazos e follow-ups', async () => {
    await demanda('Liberar DI', 'Kas Agenciamentos', { prioridade: 'urgente' });
    await demanda('Cotação frete', 'WTA Logistics', { prazo: '2026-12-09T18:00:00Z' });
    await demanda('Contrato câmbio', 'Kamex Trading', { prazo: '2026-12-08T18:00:00Z' });
    await demanda('Aguardando armador', 'WTA Logistics', { etapa: 'aguardando_terceiro', etapaDesde: '2026-12-05T10:00:00Z' });
    await demanda('Aguardando há pouco', 'WTA Logistics', { etapa: 'aguardando_terceiro', etapaDesde: '2026-12-08T20:00:00Z' });
    await demanda('Já feita', 'WTA Logistics', { etapa: 'concluido', prioridade: 'urgente' });

    const r = await montarResumo(db, AGORA);
    expect(r.data).toBe('2026-12-09');
    expect(r.empresas.map((b) => b.empresa)).toEqual(['WTA Logistics', 'Kamex Trading', 'Kas Agenciamentos']);
    const wta = r.empresas[0]!;
    expect(wta.abertas).toBe(3);
    expect(wta.prazosHoje.map((i) => i.titulo)).toEqual(['Cotação frete']);
    expect(wta.followups).toEqual([expect.objectContaining({ titulo: 'Aguardando armador', dias: 4 })]);
    expect(r.empresas[1]!.vencidos.map((i) => i.titulo)).toEqual(['Contrato câmbio']);
    expect(r.empresas[2]!.urgentes.map((i) => i.titulo)).toEqual(['Liberar DI']);

    const texto = formatarResumo(r);
    expect(texto).toContain('Ana: Resumo executivo de 09/12/2026');
    expect(texto).toContain('*WTA Logistics*: 3 em aberto');
    expect(texto).toContain('parado há 4d');
    expect(texto).not.toContain('Já feita');
    expect(texto.indexOf('WTA Logistics')).toBeLessThan(texto.indexOf('Kas Agenciamentos'));
  });

  it('conta e-mails novos por empresa e avisa conta com erro de leitura', async () => {
    const conta = await db.query(
      `INSERT INTO contas_canal (apelido, tipo, endereco, empresa_id, ultimo_erro)
       VALUES ('wta', 'microsoft365', 'dono@wta.exemplo', $1, 'Graph 403') RETURNING id`,
      [await empresa('WTA Logistics')],
    );
    await db.query(
      `INSERT INTO emails (conta_id, id_externo, pasta, recebido_em, lido) VALUES
         ($1, 'a', 'inbox', '2026-12-09T09:00:00Z', false),
         ($1, 'b', 'inbox', '2026-12-01T09:00:00Z', true),
         ($1, 'c', 'sentitems', '2026-12-09T09:00:00Z', true)`,
      [conta.rows[0].id],
    );
    const r = await montarResumo(db, AGORA);
    expect(r.contas).toEqual([{ apelido: 'wta', novos24h: 1, naoLidos: 1, erro: 'Graph 403' }]);
    const texto = formatarResumo(r);
    expect(texto).toContain('1 e-mails nas últimas 24 h');
    expect(texto).toContain('E-mail sem leitura: wta');
  });

  it('dia sem nada diz isso', async () => {
    expect(formatarResumo(await montarResumo(db, AGORA))).toContain('Nada pendente');
  });

  it('manda uma vez por dia útil e pula fim de semana e feriado', async () => {
    const enviadas: string[] = [];
    const deps = (agora: Date) => ({ db, enviar: async (t: string) => void enviadas.push(t), agora: () => agora });
    expect(await enviarResumoDoDia(deps(AGORA))).toBe(true);
    expect(await enviarResumoDoDia(deps(AGORA))).toBe(false);
    expect(await enviarResumoDoDia(deps(SABADO))).toBe(false);
    expect(await enviarResumoDoDia(deps(NATAL))).toBe(false);
    expect(enviadas).toHaveLength(1);
  });

  it('se o envio falhar, libera para tentar de novo', async () => {
    const falha = { db, enviar: async () => Promise.reject(new Error('evolution fora')), agora: () => AGORA };
    await expect(enviarResumoDoDia(falha)).rejects.toThrow('evolution fora');
    expect(await enviarResumoDoDia({ db, enviar: async () => {}, agora: () => AGORA })).toBe(true);
  });
});
