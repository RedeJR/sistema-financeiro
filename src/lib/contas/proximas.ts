import "server-only";
import { prisma } from "@/lib/prisma";

// Pra uma lista de contas (a página que está na tela), quantas próximas em aberto cada uma tem na série dela e até
// quando vão — numa consulta só. Contas sem próximas não entram no resultado.
export async function resumoDasProximas(
  contas: { id: string; grupoRecorrenciaId: string | null; grupoParcelamentoId: string | null; dataVencimento: Date }[]
): Promise<Map<string, { quantidade: number; ate: Date }>> {
  const recorrencias = contas.flatMap((c) => (c.grupoRecorrenciaId ? [c.grupoRecorrenciaId] : []));
  const parcelamentos = contas.flatMap((c) => (!c.grupoRecorrenciaId && c.grupoParcelamentoId ? [c.grupoParcelamentoId] : []));
  const resultado = new Map<string, { quantidade: number; ate: Date }>();
  if (recorrencias.length === 0 && parcelamentos.length === 0) return resultado;
  const abertas = await prisma.contaAPagar.findMany({
    where: {
      paga: false,
      OR: [{ grupoRecorrenciaId: { in: recorrencias } }, { grupoParcelamentoId: { in: parcelamentos } }],
    },
    select: { id: true, grupoRecorrenciaId: true, grupoParcelamentoId: true, dataVencimento: true },
  });
  for (const conta of contas) {
    // Mesma regra de buscarProximasDaSerie: recorrência vale antes de parcelamento, e só vencimento posterior.
    const daSerie = abertas.filter(
      (a) =>
        a.id !== conta.id &&
        a.dataVencimento > conta.dataVencimento &&
        (conta.grupoRecorrenciaId
          ? a.grupoRecorrenciaId === conta.grupoRecorrenciaId
          : conta.grupoParcelamentoId !== null && a.grupoParcelamentoId === conta.grupoParcelamentoId)
    );
    if (daSerie.length === 0) continue;
    const ate = daSerie.reduce((maior, a) => (a.dataVencimento > maior ? a.dataVencimento : maior), daSerie[0].dataVencimento);
    resultado.set(conta.id, { quantidade: daSerie.length, ate });
  }
  return resultado;
}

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
