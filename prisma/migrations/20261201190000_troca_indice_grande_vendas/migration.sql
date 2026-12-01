-- O índice de 6 colunas (124 MB) servia a dois usos; cada um ganha um índice próprio, bem menor.
-- 1) buscas por posto + adquirente + data da venda
CREATE INDEX IF NOT EXISTS "transacoes_cartao_postoId_adquirenteId_dataVenda_idx"
  ON "transacoes_cartao"("postoId", "adquirenteId", "dataVenda");

-- 2) duplicidade na importação de venda SEM identificador (importar.ts): índice parcial, só dessas linhas.
--    O schema.prisma não declara índice parcial — não apagar numa migração gerada automaticamente.
CREATE INDEX IF NOT EXISTS "transacoes_cartao_sem_identificador_idx"
  ON "transacoes_cartao"("postoId", "adquirenteId", "dataVenda", "horaVenda", "valorBruto", "tipoVenda")
  WHERE "identificadorExterno" IS NULL;

DROP INDEX IF EXISTS "transacoes_cartao_postoId_adquirenteId_dataVenda_horaVenda__idx";
