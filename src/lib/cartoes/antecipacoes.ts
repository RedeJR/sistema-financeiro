import "server-only";
import { paraLista, emLista } from "@/lib/filtro-multiplo";
import { prisma } from "@/lib/prisma";
import { classificarModalidadeVenda } from "./normalizar";
import { comVendaNossa } from "./postoVendido";

export type AjusteAntecipacao = {
  postoId: string;
  postoNome: string;
  adquirenteId: string;
  adquirenteNome: string;
  data: string; // YYYY-MM-DD
  delta: number; // + no dia em que o dinheiro caiu, − nos dias do período antecipado (líquido)
  deltaBruto: number; // mesma proporção, mas sobre o valor bruto — pra "vendas a receber" (ver aReceber.ts)
  // Quem pagou o adiantamento quando não foi a adquirente (ex: "DAYCOVAL"); null = a própria adquirente.
  origem: string | null;
  // Posto cuja conta na adquirente recebe o dinheiro (= postoId quando a antecipação é da própria conta).
  postoRecebedorId: string;
};

// Adquirentes de maquininha (débito, crédito, pix): a antecipação atinge só o
// crédito — débito e pix já pagam em 1 dia. As demais (Abastece Aí, SAQPAY,
// Sem Parar, Premmia...) não têm modalidade: qualquer venda com pagamento no
// período pode ter sido antecipada.
const ADQUIRENTES_DE_MAQUININHA = ["CIELO", "GETNET", "PAGSEGURO", "REDE", "STONE"];

export function ehMaquininha(adquirenteNome: string): boolean {
  return ADQUIRENTES_DE_MAQUININHA.some((n) => adquirenteNome.startsWith(n));
}

