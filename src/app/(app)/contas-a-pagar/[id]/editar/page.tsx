import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { exigirPermissaoQualquer } from "@/lib/auth";
import { FormularioContaAPagar } from "../../formulario-conta-a-pagar";
import { atualizarContaAPagar } from "../../actions";
import { buscarProximasDaSerie } from "@/lib/contas/proximas";

function paraDataInput(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export const metadata = { title: "Contas a Pagar (editar)" };

export default async function EditarContaAPagarPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ voltarPara?: string }>;
}) {
  // Alcançável tanto pelo Contas a Pagar quanto pelo botão "Editar" da
  // Conferência Diária — ver exigirPermissaoQualquer em @/lib/auth.
  await exigirPermissaoQualquer(["CONTAS_A_PAGAR", "CONFERENCIA_DIARIA"], "editar");

  const { id } = await params;
  const { voltarPara } = await searchParams;
  const [conta, postos, fornecedores, grupos, bancos] = await Promise.all([
    prisma.contaAPagar.findUnique({ where: { id } }),
    // Busca todos (não só ativos) pra não perder a referência se algo foi
    // desativado depois que essa conta foi criada.
    prisma.posto.findMany({ orderBy: { nome: "asc" } }),
    prisma.fornecedor.findMany({ orderBy: { nome: "asc" } }),
    prisma.grupoPlanoConta.findMany({
      orderBy: [{ ordem: "asc" }, { nome: "asc" }],
      include: { contas: { orderBy: { nome: "asc" } } },
    }),
    prisma.banco.findMany({ orderBy: { nome: "asc" } }),
  ]);
  if (!conta) notFound();

  if (conta.paga) {
    return (
      <div className="space-y-4">
        <h2 className="text-lg font-medium">Editar conta a pagar</h2>
        <p className="text-sm text-foreground/60">
          Essa conta já foi paga — não dá mais pra editar por aqui. Pra
          corrigir algo, desfaça o pagamento na tela de Despesas Pagas.
        </p>
      </div>
    );
  }

  const acaoComId = atualizarContaAPagar.bind(null, id);
  const proximas = await buscarProximasDaSerie(conta);

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-medium">
        Editar conta a pagar
        {conta.totalParcelas ? ` — parcela ${conta.numeroParcela}/${conta.totalParcelas}` : ""}
        {conta.recorrente ? ` — recorrente (${conta.frequenciaRecorrencia === "SEMANAL" ? "semanal" : "mensal"})` : ""}
      </h2>
      <FormularioContaAPagar
        action={acaoComId}
        modoEdicao
        serie={
          proximas.length > 0
            ? { quantidade: proximas.length, ate: proximas.at(-1)!.dataVencimento.toISOString().slice(0, 10), semanal: conta.frequenciaRecorrencia === "SEMANAL" }
            : undefined
        }
        postos={postos}
        fornecedores={fornecedores}
        grupos={grupos}
        bancos={bancos}
        voltarPara={voltarPara}
        valoresIniciais={{
          postoId: conta.postoId,
          fornecedorId: conta.fornecedorId,
          planoContaId: conta.planoContaId,
          bancoPrevistoId: conta.bancoPrevistoId,
          dataEmissao: paraDataInput(conta.dataEmissao),
          dataVencimento: paraDataInput(conta.dataVencimento),
          numeroDocumento: conta.numeroDocumento,
          // Formato brasileiro (82,26): com "82.26" o campo reabria com ponto e, salvo sem mexer, virava 8226.
          valor: Number(conta.valor).toFixed(2).replace(".", ","),
          descricao: conta.descricao,
          observacao: conta.observacao,
        }}
      />
    </div>
  );
}
