import type { ArquivoDiario } from "./tipos";

// Monta o PDF de um posto (roda no navegador, chamado pelo botão "Salvar Despesas Diárias"; não importa nada de
// servidor). Despesas agrupadas por plano de contas, com subtotal de cada plano e total do posto.

const MESES_CURTO = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`; // "2026-12-17" -> "17.12"
const dataBR = (iso: string) => iso.split("-").reverse().join("/");

export function formatarValor(n: number): string {
  const [inteiro, centavos] = Math.abs(n).toFixed(2).split(".");
  return `${n < 0 ? "-" : ""}R$ ${inteiro.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${centavos}`;
}

// "PAINEIRA 17.12" (um dia), "PAINEIRA 15.12 a 17.12" (período). Sem barra, dois-pontos etc. no nome do posto.
export function nomeDoArquivo(posto: string, de: string | null, ate: string | null, hoje = new Date()): string {
  const limpo = posto.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
  let quando: string;
  if (de && ate) quando = de === ate ? MESES_CURTO(de) : `${MESES_CURTO(de)} a ${MESES_CURTO(ate)}`;
  else if (de) quando = `a partir de ${MESES_CURTO(de)}`;
  else if (ate) quando = `ate ${MESES_CURTO(ate)}`;
  else quando = MESES_CURTO(hoje.toISOString().slice(0, 10));
  return `${limpo} ${quando}.pdf`;
}

export function descricaoDoPeriodo(de: string | null, ate: string | null): string {
  if (de && ate) return de === ate ? dataBR(de) : `${dataBR(de)} a ${dataBR(ate)}`;
  if (de) return `a partir de ${dataBR(de)}`;
  if (ate) return `até ${dataBR(ate)}`;
  return "todas as datas";
}

export async function montarPdfDiario(arquivo: ArquivoDiario, de: string | null, ate: string | null) {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([import("jspdf"), import("jspdf-autotable")]);
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const margem = 12;
  const periodo = descricaoDoPeriodo(de, ate);
  const mostrarPagamento = !(de && ate && de === ate); // com um dia só, a coluna Pagamento seria sempre a mesma

  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  doc.text(`Despesas Diárias - ${arquivo.posto}`, margem, 16);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.setTextColor(90);
  doc.text(`Pagamento: ${periodo}`, margem, 22);
  doc.text(`${arquivo.quantidade} despesa${arquivo.quantidade === 1 ? "" : "s"} - total ${formatarValor(arquivo.total)}`, margem, 27);
  doc.setTextColor(0);

  const colunas = mostrarPagamento ? 6 : 5;
  const cabecalho = mostrarPagamento
    ? ["Vencimento", "Pagamento", "Fornecedor", "Descrição", "Parc.", "Valor"]
    : ["Vencimento", "Fornecedor", "Descrição", "Parc.", "Valor"];

  type Celula = string | { content: string; colSpan?: number; styles?: Record<string, unknown> };
  const corpo: Celula[][] = [];
  for (const pl of arquivo.planos) {
    const estilo = { fontStyle: "bold", fillColor: [226, 232, 244], textColor: 30 };
    corpo.push([
      { content: `${pl.grupo} / ${pl.plano} - ${pl.quantidade} despesa${pl.quantidade === 1 ? "" : "s"}`, colSpan: colunas - 1, styles: estilo },
      { content: formatarValor(pl.total), styles: { ...estilo, halign: "right" } },
    ]);
    for (const l of pl.linhas) {
      corpo.push(
        mostrarPagamento
          ? [l.vencimento, l.pagamento, l.fornecedor, l.descricao || "-", l.parcela, { content: formatarValor(l.valor), styles: { halign: "right" } }]
          : [l.vencimento, l.fornecedor, l.descricao || "-", l.parcela, { content: formatarValor(l.valor), styles: { halign: "right" } }]
      );
    }
  }

  autoTable(doc, {
    startY: 31,
    margin: { left: margem, right: margem, bottom: 14 },
    head: [cabecalho],
    body: corpo as never,
    foot: [
      [
        { content: `Total - ${arquivo.quantidade} despesa${arquivo.quantidade === 1 ? "" : "s"}`, colSpan: colunas - 1, styles: { fontStyle: "bold" } },
        { content: formatarValor(arquivo.total), styles: { fontStyle: "bold", halign: "right" } },
      ],
    ] as never,
    showFoot: "lastPage",
    rowPageBreak: "avoid", // uma despesa nunca é cortada entre duas páginas
    theme: "grid",
    styles: { font: "helvetica", fontSize: 8, cellPadding: 1.6, lineColor: [210, 214, 222], lineWidth: 0.1, overflow: "linebreak", valign: "middle" },
    headStyles: { fillColor: [30, 58, 138], textColor: 255, fontStyle: "bold" },
    footStyles: { fillColor: [226, 232, 244], textColor: 30 },
    columnStyles: mostrarPagamento
      ? { 0: { cellWidth: 20 }, 1: { cellWidth: 20 }, 2: { cellWidth: 44 }, 4: { cellWidth: 11, halign: "center" }, 5: { cellWidth: 27, halign: "right" } }
      : { 0: { cellWidth: 21 }, 1: { cellWidth: 52 }, 3: { cellWidth: 12, halign: "center" }, 4: { cellWidth: 28, halign: "right" } },
  });

  const paginas = doc.getNumberOfPages();
  doc.setFontSize(8);
  doc.setTextColor(120);
  for (let i = 1; i <= paginas; i++) {
    doc.setPage(i);
    doc.text(`Página ${i} de ${paginas}`, 210 - margem, 290, { align: "right" });
  }

  return { doc, nomeArquivo: nomeDoArquivo(arquivo.posto, de, ate) };
}
