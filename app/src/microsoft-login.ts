// Login pelo celular com código (OAuth 2.0 device code da Microsoft), SOMENTE LEITURA.
// O Thiago abre microsoft.com/devicelogin, digita o código e entra com a conta da empresa.
// A Ana pede só: ler e-mail (Mail.Read), ver quem entrou (User.Read) e continuar conectada
// (offline_access). Nenhuma senha passa pela Ana; o token de atualização fica cifrado no banco.
import { cifrar, decifrar } from './cofre.js';
import type { Db } from './db.js';
import { ErroGraph, GRAPH_BASE, LOGIN_MICROSOFT, erroDeLogin, type FonteToken, type RespostaToken } from './graph.js';

export const ESCOPOS_LEITURA = 'offline_access User.Read Mail.Read';
// "organizations": qualquer conta corporativa (WTA, Kamex e Kas são organizações diferentes).
const AUTORIDADE = `${LOGIN_MICROSOFT}/organizations/oauth2/v2.0`;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

type Fetch = typeof fetch;

export interface LoginPendente {
  apelido: string;
  codigo: string;
  url: string;
  expiraEm: number;
  estado: 'aguardando' | 'conectada' | 'erro';
  mensagem?: string;
}

interface Deps {
  db: Db;
  clientId: string;
  segredo: string;
  fetch?: Fetch;
  agora?: () => number;
  esperar?: (ms: number) => Promise<void>;
}

/** Mensagens claras para os erros mais comuns do login. */
export function explicarErro(codigo: string | undefined): string {
  switch (codigo) {
    case 'AADSTS65001':
    case 'AADSTS90094':
    case 'AADSTS90095':
      return 'A empresa exige aprovação do administrador para este app. Peça à TI para aprovar o app "Ana" (consentimento do administrador).';
    case 'AADSTS700016':
      return 'O app da Ana não foi encontrado. Confira o MS_CLIENT_ID e se o app está marcado como multilocatário.';
    case 'AADSTS7000218':
      return 'No registro do app, ligue "Permitir fluxos de cliente público" (Autenticação).';
    case 'authorization_declined':
      return 'O login foi recusado no celular.';
    case 'expired_token':
      return 'O código venceu. Gere outro.';
    default:
      return `A Microsoft recusou o login (${codigo ?? 'erro desconhecido'}).`;
  }
}

async function postForm(f: Fetch, url: string, campos: Record<string, string>) {
  const r = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(campos),
  });
  return { r, json: (await r.json().catch(() => ({}))) as RespostaToken & Record<string, unknown> };
}

export class LoginMicrosoft {
  private readonly fetch: Fetch;
  private readonly agora: () => number;
  private readonly esperar: (ms: number) => Promise<void>;
  private readonly pendentes = new Map<string, LoginPendente>();
  private readonly acessos = new Map<string, { valor: string; expiraEm: number }>();

  constructor(private readonly d: Deps) {
    this.fetch = d.fetch ?? fetch;
    this.agora = d.agora ?? Date.now;
    this.esperar = d.esperar ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
  }

  pendente(apelido: string): LoginPendente | undefined {
    return this.pendentes.get(apelido);
  }

  /**
   * Pede um código à Microsoft e começa a esperar o login em segundo plano.
   * Devolve o código para mostrar no painel. `concluido` resolve quando o login termina (útil em teste).
   */
  async iniciar(apelido: string): Promise<{ pendente: LoginPendente; concluido: Promise<void> }> {
    const conta = await this.d.db.query(`SELECT endereco FROM contas_canal WHERE apelido = $1 AND ativo`, [apelido]);
    if (!conta.rows[0]) throw new Error(`Conta ${apelido} não está configurada em EMAIL_CONTAS.`);
    const endereco: string = conta.rows[0].endereco;

    const { r, json } = await postForm(this.fetch, `${AUTORIDADE}/devicecode`, { client_id: this.d.clientId, scope: ESCOPOS_LEITURA });
    if (!r.ok || typeof json.device_code !== 'string') throw erroDeLogin(json, r.status, 'ao pedir o código');

    const pendente: LoginPendente = {
      apelido,
      codigo: String(json.user_code),
      url: String(json.verification_uri ?? 'https://microsoft.com/devicelogin'),
      expiraEm: this.agora() + Number(json.expires_in ?? 900) * 1000,
      estado: 'aguardando',
    };
    this.pendentes.set(apelido, pendente);
    const concluido = this.aguardar(pendente, String(json.device_code), Number(json.interval ?? 5), endereco).catch((e) => {
      pendente.estado = 'erro';
      pendente.mensagem = e instanceof ErroGraph ? explicarErro(e.codigo) : (e as Error).message;
    });
    return { pendente, concluido };
  }

