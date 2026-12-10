import "server-only";
import { paraLista, emLista } from "@/lib/filtro-multiplo";
import { prisma } from "@/lib/prisma";
import { classificarModalidadeVenda, ehVendaEmDinheiro, ORDEM_MODALIDADE_VENDA, proximoDiaUtil, type ModalidadeVenda } from "./normalizar";
import { MAQUININHAS_COM_VOUCHER } from "./vouchersDuplicados";
import { calcularAjustesAntecipacao, ehMaquininha } from "./antecipacoes";
import { comVendaNossa } from "./postoVendido";

export type BaseAReceber = "venda" | "recebimento";

export type LinhaAReceber = {
  posto: string;
  postoId: string;
  adquirente: string;
  modalidade: ModalidadeVenda;
  qtd: number;
  totalBruto: number;
  totalLiquido: number;
  // Vendas sem data de repasse (ex: VR) entram como "a receber" — sem data,
  // não dá pra saber se já caíram.
  qtdSemDataRepasse: number;
  // Intervalo de data da venda (não de pagamento) das vendas somadas nessa
  // linha. Continua cobrindo o período pedido inteiro mesmo quando parte do
  // totalBruto/totalLiquido foi abatida por antecipação — a antecipação não
  // diz quais vendas específicas cobriu, só adianta um valor dentro de um
  // período de recebíveis futuros (ver antecipacoes.ts), então não dá pra
  // apontar com certeza a partir de qual dia de venda o saldo começa.
  vendaDe: Date;
  vendaAte: Date;
};

