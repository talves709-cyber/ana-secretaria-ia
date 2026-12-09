// Cliente Microsoft Graph SOMENTE LEITURA.
// Só existe o método GET: não há como enviar, mover, apagar nem mudar categorias por aqui.
// A garantia de verdade fica na Microsoft: o token só carrega leitura (Mail.Read delegado no login
// por código, ou "Application Mail.Read" restrito por RBAC no modo aplicativo). Ver docs/MICROSOFT-365.md.

export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const LOGIN_BASE = 'https://login.microsoftonline.com';

/** Campos lidos de cada mensagem (nada além disso sai do Microsoft 365). */
export const CAMPOS_MENSAGEM = [
  'id',
  'conversationId',
  'internetMessageId',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'bodyPreview',
  'body',
  'hasAttachments',
  'isRead',
  'importance',
  'categories',
  'receivedDateTime',
].join(',');

export interface EnderecoGraph {
  emailAddress?: { name?: string; address?: string };
}

export interface MensagemGraph {
  id: string;
  '@removed'?: { reason?: string };
  conversationId?: string;
  internetMessageId?: string;
  subject?: string | null;
  from?: EnderecoGraph;
  toRecipients?: EnderecoGraph[];
  ccRecipients?: EnderecoGraph[];
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  hasAttachments?: boolean;
  isRead?: boolean;
  importance?: string;
  categories?: string[];
  receivedDateTime?: string;
}

export interface PaginaDelta {
  value: MensagemGraph[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

export class ErroGraph extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly codigo?: string,
  ) {
    super(message);
    this.name = 'ErroGraph';
  }
}

type Fetch = typeof fetch;

/** Entrega um token de acesso para a chave (locatário no modo aplicativo, apelido da conta no modo código). */
export type FonteToken = (chave: string) => Promise<string>;

interface Opcoes {
  obterToken: FonteToken;
  fetch?: Fetch;
}

/** Token de aplicativo (client credentials) por locatário, com cache até 1 min antes de vencer. */
export function tokenDeAplicativo(o: { clientId: string; clientSecret: string; fetch?: Fetch; agora?: () => number }): FonteToken {
  const f = o.fetch ?? fetch;
  const agora = o.agora ?? Date.now;
  const tokens = new Map<string, { valor: string; expiraEm: number }>();
  return async (locatario) => {
    const guardado = tokens.get(locatario);
    if (guardado && guardado.expiraEm - 60_000 > agora()) return guardado.valor;
    const corpo = new URLSearchParams({
      client_id: o.clientId,
      client_secret: o.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    const r = await f(`${LOGIN_BASE}/${encodeURIComponent(locatario)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: corpo,
    });
    const json = (await r.json().catch(() => ({}))) as RespostaToken;
    if (!r.ok || !json.access_token) throw erroDeLogin(json, r.status, `no locatário ${locatario}`);
    tokens.set(locatario, { valor: json.access_token, expiraEm: agora() + (json.expires_in ?? 3600) * 1000 });
    return json.access_token;
  };
}

export interface RespostaToken {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

export function erroDeLogin(json: RespostaToken, status: number, onde: string): ErroGraph {
  const codigo = /AADSTS\d+/.exec(json.error_description ?? '')?.[0] ?? json.error;
  return new ErroGraph(`Microsoft recusou o login ${onde}: ${codigo ?? status}`, status, codigo);
}

export const LOGIN_MICROSOFT = LOGIN_BASE;

export class GraphSomenteLeitura {
  private readonly fetch: Fetch;

  constructor(private readonly opcoes: Opcoes) {
    this.fetch = opcoes.fetch ?? fetch;
  }

  /** Único acesso ao Graph: GET. URLs fora de graph.microsoft.com/v1.0 são recusadas. */
  async get<T>(chave: string, url: string, preferir: string[] = []): Promise<T> {
    if (!url.startsWith(`${GRAPH_BASE}/`)) throw new Error(`URL fora do Graph recusada: ${url}`);
    const headers: Record<string, string> = { authorization: `Bearer ${await this.opcoes.obterToken(chave)}` };
    if (preferir.length) headers.prefer = preferir.join(', ');
    const r = await this.fetch(url, { method: 'GET', headers });
    if (!r.ok) {
      const json = (await r.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      const espera = r.headers.get('retry-after');
      const extra = r.status === 429 && espera ? ` (tentar de novo em ${espera}s)` : '';
      throw new ErroGraph(`Graph ${r.status} ${json.error?.code ?? ''}: ${json.error?.message ?? ''}${extra}`.trim(), r.status, json.error?.code);
    }
    return (await r.json()) as T;
  }

  /** Primeira URL de delta de uma pasta, a partir de uma data (só ge/gt são aceitos pelo Graph). */
  static urlDeltaInicial(endereco: string, pasta: string, desde: Date): string {
    const filtro = encodeURIComponent(`receivedDateTime ge ${desde.toISOString()}`);
    return `${GRAPH_BASE}/users/${encodeURIComponent(endereco)}/mailFolders/${pasta}/messages/delta?$select=${CAMPOS_MENSAGEM}&$filter=${filtro}`;
  }

  /** Lê todas as páginas a partir de uma URL de delta (inicial ou deltaLink guardado). */
  async *lerDelta(chave: string, url: string): AsyncGenerator<PaginaDelta> {
    let proxima: string | undefined = url;
    while (proxima) {
      const pagina: PaginaDelta = await this.get<PaginaDelta>(chave, proxima, [
        'odata.maxpagesize=50',
        'outlook.body-content-type="text"',
      ]);
      yield pagina;
      proxima = pagina['@odata.nextLink'];
    }
  }
}
