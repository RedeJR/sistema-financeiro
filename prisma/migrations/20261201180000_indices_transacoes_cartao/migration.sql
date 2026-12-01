-- Desempenho: buscas que varriam a tabela de vendas inteira.
CREATE INDEX IF NOT EXISTS "transacoes_cartao_postoId_dataPagamento_idx" ON "transacoes_cartao"("postoId", "dataPagamento");
CREATE INDEX IF NOT EXISTS "transacoes_cartao_importadoEm_idx" ON "transacoes_cartao"("importadoEm");
