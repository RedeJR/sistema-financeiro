import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

// Posto Oliveira foi vendido: os novos donos assumiram em 01/12/2026 às 06h. Venda do Oliveira a partir desse momento
// não é da empresa e não entra em nenhuma conciliação, "a receber", relatório ou previsão — o dinheiro que cair a mais
// nas contas (inclusive na conta do Paineira, que recebe pelas maquininhas emprestadas) é dos novos donos e é acertado
// com eles fora do sistema.
//
// As vendas continuam gravadas (a importação precisa enxergá-las pra não duplicar); só ficam de fora das leituras que
// passam por `comVendaNossa`.
const CNPJ_POSTO_VENDIDO = "53.060.723/0001-42"; // Oliveira
const DATA_CORTE = new Date("2026-12-01T00:00:00.000Z");
const HORA_CORTE = "06:00";

// "A venda NÃO é do posto vendido depois do corte", escrito só com OR de condições positivas. Não dá pra usar
// NOT { posto: { cnpj: X }, ... }: posto sem CNPJ cadastrado (cnpj NULL) vira NULL no SQL, o NOT de NULL é NULL e a linha
// some — foi o que escondeu as vendas de dezembro de todos os postos sem CNPJ.
const NAO_E_VENDA_DO_POSTO_VENDIDO: Prisma.TransacaoCartaoWhereInput = {
  OR: [
    { posto: { cnpj: { not: CNPJ_POSTO_VENDIDO } } },
    { posto: { cnpj: null } },
    { dataVenda: { lt: DATA_CORTE } },
    { dataVenda: DATA_CORTE, horaVenda: { lt: HORA_CORTE } },
  ],
};

/** Id do posto vendido — pra quem projeta venda futura (previsão do Fluxo) não estimar nada pra ele. */
export async function idDoPostoVendido(): Promise<string | null> {
  const posto = await prisma.posto.findUnique({ where: { cnpj: CNPJ_POSTO_VENDIDO }, select: { id: true } });
  return posto?.id ?? null;
}

/** Acrescenta ao filtro "e a venda não é do posto vendido depois do corte". */
export function comVendaNossa(where: Prisma.TransacaoCartaoWhereInput = {}): Prisma.TransacaoCartaoWhereInput {
  return { AND: [where, NAO_E_VENDA_DO_POSTO_VENDIDO] };
}
