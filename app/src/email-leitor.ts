// Leitor de e-mail Microsoft 365 (Parte 4, MVP): busca só o que mudou (delta do Graph)
// e grava em `emails` de forma idempotente. SOMENTE LEITURA: nada é enviado, movido,
// apagado ou etiquetado na caixa.
import type { ContaEmailConfig } from './config.js';
import type { Db } from './db.js';
import { GraphSomenteLeitura, type EnderecoGraph, type MensagemGraph } from './graph.js';

export type ModoAutenticacao = 'codigo' | 'aplicativo';

/** Pastas lidas: entrada (o que chega) e enviados (para aprender o estilo do Thiago). */
export const PASTAS_EMAIL = ['inbox', 'sentitems'] as const;
const TEXTO_MAX = 20_000;

export interface ContaCanal {
  id: number;
  apelido: string;
  endereco: string;
  locatario: string | null;
  cursores: Record<string, string>;
}

/** Leitor do Graph que este módulo usa (só leitura). */
export type LeitorGraph = Pick<GraphSomenteLeitura, 'lerDelta'>;

/** Garante uma linha em contas_canal para cada conta da configuração (endereços só no Environment). */
export async function sincronizarContas(db: Db, contas: ContaEmailConfig[]): Promise<void> {
  for (const c of contas) {
    await db.query(
      `INSERT INTO contas_canal (apelido, tipo, endereco, locatario, empresa_id, ativo)
       VALUES ($1, $2, $3, $4, (SELECT id FROM empresas WHERE nome = $5), true)
       ON CONFLICT (apelido) DO UPDATE SET
         -- Trocar o endereço zera os cursores: é outra caixa.
         cursores = CASE WHEN contas_canal.endereco = EXCLUDED.endereco THEN contas_canal.cursores ELSE '{}'::jsonb END,
         endereco = EXCLUDED.endereco, tipo = EXCLUDED.tipo, locatario = EXCLUDED.locatario,
         empresa_id = EXCLUDED.empresa_id, ativo = true`,
      [c.apelido, c.tipo, c.endereco.toLowerCase(), c.locatario ?? null, c.empresa ?? null],
    );
  }
  // Conta que saiu da configuração para de ser lida (os e-mails já gravados ficam).
  await db.query(`UPDATE contas_canal SET ativo = false WHERE tipo = 'microsoft365' AND NOT (apelido = ANY($1::text[]))`, [
    contas.map((c) => c.apelido),
  ]);
}

/** Contas ativas na ordem em que foram configuradas. */
export async function contasAtivas(db: Db, ordem: string[], somenteConectadas = false): Promise<ContaCanal[]> {
  const { rows } = await db.query(
    `SELECT id, apelido, endereco, locatario, cursores FROM contas_canal
      WHERE ativo AND tipo = 'microsoft365' AND (NOT $1 OR token_cifrado IS NOT NULL)`,
    [somenteConectadas],
  );
  return rows
    .map((r) => ({ ...r, id: Number(r.id) }) as ContaCanal)
    .sort((a, b) => ordem.indexOf(a.apelido) - ordem.indexOf(b.apelido));
}

const endereco = (e?: EnderecoGraph) => e?.emailAddress?.address?.toLowerCase() ?? null;

/** Converte a mensagem do Graph nas colunas de `emails`. */
export function paraLinha(m: MensagemGraph, dono: string) {
  const destinatarios = [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]
    .map((d) => ({ nome: d.emailAddress?.name ?? null, email: endereco(d) }))
    .filter((d) => d.email);
  const remetente = endereco(m.from);
  return {
    conversa_externa: m.conversationId ?? null,
    internet_message_id: m.internetMessageId ?? null,
    assunto: m.subject ?? null,
    remetente_nome: m.from?.emailAddress?.name ?? null,
    remetente_email: remetente,
    destinatarios,
    previa: m.bodyPreview ?? null,
    texto: m.body?.content ? m.body.content.slice(0, TEXTO_MAX) : null,
    tem_anexo: Boolean(m.hasAttachments),
    lido: m.isRead ?? null,
    importancia: m.importance ?? null,
    categorias_outlook: m.categories ?? [],
    recebido_em: m.receivedDateTime ?? new Date().toISOString(),
    de_mim: remetente === dono.toLowerCase(),
  };
}

