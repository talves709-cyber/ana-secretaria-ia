-- Parte 4 (MVP): leitura de e-mail SOMENTE LEITURA.
-- Endereços ficam só na configuração (Environment), nunca no repositório.

-- Uma linha por fonte de e-mail (kas, kamex, wta, pessoal).
CREATE TABLE contas_canal (
  id                bigserial PRIMARY KEY,
  apelido           text NOT NULL UNIQUE,
  tipo              text NOT NULL CHECK (tipo IN ('microsoft365', 'gmail')),
  endereco          text NOT NULL,
  locatario         text,                -- tenant do Entra (id ou domínio)
  empresa_id        bigint REFERENCES empresas(id),
  ativo             boolean NOT NULL DEFAULT true,
  -- Cursor de leitura por pasta: {"inbox": "<deltaLink>", "sentitems": "<deltaLink>"}
  cursores          jsonb NOT NULL DEFAULT '{}'::jsonb,
  ultima_leitura_em timestamptz,
  ultimo_erro       text,
  criado_em         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE emails (
  id                  bigserial PRIMARY KEY,
  conta_id            bigint NOT NULL REFERENCES contas_canal(id),
  id_externo          text NOT NULL,
  pasta               text NOT NULL,
  conversa_externa    text,
  internet_message_id text,
  assunto             text,
  remetente_nome      text,
  remetente_email     text,
  destinatarios       jsonb NOT NULL DEFAULT '[]'::jsonb,
  previa              text,
  texto               text,
  tem_anexo           boolean NOT NULL DEFAULT false,
  lido                boolean,
  importancia         text,
  categorias_outlook  text[] NOT NULL DEFAULT '{}',
  recebido_em         timestamptz NOT NULL,
  de_mim              boolean NOT NULL DEFAULT false,
  removido_na_origem  boolean NOT NULL DEFAULT false,
  gravado_em          timestamptz NOT NULL DEFAULT now(),
  atualizado_em       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conta_id, id_externo)
);

CREATE INDEX emails_conta_recebido ON emails (conta_id, recebido_em DESC);
