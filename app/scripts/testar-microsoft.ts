// Testa a conexão SOMENTE LEITURA com cada caixa configurada em EMAIL_CONTAS (modo aplicativo).
// Uso (na VPS, dentro do serviço app): npm run email:testar
// Mostra só contagens e os 3 assuntos mais recentes; não grava nada no banco.
import { lerConfig } from '../src/config.js';
import { ErroGraph, GRAPH_BASE, GraphSomenteLeitura, tokenDeAplicativo } from '../src/graph.js';

const DICAS: Record<string, string> = {
  AADSTS700016: 'o app da Ana não existe neste locatário: falta o consentimento do administrador (link em docs/MICROSOFT-365.md)',
  AADSTS7000215: 'MS_CLIENT_SECRET errado ou vencido',
  AADSTS7000222: 'MS_CLIENT_SECRET vencido: gere outro no Entra',
  AADSTS90002: 'locatário não encontrado: confira "locatario" na conta',
  ErrorAccessDenied: 'o app entra, mas não tem acesso a esta caixa: confira a permissão Mail.Read e o escopo RBAC do Exchange',
  ErrorInvalidUser: 'caixa não encontrada neste locatário: confira o endereço e o "locatario"',
};

const config = lerConfig();
if (config.EMAIL_AUTENTICACAO === 'codigo') {
  console.log('Modo código: conecte e veja o estado de cada conta em /painel/email.');
  process.exit(0);
}
if (!config.MS_CLIENT_ID || !config.MS_CLIENT_SECRET || config.EMAIL_CONTAS.length === 0) {
  console.error('Defina MS_CLIENT_ID, MS_CLIENT_SECRET e EMAIL_CONTAS.');
  process.exit(1);
}
const graph = new GraphSomenteLeitura({
  obterToken: tokenDeAplicativo({ clientId: config.MS_CLIENT_ID, clientSecret: config.MS_CLIENT_SECRET }),
});
let falhas = 0;
for (const conta of config.EMAIL_CONTAS) {
  const locatario = conta.locatario || conta.endereco.split('@')[1]!;
  const caixa = `${GRAPH_BASE}/users/${encodeURIComponent(conta.endereco)}`;
  try {
    const pasta = await graph.get<{ totalItemCount: number; unreadItemCount: number }>(
      locatario,
      `${caixa}/mailFolders/inbox?$select=totalItemCount,unreadItemCount`,
    );
    const ultimas = await graph.get<{ value: { subject?: string; receivedDateTime: string }[] }>(
      locatario,
      `${caixa}/mailFolders/inbox/messages?$top=3&$select=subject,receivedDateTime&$orderby=receivedDateTime desc`,
    );
    console.log(`OK  ${conta.apelido}: ${pasta.totalItemCount} na entrada, ${pasta.unreadItemCount} não lidos`);
    for (const m of ultimas.value) console.log(`    ${m.receivedDateTime.slice(0, 16)}  ${m.subject ?? '(sem assunto)'}`);
  } catch (e) {
    falhas++;
    const codigo = e instanceof ErroGraph ? e.codigo : undefined;
    console.log(`ERRO ${conta.apelido}: ${(e as Error).message}`);
    if (codigo && DICAS[codigo]) console.log(`    dica: ${DICAS[codigo]}`);
  }
}
process.exit(falhas ? 1 : 0);
