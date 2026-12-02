-- Repasse automático (TED diário da adquirente) e conta de adquirente que recebe por outro posto.
ALTER TABLE "taxas_cartao" ADD COLUMN "repasseAutomaticoDesde" DATE;
ALTER TABLE "taxas_cartao" ADD COLUMN "repasseAutomaticoSaldoInicial" DECIMAL(12,2);

ALTER TABLE "transacoes_cartao" ADD COLUMN "postoRecebedorId" TEXT;
ALTER TABLE "antecipacoes_cartao" ADD COLUMN "postoRecebedorId" TEXT;

-- Índice parcial (só as poucas vendas de maquininha emprestada). O schema.prisma não declara índice parcial.
CREATE INDEX IF NOT EXISTS "transacoes_cartao_recebedor_idx" ON "transacoes_cartao"("postoRecebedorId", "dataPagamento") WHERE "postoRecebedorId" IS NOT NULL;
