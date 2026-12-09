// Resumo executivo do dia (padrão 7h30, dias úteis), mandado só ao Thiago pelo WhatsApp.
// Só lê o banco e monta texto: sem IA, sem credenciais novas, sem nada para terceiros.
// Cada empresa fica no seu bloco (dados das empresas separados).
import type { Db } from './db.js';
import { dataSP, diaUtil } from './silencio.js';

/** Dias parados que tornam um item um follow-up atrasado. */
export const FOLLOWUP_AGUARDANDO_DIAS = 2;
export const FOLLOWUP_COMIGO_DIAS = 1;
const MAX_ITENS = 5;

export interface ItemResumo {
  id: number;
  titulo: string;
  cliente: string;
  dias?: number;
}

export interface BlocoEmpresa {
  empresa: string;
  abertas: number;
  urgentes: ItemResumo[];
  prazosHoje: ItemResumo[];
  vencidos: ItemResumo[];
  followups: ItemResumo[];
  whatsapp24h: number;
  emails24h: number;
}

export interface ContaResumo {
  apelido: string;
  novos24h: number;
  naoLidos: number;
  erro: string | null;
}

export interface DadosResumo {
  data: string;
  empresas: BlocoEmpresa[];
  contas: ContaResumo[];
}

const SEM_EMPRESA = 'Sem empresa';

/** Junta, por empresa, o que o Thiago precisa ver de manhã. */
export async function montarResumo(db: Db, agora: Date): Promise<DadosResumo> {
  const hoje = dataSP(agora);
  const demandas = await db.query(
    `SELECT d.id, d.titulo, c.nome cliente, COALESCE(e.nome, $2) empresa, d.etapa, d.prioridade,
            (d.prazo AT TIME ZONE 'America/Sao_Paulo')::date::text prazo_dia, d.prazo < $1 vencido,
            floor(extract(epoch FROM ($1 - d.etapa_desde)) / 86400)::int dias_parado
       FROM demandas d
       JOIN clientes c ON c.id = d.cliente_id
       LEFT JOIN empresas e ON e.id = d.empresa_id
      WHERE d.etapa <> 'concluido'
      ORDER BY CASE d.prioridade WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END, d.criado_em, d.id`,
    [agora, SEM_EMPRESA],
  );
  const whatsapp = await db.query(
    `SELECT COALESCE(e.nome, $2) empresa, count(DISTINCT m.id)::int n
       FROM mensagens m
       LEFT JOIN classificacoes cl ON cl.mensagem_id = m.id
       LEFT JOIN empresas e ON e.id = cl.empresa_id
      WHERE m.recebida_em >= $1::timestamptz - interval '24 hours' AND NOT m.de_mim
      GROUP BY 1`,
    [agora, SEM_EMPRESA],
  );
  const emails = await db.query(
    `SELECT COALESCE(e.nome, $2) empresa, c.apelido, c.ultimo_erro,
            count(m.id) FILTER (WHERE m.recebido_em >= $1::timestamptz - interval '24 hours')::int novos,
            count(m.id) FILTER (WHERE m.lido = false)::int nao_lidos
       FROM contas_canal c
       LEFT JOIN empresas e ON e.id = c.empresa_id
       LEFT JOIN emails m ON m.conta_id = c.id AND m.pasta = 'inbox' AND NOT m.de_mim AND NOT m.removido_na_origem
      WHERE c.ativo
      GROUP BY 1, 2, 3, c.id
      ORDER BY c.id`,
    [agora, SEM_EMPRESA],
  );

  const blocos = new Map<string, BlocoEmpresa>();
  const bloco = (empresa: string) => {
    let b = blocos.get(empresa);
    if (!b) {
      b = { empresa, abertas: 0, urgentes: [], prazosHoje: [], vencidos: [], followups: [], whatsapp24h: 0, emails24h: 0 };
      blocos.set(empresa, b);
    }
    return b;
  };
  for (const r of demandas.rows) {
    const b = bloco(r.empresa);
    const item: ItemResumo = { id: Number(r.id), titulo: r.titulo, cliente: r.cliente };
    b.abertas++;
    if (r.prioridade === 'urgente' || r.prioridade === 'alta') b.urgentes.push(item);
    if (r.vencido) b.vencidos.push(item);
    else if (r.prazo_dia === hoje) b.prazosHoje.push(item);
    const limite = r.etapa === 'aguardando_terceiro' ? FOLLOWUP_AGUARDANDO_DIAS : r.etapa === 'comigo' ? FOLLOWUP_COMIGO_DIAS : null;
    if (limite !== null && r.dias_parado >= limite) b.followups.push({ ...item, dias: r.dias_parado });
  }
  for (const r of whatsapp.rows) bloco(r.empresa).whatsapp24h += r.n;
  const contas: ContaResumo[] = [];
  for (const r of emails.rows) {
    bloco(r.empresa).emails24h += r.novos;
    contas.push({ apelido: r.apelido, novos24h: r.novos, naoLidos: r.nao_lidos, erro: r.ultimo_erro });
  }

  // Ordem pedida pelo Thiago: WTA, Kamex, Pessoal, Kas; depois o resto.
  const ordem = ['WTA Logistics', 'Kamex Trading', 'Pessoal', 'Kas Agenciamentos'];
  const peso = (n: string) => (ordem.includes(n) ? ordem.indexOf(n) : ordem.length);
  const empresas = [...blocos.values()].sort((a, b) => peso(a.empresa) - peso(b.empresa) || a.empresa.localeCompare(b.empresa));
  return { data: hoje, empresas, contas };
}

