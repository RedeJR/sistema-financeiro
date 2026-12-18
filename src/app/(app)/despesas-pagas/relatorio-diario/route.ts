import type { NextRequest } from "next/server";
import { exigirPermissao } from "@/lib/auth";
import { buscarDespesasPagas } from "../consulta";
import { agruparPorPostoEPlano } from "./agrupar";
import type { RespostaDiaria } from "./tipos";

// Dados do botão "Salvar Despesas Diárias" (ver ../botao-salvar-diarias.tsx): um relatório por posto, com as
// despesas agrupadas por plano de contas. Usa a MESMA consulta da tela de Despesas Pagas, então respeita todos os
// filtros dela (posto, dono/pagador, fornecedor, plano de contas, banco, busca e data de pagamento) e os totais
// batem com a tela. O PDF em si é montado no navegador — aqui só saem os dados já agrupados.
export async function GET(request: NextRequest) {
  await exigirPermissao("DESPESAS_PAGAS", "visualizar");

  const params = request.nextUrl.searchParams;
  const de = params.get("de") || undefined;
  const ate = params.get("ate") || undefined;
  const postoDono = params.get("postoDono") === "1";

  const contas = await buscarDespesasPagas({
    postoId: params.getAll("postoId").filter(Boolean),
    postoDono: postoDono ? "1" : undefined,
    fornecedorId: params.get("fornecedorId") || undefined,
    planoContaId: params.get("planoContaId") || undefined,
    bancoId: params.get("bancoId") || undefined,
    q: params.get("q") || undefined,
    de,
    ate,
  });

  const corpo: RespostaDiaria = { de: de ?? null, ate: ate ?? null, arquivos: agruparPorPostoEPlano(contas, postoDono) };
  return Response.json(corpo);
}