  private async aguardar(p: LoginPendente, deviceCode: string, intervalo: number, endereco: string): Promise<void> {
    let espera = intervalo;
    while (this.agora() < p.expiraEm) {
      await this.esperar(espera * 1000);
      const { r, json } = await postForm(this.fetch, `${AUTORIDADE}/token`, {
        client_id: this.d.clientId,
        grant_type: DEVICE_GRANT,
        device_code: deviceCode,
      });
      if (r.ok && json.access_token && json.refresh_token) {
        await this.confirmar(p, json.access_token, json.refresh_token, json.expires_in, endereco);
        return;
      }
      if (json.error === 'authorization_pending') continue;
      if (json.error === 'slow_down') {
        espera += 5;
        continue;
      }
      throw erroDeLogin(json, r.status, 'no login por código');
    }
    throw new ErroGraph('código vencido', 400, 'expired_token');
  }

  /** Só guarda o token se quem entrou é a conta configurada (evita ligar a caixa errada). */
  private async confirmar(p: LoginPendente, acesso: string, atualizacao: string, expiraEm: number | undefined, endereco: string) {
    const r = await this.fetch(`${GRAPH_BASE}/me?$select=mail,userPrincipalName`, { headers: { authorization: `Bearer ${acesso}` } });
    const eu = (await r.json().catch(() => ({}))) as { mail?: string; userPrincipalName?: string };
    const quem = [eu.mail, eu.userPrincipalName].filter(Boolean).map((x) => x!.toLowerCase());
    if (!quem.includes(endereco)) {
      p.estado = 'erro';
      p.mensagem = `Você entrou como ${quem[0] ?? 'conta desconhecida'}, mas esta conta é ${endereco}. Gere outro código e entre com a conta certa.`;
      return;
    }
    await this.d.db.query(
      `UPDATE contas_canal SET token_cifrado = $2, conectada_como = $3, conectada_em = now(), ultimo_erro = NULL WHERE apelido = $1`,
      [p.apelido, cifrar(atualizacao, this.d.segredo), quem[0]],
    );
    this.acessos.set(p.apelido, { valor: acesso, expiraEm: this.agora() + (expiraEm ?? 3600) * 1000 });
    p.estado = 'conectada';
  }

  /** Fonte de token para o Graph: renova com o token de atualização guardado (e guarda o novo). */
  fonteToken(): FonteToken {
    return async (apelido) => {
      const guardado = this.acessos.get(apelido);
      if (guardado && guardado.expiraEm - 60_000 > this.agora()) return guardado.valor;
      const { rows } = await this.d.db.query(`SELECT token_cifrado FROM contas_canal WHERE apelido = $1`, [apelido]);
      if (!rows[0]?.token_cifrado) throw new ErroGraph(`conta ${apelido} ainda não conectada`, 401, 'nao_conectada');
      const { r, json } = await postForm(this.fetch, `${AUTORIDADE}/token`, {
        client_id: this.d.clientId,
        grant_type: 'refresh_token',
        refresh_token: decifrar(rows[0].token_cifrado, this.d.segredo),
        scope: ESCOPOS_LEITURA,
      });
      if (!r.ok || !json.access_token) {
        const erro = erroDeLogin(json, r.status, `ao renovar ${apelido}`);
        // Token revogado ou vencido: precisa entrar de novo pelo painel.
        if (json.error === 'invalid_grant') {
          await this.d.db.query(`UPDATE contas_canal SET token_cifrado = NULL WHERE apelido = $1`, [apelido]);
        }
        throw erro;
      }
      if (json.refresh_token) {
        await this.d.db.query(`UPDATE contas_canal SET token_cifrado = $2 WHERE apelido = $1`, [apelido, cifrar(json.refresh_token, this.d.segredo)]);
      }
      this.acessos.set(apelido, { valor: json.access_token, expiraEm: this.agora() + (json.expires_in ?? 3600) * 1000 });
      return json.access_token;
    };
  }

  /** Desconecta: apaga só o token da Ana (os e-mails já lidos ficam). */
  async desconectar(apelido: string): Promise<void> {
    this.acessos.delete(apelido);
    this.pendentes.delete(apelido);
    await this.d.db.query(`UPDATE contas_canal SET token_cifrado = NULL, conectada_como = NULL, conectada_em = NULL WHERE apelido = $1`, [apelido]);
  }
}