// Vendas a receber, pra entrega do dia 01 (valores que ainda vão cair na conta).
//  - base "venda": vendas feitas no período que ainda não tinham sido pagas no
//    último dia dele (dataPagamento depois do fim, ou sem data de repasse).
//  - base "recebimento": vendas cujo pagamento previsto cai dentro do período,
//    de qualquer data de venda.
export async function buscarVendasAReceber(params: {
  postoId?: string | string[];
  adquirenteId?: string;
  dataInicio: Date;
  dataFim: Date;
  base: BaseAReceber;
}): Promise<LinhaAReceber[]> {
  const { postoId, adquirenteId, dataInicio, dataFim, base } = params;
  const postoIds = paraLista(postoId);

  const filtroBase =
    base === "venda"
      ? {
          dataVenda: { gte: dataInicio, lte: dataFim },
          // Sem data de pagamento só conta pra voucher (VR etc., cujo relatório
          // não traz repasse). Venda sem data numa maquininha é voucher que
          // ela captura mas não paga (ex: "Voucher" da PagSeguro, relatório de
          // "parceiros" da Cielo) — fica fora.
          OR: [
            { dataPagamento: { gt: dataFim } },
            { dataPagamento: null, adquirente: { nome: { notIn: MAQUININHAS_COM_VOUCHER } } },
          ],
        }
      : { dataPagamento: { gte: dataInicio, lte: dataFim } };
  const where = comVendaNossa({
    ...filtroBase,
    ...emLista("postoId", postoIds),
    ...(adquirenteId ? { adquirenteId } : {}),
  });

  const [grupos, semData, postos, adquirentes] = await Promise.all([
    prisma.transacaoCartao.groupBy({
      by: ["postoId", "adquirenteId", "tipoVenda", "bandeira"],
      where,
      _count: { _all: true },
      _sum: { valorBruto: true, valorLiquido: true },
      _min: { dataVenda: true },
      _max: { dataVenda: true },
    }),
    prisma.transacaoCartao.groupBy({
      by: ["postoId", "adquirenteId", "tipoVenda", "bandeira"],
      where: { ...where, dataPagamento: null },
      _count: { _all: true },
    }),
    prisma.posto.findMany({ select: { id: true, nome: true } }),
    prisma.adquirenteCartao.findMany({ select: { id: true, nome: true } }),
  ]);

  const nomePosto = new Map(postos.map((p) => [p.id, p.nome]));
  const nomeAdquirente = new Map(adquirentes.map((a) => [a.id, a.nome]));
  const semDataPorChave = new Map(semData.map((s) => [`${s.postoId}|${s.adquirenteId}|${s.tipoVenda}|${s.bandeira ?? ""}`, s._count._all]));
  const idPorNome = new Map(adquirentes.map((a) => [a.nome, a.id]));

  // Repasse automático (ex: PagSeguro): o que a adquirente libera no dia D só cai no banco no primeiro dia útil DEPOIS
  // de D (a conciliação já trata assim). Então a venda com dataPagamento no último dia do período (ou na sexta/fim de
  // semana que cai na segunda seguinte) ainda não foi recebida de fato e entra como "a receber", mesmo com
  // dataPagamento <= dataFim.
  let gruposRepasse: typeof grupos = [];
  if (base === "venda") {
    const repasses = await prisma.taxaCartao.findMany({
      where: { repasseAutomaticoDesde: { not: null }, ...emLista("postoId", postoIds), ...(adquirenteId ? { adquirenteId } : {}) },
      select: { postoId: true, adquirenteId: true, repasseAutomaticoDesde: true, repasseAutomaticoAte: true },
    });
    if (repasses.length > 0) {
      const janelaInicio = new Date(dataFim.getTime() - 5 * 86_400_000);
      const fimIso = dataFim.toISOString().slice(0, 10);
      const candidatos = await prisma.transacaoCartao.groupBy({
        by: ["postoId", "adquirenteId", "tipoVenda", "bandeira", "dataPagamento"],
        where: comVendaNossa({
          dataVenda: { gte: dataInicio, lte: dataFim },
          AND: [
            { dataPagamento: { gte: janelaInicio, lte: dataFim } },
            { OR: repasses.map((r) => ({ postoId: r.postoId, adquirenteId: r.adquirenteId, dataPagamento: { gte: r.repasseAutomaticoDesde!, ...(r.repasseAutomaticoAte ? { lte: r.repasseAutomaticoAte } : {}) } })) },
          ],
        }),
        _count: { _all: true },
        _sum: { valorBruto: true, valorLiquido: true },
        _min: { dataVenda: true },
        _max: { dataVenda: true },
      });
      gruposRepasse = candidatos
        .filter((c) => c.dataPagamento !== null && proximoDiaUtil(c.dataPagamento, 1).toISOString().slice(0, 10) > fimIso)
        .map(({ dataPagamento: _dataPagamento, ...resto }) => resto) as unknown as typeof grupos;
    }
  }

  const linhas = new Map<string, LinhaAReceber>();
  for (const g of [...grupos, ...gruposRepasse]) {
    if (ehVendaEmDinheiro(g.tipoVenda)) continue;
    const nomeMaquina = nomeAdquirente.get(g.adquirenteId) ?? g.adquirenteId;
    // Voucher passado na maquininha (Stone, Rede...) é da emissora (Pluxee, VR): vai pra linha dela, e não pra
    // "débito" da maquininha (o voucher não é pago pela Stone no prazo do débito).
    const ehVoucherDeMaquininha =
      MAQUININHAS_COM_VOUCHER.includes(nomeMaquina) && /^voucher/i.test(g.tipoVenda.trim()) && (g.bandeira === "PLUXEE" || g.bandeira === "VR") && idPorNome.has(g.bandeira);
    const adquirente = ehVoucherDeMaquininha ? g.bandeira! : nomeMaquina;
    const adquirenteId = ehVoucherDeMaquininha ? idPorNome.get(g.bandeira!)! : g.adquirenteId;
    const modalidade = classificarModalidadeVenda(g.tipoVenda, adquirente);
    const chave = `${g.postoId}|${adquirenteId}|${modalidade}`;
    const de = g._min.dataVenda!;
    const ate = g._max.dataVenda!;
    const atual = linhas.get(chave);
    const semDataGrupo = semDataPorChave.get(`${g.postoId}|${g.adquirenteId}|${g.tipoVenda}|${g.bandeira ?? ""}`) ?? 0;
    if (!atual) {
      linhas.set(chave, {
        posto: nomePosto.get(g.postoId) ?? g.postoId,
        postoId: g.postoId,
        adquirente,
        modalidade,
        qtd: g._count._all,
        totalBruto: Number(g._sum.valorBruto ?? 0),
        totalLiquido: Number(g._sum.valorLiquido ?? 0),
        qtdSemDataRepasse: semDataGrupo,
        vendaDe: de,
        vendaAte: ate,
      });
    } else {
      atual.qtd += g._count._all;
      atual.totalBruto += Number(g._sum.valorBruto ?? 0);
      atual.totalLiquido += Number(g._sum.valorLiquido ?? 0);
      atual.qtdSemDataRepasse += semDataGrupo;
      if (de < atual.vendaDe) atual.vendaDe = de;
      if (ate > atual.vendaAte) atual.vendaAte = ate;
    }
  }

  // Antecipação de recebíveis (tela Antecipações) — nos dois modos, o valor
  // bruto/líquido de cada venda em TransacaoCartao fica como veio no arquivo
  // da adquirente (a antecipação não reescreve a venda, só ajusta por fora,
  // igual a conciliação já faz — ver antecipacoes.ts).
  if (base === "venda") {
    // Venda com dataPagamento depois do fim do período conta como "a
    // receber" acima, mas pode já ter caído antes — adiantada por uma
    // antecipação cujo período de recebíveis cobre essa dataPagamento.
    // Olha pra frente (dataPagamento depois de dataFim) e abate bruto/
    // líquido de cada linha de CRÉDITO na proporção já antecipada.
    const doisAnosDepois = new Date(dataFim);
    doisAnosDepois.setUTCFullYear(doisAnosDepois.getUTCFullYear() + 2);
    const diaSeguinte = new Date(dataFim);
    diaSeguinte.setUTCDate(diaSeguinte.getUTCDate() + 1);

    const cortes = new Map<string, string>();
    const ajustes = await calcularAjustesAntecipacao({ postoId, dataInicio: diaSeguinte, dataFim: doisAnosDepois, cortes });

    // A antecipação tira o valor do DIA DE PAGAMENTO inteiro, mas esse dia pode ter vendas de fora do período pedido
    // (ex: pagamento de 01/12 é de venda de 31/10; pedindo novembro, nada dele é do período). A antecipação paga as
    // vendas mais antigas primeiro, então o que ela tira de cada dia vai primeiro pras vendas ANTERIORES ao período e só
    // o que sobra desconta do período (limitado ao que o período tem naquele dia). Sem isso a antecipação "come" venda
    // que não é do período e a linha zera (visto no crédito da Cielo do Sinergia, que vence em 31/12 e ficou sem saldo).
    const reducoes = ajustes.filter((a) => a.delta < 0 && (!adquirenteId || a.adquirenteId === adquirenteId));
    const anterioresPorDia = new Map<string, number>(); // líquido de vendas anteriores ao período, por posto|adquirente|dia
    const doPeriodoPorDia = new Map<string, number>(); // líquido de vendas do período, por posto|adquirente|dia
    if (reducoes.length > 0) {
      const postosAj = [...new Set(reducoes.map((a) => a.postoId))];
      const adqsAj = [...new Set(reducoes.map((a) => a.adquirenteId))];
      const baseDia = comVendaNossa({ postoId: { in: postosAj }, adquirenteId: { in: adqsAj }, dataPagamento: { gt: dataFim }, valorLiquido: { not: null } });
      const [anteriores, doPeriodo] = await Promise.all([
        prisma.transacaoCartao.groupBy({ by: ["postoId", "adquirenteId", "tipoVenda", "dataPagamento"], where: { ...baseDia, dataVenda: { lt: dataInicio } }, _sum: { valorLiquido: true } }),
        prisma.transacaoCartao.groupBy({ by: ["postoId", "adquirenteId", "tipoVenda", "dataPagamento"], where: { ...baseDia, dataVenda: { gte: dataInicio, lte: dataFim } }, _sum: { valorLiquido: true } }),
      ]);
      // Maquininha: a antecipação atinge só o crédito (mesma regra de calcularAjustesAntecipacao).
      const somar = (linhasDia: typeof doPeriodo, destino: Map<string, number>) => {
        for (const l of linhasDia) {
          if (!l.dataPagamento) continue;
          const n = nomeAdquirente.get(l.adquirenteId) ?? "";
          if (ehMaquininha(n) && classificarModalidadeVenda(l.tipoVenda, n) !== "CREDITO") continue;
          const k = `${l.postoId}|${l.adquirenteId}|${l.dataPagamento.toISOString().slice(0, 10)}`;
          destino.set(k, (destino.get(k) ?? 0) + Number(l._sum.valorLiquido ?? 0));
        }
      };
      somar(anteriores, anterioresPorDia);
      somar(doPeriodo, doPeriodoPorDia);
    }

    for (const a0 of reducoes) {
      const kDia = `${a0.postoId}|${a0.adquirenteId}|${a0.data}`;
      const tirado = -a0.delta; // líquido que a antecipação tirou desse dia
      // Vários contratos podem atingir o mesmo dia: cada um consome o que sobrou dele.
      const anteriores = anterioresPorDia.get(kDia) ?? 0;
      const usadoAnteriores = Math.min(anteriores, tirado);
      anterioresPorDia.set(kDia, anteriores - usadoAnteriores);
      const capacidadeDoPeriodo = doPeriodoPorDia.get(kDia) ?? 0;
      const paraOPeriodo = Math.min(tirado - usadoAnteriores, capacidadeDoPeriodo);
      doPeriodoPorDia.set(kDia, capacidadeDoPeriodo - Math.max(0, paraOPeriodo));
      if (paraOPeriodo <= 0) continue; // a antecipação desse dia só pegou venda de fora do período
      const fator = paraOPeriodo / tirado;
      const a = { ...a0, delta: a0.delta * fator, deltaBruto: a0.deltaBruto * fator };
      const chave = `${a.postoId}|${a.adquirenteId}|CREDITO`;
      // Adquirente sem modalidade (Abastece Aí, Pluxee...) pode ter as vendas classificadas como
      // débito — a antecipação atinge a linha dela seja qual for a modalidade.
      const linha = linhas.get(chave) ?? (ehMaquininha(a.adquirenteNome) ? undefined : [...linhas.entries()].find(([k]) => k.startsWith(`${a.postoId}|${a.adquirenteId}|`))?.[1]);
      if (!linha) continue; // sem venda de crédito pendente pra essa adquirente — nada a abater
      // O rateio por dia soma todo mundo esperado naquele dataPagamento, não só
      // as vendas deste período — pode abater um pouco mais do que esta linha
      // tem (se parte do esperado do dia vier de venda fora do período pedido).
      // Nunca deixa negativo.
      linha.totalLiquido = Math.max(0, linha.totalLiquido + a.delta); // delta já é negativo
      linha.totalBruto = Math.max(0, linha.totalBruto + a.deltaBruto);
    }

    // Data de corte da antecipação: o período mostrado passa a começar na primeira venda que ainda não foi
    // antecipada (pagamento depois do último dia atingido pela antecipação), em vez do período inteiro.
    for (const [k, corte] of cortes) {
      const [pId, aId] = k.split("|");
      if (adquirenteId && aId !== adquirenteId) continue;
      const nome = nomeAdquirente.get(aId) ?? "";
      const linha = linhas.get(`${pId}|${aId}|CREDITO`) ?? (ehMaquininha(nome) ? undefined : [...linhas.entries()].find(([c]) => c.startsWith(`${pId}|${aId}|`))?.[1]);
      if (!linha) continue;
      const restantes = await prisma.transacaoCartao.groupBy({
        by: ["tipoVenda"],
        where: comVendaNossa({ postoId: pId, adquirenteId: aId, dataVenda: { gte: dataInicio, lte: dataFim }, dataPagamento: { gte: new Date(`${corte}T00:00:00.000Z`) } }),
        _min: { dataVenda: true },
      });
      const datas = restantes
        .filter((r) => !ehMaquininha(nome) || classificarModalidadeVenda(r.tipoVenda, nome) === "CREDITO")
        .map((r) => r._min.dataVenda)
        .filter((d): d is Date => d !== null);
      if (datas.length === 0) continue;
      const primeira = new Date(Math.min(...datas.map((d) => d.getTime())));
      if (primeira > linha.vendaDe) linha.vendaDe = primeira;
    }
  } else {
    // Vendas cujo pagamento previsto (nominal, do arquivo) cai dentro do
    // período já foram somadas acima — mas se uma delas já tinha sido
    // antecipada (dinheiro caiu antes, não na data nominal), ela não cai de
    // verdade nesse período: tira o nominal e põe no lugar certo o que
    // realmente caiu — o líquido da antecipação, no dia do recebimento dela
    // (só quando esse dia também está dentro do período pedido).
    const ajustes = await calcularAjustesAntecipacao({ postoId, dataInicio, dataFim });
    for (const a of ajustes) {
      if (adquirenteId && a.adquirenteId !== adquirenteId) continue;
      const chave = `${a.postoId}|${a.adquirenteId}|CREDITO`;
      const linha = linhas.get(chave);
      if (!linha) {
        if (a.delta <= 0) continue; // nada pra criar: é só uma redução sem linha base
        linhas.set(chave, {
          posto: nomePosto.get(a.postoId) ?? a.postoId,
          postoId: a.postoId,
          adquirente: a.adquirenteNome,
          modalidade: "CREDITO",
          qtd: 0,
          totalBruto: Math.max(0, a.deltaBruto),
          totalLiquido: Math.max(0, a.delta),
          qtdSemDataRepasse: 0,
          vendaDe: new Date(`${a.data}T00:00:00.000Z`),
          vendaAte: new Date(`${a.data}T00:00:00.000Z`),
        });
        continue;
      }
      linha.totalLiquido = Math.max(0, linha.totalLiquido + a.delta);
      linha.totalBruto = Math.max(0, linha.totalBruto + a.deltaBruto);
    }
  }

  return [...linhas.values()].sort(
    (a, b) =>
      a.posto.localeCompare(b.posto) ||
      ORDEM_MODALIDADE_VENDA[a.modalidade] - ORDEM_MODALIDADE_VENDA[b.modalidade] ||
      a.adquirente.localeCompare(b.adquirente)
  );
}