function podeSerAntecipada(tipoVenda: string, adquirenteNome: string): boolean {
  if (!ehMaquininha(adquirenteNome)) return true;
  return classificarModalidadeVenda(tipoVenda, adquirenteNome) === "CREDITO";
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Ajuste do "esperado" de recebimento por causa de antecipação de recebíveis
// (ver AntecipacaoCartao no schema). A adquirente antecipa um valor dentro de
// um período de recebíveis futuros sem dizer quais vendas, então:
//  - no dia em que o dinheiro caiu, soma o líquido recebido;
//  - nos dias do período, tira o valor cheio proporcionalmente ao esperado
//    antecipável de cada dia (crédito nas maquininhas);
//  - nas demais (Abastece Aí, Pluxee...) a antecipação paga as vendas em ordem
//    cronológica, então tira o valor cheio do dia mais antigo pro mais novo, e o
//    que sobra num dia fica pra antecipação seguinte.
// Se o sistema tem menos crédito no período do que foi antecipado (ex: faltam
// vendas importadas), tira no máximo o que existe. Só devolve os ajustes que
// caem dentro de [dataInicio, dataFim], mas calcula a proporção sobre o
// período inteiro.
export async function calcularAjustesAntecipacao(params: {
  postoId?: string | string[];
  dataInicio: Date;
  dataFim: Date;
  // Se vier, é preenchido com a data de corte de cada posto|adquirente: o último dia de recebimento (data
  // original de pagamento) que a antecipação atingiu. Vendas a receber usa pra mostrar só o período que
  // ainda não foi antecipado.
  cortes?: Map<string, string>;
}): Promise<AjusteAntecipacao[]> {
  const { postoId, dataInicio, dataFim, cortes } = params;
  const postoIds = paraLista(postoId);

  const antecipacoes = await prisma.antecipacaoCartao.findMany({
    where: {
      ...emLista("postoId", postoIds),
      OR: [
        { dataRecebimento: { gte: dataInicio, lte: dataFim } },
        { periodoDe: { lte: dataFim }, periodoAte: { gte: dataInicio } },
      ],
    },
    include: { posto: true, adquirente: true, dias: true },
    orderBy: [{ dataRecebimento: "asc" }, { createdAt: "asc" }],
  });
  if (antecipacoes.length === 0) return [];

  // Esperado de crédito por dia (posto|adquirente), sobre a união dos períodos
  // — líquido (pra conciliação com extrato) e bruto (pra "vendas a receber",
  // que mostra valor de venda, não o que efetivamente cai no banco) lado a
  // lado, na mesma proporção.
  const restante = new Map<string, Map<string, { liquido: number; bruto: number }>>();
  const grupos = new Map<string, { postoId: string; adquirenteId: string; nome: string; de: Date; ate: Date }>();
  for (const a of antecipacoes) {
    const k = `${a.postoId}|${a.adquirenteId}`;
    const g = grupos.get(k);
    if (!g) grupos.set(k, { postoId: a.postoId, adquirenteId: a.adquirenteId, nome: a.adquirente.nome, de: a.periodoDe, ate: a.periodoAte });
    else {
      if (a.periodoDe < g.de) g.de = a.periodoDe;
      if (a.periodoAte > g.ate) g.ate = a.periodoAte;
    }
  }
  for (const [k, g] of grupos) {
    const linhas = await prisma.transacaoCartao.groupBy({
      by: ["dataPagamento", "tipoVenda"],
      where: comVendaNossa({
        postoId: g.postoId,
        adquirenteId: g.adquirenteId,
        dataPagamento: { gte: g.de, lte: g.ate },
        valorLiquido: { not: null },
      }),
      _sum: { valorLiquido: true, valorBruto: true },
    });
    const porDia = new Map<string, { liquido: number; bruto: number }>();
    for (const l of linhas) {
      if (!l.dataPagamento || !podeSerAntecipada(l.tipoVenda, g.nome)) continue;
      const d = iso(l.dataPagamento);
      const atual = porDia.get(d) ?? { liquido: 0, bruto: 0 };
      atual.liquido += Number(l._sum.valorLiquido ?? 0);
      atual.bruto += Number(l._sum.valorBruto ?? 0);
      porDia.set(d, atual);
    }
    restante.set(k, porDia);
  }

  const ajustes: AjusteAntecipacao[] = [];
  const dentro = (d: string) => d >= iso(dataInicio) && d <= iso(dataFim);
  for (const a of antecipacoes) {
    const base = { postoId: a.postoId, postoNome: a.posto.nome, adquirenteId: a.adquirenteId, adquirenteNome: a.adquirente.nome, origem: a.origem, postoRecebedorId: a.postoRecebedorId ?? a.postoId };
    const recebimento = iso(a.dataRecebimento);
    if (dentro(recebimento)) ajustes.push({ ...base, data: recebimento, delta: Number(a.valorLiquido), deltaBruto: Number(a.valorFace) });

    const dias = restante.get(`${a.postoId}|${a.adquirenteId}`)!;
    const tirar = (d: string, fator: number) => {
      const dia = dias.get(d)!;
      if (cortes && fator > 0.000001) {
        const chave = `${a.postoId}|${a.adquirenteId}`;
        if (d > (cortes.get(chave) ?? "")) cortes.set(chave, d);
      }
      const reducaoLiquido = dia.liquido * fator;
      const reducaoBruto = dia.bruto * fator;
      dia.liquido -= reducaoLiquido;
      dia.bruto -= reducaoBruto;
      if (dentro(d)) ajustes.push({ ...base, data: d, delta: -reducaoLiquido, deltaBruto: -reducaoBruto });
    };

    // Dia a dia informado pela adquirente: tira exatamente o que foi antecipado de cada dia.
    const informados = new Set<string>();
    let faceRestante = Number(a.valorFace);
    for (const x of [...a.dias].sort((p, q) => p.data.getTime() - q.data.getTime())) {
      const d = iso(x.data);
      informados.add(d);
      faceRestante -= Number(x.valor);
      const dia = dias.get(d);
      if (!dia || dia.liquido <= 0) continue;
      tirar(d, Math.min(Number(x.valor), dia.liquido) / dia.liquido);
    }
    if (faceRestante <= 0.005) continue;

    // O que não veio detalhado por dia: rateia pelo período (ver comentário acima).
    const de = iso(a.periodoDe);
    const ate = iso(a.periodoAte);
    const diasDoPeriodo = [...dias.keys()].filter((d) => d >= de && d <= ate && !informados.has(d));
    const disponivel = diasDoPeriodo.reduce((s, d) => s + dias.get(d)!.liquido, 0);
    if (disponivel <= 0) continue;
    const cronologica = !ehMaquininha(a.adquirente.nome);
    const fatorGeral = Math.min(faceRestante, disponivel) / disponivel;
    let faltaTirar = faceRestante;
    for (const d of cronologica ? diasDoPeriodo.sort() : diasDoPeriodo) {
      const dia = dias.get(d)!;
      let fator = fatorGeral;
      if (cronologica) {
        if (faltaTirar <= 0.005) break;
        if (dia.liquido <= 0) continue;
        fator = Math.min(faltaTirar, dia.liquido) / dia.liquido;
        faltaTirar -= dia.liquido * fator;
      }
      tirar(d, fator);
    }
  }
  return ajustes;
}
