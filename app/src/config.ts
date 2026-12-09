import { z } from 'zod';

/** Segredo que não pode ficar com o valor de exemplo do .env.example. */
const segredo = (minimo: number) =>
  z
    .string()
    .min(minimo, `precisa de pelo menos ${minimo} caracteres`)
    .refine((v) => !v.startsWith('troque-'), 'ainda está com o valor de exemplo; troque no .env');

/** Uma caixa de e-mail que a Ana lê. A ordem da lista é a ordem de leitura. */
const contasEmail = z
  .array(
    z.object({
      apelido: z.string().regex(/^[a-z0-9_-]+$/, 'use minúsculas, números, - ou _'),
      endereco: z.string().email(),
      // Nome exato da empresa no cadastro (ex.: "WTA Logistics"); vazio = sem empresa (pessoal decide depois).
      empresa: z.string().optional(),
      // Tenant do Entra; se vazio, usa o domínio do endereço.
      locatario: z.string().optional(),
      tipo: z.literal('microsoft365').default('microsoft365'),
    }),
  )
  .refine((l) => new Set(l.map((c) => c.apelido)).size === l.length, 'apelidos repetidos');

export type ContaEmailConfig = z.infer<typeof contasEmail>[number];

const esquema = z.object({
  PORT: z.coerce.number().default(3100),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  EVOLUTION_URL: z.string().url(),
  EVOLUTION_API_KEY: segredo(16),
  EVOLUTION_INSTANCE: z.string().default('ana'),
  WEBHOOK_URL: z.string().url(),
  WEBHOOK_TOKEN: segredo(16),
  PAINEL_SENHA: segredo(12),
  // Assina o cookie de sessão do painel.
  SESSAO_SEGREDO: segredo(32),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  // Sem chave, a Ana só grava as mensagens e não classifica.
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  // Pausa reversível da análise do WhatsApp (decisão do Thiago em 2026-12-09: e-mail primeiro,
  // WhatsApp volta na Fase 2). Pausada, a Ana continua GRAVANDO as mensagens (sem custo de IA),
  // mas não classifica nem monta demandas. Para religar: WHATSAPP_ANALISE=ligada.
  WHATSAPP_ANALISE: z.enum(['ligada', 'pausada']).default('pausada'),
  CLAUDE_MODELO: z.string().default('claude-haiku-5-5'),
  CLAUDE_ESFORCO: z.enum(['low', 'medium', 'high']).default('low'),
  CLAUDE_MODELO_ESPECIALISTA: z.string().default('claude-opus-5-5'),
  CLAUDE_ESFORCO_ESPECIALISTA: z.enum(['low', 'medium', 'high']).default('medium'),
  // Teto de gasto com IA por mês, em US$ (todos os agentes somados).
  IA_LIMITE_MENSAL_USD: z.coerce.number().positive().default(50),
  // Número do Thiago (só dígitos, com DDI). Vazio = comandos pelo WhatsApp desligados.
  DONO_WHATSAPP: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined)
    .refine((v) => v === undefined || /^\d{8,15}$/.test(v), 'use só dígitos, com DDI'),
  // JIDs extras do dono (ex.: formato @lid), separados por vírgula.
  DONO_JIDS_EXTRA: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((j) => j.trim()).filter(Boolean)),
  // Janela de silêncio da Ana (hora cheia, fuso de São Paulo): sem avisos de INICIO até FIM, exceto urgentes.
  SILENCIO_INICIO: z.coerce.number().int().min(0).max(23).default(19),
  SILENCIO_FIM: z.coerce.number().int().min(0).max(23).default(8),
  CLASSIFICADOR_CONCORRENCIA: z.coerce.number().int().positive().default(2),
  // Resumo executivo diário pelo WhatsApp (dias úteis, São Paulo). Vazio = desligado. Precisa de DONO_WHATSAPP.
  RESUMO_HORARIO: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? '07:30' : v.trim() || undefined))
    .refine((v) => v === undefined || /^([01]\d|2[0-3]):[0-5]\d$/.test(v), 'use HH:MM, ex.: 07:30'),
  // E-mail Microsoft 365 SOMENTE LEITURA. Sem MS_CLIENT_ID e EMAIL_CONTAS, a leitura fica desligada.
  MS_CLIENT_ID: z.string().optional().transform((v) => v?.trim() || undefined),
  MS_CLIENT_SECRET: z.string().optional().transform((v) => v?.trim() || undefined),
  EMAIL_CONTAS: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v?.trim()) return [];
      try {
        const r = contasEmail.safeParse(JSON.parse(v));
        if (r.success) return r.data;
        ctx.addIssue({ code: 'custom', message: r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') });
      } catch {
        ctx.addIssue({ code: 'custom', message: 'precisa ser JSON (lista de contas)' });
      }
      return z.NEVER;
    }),
  // codigo: o Thiago entra pelo celular (microsoft.com/devicelogin) em /painel/email, sem segredo.
  // aplicativo: a TI libera o app por RBAC do Exchange e o app usa MS_CLIENT_SECRET.
  EMAIL_AUTENTICACAO: z.enum(['codigo', 'aplicativo']).default('codigo'),
  EMAIL_INTERVALO_MIN: z.coerce.number().int().min(1).default(5),
  // Na primeira leitura de cada caixa, busca só os últimos N dias (decisão: 3 meses).
  EMAIL_HISTORICO_DIAS: z.coerce.number().int().min(1).max(365).default(90),
}).refine((c) => c.SILENCIO_INICIO !== c.SILENCIO_FIM, {
  path: ['SILENCIO_FIM'],
  message: 'precisa ser diferente de SILENCIO_INICIO',
});

export type Config = z.infer<typeof esquema>;

/** Leitura de e-mail ligada só com app do Entra configurado e ao menos uma conta. */
export function emailLigado(c: Config): boolean {
  if (!c.MS_CLIENT_ID || c.EMAIL_CONTAS.length === 0) return false;
  return c.EMAIL_AUTENTICACAO === 'codigo' || Boolean(c.MS_CLIENT_SECRET);
}

export function lerConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const resultado = esquema.safeParse(env);
  if (!resultado.success) {
    const erros = resultado.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Configuração inválida:\n${erros}`);
  }
  return resultado.data;
}
