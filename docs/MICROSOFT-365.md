# Microsoft 365 — leitura de e-mail SOMENTE LEITURA (Parte 4, MVP)

A Ana na VPS lê as caixas do Thiago pelo Microsoft Graph com **autorização própria** (um app no
Entra), não pelo conector do Claude. Ela **só lê**: não envia, não move, não apaga e (nesta fase)
não aplica categorias. Etiquetas e envio entram depois, com nova autorização.

Endereços reais ficam só no Environment do Easypanel (`EMAIL_CONTAS`). Este repositório é público.

## Como funciona

- A cada `EMAIL_INTERVALO_MIN` (padrão 5 min) o app lê **Caixa de Entrada** e **Itens Enviados**
  de cada conta, na ordem de `EMAIL_CONTAS`, usando o *delta* do Graph (só o que mudou).
- Primeira leitura: últimos `EMAIL_HISTORICO_DIAS` (padrão 90 = 3 meses).
- Grava em `emails` (único por conta + id do Graph). Apagado na origem só vira
  `removido_na_origem = true`; a Ana nunca apaga.
- Erro numa conta (ex.: sem permissão ainda) fica em `contas_canal.ultimo_erro` e não para as outras.
- O cliente do Graph (`src/graph.ts`) só tem GET e só fala com `graph.microsoft.com`.

## O que precisa ser autorizado (uma vez)

São 3 locatários (WTA, Kamex, Kas). A mesma TI administra os três.
**Ordem decidida pelo Thiago:** WTA, depois Kamex, depois Gmail pessoal e, só na última etapa, Kas.
Nenhuma conta é conectada sem a autorização dele. Faça os passos 2 a 5 uma empresa por vez.

### 1. Criar o app da Ana (uma vez, no locatário da WTA, a primeira a integrar)

Entra admin center > Identidade > Aplicativos > Registros de aplicativo > Novo registro
- Nome: `Ana - leitura de e-mail`
- Tipos de conta: **Contas em qualquer diretório organizacional (multilocatário)**
- Sem URI de redirecionamento.
- Depois: Certificados e segredos > Novo segredo do cliente (validade 12 ou 24 meses).
- Anote: **ID do aplicativo (cliente)** e o **valor do segredo** (aparece uma vez só).
- **Não** adicione permissões de aplicativo `Mail.*` no Entra (ver passo 3).

### 2. Consentimento do administrador em cada locatário (dá para fazer pelo celular)

Quando o Thiago autorizar aquela empresa, um administrador dela abre o link abaixo, entra com a conta de admin daquela empresa
e toca em **Aceitar**. Isso só cria o app no locatário, sem acesso a e-mail ainda.

```
https://login.microsoftonline.com/<dominio-da-empresa>/adminconsent?client_id=<ID-do-aplicativo>
```

### 3. Liberar leitura SÓ da caixa do Thiago (Exchange Online PowerShell, TI)

RBAC para aplicativos do Exchange. Em cada locatário, com a caixa do Thiago daquele locatário:

```powershell
Connect-ExchangeOnline
$app = Get-MgServicePrincipal -Filter "appId eq '<ID-do-aplicativo>'"   # ou copie do Entra > Aplicativos empresariais
New-ServicePrincipal -AppId $app.AppId -ObjectId $app.Id -DisplayName "Ana - leitura de e-mail"
New-ManagementScope -Name "Ana - caixa do Thiago" -RecipientRestrictionFilter "PrimarySmtpAddress -eq '<email-do-thiago-nesta-empresa>'"
New-ManagementRoleAssignment -App $app.AppId -Role "Application Mail.Read" -CustomResourceScope "Ana - caixa do Thiago"
Test-ServicePrincipalAuthorization -Identity $app.AppId -Resource <email-do-thiago-nesta-empresa>
```

O último comando deve mostrar `InScope = True` só para a caixa do Thiago.
Importante: **não** conceda `Mail.Read` de aplicativo no Entra. Permissão do Entra soma com o
RBAC e liberaria todas as caixas da empresa.

Referência: https://learn.microsoft.com/Exchange/permissions-exo/application-rbac

### 4. Colocar no Environment do Easypanel (serviço `app`) e Implantar

```
MS_CLIENT_ID=<ID-do-aplicativo>
MS_CLIENT_SECRET=<valor-do-segredo>
# Etapa 1, só WTA:
EMAIL_CONTAS=[{"apelido":"wta","endereco":"<email-wta>","empresa":"WTA Logistics"}]
# Etapas seguintes: acrescente a Kamex e, por último, a Kas, sempre nesta ordem.
```

Ordem pedida pelo Thiago: WTA, Kamex, Pessoal (Gmail, próxima etapa), Kas.

`locatario` é opcional em cada conta: sem ele, usa o domínio do endereço. Use o ID do locatário
se o domínio do e-mail não for o domínio principal do Entra.

### 5. Testar

No console do serviço `app` no Easypanel:

```
node dist/scripts/testar-microsoft.js
```

Mostra `OK` com total na entrada e 3 assuntos recentes por conta, ou `ERRO` com uma dica
(consentimento faltando, segredo errado, caixa fora do escopo).

## Fora deste MVP

- Gmail pessoal: OAuth do Google (próxima etapa).
- Categorias do Outlook (Urgente hoje, Importação, Câmbio e pagamentos, Cotações e comercial,
  Faturamento e cobranças, Fornecedores e parceiros, Newsletters e mercado): exige trocar o papel
  para `Application Mail.ReadWrite`, com OK do Thiago.
- Classificação dos e-mails pela IA e entrada no pipeline de demandas.
