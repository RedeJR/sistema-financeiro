"use client";

import { useState } from "react";
import type { RespostaDiaria } from "./relatorio-diario/tipos";

// "Salvar Despesas Diárias": baixa um PDF por posto (arquivos soltos, nome "POSTO dia.mes"), com as despesas
// agrupadas por plano de contas, respeitando os filtros que estão na tela. Os dados vêm de relatorio-diario/route.ts
// (mesma consulta da tela) e o PDF é montado aqui no navegador.

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function BotaoSalvarDiarias({ query, className }: { query: string; className: string }) {
  const [estado, setEstado] = useState<"parado" | "gerando">("parado");
  const [mensagem, setMensagem] = useState<{ texto: string; erro: boolean } | null>(null);

  async function salvar() {
    setEstado("gerando");
    setMensagem(null);
    try {
      const res = await fetch(`/despesas-pagas/relatorio-diario${query ? `?${query}` : ""}`, { headers: { Accept: "application/json" } });
      if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) throw new Error("resposta inválida");
      const dados = (await res.json()) as RespostaDiaria;
      if (dados.arquivos.length === 0) {
        setMensagem({ texto: "Nenhuma despesa paga nesse filtro — nada para salvar.", erro: true });
        return;
      }
      const { montarPdfDiario } = await import("./relatorio-diario/pdf");
      const nomes: string[] = [];
      for (const arquivo of dados.arquivos) {
        const { doc, nomeArquivo } = await montarPdfDiario(arquivo, dados.de, dados.ate);
        doc.save(nomeArquivo);
        nomes.push(nomeArquivo);
        if (arquivo !== dados.arquivos[dados.arquivos.length - 1]) await esperar(700); // o navegador barra downloads colados
      }
      setMensagem({ texto: `${nomes.length} arquivo${nomes.length === 1 ? "" : "s"} salvo${nomes.length === 1 ? "" : "s"}: ${nomes.join(", ")}`, erro: false });
    } catch {
      setMensagem({ texto: "Não consegui gerar os PDFs. Tente de novo; se repetir, me avise.", erro: true });
    } finally {
      setEstado("parado");
    }
  }

  return (
    <>
      <button type="button" onClick={salvar} disabled={estado === "gerando"} className={`${className} disabled:opacity-60`}>
        {estado === "gerando" ? "Gerando PDFs…" : "Salvar Despesas Diárias"}
      </button>
      {mensagem && (
        <p role="status" className={`basis-full text-right text-xs ${mensagem.erro ? "text-red-700 dark:text-red-400" : "text-foreground/60"}`}>
          {mensagem.texto}
        </p>
      )}
    </>
  );
}
