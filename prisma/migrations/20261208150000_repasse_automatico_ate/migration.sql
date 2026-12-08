-- Fim do repasse automático (a partir daí a liberação da adquirente volta a ser esperada no próprio dia).
ALTER TABLE "taxas_cartao" ADD COLUMN "repasseAutomaticoAte" DATE;
