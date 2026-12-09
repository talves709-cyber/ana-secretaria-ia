import { describe, expect, it } from 'vitest';
import { GRAPH_BASE, GraphSomenteLeitura } from '../src/graph.js';

type Chamada = { url: string; init?: RequestInit };

function falso(respostas: Array<{ status?: number; json: unknown; headers?: Record<string, string> }>) {
  const chamadas: Chamada[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    chamadas.push({ url: String(url), init });
    const r = respostas.shift() ?? { json: {} };
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { f, chamadas };
}

const TOKEN = { json: { access_token: 't1', expires_in: 3600 } };

describe('GraphSomenteLeitura', () => {
  it('não tem nenhum método de escrita', () => {
    const metodos = Object.getOwnPropertyNames(GraphSomenteLeitura.prototype);
    expect(metodos.sort()).toEqual(['constructor', 'get', 'lerDelta', 'token'].sort());
  });

  it('pede token por locatário e guarda em cache', async () => {
    const { f, chamadas } = falso([TOKEN, { json: { a: 1 } }, { json: { a: 2 } }]);
    const g = new GraphSomenteLeitura({ clientId: 'c', clientSecret: 's', fetch: f });
    await g.get('exemplo.com.br', `${GRAPH_BASE}/users/x/mailFolders/inbox`);
    await g.get('exemplo.com.br', `${GRAPH_BASE}/users/x/mailFolders/inbox`);
    expect(chamadas.map((c) => c.init?.method)).toEqual(['POST', 'GET', 'GET']);
    expect(chamadas[0]!.url).toBe('https://login.microsoftonline.com/exemplo.com.br/oauth2/v2.0/token');
    expect(String(chamadas[0]!.init?.body)).toContain('grant_type=client_credentials');
    expect((chamadas[1]!.init?.headers as Record<string, string>).authorization).toBe('Bearer t1');
  });

  it('recusa URL fora do Graph (o token não vaza)', async () => {
    const { f, chamadas } = falso([TOKEN]);
    const g = new GraphSomenteLeitura({ clientId: 'c', clientSecret: 's', fetch: f });
    await expect(g.get('x', 'https://outro.site/users')).rejects.toThrow(/fora do Graph/);
    expect(chamadas).toHaveLength(0);
  });

  it('erro de login traz o código AADSTS', async () => {
    const { f } = falso([{ status: 400, json: { error: 'unauthorized_client', error_description: 'AADSTS700016: app não encontrado' } }]);
    const g = new GraphSomenteLeitura({ clientId: 'c', clientSecret: 's', fetch: f });
    await expect(g.token('wta')).rejects.toMatchObject({ codigo: 'AADSTS700016' });
  });

  it('erro do Graph traz o código e o tempo de espera em 429', async () => {
    const { f } = falso([TOKEN, { status: 429, json: { error: { code: 'TooManyRequests', message: 'calma' } }, headers: { 'retry-after': '30' } }]);
    const g = new GraphSomenteLeitura({ clientId: 'c', clientSecret: 's', fetch: f });
    await expect(g.get('x', `${GRAPH_BASE}/me`)).rejects.toThrow(/429 TooManyRequests.*30s/);
  });

  it('segue nextLink até o deltaLink, pedindo texto puro', async () => {
    const { f, chamadas } = falso([
      TOKEN,
      { json: { value: [{ id: '1' }], '@odata.nextLink': `${GRAPH_BASE}/p2` } },
      { json: { value: [{ id: '2' }], '@odata.deltaLink': `${GRAPH_BASE}/d` } },
    ]);
    const g = new GraphSomenteLeitura({ clientId: 'c', clientSecret: 's', fetch: f });
    const ids: string[] = [];
    for await (const p of g.lerDelta('x', `${GRAPH_BASE}/p1`)) ids.push(...p.value.map((m) => m.id));
    expect(ids).toEqual(['1', '2']);
    expect((chamadas[1]!.init?.headers as Record<string, string>).prefer).toContain('outlook.body-content-type="text"');
  });

  it('URL inicial do delta filtra por data e pede só os campos necessários', () => {
    const url = GraphSomenteLeitura.urlDeltaInicial('a@b.com', 'inbox', new Date('2026-09-10T00:00:00Z'));
    expect(url).toContain('/users/a%40b.com/mailFolders/inbox/messages/delta?$select=id,');
    expect(decodeURIComponent(url)).toContain('$filter=receivedDateTime ge 2026-09-10T00:00:00.000Z');
  });
});