export function formatarPeriodoVendas(de: Date, ate: Date): string {
  const f = (d: Date) => d.toLocaleDateString("pt-BR", { timeZone: "UTC", day: "2-digit", month: "2-digit" });
  return de.getTime() === ate.getTime() ? f(de) : `${f(de)} a ${f(ate)}`;
}

// Blocos da planilha de entrega do dia 01: Crédito, Débito e Outros, na ordem das linhas fixas de cada um —
// só aparecem as adquirentes com valor (e os blocos que sobram com alguma linha).
export type LinhaBloco = { rotulo: string; bruto: number; de: Date | null; ate: Date | null };
export type BlocoAReceber = { titulo: "Crédito" | "Débito" | "Outros"; linhas: LinhaBloco[]; total: number };
export type PostoAReceber = { posto: string; postoId: string; blocos: BlocoAReceber[]; total: number };

const MAQUININHAS = new Set(["CIELO", "CIELO TEF", "GETNET", "PAGSEGURO", "REDE", "STONE"]);

const LINHAS_FIXAS: Record<BlocoAReceber["titulo"], string[]> = {
  Crédito: ["CIELO CRÉDITO", "GETNET CRÉDITO", "PAGSEGURO CRÉDITO", "REDE CRÉDITO", "STONE CRÉDITO", "SODEXO / PLUXEE", "VR", "SEM PARAR"],
  Débito: ["CIELO DÉBITO", "GETNET DÉBITO", "PAGSEGURO DÉBITO", "REDE DÉBITO", "STONE DÉBITO", "PIX", "SAQ PAY"],
  Outros: ["ABASTECE AÍ / PREMMIA"],
};

