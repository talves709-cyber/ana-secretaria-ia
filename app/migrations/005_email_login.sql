-- Login pelo celular (código da Microsoft): token de atualização guardado CIFRADO por conta.
ALTER TABLE contas_canal ADD COLUMN token_cifrado text;
-- Conta que de fato entrou (conferida com o endereço configurado) e quando.
ALTER TABLE contas_canal ADD COLUMN conectada_como text;
ALTER TABLE contas_canal ADD COLUMN conectada_em timestamptz;
