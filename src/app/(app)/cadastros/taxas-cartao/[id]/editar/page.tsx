import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { exigirPermissao } from "@/lib/auth";
import { FormularioTaxaCartao } from "../../formulario-taxa-cartao";
import { atualizarTaxaCartao } from "../../actions";

export const metadata = { title: "Cadastros - Taxas de Cartão (editar)" };

export default async function EditarTaxaCartaoPage({ params }: { params: Promise<{ id: string }> }) {
  await exigirPermissao("CADASTROS", "editar");

  const { id } = await params;
  const [taxa, postos, adquirentes, bancos] = await Promise.all([
    prisma.taxaCartao.findUnique({ where: { id } }),
    prisma.posto.findMany({ where: { ativo: true }, orderBy: { nome: "asc" }, select: { id: true, nome: true } }),
    prisma.adquirenteCartao.findMany({
      where: { ativo: true },
      orderBy: { nome: "asc" },
      select: { id: true, nome: true },
    }),
    prisma.banco.findMany({ where: { ativo: true }, orderBy: { nome: "asc" }, select: { id: true, nome: true } }),
  ]);
  if (!taxa) notFound();

  const acaoComId = atualizarTaxaCartao.bind(null, id);

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-medium">Editar taxa de cartão</h2>
      <FormularioTaxaCartao
        postos={postos}
        adquirentes={adquirentes}
        bancos={bancos}
        action={acaoComId}
        valoresIniciais={{
          postoId: taxa.postoId,
          adquirenteId: taxa.adquirenteId,
          taxaDebito: taxa.taxaDebito?.toString() ?? null,
          prazoDebitoDias: taxa.prazoDebitoDias,
          taxaCreditoVista: taxa.taxaCreditoVista?.toString() ?? null,
          prazoCreditoVistaDias: taxa.prazoCreditoVistaDias,
          taxaCreditoParcelado: taxa.taxaCreditoParcelado?.toString() ?? null,
          prazoCreditoParceladoDias: taxa.prazoCreditoParceladoDias,
          taxaPix: taxa.taxaPix?.toString() ?? null,
          prazoPixDias: taxa.prazoPixDias,
          taxaCreditoPrePago: taxa.taxaCreditoPrePago?.toString() ?? null,
          prazoCreditoPrePagoDias: taxa.prazoCreditoPrePagoDias,
          domicilioBancoId: taxa.domicilioBancoId,
          observacao: taxa.observacao,
          grupoConciliacao: taxa.grupoConciliacao,
          antecipacaoAutomatica: taxa.antecipacaoAutomatica,
          repasseAutomaticoDesde: taxa.repasseAutomaticoDesde ? taxa.repasseAutomaticoDesde.toISOString().slice(0, 10) : null,
          repasseAutomaticoAte: taxa.repasseAutomaticoAte ? taxa.repasseAutomaticoAte.toISOString().slice(0, 10) : null,
          repasseAutomaticoSaldoInicial: taxa.repasseAutomaticoSaldoInicial?.toString() ?? null,
        }}
      />
    </div>
  );
}
