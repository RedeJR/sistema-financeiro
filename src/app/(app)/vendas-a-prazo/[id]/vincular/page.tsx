import { notFound } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { exigirPermissao, podeEditarModulo } from "@/lib/auth";
import { formatarMoeda } from "@/lib/dinheiro";
import { sugerirCandidatosDaVenda } from "@/lib/vendasAPrazo/vinculo";
import { resumoRecebimento } from "@/lib/vendasAPrazo/recebimento";
import { ErroFormulario } from "@/components/ui/erro-formulario";
import { ConfirmSubmitButton } from "@/components/ui/confirm-submit-button";
import { CABECALHO_TABELA, CARTAO, TITULO_PAGINA } from "@/lib/estilo";
import { vincularAoExtrato, desvincularDoExtrato, excluirCreditoDoExtrato } from "../../actions";

function formatarData(d: Date): string {
  return d.toLocaleDateString("pt-BR", { timeZone: "UTC" });
}

const MENSAGENS_ERRO: Record<string, string> = {
  "em-uso": "Esse lançamento não pode ser excluído porque já está ligado a outra venda, despesa, empréstimo entre postos ou desmembramento.",
};

export const metadata = { title: "Vendas a Prazo - Vincular ao extrato" };

export default async function VincularVendaAPrazoPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ erro?: string }>;
}) {
  await exigirPermissao("VENDAS_A_PRAZO", "editar");
  const podeExcluirExtrato = await podeEditarModulo("EXTRATOS");
  const { id } = await params;
  const { erro } = await searchParams;

  const venda = await prisma.vendaAPrazo.findUnique({
    where: { id },
    include: {
      posto: true,
      creditos: { include: { lancamentoExtrato: { include: { categoria: true, banco: true } } } },
    },
  });
  if (!venda) notFound();

  const ligados = venda.creditos
    .map((c) => c.lancamentoExtrato)
    .sort((a, b) => a.data.getTime() - b.data.getTime());
  const valor = Number(venda.valor);
  const resumo = resumoRecebimento(valor, ligados.map((l) => Number(l.valor)));
  const completo = resumo.situacao === "COMPLETO";
  const candidatos = completo ? [] : await sugerirCandidatosDaVenda(id);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/vendas-a-prazo" className="text-sm text-foreground/60 underline">
          ← Voltar pra Vendas a Prazo
        </Link>
        <h1 className={TITULO_PAGINA}>
          Vincular ao extrato — {venda.cliente}, {formatarMoeda(valor)}
        </h1>
      </div>
      <p className="text-sm text-foreground/60">
        {venda.posto.nome} · abastecimentos de {formatarData(venda.periodoDe)} a {formatarData(venda.periodoAte)} · pagamento previsto em{" "}
        {formatarData(venda.dataPagamento)}. Ligue essa venda aos créditos que entraram no banco — o cliente pode ter pago de uma vez ou picado, em
        dias diferentes. Só aparecem créditos que o extrato já considera &quot;VENDA A PRAZO&quot;.
      </p>

      {erro && MENSAGENS_ERRO[erro] && <ErroFormulario mensagem={MENSAGENS_ERRO[erro]} />}

      <section aria-label="Resumo" className="flex flex-wrap gap-4">
        <div className={`${CARTAO} min-w-[200px] flex-1 px-5 py-4`}>
          <p className="text-[13px] text-foreground/60">Valor da venda</p>
          <p className="mt-1.5 text-[24px] font-bold tracking-tight">{formatarMoeda(valor)}</p>
        </div>
        <div className={`${CARTAO} min-w-[200px] flex-1 px-5 py-4`}>
          <p className="text-[13px] text-foreground/60">
            Já recebido ({ligados.length} crédito{ligados.length === 1 ? "" : "s"})
          </p>
          <p className="mt-1.5 text-[24px] font-bold tracking-tight text-[#14693A] dark:text-green-400">{formatarMoeda(resumo.recebido)}</p>
        </div>
        <div className={`${CARTAO} min-w-[200px] flex-1 px-5 py-4`}>
          <p className="text-[13px] text-foreground/60">{resumo.falta < 0 ? "Entrou a mais" : "Falta receber"}</p>
          <p className={`mt-1.5 text-[24px] font-bold tracking-tight ${completo ? "" : "text-[#A12727] dark:text-red-400"}`}>
            {formatarMoeda(Math.abs(resumo.falta))}
          </p>
        </div>
      </section>

      {completo && (
        <p className="rounded-xl bg-green-50 px-5 py-3 text-sm text-green-800 dark:bg-green-950/40 dark:text-green-400">
          Venda totalmente recebida
          {resumo.diferenca > 0 ? ` (diferença de ${formatarMoeda(resumo.diferenca)} aceita)` : ""}.
        </p>
      )}

      <section className="space-y-3">
        <h2 className="text-lg font-bold tracking-tight">
          Créditos já ligados a essa venda
          <span className="ml-2 text-sm font-normal text-foreground/50">({ligados.length})</span>
        </h2>
        <div className={`${CARTAO} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead className={CABECALHO_TABELA}>
              <tr>
                <th className="px-4 py-2.5 text-left">Data</th>
                <th className="px-4 py-2.5 text-left">Banco</th>
                <th className="px-4 py-2.5 text-left">Categoria</th>
                <th className="px-4 py-2.5 text-left">Descrição</th>
                <th className="px-4 py-2.5 text-right">Valor</th>
                <th className="px-4 py-2.5 text-right">Ações</th>
              </tr>
            </thead>
            <tbody>
              {ligados.map((l) => (
                <tr key={l.id} className="border-t border-black/10 dark:border-white/10">
                  <td className="px-4 py-2 whitespace-nowrap">{formatarData(l.data)}</td>
                  <td className="px-4 py-2">{l.banco.nome}</td>
                  <td className="px-4 py-2">{l.categoria?.nome ?? "sem categoria"}</td>
                  <td className="px-4 py-2 text-foreground/70">{l.descricao}</td>
                  <td className="px-4 py-2 text-right whitespace-nowrap">{formatarMoeda(Number(l.valor))}</td>
                  <td className="px-4 py-2 text-right">
                    <form action={desvincularDoExtrato} className="inline">
                      <input type="hidden" name="vendaId" value={venda.id} />
                      <input type="hidden" name="lancamentoExtratoId" value={l.id} />
                      <ConfirmSubmitButton
                        confirmMessage="Desfazer esse vínculo? A venda e o crédito voltam a aparecer como pendentes."
                        className="rounded-md px-3 py-1.5 text-sm text-foreground/70 hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        Desvincular
                      </ConfirmSubmitButton>
                    </form>
                  </td>
                </tr>
              ))}
              {ligados.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-foreground/50">
                    Nenhum crédito ligado ainda.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {!completo && (
        <section className="space-y-3">
          <h2 className="text-lg font-bold tracking-tight">
            Créditos de {venda.posto.nome} categorizados como Venda a Prazo, ainda sem venda
            <span className="ml-2 text-sm font-normal text-foreground/50">({candidatos.length})</span>
          </h2>
          <p className="text-sm text-foreground/60">
            Extrato de {venda.posto.nome} entre {formatarData(venda.periodoDe)} e 45 dias depois de {formatarData(venda.dataPagamento)}. Se o cliente já
            pagou e o crédito não aparece, confira se o extrato foi importado e se o crédito está categorizado como Venda a Prazo (Extratos).
            {podeExcluirExtrato && " Crédito duplicado ou importado errado pode ser excluído direto da linha."}
          </p>
          <div className={`${CARTAO} overflow-x-auto`}>
            <table className="w-full text-sm">
              <thead className={CABECALHO_TABELA}>
                <tr>
                  <th className="px-4 py-2.5 text-left">Data</th>
                  <th className="px-4 py-2.5 text-left">Banco</th>
                  <th className="px-4 py-2.5 text-left">Categoria</th>
                  <th className="px-4 py-2.5 text-left">Descrição</th>
                  <th className="px-4 py-2.5 text-right">Valor</th>
                  <th className="px-4 py-2.5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {candidatos.map((c) => {
                  const igualAoQueFalta = Math.abs(c.valor - resumo.falta) <= 0.02;
                  const maiorQueFalta = c.valor > resumo.falta + 1;
                  return (
                    <tr key={c.id} className={`border-t border-black/10 dark:border-white/10 ${igualAoQueFalta ? "bg-blue-500/5" : ""}`}>
                      <td className="px-4 py-2 whitespace-nowrap">{formatarData(c.data)}</td>
                      <td className="px-4 py-2">{c.bancoNome}</td>
                      <td className="px-4 py-2">{c.categoriaNome ?? "sem categoria"}</td>
                      <td className="px-4 py-2 text-foreground/70">{c.descricao}</td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">
                        {formatarMoeda(c.valor)}
                        {igualAoQueFalta && (
                          <span className="ml-2 rounded-full bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-800 dark:bg-blue-900/40 dark:text-blue-300">
                            igual ao que falta
                          </span>
                        )}
                        {maiorQueFalta && (
                          <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900 dark:bg-amber-900/40 dark:text-amber-300">
                            maior que o que falta
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <div className="flex items-center justify-end gap-1">
                          <form action={vincularAoExtrato}>
                            <input type="hidden" name="vendaId" value={venda.id} />
                            <input type="hidden" name="lancamentoExtratoId" value={c.id} />
                            <button
                              type="submit"
                              className="rounded-md border border-black/15 px-3 py-1.5 text-sm hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/10"
                            >
                              Vincular
                            </button>
                          </form>
                          {podeExcluirExtrato && (
                            <form action={excluirCreditoDoExtrato}>
                              <input type="hidden" name="vendaId" value={venda.id} />
                              <input type="hidden" name="lancamentoExtratoId" value={c.id} />
                              <ConfirmSubmitButton
                                confirmMessage={`Excluir o lançamento de ${formatarData(c.data)} (${formatarMoeda(c.valor)}) do extrato de ${c.bancoNome}? Ele some do extrato e do fechamento, e só volta se o arquivo for importado de novo. Essa ação não pode ser desfeita.`}
                              >
                                Excluir
                              </ConfirmSubmitButton>
                            </form>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {candidatos.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-foreground/50">
                      Nenhum crédito categorizado como &quot;VENDA A PRAZO&quot; e ainda sem venda nesse período.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
