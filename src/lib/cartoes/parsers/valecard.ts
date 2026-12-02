// Valecard (cartão frota) — extrato de transações (.xls, um arquivo por posto): uma linha por venda com
// "Valor Transação" (bruto), "MDR R$" (taxa), "Valor Líquido" e "Vencimento" (data em que a fatura semanal é
// paga — conferido: não é um prazo fixo a partir da venda, então usa a coluna do arquivo). Se a coluna vier
// vazia, cai na regra combinada: fim do período semanal + 44 dias.
import * as XLSX from "xlsx";
import type { ArquivoEntrada, LinhaTransacao } from "../tipos";
import { identificadorComposto, paraData, paraDataHora, paraValorDecimal, prazoParaDataPagamento } from "../normalizar";

const PRAZO_APOS_FIM_PERIODO_DIAS = 44;
const MAX_LINHAS_PREAMBULO = 30;

export function parseValecard(arq: ArquivoEntrada): LinhaTransacao[] {
  const workbook = XLSX.read(arq.buffer, { type: "buffer" });
  const planilha = workbook.Sheets[workbook.SheetNames[0]];
  if (!planilha) return [];
  const linhas = XLSX.utils.sheet_to_json<unknown[]>(planilha, { header: 1, raw: false, defval: "" });

  let linhaHeader = -1;
  for (let r = 0; r < Math.min(MAX_LINHAS_PREAMBULO, linhas.length); r++) {
    const celulas = linhas[r].map((c) => String(c).trim().toLowerCase());
    if (celulas.includes("autorização") && celulas.includes("valor transação")) {
      linhaHeader = r;
      break;
    }
  }
  if (linhaHeader === -1) return [];

  const cabecalho = linhas[linhaHeader].map((c) => String(c).trim().toLowerCase());
  const col = (nome: string) => cabecalho.indexOf(nome);
  const iData = col("data lançamento");
  const iAutorizacao = col("autorização");
  const iBruto = col("valor transação");
  const iDescricao = col("descrição");
  const iFimPeriodo = col("data fim período");
  const iMdr = col("mdr r$");
  const iLiquido = col("valor líquido");
  const iVencimento = col("vencimento");
  if (iData < 0 || iBruto < 0) return [];

  const resultado: LinhaTransacao[] = [];
  for (const linha of linhas.slice(linhaHeader + 1)) {
    const dh = paraDataHora(linha[iData]);
    const valorBruto = paraValorDecimal(linha[iBruto]);
    if (!dh || valorBruto === null) continue;

    const valorLiquido = iLiquido >= 0 ? paraValorDecimal(linha[iLiquido]) : null;
    const mdr = iMdr >= 0 ? paraValorDecimal(linha[iMdr]) : null;
    const taxaRs = mdr !== null ? mdr : valorLiquido !== null ? (Number(valorBruto) - Number(valorLiquido)).toFixed(2) : null;

    let dataPagamento = iVencimento >= 0 ? paraData(linha[iVencimento]) : null;
    if (!dataPagamento) {
      const fimPeriodo = iFimPeriodo >= 0 ? paraData(linha[iFimPeriodo]) : null;
      dataPagamento = fimPeriodo ? prazoParaDataPagamento(fimPeriodo, PRAZO_APOS_FIM_PERIODO_DIAS) : null;
    }

    const tipoVenda = (iDescricao >= 0 ? String(linha[iDescricao] ?? "").trim() : "") || "—";
    const autorizacao = iAutorizacao >= 0 ? String(linha[iAutorizacao] ?? "").trim() : "";

    resultado.push({
      dataVenda: dh.data,
      horaVenda: dh.hora,
      tipoVenda,
      valorBruto,
      taxaRs,
      valorLiquido,
      dataPagamento,
      identificadorExterno: identificadorComposto(autorizacao, dh.data, dh.hora, valorBruto, tipoVenda),
    });
  }
  return resultado;
}