async function gravar(db: Db, conta: ContaCanal, pasta: string, m: MensagemGraph): Promise<boolean> {
  if (m['@removed']) {
    // Apagado ou movido na origem: só marca. A Ana nunca apaga nada.
    await db.query(`UPDATE emails SET removido_na_origem = true, atualizado_em = now() WHERE conta_id = $1 AND id_externo = $2`, [
      conta.id,
      m.id,
    ]);
    return false;
  }
  const l = paraLinha(m, conta.endereco);
  const { rows } = await db.query(
    `INSERT INTO emails (conta_id, id_externo, pasta, conversa_externa, internet_message_id, assunto,
       remetente_nome, remetente_email, destinatarios, previa, texto, tem_anexo, lido, importancia,
       categorias_outlook, recebido_em, de_mim)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (conta_id, id_externo) DO UPDATE SET
       lido = EXCLUDED.lido, categorias_outlook = EXCLUDED.categorias_outlook,
       importancia = EXCLUDED.importancia, removido_na_origem = false, atualizado_em = now()
     RETURNING (xmax = 0) AS novo`,
    [
      conta.id, m.id, pasta, l.conversa_externa, l.internet_message_id, l.assunto,
      l.remetente_nome, l.remetente_email, JSON.stringify(l.destinatarios), l.previa, l.texto, l.tem_anexo,
      l.lido, l.importancia, l.categorias_outlook, l.recebido_em, l.de_mim,
    ],
  );
  return Boolean(rows[0]?.novo);
}

export interface ResultadoLeitura {
  apelido: string;
  novos: number;
  erro?: string;
}

/**
 * Lê uma conta: para cada pasta, segue o delta até o fim e só então guarda o novo cursor.
 * Se cair no meio, a próxima rodada repete do cursor anterior (a gravação é idempotente).
 */
export async function lerConta(
  db: Db,
  graph: LeitorGraph,
  conta: ContaCanal,
  opcoes: { historicoDias: number; agora?: Date; modo?: ModoAutenticacao },
): Promise<ResultadoLeitura> {
  // Modo código: o token é da conta (chave = apelido). Modo aplicativo: do locatário.
  const chave = opcoes.modo === 'codigo' ? conta.apelido : conta.locatario || conta.endereco.split('@')[1]!;
  const desde = new Date((opcoes.agora ?? new Date()).getTime() - opcoes.historicoDias * 86_400_000);
  let novos = 0;
  try {
    for (const pasta of PASTAS_EMAIL) {
      const url = conta.cursores[pasta] ?? GraphSomenteLeitura.urlDeltaInicial(conta.endereco, pasta, desde);
      let deltaLink: string | undefined;
      for await (const pagina of graph.lerDelta(chave, url)) {
        for (const m of pagina.value) if (await gravar(db, conta, pasta, m)) novos++;
        deltaLink = pagina['@odata.deltaLink'] ?? deltaLink;
      }
      if (deltaLink) {
        await db.query(`UPDATE contas_canal SET cursores = cursores || jsonb_build_object($2::text, $3::text) WHERE id = $1`, [
          conta.id,
          pasta,
          deltaLink,
        ]);
      }
    }
    await db.query(`UPDATE contas_canal SET ultima_leitura_em = now(), ultimo_erro = NULL WHERE id = $1`, [conta.id]);
    return { apelido: conta.apelido, novos };
  } catch (e) {
    const erro = e instanceof Error ? e.message : String(e);
    await db.query(`UPDATE contas_canal SET ultimo_erro = $2 WHERE id = $1`, [conta.id, erro.slice(0, 500)]);
    return { apelido: conta.apelido, novos, erro };
  }
}

/** Uma rodada: lê todas as contas ativas, na ordem configurada; erro numa conta não para as outras. */
export async function lerTodasAsContas(
  db: Db,
  graph: LeitorGraph,
  ordem: string[],
  historicoDias: number,
  modo: ModoAutenticacao = 'aplicativo',
): Promise<ResultadoLeitura[]> {
  const resultados: ResultadoLeitura[] = [];
  // No modo código, conta que o Thiago ainda não conectou pelo painel fica de fora (não é erro).
  for (const conta of await contasAtivas(db, ordem, modo === 'codigo')) {
    resultados.push(await lerConta(db, graph, conta, { historicoDias, modo }));
  }
  return resultados;
}
