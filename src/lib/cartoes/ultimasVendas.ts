import "server-only";
import { prisma } from "@/lib/prisma";

// "Até quando vão as vendas importadas" sem varrer a tabela de vendas (centenas de milhares de linhas): pra cada
// posto (e adquirente) o banco pula direto pra venda mais recente pelo índice, em vez de agrupar todas e tirar o
// máximo — a versão com groupBy chegava a passar de 30 segundos no banco.

const iso = (d: Date) => d.toISOString().slice(0, 10);

export async function ultimaVendaPorPostoEAdquirente(params: {
  postoIds: string[];
  nomesAdquirentes: string[];
  desde: Date;
  ate?: Date;
}): Promise<{ postoId: string; adquirenteId: string; _max: { dataVenda: Date | null } }[]> {
  const { postoIds, nomesAdquirentes, desde, ate } = params;
  if (postoIds.length === 0 || nomesAdquirentes.length === 0) return [];
  const linhas = await prisma.$queryRaw<{ postoId: string; adquirenteId: string; dataVenda: Date }[]>`
    SELECT p.id AS "postoId", a.id AS "adquirenteId", u."dataVenda"
    FROM unnest(${postoIds}::text[]) AS p(id)
    CROSS JOIN adquirentes_cartao a
    CROSS JOIN LATERAL (
      SELECT t."dataVenda"
      FROM transacoes_cartao t
      WHERE t."postoId" = p.id AND t."adquirenteId" = a.id
        AND t."dataVenda" >= ${iso(desde)}::date AND t."dataVenda" <= ${ate ? iso(ate) : "9999-12-31"}::date
      ORDER BY t."dataVenda" DESC
      LIMIT 1
    ) u
    WHERE a.nome = ANY(${nomesAdquirentes}::text[])`;
  return linhas.map((l) => ({ postoId: l.postoId, adquirenteId: l.adquirenteId, _max: { dataVenda: l.dataVenda } }));
}

export async function ultimaVendaPorPosto(postoIds: string[]): Promise<{ postoId: string; _max: { dataVenda: Date | null } }[]> {
  if (postoIds.length === 0) return [];
  const linhas = await prisma.$queryRaw<{ postoId: string; dataVenda: Date }[]>`
    SELECT p.id AS "postoId", u."dataVenda"
    FROM unnest(${postoIds}::text[]) AS p(id)
    CROSS JOIN LATERAL (
      SELECT t."dataVenda" FROM transacoes_cartao t WHERE t."postoId" = p.id ORDER BY t."dataVenda" DESC LIMIT 1
    ) u`;
  return linhas.map((l) => ({ postoId: l.postoId, _max: { dataVenda: l.dataVenda } }));
}
