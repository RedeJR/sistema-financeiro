import "server-only";
import { prisma } from "@/lib/prisma";
import { comVendaNossa } from "./postoVendido";
import { calcularAjustesAntecipacao } from "./antecipacoes";
import { paraProximoDiaUtilSeNecessario, proximoDiaUtil } from "./normalizar";

export type StatusConciliacao = "CONCILIADO" | "DIVERGENTE" | "PENDENTE";
export type AgrupamentoConciliacao = "recebimento" | "adquirente";

export type LinhaConciliacao = {
  chave: string;
  data: string | null; // YYYY-MM-DD — null quando agrupado só por adquirente (soma o período inteiro)
  dataLinkDe: string; // intervalo usado no link "Ver lançamentos"
  dataLinkAte: string;
  adquirente: string;
  adquirenteId: string;
  categoriaId: string | null;
  fontePrazo: "ARQUIVO" | "SISTEMA" | "MISTO"; // Stone infere por regra fixa; as demais vêm do próprio arquivo; grupo com os dois = MISTO
  qtdVendas: number;
  esperado: number; // soma do valorLiquido das vendas
  extratoDebito: number;
  extratoCredito: number;
  extratoTotal: number;
  diferenca: number;
  status: StatusConciliacao;
  // Adquirente com repasse automático (TED diário, ver TaxaCartao.repasseAutomaticoDesde): a diferença do dia sozinha
  // não diz nada (o horário de corte do TED passa algumas centenas de reais de um dia pro outro), então o status vem
  // do saldo acumulado — soma das diferenças desde o início do repasse automático dentro do período.
  repasseAutomatico: boolean;
  difAcumulada: number | null;
};

const TOLERANCIA = 0.05;

// Quanto o saldo acumulado de um repasse automático pode andar pra mais ou pra menos sem virar divergência. Medido em
// novembro/2026 (PagSeguro): o acumulado oscilou entre −R$ 430 e +R$ 2.083 no Oliveira, até R$ 465 no Goodbye e até
// −R$ 2.640 no Paineira, sem nenhum erro real.
export const TOLERANCIA_ACUMULADA_REPASSE = 3000;

// Arredondamento: cada venda tem centavos de diferença entre o que a adquirente
// calcula e o que cai (ex: Stone dá +-R$ 1 a 3 num dia de 150 vendas). Tolerância
// de 2 centavos por venda do dia (mínimo 5 centavos, teto R$ 20) pra não marcar
// como divergente um dia que só tem arredondamento.
function toleranciaDoDia(qtdVendas: number): number {
  return Math.min(20, Math.max(TOLERANCIA, qtdVendas * 0.02));
}

// Recebimento previsto pra sábado/domingo/feriado cai no próximo dia útil (e o
// extrato de fim de semana, como Pix, também entra no próximo dia útil — os dois
// lados usam a mesma regra, então batem de qualquer forma) —
// o banco só credita em dia útil. Sem isso o sábado ficava "pendente" e a
// segunda "divergente" com o valor dos dois dias.
function dataDeCredito(data: Date): string {
  return paraProximoDiaUtilSeNecessario(data).toISOString().slice(0, 10);
}

// Stone não traz data de pagamento no arquivo — infere por regra fixa
// (Pix D+0, Débito D+1, Crédito D+2, ver stone.ts). Todas as outras leem a
// data (ou o prazo, no caso da Rede) direto do arquivo de cada venda.
function fontePrazoPorAdquirente(nome: string): "ARQUIVO" | "SISTEMA" {
  return nome === "STONE" ? "SISTEMA" : "ARQUIVO";
}

// Alelo e NAIP descontam uma tarifa de R$ 1,22 por dia do repasse (aba "Outras Transações" do
// relatório delas; o relatório da Cielo não traz) — e em fim de semana/feriado ela se acumula
// (segunda = 3). Diferença NEGATIVA que é só 1 a 4 tarifas inteiras conta como conciliada.
const TARIFA_VOUCHER = 1.22;
function ehSoTarifaDeVoucher(adquirenteNome: string, diferenca: number): boolean {
  if (adquirenteNome !== "ALELO" && adquirenteNome !== "NAIP") return false;
  if (diferenca >= 0) return false;
  const n = Math.round(-diferenca / TARIFA_VOUCHER);
  return n >= 1 && n <= 4 && Math.abs(-diferenca - n * TARIFA_VOUCHER) <= 0.03;
}

