// Cifra segredos guardados no banco (tokens de e-mail) com AES-256-GCM.
// A chave sai do SESSAO_SEGREDO (Environment), então o banco sozinho não abre os tokens.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

function chave(segredo: string): Buffer {
  return Buffer.from(hkdfSync('sha256', segredo, 'ana', 'ana-cofre-tokens-v1', 32));
}

export function cifrar(texto: string, segredo: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chave(segredo), iv);
  const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), dados.toString('base64')].join('.');
}

export function decifrar(cifrado: string, segredo: string): string {
  const [versao, iv, tag, dados] = cifrado.split('.');
  if (versao !== 'v1' || !iv || !tag || !dados) throw new Error('token cifrado em formato desconhecido');
  const d = createDecipheriv('aes-256-gcm', chave(segredo), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(dados, 'base64')), d.final()]).toString('utf8');
}
