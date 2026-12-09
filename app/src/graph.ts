// Cliente Microsoft Graph SOMENTE LEITURA.
// Só existe o método GET: não há como enviar, mover, apagar nem mudar categorias por aqui.
// A garantia de verdade fica no Entra: o app da Ana recebe só a permissão "Mail.Read" de
// aplicação, restrita às caixas do Thiago (RBAC para aplicativos do Exchange). Ver docs/MICROSOFT-365.md.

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

interface Opcoes {
  clientId: string;
  clientSecret: string;
  fetch?: Fetch;
  agora?: () => number;
}

export class GraphSomenteLeitura {
  private readonly fetch: Fetch;
  private readonly agora: () => number;
  private readonly tokens = new Map<string, { valor: string; expiraEm: number }>();

  constructor(private readonly opcoes: Opcoes) {
    this.fetch = opcoes.fetch ?? fetch;
    this.agora = opcoes.agora ?? Date.now;
  }

  /** Token de aplicativo (client credentials) do locatário, com cache até 1 min antes de vencer. */
  async token(locatario: string): Promise<string> {
    const guardado = this.tokens.get(locatario);
    if (guardado && guardado.expiraEm - 60_000 > this.agora()) return guardado.valor;

    const corpo = new URLSearchParams({
      client_id: this.opcoes.clientId,
      client_secret: this.opcoes.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    const r = await this.fetch(`${LOGIN_BASE}/${encodeURIComponent(locatario)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: corpo,
    });
    const json = (await r.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!r.ok || !json.access_token) {
      const codigo = /AADSTS\d+/.exec(json.error_description ?? '')?.[0] ?? json.error;
      throw new ErroGraph(`Microsoft recusou o login do app no locatário ${locatario}: ${codigo ?? r.status}`, r.status, codigo);
    }
    this.tokens.set(locatario, { valor: json.access_token, expiraEm: this.agora() + (json.expires_in ?? 3600) * 1000 });
    return json.access_token;
  }

  /** Único acesso ao Graph: GET. URLs fora de graph.microsoft.com/v1.0 são recusadas. */
  async get<T>(locatario: string, url: string, preferir: string[] = []): Promise<T> {
    if (!url.startsWith(`${GRAPH_BASE}/`)) throw new Error(`URL fora do Graph recusada: ${url}`);
    const headers: Record<string, string> = { authorization: `Bearer ${await this.token(locatario)}` };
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
  async *lerDelta(locatario: string, url: string): AsyncGenerator<PaginaDelta> {
    let proxima: string | undefined = url;
    while (proxima) {
      const pagina: PaginaDelta = await this.get<PaginaDelta>(locatario, proxima, [
        'odata.maxpagesize=50',
        'outlook.body-content-type="text"',
      ]);
      yield pagina;
      proxima = pagina['@odata.nextLink'];
    }
  }
}