function destinoDaLinha(l: LinhaAReceber): { bloco: BlocoAReceber["titulo"]; rotulo: string } {
  const nome = l.adquirente;
  if (MAQUININHAS.has(nome)) {
    const base = nome === "CIELO TEF" ? "CIELO" : nome;
    if (l.modalidade === "CREDITO") return { bloco: "Crédito", rotulo: `${base} CRÉDITO` };
    if (l.modalidade === "PIX") return { bloco: "Débito", rotulo: "PIX" };
    return { bloco: "Débito", rotulo: `${base} DÉBITO` };
  }
  if (nome === "PLUXEE") return { bloco: "Crédito", rotulo: "SODEXO / PLUXEE" };
  if (nome === "VR" || nome === "SEM PARAR" || nome === "ALELO") return { bloco: "Crédito", rotulo: nome };
  if (nome === "SAQPAY") return { bloco: "Débito", rotulo: "SAQ PAY" };
  if (nome === "ABASTECE AÍ" || nome === "PREMMIA") return { bloco: "Outros", rotulo: "ABASTECE AÍ / PREMMIA" };
  return { bloco: "Outros", rotulo: nome };
}

export function agruparEmBlocos(linhas: LinhaAReceber[]): PostoAReceber[] {
  const porPosto = new Map<string, { posto: string; postoId: string; itens: LinhaAReceber[] }>();
  for (const l of linhas) {
    const atual = porPosto.get(l.postoId) ?? { posto: l.posto, postoId: l.postoId, itens: [] };
    atual.itens.push(l);
    porPosto.set(l.postoId, atual);
  }

  return [...porPosto.values()].map(({ posto, postoId, itens }) => {
    const acumulado = new Map<string, LinhaBloco>();
    const blocoDoRotulo = new Map<string, BlocoAReceber["titulo"]>();
    for (const l of itens) {
      const { bloco, rotulo } = destinoDaLinha(l);
      const chave = `${bloco}|${rotulo}`;
      blocoDoRotulo.set(chave, bloco);
      const atual = acumulado.get(chave) ?? { rotulo, bruto: 0, de: null, ate: null };
      atual.bruto += l.totalBruto;
      atual.de = atual.de === null || l.vendaDe < atual.de ? l.vendaDe : atual.de;
      atual.ate = atual.ate === null || l.vendaAte > atual.ate ? l.vendaAte : atual.ate;
      acumulado.set(chave, atual);
    }

    const blocos = (Object.keys(LINHAS_FIXAS) as BlocoAReceber["titulo"][]).map((titulo) => {
      const fixas = LINHAS_FIXAS[titulo];
      const extras = [...acumulado.entries()]
        .filter(([chave]) => blocoDoRotulo.get(chave) === titulo && !fixas.includes(acumulado.get(chave)!.rotulo))
        .map(([, v]) => v.rotulo)
        .sort();
      const linhasBloco = [...fixas, ...extras].flatMap((rotulo) => {
        const linha = acumulado.get(`${titulo}|${rotulo}`);
        return linha && linha.bruto !== 0 ? [linha] : [];
      });
      return { titulo, linhas: linhasBloco, total: linhasBloco.reduce((s, x) => s + x.bruto, 0) };
    }).filter((b) => b.linhas.length > 0);
    return { posto, postoId, blocos, total: blocos.reduce((s, b) => s + b.total, 0) };
  });
}
