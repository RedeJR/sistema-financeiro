import { anexarLista, paraLista } from "@/lib/filtro-multiplo";

// Filtros da lista de Entre Postos que viajam na URL. As telas de editar/vincular recebem esses mesmos
// parâmetros pra poder voltar pra lista com os filtros que a pessoa tinha escolhido.
export type FiltrosEntrePostosUrl = {
  postoId?: string | string[];
  de?: string;
  ate?: string;
  situacao?: string | string[];
};

export const SITUACOES_VINCULO = [
  { id: "vinculado", nome: "Vinculado" },
  { id: "parcial", nome: "Parcial" },
  { id: "sem-vinculo", nome: "Sem vínculo" },
] as const;

export type SituacaoVinculo = (typeof SITUACOES_VINCULO)[number]["id"];

export function situacaoDaMovimentacao(m: { vinculadoOrigem: boolean; vinculadoDestino: boolean }): SituacaoVinculo {
  if (m.vinculadoOrigem && m.vinculadoDestino) return "vinculado";
  if (m.vinculadoOrigem || m.vinculadoDestino) return "parcial";
  return "sem-vinculo";
}

// Só reconhece as chaves conhecidas (nada vindo da URL é repassado cru). Data vazia ("de=") é mantida: significa
// "sem limite de data", diferente de não ter o parâmetro (que abre no mês corrente).
export function queryDosFiltros(f: FiltrosEntrePostosUrl): string {
  const qs = new URLSearchParams();
  anexarLista(qs, "postoId", paraLista(f.postoId));
  if (f.de !== undefined) qs.set("de", f.de);
  if (f.ate !== undefined) qs.set("ate", f.ate);
  anexarLista(qs, "situacao", paraLista(f.situacao));
  return qs.toString();
}

export function urlDaLista(query: string): string {
  return query ? `/entre-postos?${query}` : "/entre-postos";
}