function calcularStatus(extratoTotal: number, diferenca: number, qtdVendas = 0, adquirenteNome = ""): StatusConciliacao {
  if (extratoTotal === 0) return "PENDENTE";
  if (Math.abs(diferenca) <= toleranciaDoDia(qtdVendas)) return "CONCILIADO";
  if (ehSoTarifaDeVoucher(adquirenteNome, diferenca)) return "CONCILIADO";
  return "DIVERGENTE";
}

export async function buscarConciliacaoCartoes(params: {
  postoId: string;
  dataInicio: Date;
  dataFim: Date;
  adquirenteIds?: string[];
  filtrarPor?: "pagamento" | "venda";
  agruparPor?: AgrupamentoConciliacao;
}): Promise<LinhaConciliacao[]> {
  const { postoId, dataInicio, dataFim, adquirenteIds, filtrarPor = "pagamento", agruparPor = "recebimento" } = params;
  const campoData = filtrarPor === "venda" ? "dataVenda" : "dataPagamento";

  const taxas = await prisma.taxaCartao.findMany({
    where: { postoId },
    select: { adquirenteId: true, domicilioBancoId: true, grupoConciliacao: true, repasseAutomaticoDesde: true, repasseAutomaticoSaldoInicial: true, repasseAutomaticoAte: true },
  });
  // Repasse automático: a liberação do dia D cai no banco no primeiro dia útil DEPOIS de D (sexta, sábado e domingo
  // caem juntas na segunda), a partir de `desde`. Antes disso (ou sem repasse automático) vale a regra de sempre.
  const repasse = new Map(taxas.filter((t) => t.repasseAutomaticoDesde).map((t) => [t.adquirenteId, t]));
  const dataEsperada = (adquirenteId: string, dataPagamento: Date): string => {
    const r = repasse.get(adquirenteId);
    if (r && dataPagamento >= r.repasseAutomaticoDesde! && (!r.repasseAutomaticoAte || dataPagamento <= r.repasseAutomaticoAte)) return proximoDiaUtil(dataPagamento, 1).toISOString().slice(0, 10);
    return dataDeCredito(dataPagamento);
  };

  // Grupo de conciliação (ver TaxaCartao.grupoConciliacao): adquirentes do
  // posto com o mesmo grupo viram uma linha só. Ao filtrar por uma delas, o
  // grupo inteiro entra — senão o extrato do grupo (que mistura as duas)
  // ficaria comparado só com parte das vendas.
  const grupoPorAdquirenteId = new Map<string, string>();
  for (const t of taxas) if (t.grupoConciliacao) grupoPorAdquirenteId.set(t.adquirenteId, t.grupoConciliacao);
  let adquirenteIdsEfetivos = adquirenteIds;
  if (adquirenteIds && adquirenteIds.length > 0) {
    const gruposPedidos = new Set(adquirenteIds.map((id) => grupoPorAdquirenteId.get(id)).filter(Boolean));
    adquirenteIdsEfetivos = [
      ...new Set([...adquirenteIds, ...[...grupoPorAdquirenteId].filter(([, g]) => gruposPedidos.has(g)).map(([id]) => id)]),
    ];
  }

  // Por data de pagamento, o que vale é o dia em que o dinheiro CAI no banco (dataDeCredito): venda com pagamento no
  // sábado/domingo/feriado antes do início do período cai no primeiro dia útil dele, junto com o extrato desse dia.
  // Por isso a busca recua alguns dias antes do início e, mais abaixo, só fica o que cai dentro do período — sem isso,
  // um período que começa em 01/11 deixava de fora o sábado 31/10 e o crédito dele (lançado em 03/11) virava "sobra".
  const recuoPagamento = filtrarPor === "pagamento" ? 7 * 86_400_000 : 0;
  const inicioBusca = new Date(dataInicio.getTime() - recuoPagamento);
  const inicioIso = dataInicio.toISOString().slice(0, 10);
  const fimIso = dataFim.toISOString().slice(0, 10);

  const [transacoes, categorias] = await Promise.all([
    prisma.transacaoCartao.findMany({
      where: comVendaNossa({
        // Recebimentos é sobre onde o dinheiro CAI: a venda de maquininha emprestada (lançada em outro posto) entra na
        // conta do posto dono da conta na adquirente (postoRecebedorId), não na do posto da venda.
        OR: [{ postoId, postoRecebedorId: null }, { postoRecebedorId: postoId }],
        [campoData]: { gte: inicioBusca, lte: dataFim },
        ...(adquirenteIdsEfetivos && adquirenteIdsEfetivos.length > 0 ? { adquirenteId: { in: adquirenteIdsEfetivos } } : {}),
      }),
      include: { adquirente: true },
    }),
    prisma.categoriaExtrato.findMany({ where: { tipo: { in: ["ADQUIRENTE", "VOUCHER"] } } }),
  ]);

  const categoriaPorNomeAdquirente = new Map(categorias.map((c) => [c.nome, c]));
  // PIX de Cielo/Pagseguro/Rede/Stone/Getnet às vezes cai na conta do banco
  // categorizado como "PIX" genérico, não como a categoria da adquirente
  // (ver categorizer.ts) — como cada uma cai num banco fixo (exceto a
  // Cielo, que varia), usa o domicílio cadastrado em Taxas de Cartão pra
  // saber de quem é. Sem isso, PIX de maquininha ficava fora da conciliação
  // inteira, parecendo divergência todo santo dia.
  const domicilioBancoPorAdquirente = new Map(taxas.filter((t) => t.domicilioBancoId).map((t) => [t.adquirenteId, t.domicilioBancoId!]));

  // Esperado: agrupa vendas por (adquirente, dataPagamento) — sempre pela
  // data de pagamento, independente do filtro ter sido por venda ou
  // pagamento (é o que o extrato precisa bater).
  const gruposEsperado = new Map<string, { adquirente: string; adquirenteId: string; data: string; qtd: number; soma: number }>();
  for (const t of transacoes) {
    if (!t.dataPagamento || t.valorLiquido === null) continue;
    const data = dataEsperada(t.adquirenteId, t.dataPagamento);
    if (filtrarPor === "pagamento" && (data < inicioIso || data > fimIso)) continue; // cai no banco fora do período
    const chave = `${t.adquirenteId}|${data}`;
    const grupo = gruposEsperado.get(chave) ?? { adquirente: t.adquirente.nome, adquirenteId: t.adquirenteId, data, qtd: 0, soma: 0 };
    grupo.qtd++;
    grupo.soma += Number(t.valorLiquido);
    gruposEsperado.set(chave, grupo);
  }

  const nomePorAdquirenteId = new Map(transacoes.map((t) => [t.adquirenteId, t.adquirente.nome]));

  // Antecipação de recebíveis (tela Antecipações): no dia em que caiu conta o
  // líquido como esperado e, nos dias do período antecipado, tira o valor
  // cheio — só faz sentido olhando por data de pagamento.
  if (filtrarPor === "pagamento") {
    // Antecipação cadastrada em outro posto mas da agenda DESTE (maquininha emprestada) entra aqui; a deste posto que é
    // da agenda de outro não.
    const deOutrosPostos = await prisma.antecipacaoCartao.findMany({ where: { postoRecebedorId: postoId, NOT: { postoId } }, select: { postoId: true }, distinct: ["postoId"] });
    // Mesmo recuo das vendas: o que foi antecipado do sábado/domingo antes do período precisa ser descontado no dia em
    // que o resto dele cai (olhando só a segunda 07/12, o fim de semana antecipado ficava no esperado).
    const ajustesTodos = await calcularAjustesAntecipacao({ postoId: [postoId, ...deOutrosPostos.map((x) => x.postoId)], dataInicio: inicioBusca, dataFim });
    const ajustes = ajustesTodos.filter((a) => a.postoRecebedorId === postoId);
    for (const a of ajustes) {
      if (adquirenteIdsEfetivos && adquirenteIdsEfetivos.length > 0 && !adquirenteIdsEfetivos.includes(a.adquirenteId)) continue;
      // Adiantamento pago por financeira (Daycoval): o crédito cai no banco como "Antecipação Daycoval", não como
      // crédito da adquirente — então não entra no esperado dela; só vale a redução dos dias antecipados.
      if (a.delta > 0 && a.origem) continue;
      nomePorAdquirenteId.set(a.adquirenteId, a.adquirenteNome);
      const dataAjuste = a.delta > 0 ? a.data : dataEsperada(a.adquirenteId, new Date(`${a.data}T00:00:00.000Z`));
      if (dataAjuste < inicioIso || dataAjuste > fimIso) continue; // como as vendas: só o que cai no banco no período
      const chave = `${a.adquirenteId}|${dataAjuste}`;
      const grupo = gruposEsperado.get(chave) ?? { adquirente: a.adquirenteNome, adquirenteId: a.adquirenteId, data: dataAjuste, qtd: 0, soma: 0 };
      grupo.soma += a.delta;
      gruposEsperado.set(chave, grupo);
    }
  }

  // Saldo que já estava na conta da adquirente quando o repasse automático começou: vai junto no primeiro TED.
  for (const [adquirenteId, r] of repasse) {
    if (!r.repasseAutomaticoSaldoInicial || Number(r.repasseAutomaticoSaldoInicial) === 0) continue;
    const nome = nomePorAdquirenteId.get(adquirenteId);
    if (!nome) continue; // sem vendas dessa adquirente no período
    const dataPrimeiroRepasse = dataEsperada(adquirenteId, r.repasseAutomaticoDesde!);
    if (filtrarPor === "pagamento" && (dataPrimeiroRepasse < inicioIso || dataPrimeiroRepasse > fimIso)) continue;
    const chave = `${adquirenteId}|${dataPrimeiroRepasse}`;
    const grupo = gruposEsperado.get(chave) ?? { adquirente: nome, adquirenteId, data: dataPrimeiroRepasse, qtd: 0, soma: 0 };
    grupo.soma += Number(r.repasseAutomaticoSaldoInicial);
    gruposEsperado.set(chave, grupo);
  }

  const adquirentesEnvolvidos = [...nomePorAdquirenteId.keys()];
  const categoriaIdsEnvolvidas = adquirentesEnvolvidos
    .map((id) => {
      const nome = nomePorAdquirenteId.get(id);
      return nome ? categoriaPorNomeAdquirente.get(nome)?.id : undefined;
    })
    .filter((id): id is string => Boolean(id));

  // Quando o filtro é por data de venda, a data de pagamento esperada pode
  // cair bem depois do período pedido (ex: Sem Parar D+30) — busca o
  // extrato numa janela que cubra todas as datas de pagamento encontradas,
  // não só o período original do filtro.
  const datasEsperado = [...gruposEsperado.values()].map((g) => g.data);
  // Por data de pagamento o extrato vale o período inteiro pedido — senão o
  // que caiu no banco ANTES da primeira venda esperada (ex: recebimento de
  // vendas de um mês que não foi importado) some da tela e a diferença fica
  // parecendo menor do que é.
  // O extrato também recua (inicioBusca): o crédito de sábado/domingo/feriado anterior ao período só cai no banco no
  // primeiro dia útil dele (como as vendas acima) — sem isso, 01/11 a 30/11 deixava de fora o extrato de sábado 31/10 e
  // o esperado desse fim de semana ficava sem par em 03/11 (Oliveira PagSeguro: −R$ 41.083,87 que não existia).
  const dataMinExtrato =
    filtrarPor === "pagamento"
      ? inicioBusca
      : datasEsperado.length === 0
      ? dataInicio
      : new Date(`${datasEsperado.reduce((a, b) => (a < b ? a : b))}T00:00:00.000Z`);
  const dataMaxExtrato =
    filtrarPor === "pagamento" || datasEsperado.length === 0
      ? dataFim
      : new Date(`${datasEsperado.reduce((a, b) => (a > b ? a : b))}T23:59:59.999Z`);

  const lancamentos =
    categoriaIdsEnvolvidas.length > 0
      ? await prisma.lancamentoExtrato.findMany({
          where: {
            postoId,
            categoriaId: { in: categoriaIdsEnvolvidas },
            data: { gte: dataMinExtrato, lte: dataMaxExtrato },
          },
        })
      : [];

  const categoriaIdParaNome = new Map(categorias.map((c) => [c.id, c.nome]));
  const nomeParaExtrato = new Map<string, { debito: number; credito: number }>();
  for (const l of lancamentos) {
    const nomeAdquirente = categoriaIdParaNome.get(l.categoriaId ?? "");
    if (!nomeAdquirente) continue;
    const data = dataDeCredito(l.data);
    if (filtrarPor === "pagamento" && (data < inicioIso || data > fimIso)) continue; // cai no banco fora do período
    const chave = `${nomeAdquirente}|${data}`;
    const atual = nomeParaExtrato.get(chave) ?? { debito: 0, credito: 0 };
    if (l.tipoAdquirente === "DEBITO") atual.debito += Number(l.valor);
    else atual.credito += Number(l.valor); // CREDITO, ou sem tipo (categoria VOUCHER)
    nomeParaExtrato.set(chave, atual);
  }

  // PIX de maquininha (Cielo, Pagseguro, Rede, Stone, Getnet) fica na
  // categoria genérica "PIX" quando o categorizador não reconhece de quem
  // é — busca por domicílio bancário (cada uma cai num banco fixo, exceto
  // a Cielo, que varia de posto pra posto: só entra onde o domicílio da
  // Cielo está cadastrado — ex: Cantareira, cujo Pix da Cielo cai no Bradesco).
  const nomesPorBancoId = new Map<string, string[]>();
  for (const adqId of adquirentesEnvolvidos) {
    const bancoId = domicilioBancoPorAdquirente.get(adqId);
    const nome = nomePorAdquirenteId.get(adqId);
    if (bancoId && nome && nome !== "CIELO TEF" && nome !== "CIELO ALUGUEL") {
      nomesPorBancoId.set(bancoId, [...(nomesPorBancoId.get(bancoId) ?? []), nome]);
    }
  }
  // Quando mais de uma adquirente do posto tem domicílio no mesmo banco
  // (ex: Rede liquidando na conta da Stone), o Pix de maquininha genérico
  // daquele banco é sempre da Stone (confirmado com a usuária) — a outra já
  // tem o próprio Pix capturado pelo modalidade "Pix" do arquivo de vendas
  // dela, não precisa (nem deve) puxar esse extrato também.
  const bancoIdParaAdquirenteNome = new Map<string, string>(
    [...nomesPorBancoId].map(([bancoId, nomes]) => [bancoId, nomes.includes("STONE") ? "STONE" : nomes[0]])
  );
  if (bancoIdParaAdquirenteNome.size > 0) {
    const categoriaPix = await prisma.categoriaExtrato.findFirst({ where: { nome: "PIX" } });
    if (categoriaPix) {
      const lancamentosPix = await prisma.lancamentoExtrato.findMany({
        where: {
          postoId,
          categoriaId: categoriaPix.id,
          bancoId: { in: [...bancoIdParaAdquirenteNome.keys()] },
          data: { gte: dataMinExtrato, lte: dataMaxExtrato },
        },
      });
      for (const l of lancamentosPix) {
        const nomeAdquirente = bancoIdParaAdquirenteNome.get(l.bancoId);
        if (!nomeAdquirente) continue;
        const data = dataDeCredito(l.data);
        if (filtrarPor === "pagamento" && (data < inicioIso || data > fimIso)) continue; // cai no banco fora do período
        const chave = `${nomeAdquirente}|${data}`;
        const atual = nomeParaExtrato.get(chave) ?? { debito: 0, credito: 0 };
        atual.credito += Number(l.valor);
        nomeParaExtrato.set(chave, atual);
      }
    }
  }

  // Linhas na granularidade máxima: uma por (adquirente, data de
  // pagamento) — base pra qualquer um dos agrupamentos abaixo.
  const idPorNome = new Map([...nomePorAdquirenteId].map(([id, nome]) => [nome, id]));
  const todasChaves = new Set([...gruposEsperado.keys()]);
  for (const chave of nomeParaExtrato.keys()) {
    const [nome, data] = chave.split("|");
    const adquirenteId = idPorNome.get(nome);
    if (!adquirenteId) continue; // categoria de extrato sem nenhuma venda desse adquirente no período — fora de escopo
    todasChaves.add(`${adquirenteId}|${data}`);
  }

  let linhasDetalhadas: LinhaConciliacao[] = [];
  for (const chave of todasChaves) {
    const [adqId, data] = chave.split("|");
    const esperadoGrupo = gruposEsperado.get(chave);
    const nome = esperadoGrupo?.adquirente ?? nomePorAdquirenteId.get(adqId) ?? "";
    const extrato = nomeParaExtrato.get(`${nome}|${data}`) ?? { debito: 0, credito: 0 };
    const extratoTotal = extrato.debito + extrato.credito;
    const esperado = esperadoGrupo?.soma ?? 0;
    const diferenca = extratoTotal - esperado;

    linhasDetalhadas.push({
      chave,
      data,
      dataLinkDe: data,
      dataLinkAte: data,
      adquirente: nome,
      adquirenteId: adqId,
      categoriaId: categoriaPorNomeAdquirente.get(nome)?.id ?? null,
      fontePrazo: fontePrazoPorAdquirente(nome),
      qtdVendas: esperadoGrupo?.qtd ?? 0,
      esperado,
      extratoDebito: extrato.debito,
      extratoCredito: extrato.credito,
      extratoTotal,
      diferenca,
      status: calcularStatus(extratoTotal, diferenca, esperadoGrupo?.qtd ?? 0, nome),
      repasseAutomatico: false,
      difAcumulada: null,
    });
  }

  // Repasse automático: status pelo saldo acumulado (ver LinhaConciliacao.difAcumulada). Só as linhas a partir do dia
  // do primeiro repasse; antes disso a adquirente segue a regra normal.
  for (const [adquirenteId, r] of repasse) {
    const inicio = dataEsperada(adquirenteId, r.repasseAutomaticoDesde!);
    // Depois do fim do repasse automático o dia volta a valer sozinho.
    const fimRepasse = r.repasseAutomaticoAte?.toISOString().slice(0, 10) ?? "9999-12-31";
    let acumulado = 0;
    const doAdquirente = linhasDetalhadas.filter((l) => l.adquirenteId === adquirenteId && (l.data ?? "") >= inicio && (l.data ?? "") <= fimRepasse).sort((a, b) => (a.data ?? "").localeCompare(b.data ?? ""));
    for (const l of doAdquirente) {
      acumulado += l.diferenca;
      l.repasseAutomatico = true;
      l.difAcumulada = acumulado;
      // Sem repasse no dia (ainda) continua PENDENTE; com repasse, vale o acumulado.
      l.status = l.extratoTotal === 0 ? "PENDENTE" : Math.abs(acumulado) <= TOLERANCIA_ACUMULADA_REPASSE ? "CONCILIADO" : "DIVERGENTE";
    }
  }

  // Junta as linhas das adquirentes do mesmo grupo, dia a dia.
  if (grupoPorAdquirenteId.size > 0) {
    const semGrupo: LinhaConciliacao[] = [];
    const porGrupoDia = new Map<string, LinhaConciliacao>();
    for (const l of linhasDetalhadas) {
      const grupo = grupoPorAdquirenteId.get(l.adquirenteId);
      if (!grupo || l.repasseAutomatico) {
        semGrupo.push(l);
        continue;
      }
      const chave = `${grupo}|${l.data}`;
      const atual = porGrupoDia.get(chave);
      if (!atual) {
        porGrupoDia.set(chave, { ...l, chave: `grupo:${chave}`, adquirente: grupo, adquirenteId: `grupo:${grupo}`, categoriaId: null });
        continue;
      }
      atual.qtdVendas += l.qtdVendas;
      atual.esperado += l.esperado;
      atual.extratoDebito += l.extratoDebito;
      atual.extratoCredito += l.extratoCredito;
      if (atual.fontePrazo !== l.fontePrazo) atual.fontePrazo = "MISTO";
    }
    const agrupadas = [...porGrupoDia.values()].map((g) => {
      const extratoTotal = g.extratoDebito + g.extratoCredito;
      const diferenca = extratoTotal - g.esperado;
      return { ...g, extratoTotal, diferenca, status: calcularStatus(extratoTotal, diferenca, g.qtdVendas) };
    });
    linhasDetalhadas = [...semGrupo, ...agrupadas];
  }

  if (agruparPor === "recebimento") {
    return linhasDetalhadas.sort((a, b) => (a.data ?? "").localeCompare(b.data ?? "") || a.adquirente.localeCompare(b.adquirente));
  }

  // agruparPor === "adquirente": soma o período inteiro, uma linha por
  // adquirente.
  const periodoDe = dataInicio.toISOString().slice(0, 10);
  const periodoAte = dataFim.toISOString().slice(0, 10);
  const porAdquirente = new Map<string, LinhaConciliacao>();
  for (const l of linhasDetalhadas) {
    const grupo = porAdquirente.get(l.adquirenteId) ?? {
      ...l,
      chave: l.adquirenteId,
      data: null,
      dataLinkDe: periodoDe,
      dataLinkAte: periodoAte,
      qtdVendas: 0,
      esperado: 0,
      extratoDebito: 0,
      extratoCredito: 0,
      extratoTotal: 0,
      diferenca: 0,
    };
    grupo.qtdVendas += l.qtdVendas;
    grupo.esperado += l.esperado;
    grupo.extratoDebito += l.extratoDebito;
    grupo.extratoCredito += l.extratoCredito;
    porAdquirente.set(l.adquirenteId, grupo);
  }
  return [...porAdquirente.values()]
    .map((g) => {
      const extratoTotal = g.extratoDebito + g.extratoCredito;
      const diferenca = extratoTotal - g.esperado;
      // Período inteiro de um repasse automático: a diferença total é o próprio saldo acumulado.
      if (g.repasseAutomatico) {
        const status: StatusConciliacao = extratoTotal === 0 ? "PENDENTE" : Math.abs(diferenca) <= TOLERANCIA_ACUMULADA_REPASSE ? "CONCILIADO" : "DIVERGENTE";
        return { ...g, extratoTotal, diferenca, status, difAcumulada: diferenca };
      }
      return { ...g, extratoTotal, diferenca, status: calcularStatus(extratoTotal, diferenca, g.qtdVendas) };
    })
    .sort((a, b) => a.adquirente.localeCompare(b.adquirente));
}

export type LinhaConciliacaoPosto = LinhaConciliacao & { postoId: string; posto: string };

// Conciliação de vários postos de uma vez: cada posto é conciliado sozinho
// (domicílio bancário, grupos e extrato são por posto), e as linhas são só
// juntadas com o nome do posto — ordenadas por posto, mantendo a ordem de
// cada um.
export async function buscarConciliacaoVariosPostos(params: {
  postoIds: string[];
  dataInicio: Date;
  dataFim: Date;
  adquirenteIds?: string[];
  filtrarPor?: "pagamento" | "venda";
  agruparPor?: AgrupamentoConciliacao;
}): Promise<LinhaConciliacaoPosto[]> {
  const { postoIds, ...resto } = params;
  const postos = await prisma.posto.findMany({
    where: { id: { in: postoIds } },
    orderBy: { nome: "asc" },
    select: { id: true, nome: true },
  });
  const porPosto = await Promise.all(
    postos.map(async (p) => {
      const linhas = await buscarConciliacaoCartoes({ postoId: p.id, ...resto });
      return linhas.map((l) => ({ ...l, chave: `${p.id}|${l.chave}`, postoId: p.id, posto: p.nome }));
    })
  );
  return porPosto.flat();
}
