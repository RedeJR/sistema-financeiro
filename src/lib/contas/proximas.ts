import "server-only";
import { prisma } from "@/lib/prisma";

// Próximas contas AINDA EM ABERTO da mesma série (mensal/semanal ou parcelamento) de uma conta: as de vencimento
// posterior. Conta avulsa (sem série) não tem próximas. Pagas nunca entram.
export async function buscarProximasDaSerie(conta: {
  id: string;
  grupoRecorrenciaId: string | null;
  grupoParcelamentoId: string | null;
  dataVencimento: Date;
}) {
  const serie = conta.grupoRecorrenciaId
    ? { grupoRecorrenciaId: conta.grupoRecorrenciaId }
    : conta.grupoParcelamentoId
      ? { grupoParcelamentoId: conta.grupoParcelamentoId }
      : null;
  if (!serie) return [];
  return prisma.contaAPagar.findMany({
    where: { ...serie, paga: false, id: { not: conta.id }, dataVencimento: { gt: conta.dataVencimento } },
    orderBy: { dataVencimento: "asc" },
  });
}
