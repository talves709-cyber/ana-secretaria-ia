import { describe, expect, it } from 'vitest';
import { lerConfig } from '../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  EVOLUTION_URL: 'http://evolution:8080',
  EVOLUTION_API_KEY: 'a'.repeat(20),
  WEBHOOK_URL: 'http://app:3100/webhook',
  WEBHOOK_TOKEN: 'b'.repeat(20),
  PAINEL_SENHA: 'c'.repeat(14),
  SESSAO_SEGREDO: 'd'.repeat(40),
};

describe('DONO_WHATSAPP e DONO_JIDS_EXTRA', () => {
  it('aceita só dígitos com DDI', () => {
    expect(lerConfig({ ...BASE, DONO_WHATSAPP: '5500000000000' }).DONO_WHATSAPP).toBe('5500000000000');
  });

  it('recusa número formatado', () => {
    expect(() => lerConfig({ ...BASE, DONO_WHATSAPP: '+55 11 90000-0000' })).toThrow(/DONO_WHATSAPP/);
  });

  it('vazio ou ausente desliga o recurso', () => {
    expect(lerConfig({ ...BASE, DONO_WHATSAPP: '' }).DONO_WHATSAPP).toBeUndefined();
    expect(lerConfig(BASE).DONO_JIDS_EXTRA).toEqual([]);
  });

  it('lista os JIDs extras separados por vírgula', () => {
    expect(lerConfig({ ...BASE, DONO_JIDS_EXTRA: '1@lid, 2@lid,' }).DONO_JIDS_EXTRA).toEqual(['1@lid', '2@lid']);
  });
});

describe('SILENCIO_INICIO e SILENCIO_FIM', () => {
  it('recusa início igual ao fim', () => {
    expect(() => lerConfig({ ...BASE, SILENCIO_INICIO: '8', SILENCIO_FIM: '8' })).toThrow(/SILENCIO_FIM/);
  });
  it('aceita janela que não vira a meia-noite', () => {
    expect(lerConfig({ ...BASE, SILENCIO_INICIO: '0', SILENCIO_FIM: '6' })).toMatchObject({ SILENCIO_INICIO: 0, SILENCIO_FIM: 6 });
  });
});

describe('EMAIL_CONTAS (Microsoft 365 somente leitura)', () => {
  const CONTA = { apelido: 'wta', endereco: 'dono@wta.exemplo', empresa: 'WTA Logistics' };

  it('sem configuração, a leitura fica desligada', async () => {
    const { emailLigado } = await import('../src/config.js');
    const c = lerConfig(BASE);
    expect(c.EMAIL_CONTAS).toEqual([]);
    expect(emailLigado(c)).toBe(false);
  });

  it('liga com app do Entra e ao menos uma conta', async () => {
    const { emailLigado } = await import('../src/config.js');
    const c = lerConfig({ ...BASE, MS_CLIENT_ID: 'id', MS_CLIENT_SECRET: 'seg', EMAIL_CONTAS: JSON.stringify([CONTA]) });
    expect(c.EMAIL_CONTAS).toEqual([{ ...CONTA, tipo: 'microsoft365' }]);
    expect(c.EMAIL_HISTORICO_DIAS).toBe(90);
    expect(emailLigado(c)).toBe(true);
  });

  it('recusa JSON inválido, e-mail inválido e apelido repetido', () => {
    expect(() => lerConfig({ ...BASE, EMAIL_CONTAS: '[{' })).toThrow(/EMAIL_CONTAS/);
    expect(() => lerConfig({ ...BASE, EMAIL_CONTAS: JSON.stringify([{ ...CONTA, endereco: 'x' }]) })).toThrow(/EMAIL_CONTAS/);
    expect(() => lerConfig({ ...BASE, EMAIL_CONTAS: JSON.stringify([CONTA, CONTA]) })).toThrow(/repetidos/);
  });
});

describe('RESUMO_HORARIO', () => {
  it('padrão 07:30, vazio desliga, formato errado é recusado', () => {
    expect(lerConfig(BASE).RESUMO_HORARIO).toBe('07:30');
    expect(lerConfig({ ...BASE, RESUMO_HORARIO: '' }).RESUMO_HORARIO).toBeUndefined();
    expect(() => lerConfig({ ...BASE, RESUMO_HORARIO: '7h30' })).toThrow(/RESUMO_HORARIO/);
  });
});

describe('WHATSAPP_ANALISE', () => {
  it('fica pausada por padrão e religa com "ligada"', () => {
    expect(lerConfig(BASE).WHATSAPP_ANALISE).toBe('pausada');
    expect(lerConfig({ ...BASE, WHATSAPP_ANALISE: 'ligada' }).WHATSAPP_ANALISE).toBe('ligada');
    expect(() => lerConfig({ ...BASE, WHATSAPP_ANALISE: 'sim' })).toThrow(/WHATSAPP_ANALISE/);
  });
});

describe('EMAIL_AUTENTICACAO', () => {
  it('modo código (padrão) liga sem segredo; modo aplicativo exige segredo', async () => {
    const { emailLigado } = await import('../src/config.js');
    const contas = JSON.stringify([{ apelido: 'wta', endereco: 'dono@wta.exemplo' }]);
    expect(emailLigado(lerConfig({ ...BASE, MS_CLIENT_ID: 'id', EMAIL_CONTAS: contas }))).toBe(true);
    expect(emailLigado(lerConfig({ ...BASE, MS_CLIENT_ID: 'id', EMAIL_CONTAS: contas, EMAIL_AUTENTICACAO: 'aplicativo' }))).toBe(false);
  });
});