function lista(rotulo: string, itens: ItemResumo[], comDias = false): string[] {
  if (itens.length === 0) return [];
  const linhas = itens
    .slice(0, MAX_ITENS)
    .map((i) => `  • #${i.id} ${i.titulo} (${i.cliente}${comDias && i.dias !== undefined ? `, parado há ${i.dias}d` : ''})`);
  if (itens.length > MAX_ITENS) linhas.push(`  • e mais ${itens.length - MAX_ITENS}`);
  return [`${rotulo}:`, ...linhas];
}

export function formatarResumo(r: DadosResumo): string {
  const [ano, mes, dia] = r.data.split('-');
  const linhas = [`Ana: Resumo executivo de ${dia}/${mes}/${ano}`];
  const comAlgo = r.empresas.filter((b) => b.abertas || b.whatsapp24h || b.emails24h);
  if (comAlgo.length === 0) linhas.push('', 'Nada pendente e nada novo nas últimas 24 h.');
  for (const b of comAlgo) {
    linhas.push('', `*${b.empresa}*: ${b.abertas} em aberto · ${b.whatsapp24h} msgs WhatsApp e ${b.emails24h} e-mails nas últimas 24 h`);
    linhas.push(...lista('Urgente', b.urgentes));
    linhas.push(...lista('Prazo vencido', b.vencidos));
    linhas.push(...lista('Prazo hoje', b.prazosHoje));
    linhas.push(...lista('Follow-up', b.followups, true));
  }
  const comErro = r.contas.filter((c) => c.erro);
  if (comErro.length) linhas.push('', `E-mail sem leitura: ${comErro.map((c) => c.apelido).join(', ')} (autorização pendente ou erro de acesso).`);
  linhas.push('', 'Detalhes no painel, em Pipeline.');
  return linhas.join('\n');
}

export interface DepsResumo {
  db: Db;
  enviar(texto: string): Promise<void>;
  agora?: () => Date;
}

/** Manda o resumo uma vez por dia útil. Devolve true se mandou. Se o envio falhar, libera para tentar de novo. */
export async function enviarResumoDoDia(d: DepsResumo): Promise<boolean> {
  const agora = (d.agora ?? (() => new Date()))();
  if (!diaUtil(agora)) return false;
  const chave = `resumo-${dataSP(agora)}`;
  const nova = await d.db.query(`INSERT INTO avisos (chave) VALUES ($1) ON CONFLICT DO NOTHING RETURNING chave`, [chave]);
  if (nova.rows.length === 0) return false;
  try {
    await d.enviar(formatarResumo(await montarResumo(d.db, agora)));
    return true;
  } catch (e) {
    await d.db.query(`DELETE FROM avisos WHERE chave = $1`, [chave]);
    throw e;
  }
}
