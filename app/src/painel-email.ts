// /painel/email: o Thiago conecta cada caixa pelo celular (login por código da Microsoft).
// Somente leitura. Mostra o estado de cada conta, na ordem de EMAIL_CONTAS.
import type { FastifyInstance } from 'fastify';
import type { Db } from './db.js';
import type { LoginMicrosoft, LoginPendente } from './microsoft-login.js';
import { escapar, exigirSessao, pagina } from './painel.js';

export interface ContaPainel {
  apelido: string;
  endereco: string;
  empresa: string | null;
  conectadaComo: string | null;
  conectadaEm: Date | null;
  ultimaLeitura: Date | null;
  ultimoErro: string | null;
  emails: number;
}

export async function contasDoPainel(db: Db, ordem: string[]): Promise<ContaPainel[]> {
  const { rows } = await db.query(
    `SELECT c.apelido, c.endereco, e.nome empresa, c.conectada_como, c.conectada_em, c.ultima_leitura_em, c.ultimo_erro,
            (SELECT count(*)::int FROM emails m WHERE m.conta_id = c.id) emails
       FROM contas_canal c LEFT JOIN empresas e ON e.id = c.empresa_id
      WHERE c.ativo AND c.tipo = 'microsoft365'`,
  );
  return rows
    .map((r) => ({
      apelido: r.apelido,
      endereco: r.endereco,
      empresa: r.empresa,
      conectadaComo: r.conectada_como,
      conectadaEm: r.conectada_em,
      ultimaLeitura: r.ultima_leitura_em,
      ultimoErro: r.ultimo_erro,
      emails: r.emails,
    }))
    .sort((a, b) => ordem.indexOf(a.apelido) - ordem.indexOf(b.apelido));
}

const hora = (d: Date | null) =>
  d ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(d) : '—';

function cartaoPendente(p: LoginPendente): string {
  if (p.estado === 'aguardando') {
    return `<div style="border:2px solid #1a73e8;border-radius:8px;padding:12px;margin:8px 0">
<p>1. Toque para abrir: <a href="${escapar(p.url)}" target="_blank" rel="noopener">${escapar(p.url)}</a></p>
<p>2. Digite o código:</p><p style="font-size:32px;font-weight:bold;letter-spacing:4px">${escapar(p.codigo)}</p>
<p>3. Entre com a conta desta empresa e aceite. A Ana pede só para <strong>ler</strong> e-mails.</p>
<p class="dica">Esta página atualiza sozinha.</p></div>`;
  }
  if (p.estado === 'erro') return `<p style="color:#c5221f">${escapar(p.mensagem ?? 'O login falhou.')}</p>`;
  return '';
}

export function paginaEmail(contas: ContaPainel[], pendentes: (LoginPendente | undefined)[], ligado: boolean, msg?: string): string {
  if (!ligado) {
    return pagina(`<h2>E-mail</h2><p>Leitura de e-mail desligada. Falta definir <code>MS_CLIENT_ID</code> e <code>EMAIL_CONTAS</code> no Environment.</p>
<p><a href="/painel">Voltar ao painel</a></p>`);
  }
  const aguardando = pendentes.some((p) => p?.estado === 'aguardando');
  const aviso = msg ? `<p class="dica">${escapar(msg)}</p>` : '';
  const blocos = contas.map((c, i) => {
    const p = pendentes[i];
    const estado = c.conectadaComo
      ? `<span class="ok">Conectada</span> como ${escapar(c.conectadaComo)} em ${hora(c.conectadaEm)}`
      : 'Não conectada';
    const erro = c.ultimoErro ? `<p style="color:#c5221f;font-size:13px">Último erro: ${escapar(c.ultimoErro)}</p>` : '';
    const botao = c.conectadaComo
      ? `<form method="post" action="/painel/email/${escapar(c.apelido)}/desconectar"><button>Desconectar</button></form>`
      : `<form method="post" action="/painel/email/${escapar(c.apelido)}/conectar"><button style="padding:8px 20px">Conectar pelo celular</button></form>`;
    return `<div style="text-align:left;border-bottom:1px solid #eee;padding:8px 0">
<h2>${i + 1}. ${escapar(c.empresa ?? c.apelido)}</h2><p>${escapar(c.endereco)}<br>${estado}</p>
<p class="dica">${c.emails} e-mails lidos · última leitura ${hora(c.ultimaLeitura)}</p>${erro}${p ? cartaoPendente(p) : ''}${botao}</div>`;
  });
  return pagina(
    `<h2>E-mail (somente leitura)</h2>${aviso}<p class="dica">A Ana só lê. Não envia, não move e não apaga nada.</p>${blocos.join('')}
<p><a href="/painel">Voltar ao painel</a></p>`,
    aguardando ? 5 : undefined,
  );
}

export interface DepsPainelEmail {
  sessaoSegredo: string;
  db: Db;
  login: LoginMicrosoft | null;
  ordem: string[];
}

export function registrarPainelEmail(app: FastifyInstance, d: DepsPainelEmail) {
  app.get('/painel/email', async (req, reply) => {
    if (!exigirSessao(req, reply, d.sessaoSegredo)) return reply;
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    const contas = d.login ? await contasDoPainel(d.db, d.ordem) : [];
    const msg = (req.query as { msg?: unknown }).msg;
    return paginaEmail(
      contas,
      contas.map((c) => d.login?.pendente(c.apelido)),
      Boolean(d.login),
      typeof msg === 'string' ? msg.slice(0, 300) : undefined,
    );
  });

  const volta = (m: string) => `/painel/email?msg=${encodeURIComponent(m)}`;

  app.post('/painel/email/:apelido/conectar', async (req, reply) => {
    if (!exigirSessao(req, reply, d.sessaoSegredo)) return reply;
    if (!d.login) return reply.redirect(volta('Leitura de e-mail desligada.'));
    const { apelido } = req.params as { apelido: string };
    try {
      await d.login.iniciar(apelido);
      return reply.redirect('/painel/email');
    } catch (e) {
      req.log.error({ err: e }, 'login por código falhou');
      return reply.redirect(volta(`Não deu para gerar o código: ${(e as Error).message}`));
    }
  });

  app.post('/painel/email/:apelido/desconectar', async (req, reply) => {
    if (!exigirSessao(req, reply, d.sessaoSegredo)) return reply;
    if (!d.login) return reply.redirect(volta('Leitura de e-mail desligada.'));
    const { apelido } = req.params as { apelido: string };
    await d.login.desconectar(apelido);
    return reply.redirect(volta(`${apelido}: desconectada. Os e-mails já lidos continuam guardados.`));
  });
}
